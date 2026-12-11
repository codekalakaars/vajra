//! Seccomp user-notification tracing: observation only, never enforcement.
//!
//! The guard installs a second seccomp filter whose only action is
//! `SECCOMP_RET_USER_NOTIF` for exec and write-ish file syscalls. Every
//! notification is answered with `SECCOMP_USER_NOTIF_FLAG_CONTINUE`, so the
//! syscall runs exactly as it would without the filter, subject to the other
//! filters. Filter precedence is by action, not by installation order:
//! `ERRNO` (the deny filter in `seccomp.rs`) outranks `USER_NOTIF`, so a call
//! the deny filter blocks is blocked and is never notified, and this filter
//! can never allow anything. Filters are also irrevocable: a confined process
//! cannot detach this one.
//!
//! The notification means the target process is stopped inside the syscall
//! while the supervisor reads its arguments from `/proc/<pid>/mem`. Those
//! arguments are pointers the target can rewrite while it waits (the classic
//! user-notif TOCTOU), which is acceptable only because nothing here enforces
//! anything: the record may occasionally name a path the syscall did not
//! finally use, and that is a limitation of the log, never a hole in the
//! sandbox. The supervisor checks `SECCOMP_IOCTL_NOTIF_ID_VALID` before and
//! after reading, so a process that died or was replaced mid-read yields no
//! event rather than somebody else's event.
//!
//! The listener fd is created by the inner guard (inside bubblewrap, after
//! Landlock and the deny filter) and shipped to the outer Vajra process over
//! a socketpair whose inner end the outer process passes down to bubblewrap
//! as an inherited fd. The receiving loop runs on its own thread here and
//! delivers JSON events to JavaScript through a bounded threadsafe function.

// BPF_JGE_K and OFFSET_ARG1 serve code that exists on x86_64 only (the legacy `open` and the x32 check).
#[cfg_attr(not(target_arch = "x86_64"), allow(unused_imports))]
use crate::seccomp::{insn, SockFilter, AUDIT_ARCH, BPF_JEQ_K, BPF_JGE_K, BPF_JSET_K, BPF_LD_W_ABS, BPF_RET_K, OFFSET_ARCH, OFFSET_ARG1, OFFSET_ARG2, OFFSET_NR, SECCOMP_RET_ALLOW};
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::{Error, JsFunction};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::{c_int, c_ulong, c_void};
use std::io;
use std::mem::size_of;
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// The BPF ALU "and with constant" opcode: BPF_ALU (0x04) | BPF_AND (0x50) | BPF_K (0x00).
const BPF_ALU_AND_K: u16 = 0x54;
const SECCOMP_RET_USER_NOTIF: u32 = 0x7fc0_0000;
const SECCOMP_USER_NOTIF_FLAG_CONTINUE: u32 = 1;
// SECCOMP_FILTER_FLAG_NEW_LISTENER: the flag that makes the install return a listener fd.
const SECCOMP_FILTER_FLAG_NEW_LISTENER: c_ulong = 1 << 3;
// _IOWR('!', 0, struct seccomp_notif) / _IOWR('!', 1, struct seccomp_notif_resp) / _IOW('!', 2, __u64).
// The sizes are spelled into the request numbers because libc has no typed ioctl constants for these.
const SECCOMP_IOCTL_NOTIF_RECV: c_ulong = 0xc050_2100;
const SECCOMP_IOCTL_NOTIF_SEND: c_ulong = 0xc018_2101;
const SECCOMP_IOCTL_NOTIF_ID_VALID: c_ulong = 0x4008_2102;

const AT_FDCWD: i64 = -100;
const AT_REMOVEDIR: i64 = 0x200;
const AT_EMPTY_PATH: i64 = 0x1000;

// Bounds on the work done for one notification, so a hostile or merely busy
// process cannot make the supervisor read unbounded memory or queue unbounded
// events. The TypeScript side applies the same argv bounds again when it
// redacts; matching them here keeps the record identical either way.
const MAX_ARGV: usize = 64;
const MAX_ARG_BYTES: usize = 512;
const MAX_PATH_BYTES: usize = 4096;
const MAX_QUEUE: usize = 1024;
const SETUP_TIMEOUT: Duration = Duration::from_secs(60);

/// `struct seccomp_data`, the syscall as the kernel saw it.
#[repr(C)]
#[derive(Clone, Copy)]
struct SeccompData {
    nr: i32,
    arch: u32,
    instruction_pointer: u64,
    args: [u64; 6],
}

/// `struct seccomp_notif`, one pending notified syscall.
#[repr(C)]
struct SeccompNotif {
    id: u64,
    pid: u32,
    flags: u32,
    data: SeccompData,
}

/// `struct seccomp_notif_resp`, always answered with CONTINUE and no error.
#[repr(C)]
struct SeccompNotifResp {
    id: u64,
    val: i64,
    error: i32,
    flags: u32,
}

// These sizes are baked into the ioctl request numbers above; if a future
// kernel grew the structs, the numbers and these assertions would move together.
const _: () = assert!(size_of::<SeccompNotif>() == 80);
const _: () = assert!(size_of::<SeccompNotifResp>() == 24);
const _: () = assert!(size_of::<SeccompData>() == 64);

