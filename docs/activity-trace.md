# Activity tracing with seccomp user notification

How `--trace` watches what a session does. Tracing **only observes**: it can
never allow something the sandbox blocks.

**On this page:** [What is traced, and cost](#which-syscalls-and-what-it-costs) ·
[Failures](#failure-behaviour) · [Denials](#can-anything-tell-vajra-that-a-file-attempt-was-denied) ·
[Mechanism](#getting-the-listener-fd-to-the-outer-process) · [Feasibility](#feasibility)

## Which syscalls, and what it costs

| Mode | Notified |
|------|----------|
| `--trace-exec` (interactive default) | `execve`, `execveat` |
| `--trace` | Those, plus writes, creates, deletes, renames, folders, links, truncate |
| `--trace-reads` | Also every open for reading |

Plain read opens are filtered in the kernel unless asked for, so they cost
nothing. `openat2` always notifies, because its flags cannot be checked there.

### Overheads

| What | Cost |
|------|------|
| Each traced command (`--trace-exec`) | about 0.2 ms; within noise for git, npm and builds |
| Each written file (`--trace`) | about 0.2 ms: 30,000 files went from under 2 s to about 8 s |
| Each read open (`--trace-reads`) | about 0.2 ms |

| Workload | No trace | `--trace-exec` |
|---|---|---|
| 500 × `/bin/true` (worst case) | 1027 ms | 1117 ms (+9%) |
| `git status` and `log`, 2000 files | 663 ms | 665 ms |
| Local `npm install` | 996 ms | 1016 ms |
| Writing 2000 files | 461 ms | 469 ms |

On a 150,000-file project (median of 3, about 3.5 s of which is startup):

| Workload | Off | `--trace-exec` | `--trace` | `--trace-reads` |
|---|---|---|---|---|
| Read 30,000 files | 3.62 s | 3.39 s | 3.32 s | 9.17 s |
| Create 20,000 files | 3.90 s | 3.87 s | 12.19 s | 12.31 s |

Hence the defaults: commands are recorded in interactive sessions (`--no-trace`
turns off), file writes need `--trace`, reads need `--trace-reads`, and headless
runs record nothing unless asked. Measure with
`packages/vajra/scripts/bench-trace.mjs`.

## Failure behaviour

| If | Then |
|----|------|
| Tracing cannot start | The session runs untraced, with one line and a note. The record claims no source it did not record |
| The supervisor dies mid-session | Pending calls fail; the session is ended rather than limping on |

Enforcement is installed before and separately from tracing, so neither affects
confinement.

**A caveat about accuracy:** a process can rewrite a syscall's arguments while it
is stopped, so the record may occasionally name a path or command that was not the
one finally used. This is acceptable only because nothing is enforced from it.

## Can anything tell Vajra that a file attempt was denied?

Network refusals are seen exactly. File refusals are not: the notification fires
**before** the kernel decides. What was considered:

| Option | Why not |
|---|---|
| Landlock audit logs | Needs kernel 6.13+ and audit privilege |
| Seccomp exit via ptrace | As costly as `strace` |
| Answer errors itself | Could wrongly deny, and break the agent |
| eBPF, fanotify | Not permitted to an ordinary user |
| inotify | Reports only successful opens |
| `LD_PRELOAD` | Misses static and Go programs |

**Chosen: evaluate the policy afterwards.** Each traced attempt is checked against
a snapshot of the session's own rules (the same inputs as `vajra why`), giving:

- `hidden`: the view removes it, so the call fails with `ENOENT`;
- `refused`: the policy gives no right for that operation;

with the deciding rule and a one-line fix. Everywhere it is shown, it says it is
Vajra's **evaluation**, not the kernel's answer. It can differ for symlinks the
check cannot follow, files made during the session, or descriptors passed between
processes. The number of distinct denied paths recorded is capped.

## Feasibility

**Verdict: it works** with the real view, Landlock and seccomp. Tested on kernel
`6.8.0-136-generic` (user notification needs 5.5+).

- The `seccomp(2)` system call returns the listener; `prctl` does not.
- Filters stack by priority (`ERRNO` beats `USER_NOTIF`), so the deny filter
  always wins, and filters cannot be removed.
- The outer process needs ptrace-level access to read the traced process, which it
  has as an ancestor (Yama scope 1).

## Getting the listener fd to the outer process

1. The outer process makes a socket pair and passes one end to bubblewrap as fd 3.
2. The guard first proves the socket can carry an fd, then installs the filter and
   sends the listener.
3. The guard closes its copies before starting the command, so the command never
   holds them (tested).
4. A supervisor thread receives events and hands them to JavaScript through a
   queue of 1024; overflow is noted once.

## Reading a notification safely

The supervisor reads arguments from `/proc/<pid>/mem` with limits (64 arguments of
512 bytes, paths of 4096), checks the notification is still valid before and
after, resolves relative paths, and answers "continue".

Two traps found while building it:

- `dirfd` values arrive as 32-bit, so `AT_FDCWD` must be widened through `i32`, or
  calls are silently dropped.
- At session end the listener can look readable with nothing queued, and a
  blocking receive never returns. The loop receives only on `POLLIN`, and stopping
  gives up after two seconds.

Each command event carries `pid` and `ppid`; processes that fork without running a
program do not appear.
