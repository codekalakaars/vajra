use crate::permissions::{effective, FilePermissions, PermissionsConfig};
use crate::sandbox::MAX_DEPTH;
use std::path::Path;

use super::syscall::{access, add_path_rule};

/// Which rights have at least one per-path override stricter than the default.
///
/// Landlock rules are additive: a directory grant applies recursively and no
/// narrower descendant rule can revoke it. When a right is narrowed, directory
/// rules withhold it and rely on each path's own explicit rule instead.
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
            // WRITE_FILE on a directory is kept by add_path_rule (not DIR_ONLY) and
            // is required alongside MAKE_REG for open(O_WRONLY|O_CREAT) of children.
            // REFER lets tools rename or hard-link outputs between writable subfolders.
            // MAKE_FIFO and MAKE_SOCK are names like any other in a folder the shell may
            // already write: a pipe or a socket there adds no power it did not have, and
            // real tools put them in the project (language servers, watchers, test runners,
            // gpg-agent and ssh control sockets). Device nodes are the exception: MAKE_CHAR
            // and MAKE_BLOCK are never granted here, because those reach the hardware.
            bits |= access::WRITE_FILE
                | access::MAKE_DIR
                | access::MAKE_REG
                | access::MAKE_SYM
                | access::MAKE_FIFO
                | access::MAKE_SOCK
                | access::REFER;
            // A file made inside the folder gets only this folder's rule, never a rule
            // of its own: the walker only sees what exists when the shell starts. Without
            // TRUNCATE here, `> new.txt` works once and then `> new.txt` or `echo >>`
            // fails, because emptying a file is a separate Landlock right from writing
            // to it. edit follows write in a `.vajra.json` rule, so a folder the policy
            // makes writable may rewrite what it creates. In a `create` folder the view
            // still binds every existing name read-only, so an old file cannot be
            // truncated there; only names made during the session get this.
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
        // No rule of its own: read and run only. This is also all a `.git` gets unless the
        // loader supplied the exact `.git/` key for commit mode, which a policy file cannot.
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

    // Collect parent directories that need delete access for files with delete=true
    let mut parent_needs_delete: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    for (file_path, file_perm) in &perms.files {
        if file_perm.delete {
            // The file path is project-relative. Its parent directory needs REMOVE_FILE.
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

    // Grant REMOVE_FILE on parent directories that need delete access
    for parent_dir in &parent_needs_delete {
        if parent_dir.exists() {
            let parent_bits = perms_to_bits(&perms.default, true, supported, &narrowed) | access::REMOVE_FILE;
            let _ = add_path_rule(ruleset_fd, &parent_dir.to_string_lossy(), parent_bits);
        }
    }

    let mut stack: Vec<(std::path::PathBuf, u32)> = vec![(project_dir.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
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

            // 9.4: Resolve symlinks instead of skipping them
            let path = if file_type.is_symlink() {
                match std::fs::canonicalize(entry.path()) {
                    Ok(canonical) => canonical,
                    Err(_) => continue,
                }
            } else {
                entry.path()
            };

            let rel = path
                .strip_prefix(project_dir)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");

            let is_dir = if file_type.is_symlink() {
                path.is_dir()
            } else {
                file_type.is_dir()
            };

            // These folders stay unwalked because their contents can be very large and need one uniform rule.
            if is_dir && crate::permissions::should_skip_dir(&name) {
                // A rule on this exact folder is uniform for its contents, so Landlock can enforce it without walking dependencies.
                let bits = skipped_dir_bits(&rel, perms, supported, &narrowed);
                let _ = add_path_rule(ruleset_fd, &path.to_string_lossy(), bits);
                // Don't recurse into these directories - they're too deep and we only need top-level access
                continue;
            }

            let perm = effective(perms, &rel);
            let bits = perms_to_bits(&perm, is_dir, supported, &narrowed);

            // If this file has delete permission, ensure its directory also gets REMOVE_FILE
            if !is_dir && perm.delete {
                if let Some(parent) = path.parent() {
                    let parent_bits = perms_to_bits(&perms.default, true, supported, &narrowed) | access::REMOVE_FILE;
                    let _ = add_path_rule(ruleset_fd, &parent.to_string_lossy(), parent_bits);
                }
            }

            let _ = add_path_rule(ruleset_fd, &path.to_string_lossy(), bits);

            if is_dir && (depth < MAX_DEPTH || leads_to_skipped_folder_rule(&rel, perms)) {
                stack.push((path, depth + 1));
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
    fn traversal_continues_past_the_general_depth_limit_only_toward_a_skipped_folder_rule() {
        let mut files = HashMap::new();
        files.insert("a/b/c/d/e/f/g/h/i/node_modules/".into(), perms(true, true, false));
        let policy = config(files);
        assert!(leads_to_skipped_folder_rule("a/b/c/d/e/f/g/h/i", &policy));
        assert!(leads_to_skipped_folder_rule("a/b/c", &policy));
        assert!(!leads_to_skipped_folder_rule("a/b/c/d/e/f/g/h/i/other", &policy));
    }
}