/// Syscalls notified unconditionally (subject to the openat2 read filter in
/// the supervisor, which cannot be expressed in BPF because openat2's flags
/// live behind a pointer). The x86-only names do not exist in the aarch64
/// generic table, where only the `*at` forms are available.
fn plain_notified(trace_reads: bool, exec_only: bool) -> Vec<libc::c_long> {
    // Exec-only recording (the cheap default): the supervisor is told about
    // execve/execveat and nothing else, so file operations cost no round trip.
    if exec_only {
        return vec![libc::SYS_execve, libc::SYS_execveat];
    }
    let mut calls: Vec<libc::c_long> = vec![
        libc::SYS_execve,
        libc::SYS_execveat,
        libc::SYS_openat2,
        libc::SYS_unlinkat,
        libc::SYS_renameat,
        libc::SYS_renameat2,
        libc::SYS_mkdirat,
        libc::SYS_symlinkat,
        libc::SYS_linkat,
        libc::SYS_truncate,
    ];
    #[cfg(target_arch = "x86_64")]
    {
        calls.extend_from_slice(&[libc::SYS_creat, libc::SYS_unlink, libc::SYS_rename, libc::SYS_mkdir, libc::SYS_rmdir, libc::SYS_symlink, libc::SYS_link]);
    }
    if trace_reads {
        calls.push(libc::SYS_openat);
        #[cfg(target_arch = "x86_64")]
        calls.push(libc::SYS_open);
    }
    calls
}

/// The plain `rmdir` call exists on x86_64 only; on the aarch64 generic table a directory is removed with
/// `unlinkat(AT_REMOVEDIR)`, which the `unlinkat` branch above reports.
fn is_rmdir_syscall(nr: libc::c_long) -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        nr == libc::SYS_rmdir
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        let _ = nr;
        false
    }
}

/// Jumps are patched once every label's position is known: a jump to a label
/// recorded later gets its offset filled in by `finish`.
struct FilterBuilder {
    program: Vec<SockFilter>,
    patches: Vec<(usize, bool, String)>,
    labels: HashMap<String, usize>,
}

impl FilterBuilder {
    fn new() -> Self {
        Self { program: Vec::new(), patches: Vec::new(), labels: HashMap::new() }
    }
    fn push(&mut self, step: SockFilter) {
        self.program.push(step);
    }
    fn mark(&mut self, name: &str) {
        let at = self.program.len();
        self.labels.insert(name.to_string(), at);
    }
    /// A jump whose true (or false) branch goes to `label`, recorded for patching.
    fn jump(&mut self, code: u16, jt_to_label: bool, label: &str, k: u32) {
        let at = self.program.len();
        self.patches.push((at, jt_to_label, label.to_string()));
        self.push(insn(code, 0, 0, k));
    }
    fn finish(mut self) -> Vec<SockFilter> {
        for (at, is_true, label) in &self.patches {
            let target = *self.labels.get(label).expect("label recorded");
            let offset = target - at - 1;
            assert!(offset <= u8::MAX as usize, "jump to {label} leaves the program");
            if *is_true {
                self.program[*at].jt = offset as u8;
            } else {
                self.program[*at].jf = offset as u8;
            }
        }
        self.program
    }
}

/// The notification filter program. A foreign architecture (a 32-bit compat
/// task) falls through to ALLOW here on purpose: the deny filter already
/// killed such a task by KILL_PROCESS, which outranks everything, and the
/// supervisor could not interpret its arguments anyway.
pub fn build_trace_filter(trace_reads: bool, exec_only: bool) -> Vec<SockFilter> {
    let mut b = FilterBuilder::new();
    b.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_ARCH));
    b.jump(BPF_JEQ_K, false, "allow", AUDIT_ARCH);
    b.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));
    #[cfg(target_arch = "x86_64")]
    {
        // The x32 ABI shares the architecture value, as in the deny filter.
        b.jump(BPF_JGE_K, true, "allow", 0x4000_0000);
    }

    if !trace_reads && !exec_only {
        // open/openat are notified only when the flags argument says the call
        // may write, create, truncate or append, so plain read opens (the
        // overwhelming majority) cost no round trip at all. The access mode
        // is the low two bits; O_RDONLY there still notifies when O_CREAT,
        // O_TRUNC or O_APPEND is set, because those change the filesystem.
        let write_flags = (libc::O_CREAT | libc::O_TRUNC | libc::O_APPEND) as u32;
        #[cfg_attr(not(target_arch = "x86_64"), allow(unused_mut))]
        let mut opens: Vec<(libc::c_long, u32, &str)> = vec![(libc::SYS_openat, OFFSET_ARG2, "openat")];
        #[cfg(target_arch = "x86_64")]
        opens.push((libc::SYS_open, OFFSET_ARG1, "open"));
        for (number, flags_offset, name) in opens {
            let cont = format!("cont_{name}");
            b.push(insn(BPF_JEQ_K, 0, 0, number as u32));
            let at = b.program.len() - 1;
            b.patches.push((at, false, cont.clone()));
            b.push(insn(BPF_LD_W_ABS, 0, 0, flags_offset));
            b.push(insn(BPF_ALU_AND_K, 0, 0, libc::O_ACCMODE as u32));
            // Access mode other than O_RDONLY: notify. Zero falls through to the extra-flags check.
            b.push(insn(BPF_JEQ_K, 1, 0, 0));
            b.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_USER_NOTIF));
            b.push(insn(BPF_LD_W_ABS, 0, 0, flags_offset));
            b.push(insn(BPF_JSET_K, 0, 0, write_flags));
            let at = b.program.len() - 1;
            b.patches.push((at, false, cont.clone()));
            b.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_USER_NOTIF));
            b.mark(&cont);
            b.push(insn(BPF_LD_W_ABS, 0, 0, OFFSET_NR));
        }
    }

    for call in plain_notified(trace_reads, exec_only) {
        b.push(insn(BPF_JEQ_K, 0, 1, call as u32));
        b.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_USER_NOTIF));
    }

    b.mark("allow");
    b.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
    b.finish()
}

// ---- socketpair helpers shared by the guard side and the supervisor ----

#[repr(align(8))]
struct ControlBuffer([u8; 64]);

