//! Landlock decides paths and the view decides what exists; neither stops syscalls that work on other objects (ptrace, namespace creation, io_uring file operations), so this filter refuses them.
//! It cannot look at a path (a pointer into the process's memory), so it never decides which files are reachable.

use napi::Error;

pub(crate) const BPF_LD_W_ABS: u16 = 0x20;
pub(crate) const BPF_JEQ_K: u16 = 0x15;
#[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
pub(crate) const BPF_JGE_K: u16 = 0x35;
pub(crate) const BPF_JSET_K: u16 = 0x45;
pub(crate) const BPF_RET_K: u16 = 0x06;
pub(crate) const BPF_ALU_AND_K: u16 = 0x54;

pub(crate) const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;

pub(crate) const OFFSET_NR: u32 = 0;
pub(crate) const OFFSET_ARCH: u32 = 4;
pub(crate) const OFFSET_ARG0: u32 = 16;
pub(crate) const OFFSET_ARG1: u32 = 24;
pub(crate) const OFFSET_ARG2: u32 = 32;
pub(crate) const OFFSET_ARG4: u32 = 48;

const TIOCSTI: u32 = 0x5412;

#[cfg(target_arch = "x86_64")]
pub(crate) const AUDIT_ARCH: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
pub(crate) const AUDIT_ARCH: u32 = 0xc000_00b7;

const RENAME_WHITEOUT: u32 = 0x4;

// Netlink and packet sockets are refused: raw frames and netlink would bypass the transport rules the proxy enforces; ordinary sockets are governed there and by the view.
const AF_NETLINK: u32 = 16;
const AF_PACKET: u32 = 17;
const SOCK_RAW: u32 = 0x3;
const SOCK_TYPE_MASK: u32 = 0xf;

const CLONE_NEW_MASK: u32 = 0x0002_0000
    | 0x0200_0000
    | 0x0400_0000
    | 0x0800_0000
    | 0x1000_0000
    | 0x2000_0000
    | 0x4000_0000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(C)]
pub struct SockFilter {
    pub(crate) code: u16,
    pub(crate) jt: u8,
    pub(crate) jf: u8,
    pub(crate) k: u32,
}

#[repr(C)]
pub(crate) struct SockFprog {
    pub(crate) len: u16,
    pub(crate) filter: *const SockFilter,
}

pub(crate) const fn insn(code: u16, jt: u8, jf: u8, k: u32) -> SockFilter {
    SockFilter { code, jt, jf, k }
}

fn errno(code: i32) -> u32 {
    SECCOMP_RET_ERRNO | (code as u32 & 0xffff)
}

#[cfg(target_arch = "x86_64")]
const X86_ONLY_DENIED: &[libc::c_long] = &[libc::SYS_iopl, libc::SYS_ioperm, libc::SYS_modify_ldt];
#[cfg(not(target_arch = "x86_64"))]
const X86_ONLY_DENIED: &[libc::c_long] = &[];

fn denied() -> Vec<libc::c_long> {
    let mut calls: Vec<libc::c_long> = vec![
        // kcmp/pidfd are ptrace's family: they reach other processes' kernel objects and descriptors, so they are refused with it.
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_kcmp,
        libc::SYS_pidfd_open,
        libc::SYS_pidfd_send_signal,
        libc::SYS_pidfd_getfd,
        libc::SYS_kexec_load,
        libc::SYS_init_module,
        libc::SYS_finit_module,
        libc::SYS_delete_module,
        libc::SYS_bpf,
        libc::SYS_perf_event_open,
        libc::SYS_userfaultfd,
        // Only creating an io_uring is refused: the guard's own Node process already holds one and keeps using it, and a child cannot inherit it because libuv opens it close-on-exec.
        libc::SYS_io_uring_setup,
        libc::SYS_open_by_handle_at,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_pivot_root,
        libc::SYS_chroot,
        libc::SYS_unshare,
        libc::SYS_setns,
        libc::SYS_open_tree,
        libc::SYS_move_mount,
        libc::SYS_fsopen,
        libc::SYS_fsconfig,
        libc::SYS_fsmount,
        libc::SYS_fspick,
        libc::SYS_mount_setattr,
        libc::SYS_keyctl,
        libc::SYS_add_key,
        libc::SYS_request_key,
        libc::SYS_reboot,
        libc::SYS_swapon,
        libc::SYS_swapoff,
        libc::SYS_acct,
        libc::SYS_settimeofday,
        libc::SYS_clock_settime,
        libc::SYS_clock_adjtime,
        libc::SYS_adjtimex,
        libc::SYS_sethostname,
        libc::SYS_setdomainname,
    ];
    calls.extend_from_slice(X86_ONLY_DENIED);
    calls
}

