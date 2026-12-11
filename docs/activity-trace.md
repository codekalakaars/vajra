# Activity tracing with seccomp user notification: feasibility

**Verdict: GO.** On this machine the mechanism works end to end inside the real
Vajra stack (bubblewrap view + Landlock + deny seccomp), with tracing as pure
observation. This note records the measurements behind that verdict; the
implementation notes (what is recorded, the TOCTOU caveat, failure behaviour)
are in the second half of this file, written once the code existed to check
them against.

## Kernel facts on the development machine

- `uname -r`: `6.8.0-136-generic`, x86_64. User notification needs 5.0+;
  `SECCOMP_USER_NOTIF_FLAG_CONTINUE` and the `SECCOMP_FILTER_FLAG_NEW_LISTENER`
  install flag need 5.5+. Both are present.
- `prctl(PR_SET_SECCOMP, …, SECCOMP_FILTER_FLAG_NEW_LISTENER)` returned `0`,
  no fd: through prctl the listener fd is not handed back. The `seccomp(2)`
  syscall (`SECCOMP_SET_MODE_FILTER`, `NEW_LISTENER`) returns it. The
  implementation uses `seccomp(2)`; the fd it returns shows up in
  `/proc/<pid>/fd` as `anon_inode:seccomp notify`.
- Filter stacking is by action priority, not installation order:
  `KILL_PROCESS > TRAP > ERRNO > USER_NOTIF > TRACE > LOG > ALLOW`. The
  existing deny filter answers `ERRNO`/`KILL_PROCESS`, so it keeps precedence
  over the new `USER_NOTIF` filter no matter which is installed first, and the
  observation filter can never allow a call the deny filter blocks. The new
  filter is installed after Landlock and after the deny filter, inside the
  guard, before the confined command starts. Seccomp filters are irrevocable,
  so the confined process cannot detach the observation filter either.