fn send_msg_fd(sock: RawFd, data: &[u8], fd: Option<RawFd>) -> Result<(), String> {
    let mut iov = libc::iovec { iov_base: data.as_ptr() as *mut c_void, iov_len: data.len() };
    let mut control = ControlBuffer([0; 64]);
    let (control_ptr, control_len) = match fd {
        Some(fd) => {
            let hdr_ptr = control.0.as_mut_ptr() as *mut libc::cmsghdr;
            let hdr = unsafe { &mut *hdr_ptr };
            hdr.cmsg_level = libc::SOL_SOCKET;
            hdr.cmsg_type = libc::SCM_RIGHTS;
            hdr.cmsg_len = unsafe { libc::CMSG_LEN(size_of::<c_int>() as u32) } as usize;
            let payload = unsafe { libc::CMSG_DATA(hdr_ptr) as *mut c_int };
            unsafe { *payload = fd };
            (control.0.as_mut_ptr() as *mut c_void, unsafe { libc::CMSG_SPACE(size_of::<c_int>() as u32) } as usize)
        }
        None => (std::ptr::null_mut(), 0),
    };
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control_ptr;
    msg.msg_controllen = control_len;
    let ret = unsafe { libc::sendmsg(sock, &msg, 0) };
    if ret < 0 {
        return Err(format!("sendmsg: {}", io::Error::last_os_error()));
    }
    Ok(())
}

struct Received {
    data: Vec<u8>,
    fd: Option<RawFd>,
}

fn recv_msg_fd(sock: RawFd) -> Result<Received, String> {
    let mut buf = [0u8; 512];
    let mut iov = libc::iovec { iov_base: buf.as_mut_ptr() as *mut c_void, iov_len: buf.len() };
    let mut control = ControlBuffer([0; 64]);
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.0.as_mut_ptr() as *mut c_void;
    msg.msg_controllen = control.0.len();
    let ret = unsafe { libc::recvmsg(sock, &mut msg, 0) };
    if ret < 0 {
        return Err(format!("recvmsg: {}", io::Error::last_os_error()));
    }
    let data = buf[..ret as usize].to_vec();
    let mut fd = None;
    let first = unsafe { libc::CMSG_FIRSTHDR(&msg) };
    if !first.is_null() {
        let hdr = unsafe { &*first };
        if hdr.cmsg_level == libc::SOL_SOCKET && hdr.cmsg_type == libc::SCM_RIGHTS && hdr.cmsg_len >= unsafe { libc::CMSG_LEN(size_of::<c_int>() as u32) } as usize {
            let payload = unsafe { libc::CMSG_DATA(first) as *const c_int };
            fd = Some(unsafe { *payload });
        }
    }
    Ok(Received { data, fd })
}

fn wait_byte(sock: RawFd, expected: u8, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let mut pfd = libc::pollfd { fd: sock, events: libc::POLLIN, revents: 0 };
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("timed out waiting for the trace supervisor".into());
        }
        let ret = unsafe { libc::poll(&mut pfd, 1, remaining.as_millis() as c_int) };
        if ret < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(format!("poll: {}", io::Error::last_os_error()));
        }
        if ret == 0 {
            return Err("timed out waiting for the trace supervisor".into());
        }
        let got = recv_msg_fd(sock)?;
        if let Some(fd) = got.fd {
            // A byte that arrived with an fd we did not ask for here: take the
            // byte and drop the fd rather than leak it into the guard.
            unsafe { libc::close(fd) };
        }
        if got.data.first() == Some(&expected) {
            return Ok(());
        }
        return Err(format!("unexpected handshake byte {:?}", got.data.first()));
    }
}

/// The outer process makes the pair before spawning bubblewrap and passes the
/// inner end down as fd 3; both ends are close-on-exec so nothing confined
/// ever inherits them past the guard that needs them.
#[napi]
pub fn trace_socketpair() -> napi::Result<Vec<i32>> {
    let mut fds = [0 as RawFd; 2];
    let ret = unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0, fds.as_mut_ptr()) };
    if ret < 0 {
        return Err(Error::from_reason(format!("could not make the trace socketpair: {}", io::Error::last_os_error())));
    }
    Ok(vec![fds[0], fds[1]])
}

/// Close one fd in the calling process. The guard uses it to drop the trace
/// socket and its listener copy before the confined command starts.
#[napi]
pub fn close_fd(fd: i32) {
    unsafe { libc::close(fd) };
}

/// Guard side: prove the socket can carry an fd, install the notification
/// filter, ship the listener fd to the supervisor, and wait until the
/// supervisor is in its loop before returning. Any failure before the filter
/// is installed leaves nothing behind, so the caller can run untraced; the
/// caller is told either way, and a failure datagram goes to the supervisor
/// so it can record why there is no trace.
#[napi]
pub fn install_trace_filter(socket_fd: i32, trace_reads: bool, exec_only: bool) -> napi::Result<()> {
    let fail = |reason: String| -> Error {
        let _ = send_msg_fd(socket_fd, format!("X{reason}").as_bytes(), None);
        Error::from_reason(reason)
    };
    // Test-only: pretend the install was refused, through the same failure
    // datagram a real refusal sends, so the degraded path is exercised on a
    // capable kernel. It can only lose tracing, never weaken the sandbox.
    if std::env::var("VAJRA_TEST_TRACE_FAIL").ok().as_deref() == Some("1") {
        return Err(fail("simulated tracer failure (VAJRA_TEST_TRACE_FAIL)".into()));
    }
    // Preflight with a dummy fd: if SCM_RIGHTS over this socket cannot work,
    // learn it now, while installing nothing is still free.
    let dummy = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
    if dummy < 0 {
        return Err(fail(format!("could not open /dev/null for the trace preflight: {}", io::Error::last_os_error())));
    }
    let sent = send_msg_fd(socket_fd, b"P", Some(dummy));
    unsafe { libc::close(dummy) };
    if let Err(e) = sent {
        return Err(fail(format!("could not reach the trace supervisor: {e}")));
    }
    if let Err(e) = wait_byte(socket_fd, b'p', SETUP_TIMEOUT) {
        return Err(fail(format!("the trace supervisor did not answer: {e}")));
    }
    let program = build_trace_filter(trace_reads, exec_only);
    let fprog = crate::seccomp::SockFprog { len: program.len() as u16, filter: program.as_ptr() };
    // Landlock already set no_new_privs; setting it again is harmless and
    // keeps this function correct if it is ever called on its own.
    if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(fail(format!("could not set no_new_privs for tracing: {}", io::Error::last_os_error())));
    }
    // seccomp(SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, prog)
    // returns the listener fd; the prctl spelling returns 0 and no fd, which
    // would ship our stdin to the supervisor instead of a listener.
    let listener = unsafe { libc::syscall(libc::SYS_seccomp, 1, SECCOMP_FILTER_FLAG_NEW_LISTENER, &fprog as *const crate::seccomp::SockFprog) };
    if listener < 0 {
        return Err(fail(format!("could not install the trace filter (kernel too old for seccomp user notification?): {}", io::Error::last_os_error())));
    }
    let listener = listener as RawFd;
    if let Err(e) = send_msg_fd(socket_fd, b"F", Some(listener)) {
        // From here the filter is installed and closing the listener makes
        // notified syscalls fail with ENOSYS. The preflight just proved this
        // send works, so reaching here needs the socket to die under us; say
        // so plainly instead of pretending the session quietly ran untraced.
        unsafe { libc::close(listener) };
        return Err(fail(format!("could not hand the trace listener to the supervisor: {e}; traced syscalls will fail")));
    }
    if let Err(e) = wait_byte(socket_fd, b'f', SETUP_TIMEOUT) {
        unsafe { libc::close(listener) };
        return Err(fail(format!("the trace supervisor did not confirm: {e}")));
    }
    // The supervisor holds its own copy now; the guard's copy would be one
    // more fd to keep away from the confined command.
    unsafe { libc::close(listener) };
    Ok(())
}

