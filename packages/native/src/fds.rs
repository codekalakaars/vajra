//! Descriptors the confined command must not inherit.
//!
//! A program that starts Vajra can leave descriptors open that Vajra never meant to hand on: a socket to a
//! desktop service, a file opened in the developer's home, a pipe to something else. An open descriptor keeps
//! its access whatever Landlock or the view say afterwards, so a confined command that inherited one could use
//! it. The guard marks every descriptor above stderr close-on-exec before it starts the command; the guard's
//! own descriptors stay usable for the guard, and the command receives only stdin, stdout and stderr.

/// Mark every descriptor from 3 up close-on-exec. Returns how many could not be marked (0 is the goal).
#[napi]
pub fn mark_fds_cloexec() -> u32 {
    // close_range(3, ~0, CLOSE_RANGE_CLOEXEC): one call, Linux 5.11 and later.
    const CLOSE_RANGE_CLOEXEC: u32 = 4;
    let done = unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, CLOSE_RANGE_CLOEXEC) };
    if done == 0 {
        return 0;
    }
    // Older kernels: walk /proc/self/fd and set the flag one descriptor at a time.
    let mut failed = 0;
    let Ok(entries) = std::fs::read_dir("/proc/self/fd") else {
        // No way to enumerate: report that nothing could be checked rather than pretend it was done.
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
            // The descriptor of the directory listing itself is already gone by now; that is fine.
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
