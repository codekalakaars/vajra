mod permits;
pub(crate) mod syscall;

#[allow(unused_imports)]
pub use permits::{Narrowed, perms_to_bits};
#[allow(unused_imports)]
pub use syscall::access;

use crate::sandbox::SandboxConfig;
use std::path::Path;

use self::permits::apply_per_file_rules;
use self::syscall::{access as acc, add_path_rule, create_ruleset, enforce, PR_SET_NO_NEW_PRIVS, SCOPE_ABSTRACT_UNIX_SOCKET};

pub fn detect_abi() -> Result<i32, String> {
    let ret = unsafe {
        libc::syscall(
            syscall::LANDLOCK_CREATE_RULESET,
            std::ptr::null::<syscall::LandlockRulesetAttr>(),
            0usize,
            1u32,
        )
    };

    if ret < 0 {
        Err("Landlock is not available on this kernel (needs 5.13+)".into())
    } else {
        Ok(ret as i32)
    }
}

pub fn supported_bits(abi: i32) -> u64 {
    let mut mask = u64::MAX;
    if abi < 2 {
        mask &= !acc::REFER;
    }
    if abi < 3 {
        mask &= !acc::TRUNCATE;
    }
    mask
}

/// The scopes this kernel can enforce: from ABI 6, no connecting to abstract unix sockets made outside
/// the domain. Older kernels accept only a zero `scoped` field, so it is left at zero there.
pub fn scope_bits(abi: i32) -> u64 {
    if abi >= 6 { SCOPE_ABSTRACT_UNIX_SOCKET } else { 0 }
}

/// The rights for a read-write directory: the private TMPDIR, an agent's state
/// directories and the per-project tool caches. A socket or a FIFO in a folder the
/// shell may already write is not new power, and tools create them there (language
/// servers and watchers in TMPDIR, gpg-agent and ssh control sockets). Device nodes
/// stay out: MakeChar and MakeBlock are deliberately absent, so mknod still fails.
///
/// MAKE_SYM is here because Codex makes symlinks to itself (`apply_patch` and others)
/// in its own tmp directory each time it starts, and refuses to carry on without
/// them. It is not a way out: Landlock checks the target of a link when it is opened,
/// so a link to a path that is not granted is still refused.
///
/// REFER is here for the same reason a writable project folder gets it (see
/// `perms_to_bits`): without it on both the source and destination folders, moving
/// or hard-linking a file between subfolders fails with EXDEV ("cross-device
/// link") even inside a folder the shell may write, which is how tools stage
/// downloads before renaming them into place (cabal in its CABAL_DIR cache, for
/// one). It grants no reach into a folder without the right: a read-only source
/// or destination still has no REFER (and no remove/write), so moves in or out
/// of it stay refused.
fn rw_bits(supported: u64) -> u64 {
    (acc::READ_FILE
        | acc::WRITE_FILE
        | acc::READ_DIR
        | acc::REMOVE_DIR
        | acc::REMOVE_FILE
        | acc::MAKE_DIR
        | acc::MAKE_REG
        | acc::MAKE_SOCK
        | acc::MAKE_FIFO
        | acc::MAKE_SYM
        | acc::REFER
        | acc::TRUNCATE)
        & supported
}

pub fn degraded_note(abi: i32) -> Option<String> {
    match abi {
        a if a < 2 => Some(
            "kernel supports Landlock ABI 1 only: file-move (REFER) and truncate \
             restrictions are not enforced"
                .into(),
        ),
        2 => Some(
            "kernel supports Landlock ABI 2 only: truncate restrictions are not enforced".into(),
        ),
        _ => None,
    }
}