// ---- supervisor side ----

#[napi(object)]
pub struct TraceOptions {
    pub trace_reads: Option<bool>,
    pub exec_only: Option<bool>,
}

struct Shared {
    stop: AtomicBool,
    wake_fd: RawFd,
    // A second handle to the delivery function, so stop() can abort it if the
    // supervisor thread is stuck in a RECV that never returns (see stop()).
    tsfn: Mutex<Option<Deliver>>,
}

#[napi]
pub struct TraceSupervisor {
    shared: Arc<Shared>,
    join: Mutex<Option<std::thread::JoinHandle<()>>>,
}

#[napi]
impl TraceSupervisor {
    /// Stop the loop. Pending notified syscalls get ENOSYS when the listener
    /// closes, so callers stop the supervisor only as the session ends.
    #[napi]
    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        let one: u64 = 1;
        unsafe { libc::write(self.shared.wake_fd, &one as *const u64 as *const c_void, size_of::<u64>()) };
        let Some(handle) = self.join.lock().ok().and_then(|mut guard| guard.take()) else { return };
        // Join with a bound: the supervisor can be blocked in a RECV ioctl
        // (a notification withdrawn as its target died leaves RECV with
        // nothing to give, and the listener cannot be woken from outside).
        // Waiting forever there would hang the session's teardown, so after
        // a grace period abort delivery and let go; the thread exits when
        // its RECV returns or the process does, whichever is first.
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let _ = handle.join();
            let _ = tx.send(());
        });
        if rx.recv_timeout(Duration::from_secs(2)).is_err() {
            if let Some(tsfn) = self.shared.tsfn.lock().ok().and_then(|mut guard| guard.take()) {
                let _ = tsfn.abort();
            }
        }
    }
}

type Deliver = ThreadsafeFunction<String, ErrorStrategy::Fatal>;

fn deliver(tsfn: &Deliver, value: Value, dropped: &mut usize) {
    let text = value.to_string();
    if tsfn.call(text, ThreadsafeFunctionCallMode::NonBlocking) != napi::Status::Ok {
        *dropped += 1;
    }
}

fn id_valid(listener: RawFd, id: u64) -> bool {
    unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &id as *const u64) == 0 }
}

fn respond(listener: RawFd, id: u64) {
    let resp = SeccompNotifResp { id, val: 0, error: 0, flags: SECCOMP_USER_NOTIF_FLAG_CONTINUE };
    unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &resp as *const SeccompNotifResp) };
}

fn pread_exact(fd: RawFd, addr: u64, buf: &mut [u8]) -> Option<usize> {
    let mut done = 0usize;
    while done < buf.len() {
        let ret = unsafe { libc::pread(fd, buf[done..].as_mut_ptr() as *mut c_void, buf.len() - done, (addr + done as u64) as i64) };
        if ret <= 0 {
            return if done == 0 { None } else { Some(done) };
        }
        done += ret as usize;
    }
    Some(done)
}

fn read_cstring(mem: RawFd, addr: u64, max: usize) -> Option<String> {
    if addr == 0 {
        return None;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 128];
    let mut at = addr;
    while out.len() < max {
        let n = pread_exact(mem, at, &mut chunk)?;
        let slice = &chunk[..n];
        match slice.iter().position(|b| *b == 0) {
            Some(end) => {
                out.extend_from_slice(&slice[..end]);
                break;
            }
            None => {
                out.extend_from_slice(slice);
                at += n as u64;
                if n < chunk.len() {
                    break;
                }
            }
        }
    }
    out.truncate(max);
    Some(String::from_utf8_lossy(&out).into_owned())
}

fn read_u64(mem: RawFd, addr: u64) -> Option<u64> {
    let mut buf = [0u8; 8];
    pread_exact(mem, addr, &mut buf)?;
    Some(u64::from_ne_bytes(buf))
}

fn truncate_arg(text: String) -> String {
    if text.len() <= MAX_ARG_BYTES {
        return text;
    }
    let mut cut = MAX_ARG_BYTES;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text[..cut].to_string()
}