- Yama `ptrace_scope` is `1` here. The supervisor reads
  `/proc/<pid>/mem` and `/proc/<pid>/fd` of traced processes; that needs
  ptrace-mode access, which an ancestor of the target has at scope 1 (outer
  Vajra → bubblewrap → guard → agent). `pidfd_getfd` was considered for
  passing the listener fd and rejected: it needs the same ptrace access, the
  guard's copy is short-lived, and a socketpair the guard itself sends over
  needs neither a pidfd nor a pid namespace translation (the agent tree lives
  in bubblewrap's pid namespace, where outer pids do not name it).

## Getting the listener fd to the outer process

Measured, not assumed:

- bubblewrap 0.9.0 preserves an inherited fd at the same number (a socketpair
  end passed to `bwrap` appeared as fd 4 in the inner shell in a Python
  `pass_fds` test, and as fd 3 through Node's `spawn` stdio in the real code).
- Node cannot receive fds, so the outer process creates the socketpair (in the
  Rust addon), passes the inner end to bubblewrap as stdio fd 3, receives the
  listener with `SCM_RIGHTS` in the supervisor thread, and delivers events to
  JavaScript through a bounded `ThreadsafeFunction` (queue 1024; overflow is
  counted and reported once as a `note`).
- The guard proves the socket can carry an fd (a dummy `/dev/null` fd) before
  installing anything, so a broken channel is learned while installing nothing
  is still free. After a successful install the guard closes both its socket
  copy and its listener copy before spawning the command, and both fds are
  close-on-exec, so the confined command never inherits them (asserted in the
  tests via `/proc/self/fd`).

## Reading a notification safely

The supervisor reads the syscall arguments from the notification, reads path
strings and argv from `/proc/<pid>/mem` (bounded: 64 argv entries, 512 bytes
each, 4096-byte paths), checks `SECCOMP_IOCTL_NOTIF_ID_VALID` before and after
reading, resolves relative paths lexically against the dirfd's
`/proc/<pid>/fd/<n>` target or the cwd from `/proc/<pid>/cwd`, computes
`inView` by stat through `/proc/<pid>/root`, and answers
`SECCOMP_USER_NOTIF_FLAG_CONTINUE`.

**TOCTOU caveat, plainly:** while a process is stopped in a notified syscall
it can rewrite the pointed-to arguments (argv strings, paths, the openat2
`how` struct). The record can therefore occasionally name a path or argv the
syscall did not finally use. That is acceptable only because nothing is
enforced here — Landlock, the view and the deny filter decide what is allowed,
before and regardless of anything the supervisor read. Denied attempts *are*
recorded (the notification fires when the syscall is attempted, and the other
layers then refuse it), which is exactly what a developer tuning settings
needs to see.

One measurement pitfall worth recording: dirfd arguments arrive zero-extended
from 32 bits (`AT_FDCWD` reads as 4294967196), so they must be widened through
`i32`. With an `i64` cast, every `*at` syscall using `AT_FDCWD` resolved
against a nonexistent fd and was silently dropped — caught by the functional
test script, fixed in the implementation.

## Which syscalls, and what it costs

Per architecture via `libc::SYS_*` (x86_64-only names — `open`, `creat`,
`unlink`, `rename`, `mkdir`, `symlink`, `link` — are `cfg`'d out on aarch64,
where only the `*at` forms exist):

- exec: `execve`, `execveat` — always.
- write-ish: `openat`/`open` only when the flags argument shows
  `O_WRONLY`/`O_RDWR`/`O_CREAT`/`O_TRUNC`/`O_APPEND` (checked in BPF, so plain
  read opens cost no round trip), `openat2` always (its flags hide behind a
  pointer; the supervisor reads `how.flags` and drops reads unless asked),
  `unlink`/`unlinkat`, `rename`/`renameat`/`renameat2`,
  `mkdir`/`mkdirat`, `rmdir`, `symlink`/`symlinkat`, `link`/`linkat`,
  `truncate`.
- reads: every `open`/`openat`/`openat2`, only with `--trace-reads`.
- exec-only: just `execve`/`execveat`, nothing else — the mode behind
  `--trace-exec`. No file syscall notifies, so file work costs no round
  trip at all.

Ops: `create` when `O_CREAT` and the path did not exist in the view at
notification time, `write` otherwise; `delete`/`rmdir` (by `AT_REMOVEDIR`),
`rename`, `mkdir`, `symlink`, `truncate`, `read`.

Wall-clock inside Vajra on this machine (best of 3, throwaway HOME):

| Workload | Tracing off | `--trace` | `--trace --trace-reads` |
|---|---|---|---|
| Node spawning `/bin/true` 2000 times | 2930 ms | 5898 ms | — |
| 300 × `cp` + `rm` in a writable folder | 613 ms | 690 ms | — |
| 300 × readFileSync of one file | 303 ms | 314 ms | 296 ms |
| `git status --porcelain` in this repo | 375 ms | 369 ms | 366 ms |

So: roughly **+1.5 ms per exec** (the worst case; an exec-heavy synthetic
loop doubles, real agent work is dominated by long-running processes and
reads, which are not notified by default), about **+13% on a write-heavy
shell loop**, and **no measurable cost on read-mostly work** like `git
status` (2000 files; the 150,000-file measurement under "Can anything…"
below shows what happens at larger counts). A `pnpm -r build` inside the
sandbox was attempted and fails for an unrelated reason (the throwaway HOME
has no pnpm store or cargo home), so it is not used as a measurement.
Defaults follow the costs: exec + write-ish file operations with
`--trace` and by default interactively, reads off unless `--trace-reads`.

### Recording is on by default for interactive sessions

`packages/vajra/scripts/bench-trace.mjs` compares no tracing with exec-only
tracing over the same workloads (15 runs each plus a warm-up, modes
alternating so drift hits both alike; temporary project and HOME; kernel
`6.8.0-136-generic`). On a shared development machine the absolute times
move with the load, but the overheads were consistent across repetitions:

| Workload | `--no-trace` median / p90 | `--trace-exec` median / p90 | Median overhead |
|---|---|---|---|
| 500 × `/bin/true` in a shell loop | 1027 / 1274 ms | 1117 / 1432 ms | +8.7% (paired median +14.3%) |
| `git status` + `git log`, ~2000 files | 663 / 696 ms | 665 / 689 ms | +0.3% |
| `npm install` of a local tarball | 996 / 1117 ms | 1016 / 1212 ms | +2.0% |
| Build-like loop writing 2000 files | 461 / 578 ms | 469 / 598 ms | +1.8% |

So exec-only costs roughly **0.2 ms per exec** (the spawn loop's median
difference over 500 execs, startup included on both sides) and is within
noise on work where execs are not the whole job — which is the common case
for an agent session, dominated by the agent process itself, its model
calls and its long-running tools. The pure-spawn loop is the worst case by
construction and sits around the 10% line; everything else is well under
it. Recording commands began as this exec-only interactive default; it is
now the full trace (exec plus write-ish file operations, the same mode as
`--trace`) that an interactive session gets by default (`vajra`,
`vajra <agent>`, `vajra run`), with `--no-trace` to turn it off and
`--trace-exec` for commands only. Write-ish operations are the smaller,
denial-prone share of file work (reads stay behind `--trace-reads`, for
the cost measured below), and the policy evaluation of each traced
attempt (next section) makes a denied write visible without asking.
Headless runs stay off unless `--trace`, `--trace-exec` or `--trace-reads`
is given, so wrappers that run headless see no change. Each exec event already carries `pid` and (when read from
`/proc/<pid>/stat`) `ppid`, which is what attribution to the agent process
and its descendants is built from; no separate depth field is recorded,
because the supervisor does not know which pid is the agent and processes
that fork without exec never appear in the stream.

If the tracer cannot start in this default mode (an old kernel, a refused
filter install), the session runs untraced with one stderr line, exactly
as an explicit `--trace` always has, and the record's `sources` are
corrected to `exec: false, files: false`: a source is claimed only when it
really recorded. Recording is observation, so this degrades quietly and
never refuses a session.

Supervisor shutdown has one sharp edge, measured the hard way: at session end
the listener can poll readable on hangup with an empty queue, and a blocking
`SECCOMP_IOCTL_NOTIF_RECV` there never returns (setting `O_NONBLOCK` on the
listener did not prevent it). The loop therefore only receives on `POLLIN`,
and `stop()` joins with a two-second bound, then aborts delivery and lets go
rather than hang the session's teardown. Eight consecutive traced runs that
previously hung 8/8 now exit cleanly in ~200 ms each.

## Failure behaviour

- Tracing cannot start (old kernel, refused install, dead handshake): the
  session starts untraced, with one stderr line from the guard and one `note`
  event in the log. Enforcement is untouched — the deny filter is installed
  before and independently of the observation filter, and a failed
  observation install leaves no filter behind.
- The supervisor dies mid-session: closing the listener makes pending
  notified syscalls fail with `ENOSYS`. The supervisor reports a fatal note
  first, and the outer process ends the session (SIGTERM to the confined
  command) rather than letting it limp on with failing execs and opens.

## Can anything tell Vajra that a file attempt was denied?

Network denials are observed exactly (the proxy answers them). File denials
are not: the notification above fires at syscall *entry*, the supervisor
answers `CONTINUE`, and Landlock plus the view then decide. No part of that
reports the verdict back. This section records what was checked for a way to
learn it, on the development machine (kernel `6.8.0-136-generic`, x86_64,
Landlock ABI 4), and the design chosen from the evidence.

| Candidate | What the machine said | Verdict |
|---|---|---|
| Landlock audit logging (ABI 7) | `landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)` returns 4 here. The audit-logging flags on `landlock_restrict_self` need ABI 7 (kernel 6.13+; `/usr/include/linux/landlock.h` on this machine has no logging flags at all). Where they exist, records go to the system audit subsystem, not to Vajra's private record, and receiving them needs audit privilege Vajra does not assume. | Not available here, not portable to the kernels Vajra supports. |
| Seccomp exit notification | Seccomp filters run at entry. `SECCOMP_RET_TRACE` notifies a *ptrace* tracer before the call executes; seeing the exit value needs ptrace syscall-exit stops on every syscall of every process in the tree — the `strace` cost model, plus the pid-namespace problem above (outer pids do not name inner processes). | Rejected: cost and complexity for an observation feature. |
| Supervisor emulation (answer `errno` instead of `CONTINUE`) | The verdict would be the supervisor's own entry-time evaluation. The arguments are rewritable while the process is stopped (the TOCTOU caveat above), so it can false-deny a call the kernel would have allowed; and it duplicates the TypeScript policy model in Rust. Landlock would still check the real path, so confinement would not break — but a wrong denial breaks the agent, which is the failure being surfaced. | Rejected. |
| eBPF on the host | `/proc/sys/kernel/unprivileged_bpf_disabled` is `2` and the shell has no capabilities (`CapEff: 0`); a minimal `BPF_PROG_LOAD` returned `-1`/`EPERM`. Inside the shell `bpf` is also on the seccomp deny list. The outer process runs as the same unprivileged user, so it cannot load tracepoint programs either without privileges Vajra does not have. | Rejected. |
| fanotify / inotify on the host | `fanotify_init(FAN_CLASS_NOTIF)` returned `EPERM` here. inotify works unprivileged, but `IN_OPEN` fires only after a *successful* open — a denied open produces nothing to correlate. | Rejected. |
| `LD_PRELOAD` shim reporting `EACCES` | Only libc wrappers are seen: static binaries, Go programs and direct `syscall()` calls bypass it. At best a hint, at worst a false "no denials". | Rejected as a source of truth. |
| Evaluate the policy after the attempt | Deterministic, uses the same view plan and project rights as `vajra why`, needs no privilege and no extra kernel feature. It answers "would this path be denied, and by which rule", not "the kernel said EACCES". | **Chosen.** |

The chosen design: when the outer recorder writes a traced file event, it
evaluates that path and operation against a snapshot of the session's own
launch inputs (the view's hidden and protected lists, the project policy's
rights and `create` folders, and the grant roots the launch built) — the
same inputs `vajra why` judges from, computed once at launch, never
re-walked per path. A lexical check per event replaces the view-plan walk
`vajra why` does for one path, which would be far too slow per file event.
The verdict is stored on the event as `hidden` (the view removes the name,
so the attempt fails with `ENOENT`) or `refused` (the name exists in the
view but the policy gives no right for this operation, so Landlock or the
read-only mount refuses it), with the deciding rule and a one-line fix.
Every surface that shows it says it is Vajra's policy evaluation of the
attempt, because that is what it is; the kernel's verdict is still not
observed, and a path the evaluation calls allowed may still fail for a
reason the model does not cover (a symlink the lexical check cannot follow,
a file created mid-session under a rule for names that existed at launch,
`io_uring` — already refused by the deny filter — or descriptors passed
between processes).

Cost, measured on this machine with a 150,000-file project (throwaway
HOME, confined `python3` loops, median of 3; the ~3.5 s floor is Vajra's
startup plus the before/after snapshot of that tree, paid in every mode):

| Workload | Tracing off | `--trace-exec` | `--trace` | `--trace-reads` |
|---|---|---|---|---|
| Read 30,000 files | 3.62 s | 3.39 s | 3.32 s | 9.17 s |
| Create 20,000 files | 3.90 s | 3.87 s | 12.19 s | 12.31 s |

So a notified file operation costs roughly 0.2 ms per read open (about
half of it the supervisor round trip, half the TypeScript recording — a
run that dropped file events in TS before appending took ~4.5–7.7 s in two
further samples). Notifying *every* read open by default would add seconds
to minutes on open-heavy work (a full-tree scan reads 150,000 files), which
is why plain read opens stay behind `--trace-reads`: the interactive
default traces exec plus write-ish file operations, and a denied read is
listed in sessions that trace reads. Denied writes, creates, deletes and
hidden-path write attempts are therefore visible by default; denied reads
are visible with `--trace-reads`. The evaluation itself is lexical and
bounded (small lists, no filesystem access), and the number of distinct
denied paths whose verdict is recorded is capped per session, with a note
in the record when the cap is hit — past it, attempts are still recorded
as plain attempts.