pub fn apply(config: &SandboxConfig) -> Result<(Vec<String>, Option<String>), String> {
    let abi = detect_abi()?;
    let supported = supported_bits(abi);
    let mut notes = Vec::new();

    let project_dir = Path::new(&config.project_dir);
    if !project_dir.is_dir() {
        return Err(format!(
            "Project directory '{}' does not exist",
            config.project_dir
        ));
    }

    let rw_all = (acc::EXECUTE
        | acc::WRITE_FILE
        | acc::READ_FILE
        | acc::READ_DIR
        | acc::REMOVE_DIR
        | acc::REMOVE_FILE
        | acc::MAKE_CHAR
        | acc::MAKE_DIR
        | acc::MAKE_REG
        | acc::MAKE_SOCK
        | acc::MAKE_FIFO
        | acc::MAKE_BLOCK
        | acc::MAKE_SYM
        | acc::REFER
        | acc::TRUNCATE)
        & supported;

    let rx = acc::EXECUTE | acc::READ_FILE | acc::READ_DIR;
    let ro = acc::READ_FILE | acc::READ_DIR;
    let rw = rw_bits(supported);

    let ruleset_fd = create_ruleset(rw_all, scope_bits(abi))?;

    match &config.permissions {
        Some(perms) => apply_per_file_rules(ruleset_fd, project_dir, perms, supported, &mut notes)?,
        None => add_path_rule(ruleset_fd, &project_dir.to_string_lossy(), rw_all)?,
    }

    for (path, bits) in [
        ("/usr", rx),
        ("/bin", rx),
        ("/sbin", rx),
        ("/lib", rx),
        ("/lib64", rx),
        ("/etc", ro),
    ] {
        if Path::new(path).exists() && add_path_rule(ruleset_fd, path, bits).is_err() {
            notes.push(format!("could not add rule for {}", path));
        }
    }

    // 9.8: Narrow /proc to specific entries that toolchains need
    if Path::new("/proc").exists() {
        // Grant read access to /proc itself for basic process info
        let _ = add_path_rule(ruleset_fd, "/proc", ro);
        // Grant read access to /proc/self for the process's own info
        if Path::new("/proc/self").exists() {
            let _ = add_path_rule(ruleset_fd, "/proc/self", ro);
        }
        // Grant read access to /proc/cpuinfo for build tools
        if Path::new("/proc/cpuinfo").exists() {
            let _ = add_path_rule(ruleset_fd, "/proc/cpuinfo", ro);
        }
        // Grant read access to /proc/meminfo for build tools
        if Path::new("/proc/meminfo").exists() {
            let _ = add_path_rule(ruleset_fd, "/proc/meminfo", ro);
        }
    }

    // 9.8: Narrow /dev to individual device files with read/write only
    if Path::new("/dev").exists() {
        // Grant /dev/null for output redirection
        if Path::new("/dev/null").exists() {
            let _ = add_path_rule(ruleset_fd, "/dev/null", acc::READ_FILE | acc::WRITE_FILE);
        }
        // Grant /dev/urandom for randomness
        if Path::new("/dev/urandom").exists() {
            let _ = add_path_rule(ruleset_fd, "/dev/urandom", acc::READ_FILE);
        }
        // Grant /dev/random as fallback
        if Path::new("/dev/random").exists() {
            let _ = add_path_rule(ruleset_fd, "/dev/random", acc::READ_FILE);
        }
    }

    for dir in config.read_execute_paths.iter().flatten() {
        add_path_rule(ruleset_fd, dir, rx)?;
    }

    for dir in config.read_write_paths.iter().flatten() {
        add_path_rule(ruleset_fd, dir, rw)?;
    }

    unsafe {
        libc::prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
    }

    enforce(ruleset_fd)?;

    Ok((notes, degraded_note(abi)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::{FilePermissions, PermissionsConfig};

    fn perms(read: bool, write: bool, edit: bool, delete: bool) -> FilePermissions {
        FilePermissions { read, write, edit, delete }
    }

    fn unnarrowed() -> Narrowed {
        Narrowed::default()
    }

    #[test]
    fn abstract_socket_scope_needs_abi_6() {
        assert_eq!(scope_bits(3), 0);
        assert_eq!(scope_bits(5), 0);
        assert_eq!(scope_bits(6), SCOPE_ABSTRACT_UNIX_SOCKET);
        assert_eq!(scope_bits(8), SCOPE_ABSTRACT_UNIX_SOCKET);
    }

    #[test]
    fn abi1_drops_refer_and_truncate() {
        let mask = supported_bits(1);
        assert_eq!(mask & acc::REFER, 0);
        assert_eq!(mask & acc::TRUNCATE, 0);
        assert_ne!(mask & acc::READ_FILE, 0);
        assert_ne!(mask & acc::EXECUTE, 0);
    }

    #[test]
    fn abi2_drops_truncate_only() {
        let mask = supported_bits(2);
        assert_ne!(mask & acc::REFER, 0);
        assert_eq!(mask & acc::TRUNCATE, 0);
    }

    #[test]
    fn abi3_and_later_keep_everything() {
        assert_eq!(supported_bits(3), u64::MAX);
        assert_eq!(supported_bits(7), u64::MAX);
    }

    #[test]
    fn read_write_directories_allow_fifo_and_socket_but_not_device_nodes() {
        // TMPDIR, agent state directories and tool caches are rw: tools put unix
        // sockets and named pipes there. A device node is not the same thing and must
        // stay denied, or mknod would reach the hardware.
        let bits = rw_bits(u64::MAX);
        assert_ne!(bits & acc::MAKE_FIFO, 0);
        assert_ne!(bits & acc::MAKE_SOCK, 0);
        assert_eq!(bits & acc::MAKE_CHAR, 0);
        assert_eq!(bits & acc::MAKE_BLOCK, 0);
    }

    #[test]
    fn read_write_directories_allow_moving_files_between_subfolders() {
        // Tools stage a download beside its destination and rename it into a
        // subfolder (cabal in CABAL_DIR does this for package tarballs); without
        // REFER that rename fails with EXDEV. On an ABI 1 kernel the right
        // cannot be enforced anywhere, so it is masked out here too.
        assert_ne!(rw_bits(u64::MAX) & acc::REFER, 0);
        assert_eq!(rw_bits(supported_bits(1)) & acc::REFER, 0);
    }

    #[test]
    fn degraded_note_only_for_old_abis() {
        assert!(degraded_note(1).unwrap().contains("ABI 1"));
        assert!(degraded_note(2).unwrap().contains("truncate"));
        assert!(degraded_note(3).is_none());
    }

    #[test]
    fn read_only_file_gets_no_write_bits() {
        let bits = perms_to_bits(&perms(true, false, false, false), false, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::READ_FILE, 0);
        assert_eq!(bits & acc::WRITE_FILE, 0);
        assert_eq!(bits & acc::REMOVE_FILE, 0);
        assert_eq!(bits & acc::TRUNCATE, 0);
    }

    #[test]
    fn writable_file_gets_write_and_edit_bits() {
        let bits = perms_to_bits(&perms(true, true, true, false), false, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::WRITE_FILE, 0);
        assert_ne!(bits & acc::TRUNCATE, 0);
        assert_eq!(bits & acc::REMOVE_FILE, 0);
    }

    #[test]
    fn directory_write_grants_creation_and_child_write() {
        // WRITE_FILE on a directory rule is required for open(O_WRONLY|O_CREAT)
        // of children — MAKE_REG alone is not enough on this kernel/Landlock ABI.
        // TRUNCATE comes with edit so a file created in the folder can be emptied
        // and rewritten in the same session: it only ever has the folder's rule.
        let bits = perms_to_bits(&perms(true, true, true, false), true, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::MAKE_REG, 0);
        assert_ne!(bits & acc::MAKE_DIR, 0);
        assert_ne!(bits & acc::WRITE_FILE, 0);
        assert_ne!(bits & acc::TRUNCATE, 0);
        assert_ne!(bits & acc::REFER, 0);
    }

    #[test]
    fn directory_write_grants_named_pipe_and_socket() {
        // A FIFO or a unix socket is a new name, like a regular file. Tools need it in
        // a folder the policy already makes writable, including a `create` folder
        // (which becomes write at the kernel), and inside TMPDIR.
        let bits = perms_to_bits(&perms(true, true, true, false), true, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::MAKE_FIFO, 0);
        assert_ne!(bits & acc::MAKE_SOCK, 0);
    }

    #[test]
    fn directory_without_write_grants_no_named_pipe_or_socket() {
        // Read-only and edit-without-write must stay denied: FIFO and socket creation
        // is part of write, not a right of its own.
        for perm in [perms(true, false, false, false), perms(true, false, true, false)] {
            let bits = perms_to_bits(&perm, true, u64::MAX, &unnarrowed());
            assert_eq!(bits & acc::MAKE_FIFO, 0);
            assert_eq!(bits & acc::MAKE_SOCK, 0);
        }
    }

    #[test]
    fn directory_write_never_grants_device_nodes() {
        // MAKE_CHAR and MAKE_BLOCK are the two creation rights that reach hardware and
        // stay denied even where write is granted.
        let bits = perms_to_bits(&perms(true, true, true, true), true, u64::MAX, &unnarrowed());
        assert_eq!(bits & acc::MAKE_CHAR, 0);
        assert_eq!(bits & acc::MAKE_BLOCK, 0);
    }

    #[test]
    fn named_pipe_and_socket_are_masked_with_the_rest() {
        let bits = perms_to_bits(&perms(true, true, true, false), true, supported_bits(1), &unnarrowed());
        assert_ne!(bits & acc::MAKE_FIFO, 0);
        assert_ne!(bits & acc::MAKE_SOCK, 0);
    }

    #[test]
    fn directory_write_without_edit_grants_no_truncate() {
        // A folder whose rule says write but not edit must not let a new file be
        // emptied by the folder's rule alone; .vajra.json always sets both with write.
        let bits = perms_to_bits(&perms(true, true, false, false), true, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::WRITE_FILE, 0);
        assert_eq!(bits & acc::TRUNCATE, 0);
    }

    #[test]
    fn directory_edit_without_write_grants_no_truncate() {
        // Edit is derived from write in the policy, but the rule stays deny-by-default
        // if a caller ever passes it alone: TRUNCATE is only added under write.
        let bits = perms_to_bits(&perms(true, false, true, false), true, u64::MAX, &unnarrowed());
        assert_eq!(bits & acc::WRITE_FILE, 0);
        assert_eq!(bits & acc::TRUNCATE, 0);
        assert_eq!(bits & acc::REFER, 0);
    }

    #[test]
    fn directory_refer_is_masked_when_the_kernel_has_abi1() {
        let bits = perms_to_bits(&perms(true, true, true, true), true, supported_bits(1), &unnarrowed());
        assert_eq!(bits & acc::REFER, 0);
    }

    #[test]
    fn directory_truncate_is_masked_when_the_kernel_cannot_enforce_it() {
        // ABI 2 has no TRUNCATE. The folder grant must be silently reduced to what the
        // kernel checks rather than refuse a writable folder on an older kernel.
        let bits = perms_to_bits(&perms(true, true, true, false), true, supported_bits(2), &unnarrowed());
        assert_ne!(bits & acc::WRITE_FILE, 0);
        assert_eq!(bits & acc::TRUNCATE, 0);
    }

    #[test]
    fn unsupported_bits_are_masked_out() {
        let bits = perms_to_bits(&perms(true, true, true, true), false, supported_bits(1), &unnarrowed());
        assert_eq!(bits & acc::TRUNCATE, 0);
    }

    #[test]
    fn traversal_is_always_granted() {
        let bits = perms_to_bits(&perms(false, false, false, false), true, u64::MAX, &unnarrowed());
        assert_ne!(bits & acc::EXECUTE, 0);
    }

    #[test]
    fn unread_directory_grants_no_dir_or_file_read() {
        let bits = perms_to_bits(&perms(false, false, false, false), true, u64::MAX, &unnarrowed());
        assert_eq!(bits & acc::READ_DIR, 0);
        assert_eq!(bits & acc::READ_FILE, 0);
    }

    #[test]
    fn narrowed_read_withholds_read_file_from_directories_but_not_listing() {
        let narrowed = Narrowed { read: true, delete: false };
        let dir_bits = perms_to_bits(&perms(true, false, false, false), true, u64::MAX, &narrowed);
        assert_eq!(dir_bits & acc::READ_FILE, 0);
        assert_ne!(dir_bits & acc::READ_DIR, 0);
    }

    #[test]
    fn narrowed_read_does_not_affect_individual_files() {
        let narrowed = Narrowed { read: true, delete: false };
        let file_bits = perms_to_bits(&perms(true, false, false, false), false, u64::MAX, &narrowed);
        assert_ne!(file_bits & acc::READ_FILE, 0);
    }

    #[test]
    fn narrowed_delete_withholds_remove_bits_from_directories() {
        let narrowed = Narrowed { read: false, delete: true };
        let dir_bits = perms_to_bits(&perms(true, false, false, true), true, u64::MAX, &narrowed);
        assert_eq!(dir_bits & acc::REMOVE_DIR, 0);
        assert_eq!(dir_bits & acc::REMOVE_FILE, 0);
    }

    #[test]
    fn detect_finds_read_and_delete_narrowing_independently() {
        let mut files = std::collections::HashMap::new();
        files.insert("secret.txt".to_string(), perms(false, false, false, true));

        let config = PermissionsConfig {
            version: 1,
            default: perms(true, false, false, true),
            files,
        };

        let narrowed = Narrowed::detect(&config);
        assert!(narrowed.read);
        assert!(!narrowed.delete);
        assert!(narrowed.any());
    }

    #[test]
    fn detect_finds_nothing_when_overrides_only_grant_more() {
        let mut files = std::collections::HashMap::new();
        files.insert("writable.txt".to_string(), perms(true, true, true, false));

        let config = PermissionsConfig {
            version: 1,
            default: perms(true, false, false, false),
            files,
        };

        assert!(!Narrowed::detect(&config).any());
    }
}