fn read_argv(mem: RawFd, argv_ptr: u64, fallback: &str) -> Vec<String> {
    if argv_ptr == 0 {
        return vec![fallback.to_string()];
    }
    let mut argv = Vec::new();
    for i in 0..=MAX_ARGV {
        let Some(ptr) = read_u64(mem, argv_ptr + (i as u64) * 8) else { break };
        if ptr == 0 {
            break;
        }
        match read_cstring(mem, ptr, MAX_PATH_BYTES) {
            Some(text) => argv.push(truncate_arg(text)),
            None => break,
        }
        if argv.len() >= MAX_ARGV {
            break;
        }
    }
    if argv.is_empty() {
        vec![fallback.to_string()]
    } else {
        argv
    }
}

fn proc_link(pid: u32, what: &str) -> Option<String> {
    let path = format!("/proc/{pid}/{what}");
    let target = std::fs::read_link(&path).ok()?;
    let mut text = target.to_string_lossy().into_owned();
    if let Some(stripped) = text.strip_suffix(" (deleted)") {
        text = stripped.to_string();
    }
    Some(text)
}

fn ppid_of(pid: u32) -> Option<i64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // comm is parenthesised and may contain spaces or parens, so split after the last ')'.
    let after = stat.rsplit(')').next()?;
    let mut fields = after.split_whitespace();
    let _state = fields.next()?;
    fields.next().and_then(|field| field.parse::<i64>().ok())
}

/// A syscall argument that carries an fd arrives sign-extended only to 32
/// bits (AT_FDCWD shows up as 4294967196), so widen through i32, not i64.
fn as_fd(arg: u64) -> i64 {
    arg as u32 as i32 as i64
}

fn dirfd_base(pid: u32, dirfd: i64) -> Option<String> {
    if dirfd == AT_FDCWD {
        proc_link(pid, "cwd")
    } else {
        proc_link(pid, &format!("fd/{dirfd}"))
    }
}

