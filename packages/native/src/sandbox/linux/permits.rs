use crate::permissions::{effective, FilePermissions, PermissionsConfig};
use crate::sandbox::MAX_DEPTH;
use std::path::Path;

use super::syscall::{access, add_path_rule, DIR_ONLY_ACCESS};

// Landlock rights are additive and a directory grant applies recursively: no narrower descendant rule can revoke a right the directory grants.
// So a narrowed right is withheld from directory rules and left to each path's own explicit rule.
#[derive(Default)]
pub struct Narrowed {
    pub read: bool,
    pub delete: bool,
}

impl Narrowed {
    pub fn detect(perms: &PermissionsConfig) -> Self {
        let mut n = Narrowed::default();
        for file_perm in perms.files.values() {
            n.read |= perms.default.read && !file_perm.read;
            n.delete |= perms.default.delete && !file_perm.delete;
        }
        n
    }

    pub fn any(&self) -> bool {
        self.read || self.delete
    }
}

pub fn perms_to_bits(perm: &FilePermissions, is_dir: bool, supported: u64, narrowed: &Narrowed) -> u64 {
    let mut bits = access::EXECUTE;

    if perm.read {
        bits |= access::READ_DIR;
        if !(is_dir && narrowed.read) {
            bits |= access::READ_FILE;
        }
    }

    if is_dir {
        if perm.write {
            // WRITE_FILE alongside MAKE_REG is required for open(O_CREAT) of children (MAKE_REG alone is not enough on this ABI); REFER lets tools rename between writable subfolders (EXDEV without it).
            // MAKE_FIFO/MAKE_SOCK in an already-writable folder add no power (tools put pipes/sockets there); MAKE_CHAR/MAKE_BLOCK are never granted, as they reach hardware.
            bits |= access::WRITE_FILE
                | access::MAKE_DIR
                | access::MAKE_REG
                | access::MAKE_SYM
                | access::MAKE_FIFO
                | access::MAKE_SOCK
                | access::REFER;
            // A file made inside the folder gets only the folder's rule (the walker saw only what existed at start), so the folder carries TRUNCATE for files created later.
            // In a create folder the view still binds existing names read-only, so old files cannot be truncated there; only names made during the session get this.
            if perm.edit {
                bits |= access::TRUNCATE;
            }
        }
        if perm.delete && !narrowed.delete {
            bits |= access::REMOVE_DIR | access::REMOVE_FILE;
        }
    } else {
        if perm.write {
            bits |= access::WRITE_FILE | access::MAKE_REG;
        }
        if perm.edit {
            bits |= access::TRUNCATE;
        }
        if perm.delete {
            bits |= access::REMOVE_FILE;
        }
    }

    bits & supported
}

fn skipped_dir_bits(
    rel: &str,
    perms: &PermissionsConfig,
    supported: u64,
    narrowed: &Narrowed,
) -> u64 {
    let explicit_key = format!("{}/", rel);
    if perms.files.contains_key(&explicit_key) {
        let perm = effective(perms, rel);
        perms_to_bits(&perm, true, supported, narrowed)
    } else {
        // A `.git` rule here is read/run only; commit mode's writable `.git` comes from the loader, never from a policy file.
        access::EXECUTE | access::READ_FILE | access::READ_DIR
    }
}

fn leads_to_skipped_folder_rule(rel: &str, perms: &PermissionsConfig) -> bool {
    let prefix = if rel.is_empty() {
        String::new()
    } else {
        format!("{}/", rel)
    };
    perms.files.keys().any(|key| {
        let folder = key.trim_end_matches('/');
        key.ends_with('/')
            && folder.starts_with(&prefix)
            && folder != rel
            && matches!(folder.rsplit('/').next(), Some("node_modules" | "target"))
    })
}

fn applied_bits(bits: u64, is_dir: bool) -> u64 {
    if is_dir {
        bits
    } else {
        bits & !DIR_ONLY_ACCESS
    }
}

fn needs_rule(applied: u64, inherited: u64) -> bool {
    applied & !inherited != 0
}