// Check order matters: blocks that reload the accumulator must end by reloading the call number.
pub fn build_filter() -> Vec<SockFilter> {
    // A call made through another architecture's table would dodge every number below, so such a process is stopped rather than filtered.
    let mut program: Vec<SockFilter> = vec![
        insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARCH),
        insn(BPF_JEQ_K, 1, 0, AUDIT_ARCH),
        insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
        insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR),
    ];
    #[cfg(target_arch = "x86_64")]
    {
        program.push(insn(BPF_JGE_K, 0, 1, 0x4000_0000));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS));
    }

    for call in denied() {
        program.push(insn(BPF_JEQ_K, 0, 1, call as u32));
        program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    }

    // TIOCSTI types into the terminal the shell is attached to; without this a command could type into the person's terminal as though they had.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_ioctl as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG1));
    program.push(insn(BPF_JEQ_K, 0, 1, TIOCSTI));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));

    // renameat2 with RENAME_WHITEOUT leaves a device node at the old name that the path rules (which refuse mknod) never see; no policy grants device nodes.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_renameat2 as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG4));
    program.push(insn(BPF_JSET_K, 0, 1, RENAME_WHITEOUT));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));

    // Raw sockets would speak IP without the transport rules the proxy enforces and netlink needs no capability at all; mask the type's flag bits (SOCK_NONBLOCK/SOCK_CLOEXEC) above the low four before comparing.
    program.push(insn(BPF_JEQ_K, 0, 8, libc::SYS_socket as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG0));
    program.push(insn(BPF_JEQ_K, 1, 0, AF_NETLINK));
    program.push(insn(BPF_JEQ_K, 0, 1, AF_PACKET));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG1));
    program.push(insn(BPF_ALU_AND_K, 0, 0, SOCK_TYPE_MASK));
    program.push(insn(BPF_JEQ_K, 0, 1, SOCK_RAW));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));

    // clone3's flags live in a struct in memory, which the filter cannot read; ENOSYS makes libc fall back to clone, whose flags it can check.
    program.push(insn(BPF_JEQ_K, 0, 1, libc::SYS_clone3 as u32));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::ENOSYS)));

    // This block must be last: it reloads the accumulator, so nothing that compares the call number may follow it.
    // The flags are argument 0 on both supported architectures: arm64's CLONE_BACKWARDS order swaps only tls and child_tid.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_clone as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG0));
    program.push(insn(BPF_JSET_K, 0, 1, CLONE_NEW_MASK));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));

    program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
    program
}