/// Lexically resolve `raw` against `base`: no filesystem access, so a symlink
/// the target planted cannot redirect the recorded path somewhere else. The
/// result is the path as the confined view spells it, which is what the
/// policy being tuned is written in.
fn resolve_lexical(base: Option<&str>, raw: &str) -> Option<String> {
    let joined = if raw.starts_with('/') {
        raw.to_string()
    } else {
        format!("{}/{}", base?, raw)
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    Some(format!("/{}", parts.join("/")))
}

fn exists_in_view(pid: u32, absolute: &str) -> bool {
    std::fs::metadata(format!("/proc/{pid}/root{absolute}")).is_ok()
}

fn file_event(pid: u32, comm: &str, op: &str, path: String, path2: Option<String>, in_view: bool) -> Value {
    let mut event = json!({
        "kind": "file",
        "op": op,
        "path": path,
        "pid": pid,
        "comm": comm,
        "inView": in_view,
    });
    if let Some(second) = path2 {
        event["path2"] = Value::String(second);
    }
    event
}

/// Build the event for one notification, or None when there is nothing to
/// record (a read the caller did not ask for, or a target that vanished).
/// The caller still answers the notification with CONTINUE either way.
fn describe(listener: RawFd, notif: &SeccompNotif, trace_reads: bool, exec_only: bool) -> Option<Value> {
    let pid = notif.pid;
    if !id_valid(listener, notif.id) {
        return None;
    }
    let mem_path = std::ffi::CString::new(format!("/proc/{pid}/mem")).expect("a proc path has no NUL");
    let mem = unsafe { libc::open(mem_path.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
    if mem < 0 {
        return None;
    }
    let result = describe_inner(notif, mem, trace_reads, exec_only);
    unsafe { libc::close(mem) };
    // The target may have been replaced while we read; an event built from a
    // dead notification's memory is not evidence about anything.
    if result.is_some() && !id_valid(listener, notif.id) {
        return None;
    }
    result
}

fn describe_inner(notif: &SeccompNotif, mem: RawFd, trace_reads: bool, exec_only: bool) -> Option<Value> {
    let pid = notif.pid;
    let args = notif.data.args;
    let nr = notif.data.nr as i64;
    let cwd = proc_link(pid, "cwd");

    let resolve = |dirfd: i64, ptr: u64| -> Option<String> {
        let raw = read_cstring(mem, ptr, MAX_PATH_BYTES)?;
        resolve_lexical(dirfd_base(pid, dirfd).as_deref(), &raw)
    };
    let resolve_plain = |ptr: u64| -> Option<String> {
        let raw = read_cstring(mem, ptr, MAX_PATH_BYTES)?;
        resolve_lexical(cwd.as_deref(), &raw)
    };

    // exec group
    if nr == libc::SYS_execve || nr == libc::SYS_execveat {
        let (path, argv_ptr) = if nr == libc::SYS_execveat {
            let dirfd = as_fd(args[0]);
            let raw = read_cstring(mem, args[1], MAX_PATH_BYTES).unwrap_or_default();
            let path = if raw.is_empty() && (args[4] as i64) & AT_EMPTY_PATH != 0 {
                proc_link(pid, &format!("fd/{dirfd}")).unwrap_or_default()
            } else {
                resolve_lexical(dirfd_base(pid, dirfd).as_deref(), &raw).unwrap_or(raw)
            };
            (path, args[2])
        } else {
            let raw = read_cstring(mem, args[0], MAX_PATH_BYTES).unwrap_or_default();
            let path = resolve_lexical(cwd.as_deref(), &raw).unwrap_or(raw);
            (path, args[1])
        };
        let argv = read_argv(mem, argv_ptr, &path);
        let mut event = json!({ "kind": "exec", "pid": pid, "argv": argv });
        if let Some(parent) = ppid_of(pid) {
            event["ppid"] = json!(parent);
        }
        if let Some(dir) = &cwd {
            event["cwd"] = Value::String(dir.clone());
        }
        return Some(event);
    }

    // Exec-only: the filter only notifies exec calls, and anything else that
    // somehow arrives is not recorded either.
    if exec_only {
        return None;
    }

    // Only file events name the program by its comm, so it is read here and
    // not for every exec (the exec-heavy loop that dominates the cost).
    let comm_full = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
    let comm = comm_full.trim().to_string();

    // open group, with the flags deciding read vs write vs create.
    let open_like: Option<(i64, u64, u64, bool)> = if nr == libc::SYS_openat {
        Some((as_fd(args[0]), args[1], args[2], false))
    } else if nr == libc::SYS_openat2 {
        // how.flags sits behind a pointer; a read-only openat2 the caller did
        // not ask to see is dropped here (the BPF side cannot look).
        let flags = read_u64(mem, args[2])?;
        if !trace_reads && (flags as i64 & (libc::O_ACCMODE as i64)) == 0 && (flags as i64 & (libc::O_CREAT | libc::O_TRUNC | libc::O_APPEND) as i64) == 0 {
            return None;
        }
        Some((as_fd(args[0]), args[1], flags, false))
    } else {
        None
    };
    #[cfg(target_arch = "x86_64")]
    let open_like = if open_like.is_none() && nr == libc::SYS_open {
        Some((AT_FDCWD, args[0], args[1], false))
    } else {
        open_like
    };
    #[cfg(target_arch = "x86_64")]
    let open_like = if open_like.is_none() && nr == libc::SYS_creat {
        // creat is open(O_WRONLY|O_CREAT|O_TRUNC, mode) with the flags implicit.
        Some((AT_FDCWD, args[0], (libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC) as u64, true))
    } else {
        open_like
    };
    if let Some((dirfd, path_ptr, flags, implicit)) = open_like {
        let _ = implicit;
        let path = resolve(dirfd, path_ptr)?;
        let flags = flags as i64;
        let existed = exists_in_view(pid, &path);
        let writeish = flags & (libc::O_ACCMODE as i64) != 0 || flags & (libc::O_CREAT | libc::O_TRUNC | libc::O_APPEND) as i64 != 0;
        if !writeish && !trace_reads {
            return None;
        }
        let op = if !writeish {
            "read"
        } else if flags & (libc::O_CREAT as i64) != 0 && !existed {
            "create"
        } else {
            "write"
        };
        return Some(file_event(pid, &comm, op, path, None, existed));
    }

    // The rest are path operations with one or two path arguments.
    let mut rename_pair: Option<(String, String)> = None;
    let mut single: Option<(String, &str, Option<String>)> = None;
    if nr == libc::SYS_unlinkat {
        let op = if (args[2] as i64) & AT_REMOVEDIR != 0 { "rmdir" } else { "delete" };
        single = resolve(as_fd(args[0]), args[1]).map(|path| (path, op, None));
    } else if nr == libc::SYS_mkdirat {
        single = resolve(as_fd(args[0]), args[1]).map(|path| (path, "mkdir", None));
    } else if nr == libc::SYS_renameat || nr == libc::SYS_renameat2 {
        let old = resolve(as_fd(args[0]), args[1]);
        let new = resolve(as_fd(args[2]), args[3]);
        if let (Some(old), Some(new)) = (old, new) {
            rename_pair = Some((old, new));
        }
    } else if nr == libc::SYS_symlinkat {
        let target = read_cstring(mem, args[0], MAX_PATH_BYTES)?;
        let link_path = resolve(as_fd(args[1]), args[2]);
        if let Some(path) = link_path {
            single = Some((path, "symlink", Some(target)));
        }
    } else if nr == libc::SYS_linkat {
        let old = resolve(as_fd(args[0]), args[1]);
        let new = resolve(as_fd(args[2]), args[3]);
        if let (Some(old), Some(new)) = (old, new) {
            // There is a destination and a source but no "link" op in the
            // schema; the destination is the file this call creates.
            single = Some((new, "create", Some(old)));
        }
    } else if is_rmdir_syscall(nr) {
        single = resolve_plain(args[0]).map(|path| (path, "rmdir", None));
    } else if nr == libc::SYS_truncate {
        single = resolve_plain(args[0]).map(|path| (path, "truncate", None));
    }
    #[cfg(target_arch = "x86_64")]
    {
        if single.is_none() && rename_pair.is_none() {
            if nr == libc::SYS_unlink {
                single = resolve_plain(args[0]).map(|path| (path, "delete", None));
            } else if nr == libc::SYS_mkdir {
                single = resolve_plain(args[0]).map(|path| (path, "mkdir", None));
            } else if nr == libc::SYS_rename {
                let old = resolve_plain(args[0]);
                let new = resolve_plain(args[1]);
                if let (Some(old), Some(new)) = (old, new) {
                    rename_pair = Some((old, new));
                }
            } else if nr == libc::SYS_symlink {
                let target = read_cstring(mem, args[0], MAX_PATH_BYTES)?;
                let link_path = resolve_plain(args[1]);
                if let Some(path) = link_path {
                    single = Some((path, "symlink", Some(target)));
                }
            } else if nr == libc::SYS_link {
                let old = resolve_plain(args[0]);
                let new = resolve_plain(args[1]);
                if let (Some(old), Some(new)) = (old, new) {
                    single = Some((new, "create", Some(old)));
                }
            }
        }
    }

    if let Some((old, new)) = rename_pair {
        let existed = exists_in_view(pid, &old);
        return Some(file_event(pid, &comm, "rename", old, Some(new), existed));
    }
    if let Some((path, op, path2)) = single {
        let existed = exists_in_view(pid, &path);
        return Some(file_event(pid, &comm, op, path, path2, existed));
    }
    None
}

enum Setup {
    Listener(RawFd),
    Refused(String),
    Stopped,
}

/// Receive the preflight and then the listener fd. The guard answers each
/// step before moving on, so a session is never spawned against a supervisor
/// that has not confirmed it is listening.
fn receive_listener(sock: RawFd, shared: &Shared) -> Setup {
    let deadline = Instant::now() + SETUP_TIMEOUT;
    let mut got_preflight = false;
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return Setup::Stopped;
        }
        if Instant::now() >= deadline {
            return Setup::Refused("the inner guard did not hand over the trace listener".into());
        }
        let mut pfd = libc::pollfd { fd: sock, events: libc::POLLIN, revents: 0 };
        let ret = unsafe { libc::poll(&mut pfd, 1, 250) };
        if ret < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Setup::Refused(format!("waiting for the trace listener: {}", io::Error::last_os_error()));
        }
        if ret == 0 {
            continue;
        }
        let got = match recv_msg_fd(sock) {
            Ok(got) => got,
            Err(e) => return Setup::Refused(format!("waiting for the trace listener: {e}")),
        };
        match got.data.first().copied() {
            Some(b'P') => {
                if let Some(fd) = got.fd {
                    unsafe { libc::close(fd) };
                }
                got_preflight = true;
                if let Err(e) = send_msg_fd(sock, b"p", None) {
                    return Setup::Refused(format!("answering the trace preflight: {e}"));
                }
            }
            Some(b'F') => {
                return match got.fd {
                    Some(fd) if got_preflight => Setup::Listener(fd),
                    Some(fd) => {
                        unsafe { libc::close(fd) };
                        Setup::Refused("the trace listener arrived without a preflight".into())
                    }
                    None => Setup::Refused("the trace handover carried no listener fd".into()),
                };
            }
            Some(b'X') => {
                let reason = String::from_utf8_lossy(&got.data[1..]).into_owned();
                if let Some(fd) = got.fd {
                    unsafe { libc::close(fd) };
                }
                return Setup::Refused(reason);
            }
            other => {
                if let Some(fd) = got.fd {
                    unsafe { libc::close(fd) };
                }
                return Setup::Refused(format!("unexpected trace handshake byte {other:?}"));
            }
        }
    }
}

