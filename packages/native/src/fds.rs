//! An inherited open descriptor keeps its access whatever Landlock or the view say afterwards, so a confined command must inherit nothing but stdin, stdout and stderr.
//! The guard marks every descriptor above stderr close-on-exec before starting the command.

/// Mark every descriptor from 3 up close-on-exec.
#[napi]
pub fn mark_fds_cloexec() -> u32 {
    // close_range(3, ~0, CLOSE_RANGE_CLOEXEC): one call, Linux 5.11 and later.
    const CLOSE_RANGE_CLOEXEC: u32 = 4;
    let done = unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, CLOSE_RANGE_CLOEXEC) };
    if done == 0 {
        return 0;
    }
    let mut failed = 0;
    let Ok(entries) = std::fs::read_dir("/proc/self/fd") else {
        return 1;
    };
    let fds: Vec<i32> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().and_then(|name| name.parse::<i32>().ok()))
        .filter(|fd| *fd >= 3)
        .collect();
    for fd in fds {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags < 0 {
            continue;
        }
        if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } != 0 {
            failed += 1;
        }
    }
    failed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_an_inherited_descriptor_close_on_exec() {
        let fd = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY) };
        assert!(fd >= 3);
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC, 0, "starts inheritable");
        assert_eq!(mark_fds_cloexec(), 0);
        assert_ne!(unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC, 0, "now close-on-exec");
        unsafe { libc::close(fd) };
    }
}