pub(crate) fn apply_per_file_rules(
    ruleset_fd: i32,
    project_dir: &Path,
    perms: &PermissionsConfig,
    supported: u64,
    notes: &mut Vec<String>,
) -> Result<(), String> {
    let narrowed = Narrowed::detect(perms);
    if narrowed.any() {
        notes.push(
            "a per-file rule narrows read or delete below the project default; paths created \
             after this sandbox is applied will not automatically inherit that right"
                .into(),
        );
    }

    // Removing a file is a right on its folder. Only a rule for a file passes it up: a folder's own rule already covers what is in it, and the parent's grant would reach every folder beside it, those without delete included.
    let mut parent_needs_delete: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    for (file_path, file_perm) in &perms.files {
        if file_perm.delete && !file_path.ends_with('/') && !project_dir.join(file_path).is_dir() {
            if let Some(parent) = Path::new(file_path).parent() {
                let abs_parent = if parent.as_os_str().is_empty() {
                    project_dir.to_path_buf()
                } else {
                    project_dir.join(parent)
                };
                parent_needs_delete.insert(abs_parent);
            }
        }
    }

    let root_bits = perms_to_bits(&perms.default, true, supported, &narrowed);
    add_path_rule(ruleset_fd, &project_dir.to_string_lossy(), root_bits)?;

    for parent_dir in &parent_needs_delete {
        if parent_dir.exists() {
            let parent_bits = perms_to_bits(&perms.default, true, supported, &narrowed) | access::REMOVE_FILE;
            let _ = add_path_rule(ruleset_fd, &parent_dir.to_string_lossy(), parent_bits);
        }
    }

    let mut stack: Vec<(std::path::PathBuf, u32, u64)> =
        vec![(project_dir.to_path_buf(), 0, applied_bits(root_bits, true))];
    let mut delete_parents_granted: std::collections::HashSet<std::path::PathBuf> =
        std::collections::HashSet::new();

    while let Some((dir, depth, inherited)) = stack.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };

        for entry in read_dir.flatten() {
            let Some(name) = entry.file_name().to_str().map(|s| s.to_string()) else {
                continue;
            };

            let Ok(file_type) = entry.file_type() else {
                continue;
            };

            let path = if file_type.is_symlink() {
                match std::fs::canonicalize(entry.path()) {
                    Ok(canonical) => canonical,
                    Err(_) => continue,
                }
            } else {
                entry.path()
            };

            // A backslash is an ordinary character in a Linux file name. Read as a separator, a file named `out\x` would take the rights of the folder `out/` and pass its delete to the real parent.
            let rel = path
                .strip_prefix(project_dir)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();

            let is_dir = if file_type.is_symlink() {
                path.is_dir()
            } else {
                file_type.is_dir()
            };

            // These folders stay unwalked: their contents can be very large and need one uniform rule.
            if is_dir && crate::permissions::should_skip_dir(&name) {
                let bits = skipped_dir_bits(&rel, perms, supported, &narrowed);
                let _ = add_path_rule(ruleset_fd, &path.to_string_lossy(), bits);
                continue;
            }

            let perm = effective(perms, &rel);
            let bits = perms_to_bits(&perm, is_dir, supported, &narrowed);
            let applied = applied_bits(bits, is_dir);

            if !is_dir && perm.delete {
                if let Some(parent) = path.parent() {
                    if delete_parents_granted.insert(parent.to_path_buf()) {
                        let parent_bits = perms_to_bits(&perms.default, true, supported, &narrowed) | access::REMOVE_FILE;
                        let _ = add_path_rule(ruleset_fd, &parent.to_string_lossy(), parent_bits);
                    }
                }
            }

            // A symlink keeps its own rule unconditionally: its canonical target is not under the walked ancestor, so only its own rule certainly covers it.
            let is_link = file_type.is_symlink();
            if is_link || needs_rule(applied, inherited) {
                let _ = add_path_rule(ruleset_fd, &path.to_string_lossy(), bits);
            }
            let child_inherited = if is_link && is_dir {
                applied
            } else {
                inherited | applied
            };

            if is_dir && (depth < MAX_DEPTH || leads_to_skipped_folder_rule(&rel, perms)) {
                stack.push((path, depth + 1, child_inherited));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::FilePermissions;
    use std::collections::HashMap;

    fn perms(read: bool, write: bool, delete: bool) -> FilePermissions {
        FilePermissions {
            read,
            write,
            edit: write,
            delete,
        }
    }

    fn config(files: HashMap<String, FilePermissions>) -> PermissionsConfig {
        PermissionsConfig {
            version: 1,
            default: perms(true, false, false),
            files,
        }
    }

    #[test]
    fn skipped_dependency_folder_uses_its_explicit_rule_without_walking_contents() {
        let mut files = HashMap::new();
        files.insert("node_modules/".into(), perms(true, true, true));
        let policy = config(files);
        let bits = skipped_dir_bits(
            "node_modules",
            &policy,
            u64::MAX,
            &Narrowed::default(),
        );
        assert_ne!(bits & access::WRITE_FILE, 0);
        assert_ne!(bits & access::REMOVE_FILE, 0);
        assert_ne!(bits & access::MAKE_REG, 0);
        assert_ne!(bits & access::MAKE_FIFO, 0);
        assert_ne!(bits & access::MAKE_SOCK, 0);
        assert_ne!(bits & access::TRUNCATE, 0);
    }

    #[test]
    fn skipped_folder_without_an_exact_rule_keeps_read_execute() {
        let policy = config(HashMap::new());
        let bits = skipped_dir_bits("target", &policy, u64::MAX, &Narrowed::default());
        assert_eq!(bits, access::EXECUTE | access::READ_FILE | access::READ_DIR);
    }

    #[test]
    fn git_rule_grants_write_and_refer_only_when_loader_supplies_the_exact_key() {
        let mut files = HashMap::new();
        files.insert(".git/".into(), perms(true, true, false));
        let policy = config(files);
        let bits = skipped_dir_bits(".git", &policy, u64::MAX, &Narrowed::default());
        assert_ne!(bits & access::WRITE_FILE, 0);
        assert_ne!(bits & access::REFER, 0);
        assert_eq!(bits & access::REMOVE_FILE, 0);
    }

    #[test]
    fn nested_git_does_not_inherit_a_writable_parent() {
        let mut files = HashMap::new();
        files.insert("src/".into(), perms(true, true, false));
        let policy = config(files);
        let bits = skipped_dir_bits("src/.git", &policy, u64::MAX, &Narrowed::default());
        assert_eq!(bits, access::EXECUTE | access::READ_FILE | access::READ_DIR);
    }

    #[test]
    fn skipped_folder_rule_keeps_narrowed_read_and_delete_handling() {
        let mut files = HashMap::new();
        files.insert("target/".into(), perms(true, true, true));
        let policy = config(files);
        let narrowed = Narrowed { read: true, delete: true };
        let bits = skipped_dir_bits("target", &policy, u64::MAX, &narrowed);
        assert_ne!(bits & access::READ_DIR, 0);
        assert_eq!(bits & access::READ_FILE, 0);
        assert_eq!(bits & access::REMOVE_FILE, 0);
        assert_ne!(bits & access::WRITE_FILE, 0);
    }

    #[test]
    fn a_path_rule_is_redundant_when_an_ancestor_rule_already_grants_its_rights() {
        assert!(!needs_rule(access::READ_FILE | access::EXECUTE, access::READ_FILE | access::EXECUTE));
        assert!(!needs_rule(access::READ_FILE, access::READ_FILE | access::WRITE_FILE | access::EXECUTE));
        assert!(!needs_rule(0, access::READ_FILE));
        assert!(needs_rule(access::READ_FILE | access::WRITE_FILE, access::READ_FILE));
        assert!(needs_rule(access::EXECUTE, access::READ_FILE));
        assert!(needs_rule(access::READ_FILE, 0));
    }

    #[test]
    fn applied_bits_strip_directory_only_rights_from_files_only() {
        let dir_bits = access::READ_DIR | access::MAKE_DIR | access::READ_FILE;
        assert_eq!(applied_bits(dir_bits, true), dir_bits);
        let file_bits = access::READ_FILE | access::WRITE_FILE | access::MAKE_REG;
        assert_eq!(applied_bits(file_bits, false), access::READ_FILE | access::WRITE_FILE);
        assert!(!needs_rule(applied_bits(file_bits, false), applied_bits(dir_bits | access::WRITE_FILE | access::MAKE_REG | access::TRUNCATE, true)));
    }

    #[test]
    fn a_writable_folders_files_need_no_rule_of_their_own() {
        let narrowed = Narrowed::default();
        let folder = perms_to_bits(&perms(true, true, true), true, u64::MAX, &narrowed);
        let file = perms_to_bits(&perms(true, true, true), false, u64::MAX, &narrowed);
        assert!(!needs_rule(applied_bits(file, false), applied_bits(folder, true)));
        let readonly_file = perms_to_bits(&perms(true, false, false), false, u64::MAX, &narrowed);
        assert!(!needs_rule(applied_bits(readonly_file, false), applied_bits(folder, true)));
        let narrowed_read = Narrowed { read: true, delete: false };
        let narrowed_folder = perms_to_bits(&perms(true, true, true), true, u64::MAX, &narrowed_read);
        let narrowed_file = perms_to_bits(&perms(true, true, true), false, u64::MAX, &narrowed_read);
        assert!(needs_rule(applied_bits(narrowed_file, false), applied_bits(narrowed_folder, true)));
    }

    #[test]
    fn traversal_continues_past_the_general_depth_limit_only_toward_a_skipped_folder_rule() {
        let mut files = HashMap::new();
        files.insert("a/b/c/d/e/f/g/h/i/node_modules/".into(), perms(true, true, false));
        let policy = config(files);
        assert!(leads_to_skipped_folder_rule("a/b/c/d/e/f/g/h/i", &policy));
        assert!(leads_to_skipped_folder_rule("a/b/c", &policy));
        assert!(!leads_to_skipped_folder_rule("a/b/c/d/e/f/g/h/i/other", &policy));
    }
}