fn supervisor_thread(sock: RawFd, trace_reads: bool, exec_only: bool, tsfn: Deliver, shared: Arc<Shared>) {
    let mut dropped: usize = 0;
    let listener = match receive_listener(sock, &shared) {
        Setup::Listener(fd) => fd,
        Setup::Refused(reason) => {
            if !shared.stop.load(Ordering::SeqCst) {
                deliver(&tsfn, json!({ "kind": "note", "text": format!("tracing could not start: {reason}; continuing without tracing") }), &mut dropped);
            }
            unsafe { libc::close(sock) };
            return;
        }
        Setup::Stopped => {
            unsafe { libc::close(sock) };
            return;
        }
    };
    // Confirm before the guard spawns anything: from here its notified
    // syscalls are answered by the loop below, not left pending.
    if let Err(e) = send_msg_fd(sock, b"f", None) {
        deliver(&tsfn, json!({ "kind": "__fatal", "text": format!("the trace supervisor could not confirm itself: {e}") }), &mut dropped);
        unsafe { libc::close(sock) };
        unsafe { libc::close(listener) };
        return;
    }
    unsafe { libc::close(sock) };

    // The listener must never block the loop: a poll that reports the fd
    // readable (for instance a hangup as the last traced process dies) can
    // still leave RECV with nothing to give, and a blocking RECV there would
    // hang stop() forever. Non-blocking RECV answers EAGAIN and we poll again.
    let flags = unsafe { libc::fcntl(listener, libc::F_GETFL, 0) };
    if flags >= 0 {
        unsafe { libc::fcntl(listener, libc::F_SETFL, flags | libc::O_NONBLOCK) };
    }

    let mut fatal: Option<String> = None;
    let mut consecutive_errors = 0usize;
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let mut fds = [
            libc::pollfd { fd: listener, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: shared.wake_fd, events: libc::POLLIN, revents: 0 },
        ];
        let ret = unsafe { libc::poll(fds.as_mut_ptr(), 2, 250) };
        if ret < 0 {
            if io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            fatal = Some(format!("polling the trace listener: {}", io::Error::last_os_error()));
            break;
        }
        if fds[1].revents & libc::POLLIN != 0 || shared.stop.load(Ordering::SeqCst) {
            break;
        }
        if fds[0].revents & libc::POLLIN == 0 {
            // A hangup with nothing queued (the last traced process died): a
            // RECV here has nothing to give and can block, so just re-poll.
            // The short sleep keeps that state from busy-spinning.
            if fds[0].revents & (libc::POLLHUP | libc::POLLERR) != 0 {
                std::thread::sleep(Duration::from_millis(10));
            }
            continue;
        }
        let mut notif = SeccompNotif { id: 0, pid: 0, flags: 0, data: SeccompData { nr: 0, arch: 0, instruction_pointer: 0, args: [0; 6] } };
        let ret = unsafe { libc::ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &mut notif as *mut SeccompNotif) };
        if ret < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) || err.raw_os_error() == Some(libc::EAGAIN) {
                continue;
            }
            // A dead listener and a momentarily invalid one look alike; only
            // a run of failures with nothing answered in between is fatal,
            // because each failure otherwise just drops one process's event.
            consecutive_errors += 1;
            if consecutive_errors >= 32 {
                fatal = Some(format!("receiving trace notifications: {err}"));
                break;
            }
            continue;
        }
        consecutive_errors = 0;
        let event = describe(listener, &notif, trace_reads, exec_only);
        // CONTINUE first: the confined process is stopped in the syscall, and
        // every event here is already extracted into owned data.
        respond(listener, notif.id);
        if let Some(event) = event {
            deliver(&tsfn, event, &mut dropped);
        }
    }
    unsafe { libc::close(listener) };
    if let Some(text) = fatal {
        deliver(&tsfn, json!({ "kind": "__fatal", "text": text }), &mut dropped);
    }
    if dropped > 0 {
        deliver(&tsfn, json!({ "kind": "note", "text": format!("the trace supervisor dropped {dropped} events under load; the record is incomplete") }), &mut dropped);
    }
}

