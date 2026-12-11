//! A seccomp filter that closes the ways around Landlock and the bubblewrap view.
//!
//! Landlock decides which paths a process may open, and the view decides which
//! paths exist. Neither stops a process from using a system call that works on
//! something else: tracing a process that is not confined, loading its own kernel
//! code, building a new mount or user namespace to rearrange what it sees, or
//! driving file operations through io_uring. This filter answers those with an
//! error. It runs after Landlock, and a child inherits it and cannot lift it.
//!
//! The filter denies a short list and allows the rest. It cannot look at a path,
//! because a path is a pointer in the process's memory, so it is never the thing
//! that decides which files are reachable.

use napi::Error;

pub(crate) const BPF_LD_W_ABS: u16 = 0x20;
pub(crate) const BPF_JEQ_K: u16 = 0x15;
// Only the x86_64 x32 check below uses this; on other architectures the arch
// check alone separates the native and compat tables (see build_filter).
#[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
pub(crate) const BPF_JGE_K: u16 = 0x35;
pub(crate) const BPF_JSET_K: u16 = 0x45;
pub(crate) const BPF_RET_K: u16 = 0x06;
// BPF_ALU (0x04) | BPF_AND (0x50) | BPF_K (0x00): keep the low bits of the accumulator.
pub(crate) const BPF_ALU_AND_K: u16 = 0x54;

pub(crate) const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;

/// Offsets into `struct seccomp_data`.
pub(crate) const OFFSET_NR: u32 = 0;
pub(crate) const OFFSET_ARCH: u32 = 4;
pub(crate) const OFFSET_ARG0: u32 = 16;
pub(crate) const OFFSET_ARG1: u32 = 24;
pub(crate) const OFFSET_ARG2: u32 = 32;
pub(crate) const OFFSET_ARG4: u32 = 48;

/// The ioctl that pushes a character into a terminal's input queue.
const TIOCSTI: u32 = 0x5412;

#[cfg(target_arch = "x86_64")]
pub(crate) const AUDIT_ARCH: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
pub(crate) const AUDIT_ARCH: u32 = 0xc000_00b7;

/// `renameat2` flag that leaves a character device (0, 0) at the old name.
const RENAME_WHITEOUT: u32 = 0x4;

/// Socket domains a confined command has no use for: netlink talks to the kernel's own
/// subsystems (routes, uevents, generic netlink) and packet sockets see raw frames. The
/// filter refuses them; ordinary TCP, UDP and Unix sockets are the network the proxy and
/// the view already govern.
const AF_NETLINK: u32 = 16;
const AF_PACKET: u32 = 17;
/// The `socket` type that bypasses transport rules. The type argument's low four bits hold
/// it, above them only flag bits (SOCK_NONBLOCK, SOCK_CLOEXEC) ride along.
const SOCK_RAW: u32 = 0x3;
const SOCK_TYPE_MASK: u32 = 0xf;

/// The calls that create a namespace, as `clone` flags.
const CLONE_NEW_MASK: u32 = 0x0002_0000 // NEWNS
    | 0x0200_0000 // NEWCGROUP
    | 0x0400_0000 // NEWUTS
    | 0x0800_0000 // NEWIPC
    | 0x1000_0000 // NEWUSER
    | 0x2000_0000 // NEWPID
    | 0x4000_0000; // NEWNET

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

/// Calls that exist only on x86_64: there is no port-privilege or LDT concept
/// in the generic (aarch64) table, so nothing needs denying there instead.
#[cfg(target_arch = "x86_64")]
const X86_ONLY_DENIED: &[libc::c_long] = &[libc::SYS_iopl, libc::SYS_ioperm, libc::SYS_modify_ldt];
#[cfg(not(target_arch = "x86_64"))]
const X86_ONLY_DENIED: &[libc::c_long] = &[];