#[napi]
/// Apply the filter to this process and everything it starts; it cannot be removed.
pub fn apply_seccomp() -> napi::Result<()> {
    let program = build_filter();
    let fprog = SockFprog { len: program.len() as u16, filter: program.as_ptr() };
    // no_new_privs is required to install a filter without privilege, and it also keeps a setuid program from gaining any.
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(Error::from_reason(format!("Could not set no_new_privs: {}", std::io::Error::last_os_error())));
    }
    if unsafe { libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &fprog as *const SockFprog) } != 0 {
        return Err(Error::from_reason(format!("Could not install the seccomp filter: {}", std::io::Error::last_os_error())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_jump_stays_inside_the_program() {
        let program = build_filter();
        for (index, step) in program.iter().enumerate() {
            let is_jump = step.code == BPF_JEQ_K || step.code == BPF_JGE_K || step.code == BPF_JSET_K;
            if !is_jump { continue; }
            let last = program.len() - 1;
            assert!(index + 1 + step.jt as usize <= last, "true branch at {index} leaves the program");
            assert!(index + 1 + step.jf as usize <= last, "false branch at {index} leaves the program");
        }
    }

    #[test]
    fn the_program_ends_by_allowing_and_fits_the_kernel_limit() {
        let program = build_filter();
        assert_eq!(program.last().map(|step| step.k), Some(SECCOMP_RET_ALLOW));
        assert!(program.len() <= 4096);
    }

    #[test]
    fn the_architecture_check_matches_the_compiled_architecture() {
        #[cfg(target_arch = "x86_64")]
        assert_eq!(AUDIT_ARCH, 0xc000_003e);
        #[cfg(target_arch = "aarch64")]
        assert_eq!(AUDIT_ARCH, 0xc000_00b7);
        let program = build_filter();
        assert_eq!(program[0].code, BPF_LD_W_ABS);
        assert_eq!(program[0].k, OFFSET_ARCH);
        assert_eq!(program[1].code, BPF_JEQ_K);
        assert_eq!(program[1].k, AUDIT_ARCH);
        assert_eq!(program[2].k, SECCOMP_RET_KILL_PROCESS);
    }

    #[test]
    fn every_denied_call_is_checked_in_the_program() {
        let program = build_filter();
        let checked = |number: libc::c_long| {
            program.iter().any(|step| step.code == BPF_JEQ_K && step.k == number as u32)
        };
        for call in denied() {
            assert!(checked(call), "denied call {call} is missing from the program");
        }
        assert!(checked(libc::SYS_socket), "socket is missing from the program");
        for call in [libc::SYS_ioctl, libc::SYS_clone, libc::SYS_clone3, libc::SYS_renameat2] {
            assert!(checked(call), "special call {call} is missing from the program");
        }
        assert!(program.iter().any(|step| step.code == BPF_JEQ_K && step.k == TIOCSTI), "TIOCSTI check is missing");
        assert!(
            program.iter().any(|step| step.code == BPF_JSET_K && step.k == CLONE_NEW_MASK),
            "clone namespace-flag check is missing"
        );
        assert!(
            program.iter().any(|step| step.code == BPF_LD_W_ABS && step.k == OFFSET_ARG1),
            "the ioctl argument is never loaded"
        );
        assert!(
            program.iter().any(|step| step.code == BPF_LD_W_ABS && step.k == OFFSET_ARG0),
            "the clone flags argument is never loaded"
        );
        assert!(
            program.iter().any(|step| step.code == BPF_JSET_K && step.k == RENAME_WHITEOUT),
            "the renameat2 whiteout check is missing"
        );
        assert!(
            program.iter().any(|step| step.code == BPF_LD_W_ABS && step.k == OFFSET_ARG4),
            "the renameat2 flags argument is never loaded"
        );
    }

    #[test]
    fn denied_calls_are_distinct_and_do_not_include_the_special_ones() {
        let calls = denied();
        let mut sorted = calls.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), calls.len(), "a call is denied twice");
        for call in [libc::SYS_ioctl, libc::SYS_clone, libc::SYS_clone3, libc::SYS_renameat2, libc::SYS_socket] {
            assert!(!calls.contains(&call), "call {call} is partly allowed and must not be denied outright");
        }
    }

    #[test]
    fn syscall_numbers_match_the_kernel_headers_for_this_architecture() {
        #[cfg(target_arch = "x86_64")]
        {
            assert_eq!(libc::SYS_ptrace, 101);
            assert_eq!(libc::SYS_io_uring_setup, 425);
            assert_eq!(libc::SYS_unshare, 272);
            assert_eq!(libc::SYS_mount, 165);
            assert_eq!(libc::SYS_ioctl, 16);
            assert_eq!(libc::SYS_clone, 56);
            assert_eq!(libc::SYS_open_by_handle_at, 304);
            assert_eq!(libc::SYS_init_module, 175);
            assert_eq!(libc::SYS_finit_module, 313);
            assert_eq!(libc::SYS_renameat2, 316);
            assert_eq!(libc::SYS_kcmp, 312);
            assert_eq!(libc::SYS_pidfd_open, 434);
            assert_eq!(libc::SYS_pidfd_send_signal, 424);
            assert_eq!(libc::SYS_pidfd_getfd, 438);
            assert_eq!(libc::SYS_socket, 41);
        }
        #[cfg(target_arch = "aarch64")]
        {
            assert_eq!(libc::SYS_ptrace, 117);
            assert_eq!(libc::SYS_io_uring_setup, 425);
            assert_eq!(libc::SYS_unshare, 97);
            assert_eq!(libc::SYS_mount, 40);
            assert_eq!(libc::SYS_ioctl, 29);
            assert_eq!(libc::SYS_clone, 220);
            assert_eq!(libc::SYS_open_by_handle_at, 265);
            assert_eq!(libc::SYS_init_module, 105);
            assert_eq!(libc::SYS_finit_module, 273);
            assert_eq!(libc::SYS_renameat2, 276);
            assert_eq!(libc::SYS_kcmp, 272);
            assert_eq!(libc::SYS_pidfd_open, 434);
            assert_eq!(libc::SYS_pidfd_send_signal, 424);
            assert_eq!(libc::SYS_pidfd_getfd, 438);
            assert_eq!(libc::SYS_socket, 198);
        }
    }

    #[test]
    fn socket_families_are_checked_in_the_program() {
        let program = build_filter();
        let at = program
            .iter()
            .position(|step| step.code == BPF_JEQ_K && step.k == libc::SYS_socket as u32)
            .expect("socket is not checked in the program");
        let after = &program[at..];
        assert!(
            after.iter().any(|step| step.code == BPF_LD_W_ABS && step.k == OFFSET_ARG0),
            "the socket domain argument is never loaded"
        );
        assert!(
            after.iter().any(|step| step.code == BPF_LD_W_ABS && step.k == OFFSET_ARG1),
            "the socket type argument is never loaded"
        );
        assert!(
            after.iter().any(|step| step.code == BPF_JEQ_K && step.k == AF_NETLINK),
            "AF_NETLINK is not refused"
        );
        assert!(
            after.iter().any(|step| step.code == BPF_JEQ_K && step.k == AF_PACKET),
            "AF_PACKET is not refused"
        );
        assert!(
            after.iter().any(|step| step.code == BPF_ALU_AND_K && step.k == SOCK_TYPE_MASK),
            "the socket type is not masked before the SOCK_RAW comparison"
        );
        assert!(
            after.iter().any(|step| step.code == BPF_JEQ_K && step.k == SOCK_RAW),
            "SOCK_RAW is not refused"
        );
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn x86_only_calls_are_denied_and_x32_calls_are_killed() {
        for call in [libc::SYS_iopl, libc::SYS_ioperm, libc::SYS_modify_ldt] {
            assert!(denied().contains(&call), "x86-only call {call} is not denied");
        }
        let program = build_filter();
        assert!(
            program.iter().any(|step| step.code == BPF_JGE_K && step.k == 0x4000_0000),
            "the x32 check is missing: x32 calls share AUDIT_ARCH_X86_64"
        );
    }

    #[cfg(target_arch = "aarch64")]
    #[test]
    fn there_is_no_x32_check_on_arm64() {
        let program = build_filter();
        assert!(!program.iter().any(|step| step.code == BPF_JGE_K));
        assert!(X86_ONLY_DENIED.is_empty());
    }
}