/// Start the supervisor on the outer end of the trace socketpair. It runs on
/// its own thread and calls `callback` with one JSON event per traced call.
#[napi]
pub fn start_trace_supervisor(socket_fd: i32, options: TraceOptions, callback: JsFunction) -> napi::Result<TraceSupervisor> {
    let trace_reads = options.trace_reads.unwrap_or(false);
    let exec_only = options.exec_only.unwrap_or(false);
    let tsfn: Deliver = callback.create_threadsafe_function::<String, napi::JsString, _, ErrorStrategy::Fatal>(MAX_QUEUE, |ctx| Ok(vec![ctx.env.create_string(&ctx.value)?]))?;
    let wake_fd = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
    if wake_fd < 0 {
        return Err(Error::from_reason(format!("could not make the trace wakeup fd: {}", io::Error::last_os_error())));
    }
    let shared = Arc::new(Shared { stop: AtomicBool::new(false), wake_fd, tsfn: Mutex::new(Some(tsfn.clone())) });
    let thread_shared = shared.clone();
    let cleanup_shared = shared.clone();
    let handle = std::thread::Builder::new()
        .name("vajra-trace".to_string())
        .spawn(move || {
            supervisor_thread(socket_fd, trace_reads, exec_only, tsfn, thread_shared);
            // Release the abort-path clone so an exited thread cannot keep the
            // event loop alive through a threadsafe function nobody calls any more.
            if let Ok(mut guard) = cleanup_shared.tsfn.lock() {
                let _ = guard.take();
            }
        })
        .map_err(|e| Error::from_reason(format!("could not start the trace supervisor thread: {e}")))?;
    Ok(TraceSupervisor { shared, join: Mutex::new(Some(handle)) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn struct_sizes_match_the_ioctl_numbers() {
        assert_eq!(size_of::<SeccompNotif>(), 80);
        assert_eq!(size_of::<SeccompNotifResp>(), 24);
        assert_eq!(size_of::<SeccompData>(), 64);
    }

    #[test]
    fn lexical_resolution_stays_at_the_root() {
        assert_eq!(resolve_lexical(Some("/a/b"), "c.txt").as_deref(), Some("/a/b/c.txt"));
        assert_eq!(resolve_lexical(Some("/a/b"), "../c.txt").as_deref(), Some("/a/c.txt"));
        assert_eq!(resolve_lexical(Some("/a/b"), "../../c.txt").as_deref(), Some("/c.txt"));
        assert_eq!(resolve_lexical(Some("/a/b"), "/abs/x.txt").as_deref(), Some("/abs/x.txt"));
        assert_eq!(resolve_lexical(Some("/a/b"), "./x//y.txt").as_deref(), Some("/a/b/x/y.txt"));
        assert_eq!(resolve_lexical(None, "rel.txt"), None);
    }

    #[test]
    fn every_jump_stays_inside_the_program() {
        for trace_reads in [false, true] {
            let program = build_trace_filter(trace_reads, false);
            let exec_only_program = build_trace_filter(trace_reads, true);
            assert!(exec_only_program.iter().any(|s| s.k == SECCOMP_RET_USER_NOTIF), "exec-only still notifies exec");
            assert!(program.len() <= 4096);
            let last = program.len() - 1;
            for (index, step) in program.iter().enumerate() {
                let is_jump = step.code == BPF_JEQ_K || step.code == BPF_JGE_K || step.code == BPF_JSET_K;
                if is_jump {
                    assert!(index + 1 + step.jt as usize <= last, "true branch at {index} leaves the program");
                    assert!(index + 1 + step.jf as usize <= last, "false branch at {index} leaves the program");
                }
            }
            assert_eq!(program.last().map(|s| s.k), Some(SECCOMP_RET_ALLOW));
            assert!(program.iter().any(|s| s.k == SECCOMP_RET_USER_NOTIF), "nothing notifies");
        }
    }

    #[test]
    fn plain_opens_notify_only_when_reads_are_traced() {
        let plainly = |reads: bool, number: libc::c_long| plain_notified(reads, false).contains(&number);
        // Exec-only notifies exec and nothing else, whatever reads asks for.
        let exec_only = plain_notified(true, true);
        assert_eq!(exec_only, vec![libc::SYS_execve, libc::SYS_execveat]);
        assert!(!plainly(false, libc::SYS_openat));
        assert!(plainly(true, libc::SYS_openat));
        assert!(plainly(false, libc::SYS_openat2));
        assert!(plainly(false, libc::SYS_execve));
        assert!(plainly(false, libc::SYS_execveat));
        assert!(plainly(false, libc::SYS_unlinkat));
        assert!(plainly(false, libc::SYS_renameat2));
        assert!(plainly(false, libc::SYS_truncate));
        #[cfg(target_arch = "x86_64")]
        {
            assert!(!plainly(false, libc::SYS_open));
            assert!(plainly(true, libc::SYS_open));
            assert!(plainly(false, libc::SYS_creat));
            assert!(plainly(false, libc::SYS_unlink));
        }
    }

    #[test]
    fn the_flags_check_is_only_there_when_reads_are_off() {
        // Without the in-BPF flags check a read-only open would notify, and
        // the common case would pay a round trip for every file opened.
        let with = build_trace_filter(false, false);
        assert!(with.iter().any(|s| s.code == BPF_ALU_AND_K), "access-mode mask missing");
        let without = build_trace_filter(true, false);
        assert!(!without.iter().any(|s| s.code == BPF_ALU_AND_K));
        // Exec-only has no open check at all: no open syscall notifies.
        let exec_only = build_trace_filter(false, true);
        assert!(!exec_only.iter().any(|s| s.code == BPF_ALU_AND_K), "exec-only needs no flags check");
    }

    #[test]
    fn truncated_args_keep_a_char_boundary() {
        let text = truncate_arg("é".repeat(400));
        assert!(text.len() <= MAX_ARG_BYTES);
        assert!(text.is_char_boundary(text.len()));
    }
}