/// System calls that are answered with EPERM.
fn denied() -> Vec<libc::c_long> {
    let mut calls: Vec<libc::c_long> = vec![
        // Reaching into other processes, or code the kernel would run for us. kcmp compares
        // another process's kernel objects, and a pidfd can hand back a descriptor from its
        // process (pidfd_getfd) or signal it by number (pidfd_send_signal): the same family
        // as ptrace, whose capability check they share, so they are refused with it.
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
        // A second way to do file operations that the path rules never see. Only creating a ring
        // is refused: the guard's own Node process already holds one and keeps using it, and a
        // child cannot inherit it because libuv opens it close-on-exec.
        libc::SYS_io_uring_setup,
        // Opening a file by a handle skips the path altogether.
        libc::SYS_open_by_handle_at,
        // Rearranging the filesystem or the namespaces the view was built in.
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
        // Keys, the machine's state, and its clock.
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

/// The filter program. Checks, in order: the architecture, the x32 bit, each denied call, the
/// terminal ioctl, the renameat2 whiteout flag, `socket`'s domain and type, `clone3`, then
/// `clone`'s flags.
pub fn build_filter() -> Vec<SockFilter> {
    // A call made through another architecture's table (the 32-bit entry on x86_64) would
    // dodge every number below, so such a process is stopped rather than filtered.
    let mut program: Vec<SockFilter> = vec![
        insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARCH),
        insn(BPF_JEQ_K, 1, 0, AUDIT_ARCH),
        insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
        insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR),
    ];
    #[cfg(target_arch = "x86_64")]
    {
        // The x32 ABI shares the architecture value and sets this bit in the number.
        // On aarch64 no such check is needed: a 32-bit ARM compat task reports
        // AUDIT_ARCH_ARM, not AUDIT_ARCH_AARCH64, so the arch check above stops it.
        program.push(insn(BPF_JGE_K, 0, 1, 0x4000_0000));
        program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS));
    }

    for call in denied() {
        program.push(insn(BPF_JEQ_K, 0, 1, call as u32));
        program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    }

    // TIOCSTI types into the terminal the shell is attached to. A shell in the view shares the
    // person's terminal, so without this a command could type into it as though they had.
    // This block reloads the accumulator, so it ends by loading the call number again.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_ioctl as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG1));
    program.push(insn(BPF_JEQ_K, 0, 1, TIOCSTI));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));

    // `renameat2` with RENAME_WHITEOUT leaves a character device node at the old name, made by a rename, so the
    // path rules that refuse `mknod` never see it. A node like that hides a lower layer's file on an overlay
    // filesystem, and no policy gives a command device nodes. Plain renames and the other flags pass. This block
    // reloads the accumulator, so it ends by loading the call number again.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_renameat2 as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG4));
    program.push(insn(BPF_JSET_K, 0, 1, RENAME_WHITEOUT));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));

    // `socket` for netlink or packet sockets, or with a raw type in any family, is refused: the
    // first two arguments are plain integers the filter can read, unlike a path. A raw socket
    // would speak IP without the transport rules the proxy enforces, and netlink needs no
    // capability at all, so the kernel would happily hand one to a confined command. The type's
    // flag bits ride above the low four, so they are masked off before the comparison. This
    // block reloads the accumulator, so it ends by loading the call number again.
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

    // `clone3` takes its flags from a struct in memory, which the filter cannot read.
    // ENOSYS makes libc fall back to `clone`, whose flags it can.
    program.push(insn(BPF_JEQ_K, 0, 1, libc::SYS_clone3 as u32));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::ENOSYS)));

    // `clone` for a new namespace is refused; a plain fork or thread passes. This block
    // reloads the accumulator, so nothing that compares the call number may follow it.
    // The flags are argument 0 on both supported architectures: arm64's
    // CLONE_BACKWARDS order swaps only the tls and child_tid arguments.
    program.push(insn(BPF_JEQ_K, 0, 3, libc::SYS_clone as u32));
    program.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARG0));
    program.push(insn(BPF_JSET_K, 0, 1, CLONE_NEW_MASK));
    program.push(insn(BPF_RET_K, 0, 0, errno(libc::EPERM)));

    program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
    program
}

#[napi]
/// Apply the filter to this process and everything it starts. It cannot be removed.
pub fn apply_seccomp() -> napi::Result<()> {
    let program = build_filter();
    let fprog = SockFprog { len: program.len() as u16, filter: program.as_ptr() };
    // Required to install a filter without privilege, and it also keeps a setuid program from gaining any.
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
        // AUDIT_ARCH_X86_64 is 0xc000003e and AUDIT_ARCH_AARCH64 is 0xc00000b7
        // (include/uapi/linux/audit.h: EM_* | __AUDIT_ARCH_64BIT | __AUDIT_ARCH_LE).
        // A wrong value would kill every native call or let a compat table through.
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
        // socket is checked separately from denied(): only for the netlink and packet
        // domains and the raw type (see socket_families_are_checked_in_the_program).
        assert!(checked(libc::SYS_socket), "socket is missing from the program");
        // These three are checked separately from denied(): ioctl only for
        // TIOCSTI, clone3 always, clone only for the namespace flags.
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
        // The calls the JavaScript tests in guard.test.mjs make by number.
        // x86_64 values are __NR_* in /usr/include/x86_64-linux-gnu/asm/unistd_64.h;
        // aarch64 values are __NR_* in /usr/include/asm-generic/unistd.h.
        // The same build of this test runs on the CI arm64 runner, where the
        // aarch64 literals are the check.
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
        // socket(domain, type, protocol): the domain is argument 0 and the type argument 1,
        // whose low four bits hold SOCK_RAW under the flag bits. The block must load both,
        // compare against AF_NETLINK (16), AF_PACKET (17) and SOCK_RAW (3), and mask the type
        // before comparing, or a SOCK_RAW|SOCK_NONBLOCK socket would slip past.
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
        // Compat ARM tasks report AUDIT_ARCH_ARM and are stopped by the arch
        // check, so the program needs no number-range check of its own.
        let program = build_filter();
        assert!(!program.iter().any(|step| step.code == BPF_JGE_K));
        assert!(X86_ONLY_DENIED.is_empty());
    }
}
