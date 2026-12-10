# Threat model

Vajra confines a coding agent that runs arbitrary code as the developer's user inside a shell. This page states what the layers are meant to stop, which test demonstrates each case, and what is deliberately outside the model.

## Assets

- Credentials and personal files in the home directory: `~/.ssh`, `~/.aws`, cloud and package-manager tokens, browser data, shell history.
- Other projects and their Git metadata.
- The host: its processes, devices, loopback services and Unix sockets.
- Data that can leave over the network.
- The policy file `.vajra.json`, the control page token, and the integrity of the project and its Git history.

## Attacker

An AI coding agent, or code the agent runs, that is prompt-injected, buggy or malicious and can execute arbitrary commands as the developer's user inside the shell. The attacker starts inside the sandbox; it does not already control the developer's account, the Vajra host process, or the kernel.

## What each layer stops

| Attack | Layer that stops it | Test |
|--------|---------------------|------|
| Read `~/.ssh`, `~/.aws`, `~/.bash_history` or another host home path | bubblewrap view and Landlock | `packages/vajra/test/view-invisible.test.mjs` (host sockets and denied names are absent), `packages/vajra/test/guard.test.mjs` (the home directory is closed) |
| Run Vajra from the home directory (or with it, a parent of it, `/`, or a system directory, as the project) and read `~/.ssh` and every other project | startup refusal: exit 125 in every mode, including plain `vajra`; `--allow-home-project` past the home refusal only, with a warning | `packages/vajra/test/headless.test.mjs` (home, parent of home, `/`, `/usr`, `/etc` and `/tmp` refused headless and interactively; a symlink to home refused; a project inside home works; `--allow-home-project` warns) |
| Read or write another project | bubblewrap view and Landlock | `packages/vajra/test/view-invisible.test.mjs` (a sibling project is `ENOENT`), `packages/vajra/test/guard.test.mjs` (a file outside the project cannot be read or written) |
| Read another supported agent's login or history | per-agent profile and view | `packages/vajra/test/run-command.test.mjs` (only the chosen agent's state is in the view; the others are `ENOENT`) |
| Write, rename or delete a project path without the right | Landlock, with the view | `packages/vajra/test/write-matrix.test.mjs`, `packages/vajra/test/guard-project-policy.test.mjs`, `packages/vajra/test/refer.test.mjs` |
| Write, move or delete the policy file | bubblewrap view and Landlock | `packages/vajra/test/guard-project-policy.test.mjs` (the policy file cannot be written), `packages/vajra/test/refer.test.mjs` (it cannot be moved, linked or replaced) |
| List or open a path hidden with `read: false` | bubblewrap view rebuilds the folder | `packages/vajra/test/view-plan.test.mjs`, `packages/vajra/test/view-launch.test.mjs`, `packages/vajra/test/view-invisible.test.mjs` |
| Trace or read another process with `ptrace` | seccomp | `packages/vajra/test/guard.test.mjs` (ptrace is refused, with a control run without the filter) |
| Mount, unshare, `setns`, or create a namespace through `clone` | seccomp | `packages/vajra/test/guard.test.mjs` |
| Reach files through `io_uring` | seccomp | `packages/vajra/test/guard.test.mjs` |
| Type into the developer's terminal with `TIOCSTI` | seccomp | `packages/vajra/test/guard.test.mjs` |
| Open a file by handle (`open_by_handle_at`) | seccomp filter installs the denial | not tested |
| Run on a kernel that enforces Landlock only partly (for example `truncate` of a read-only file on ABI 2 or lower) | startup check: refused unless `VAJRA_ALLOW_DEGRADED=1`, and then announced | `packages/vajra/test/enforcement.test.mjs` (simulated ABI; the real kernel behaviour below ABI 3 is documented by Landlock, not tested here) |
| Load kernel code or a BPF program | seccomp filter installs the denial | not tested |
| Reach the host loopback or LAN from a restricted shell | private network namespace | `packages/vajra/test/network-isolation.test.mjs` |
| Reach a host that is not in the allowlist | host egress proxy | `packages/vajra/test/network-isolation.test.mjs`, `packages/vajra/test/network-proxy.test.mjs` |
| Make an allowed name resolve to loopback, a private range or another special-use address | proxy address table and pinned answer | `packages/vajra/test/network-proxy.test.mjs` |
| Smuggle a second request or a body into a CONNECT request | proxy parser | `packages/vajra/test/network-proxy.test.mjs` |
| Change the rules from the shell through the control page | loopback bind, token, Host and Origin checks | `packages/vajra/test/panel-server.test.mjs`, `packages/vajra/test/panel-network.test.mjs` |
| Plant a Git hook, config, `core.hooksPath`, include or submodule redirect for the developer to run later | read-only Git binds and the startup config scan | `packages/vajra/test/workflow.test.mjs` |
| Read credentials stored in a git config file (token or password in a remote URL, an `http.extraHeader`, a secret-named key, an inline credential helper) | the outer process binds a scrubbed copy read-only at the real path: URL userinfo removed, secret-named keys and auth headers deleted; an unparseable file refuses startup unless `--allow-unscrubbed-git-config` is given | `packages/vajra/test/git-config-scrub.test.mjs` (the scrubber), `packages/vajra/test/git-config-scrubbed-view.test.mjs` (project, linked worktree, global, included, nested and submodule configs through the full stack; real files byte-identical afterwards) |
| Leave a new `.git/commondir` or an `exec` line in a rebase todo | audit after the shell, not prevention | `packages/vajra/test/workflow.test.mjs` (reported again at the next start) |
| Write to a linked worktree's main-repository git directory, read its working tree, or read another worktree's admin directory | the pointer is validated in the outer process (this worktree's own admin directory, under `<common>/worktrees/`, back-pointer matching); only named pieces of the common dir and this worktree's admin dir are bound read-only, with the common dir and `worktrees/` as empty skeletons; Landlock grants the same list | `packages/vajra/test/linked-worktree.test.mjs` (writes fail and the main `.git` is byte-identical; main working-tree files and `worktrees/<other>` are absent; view mounts equal Landlock grants) |
| Point `.git` at an arbitrary directory, at `/`, at a home credential directory, or at another worktree's admin directory to get it exposed | startup refusal (exit 125) before anything is bound: single-line pointer, real paths with no symlink component, `HEAD`/`commondir`/`gitdir` proof, back-pointer equality, common dir outside the project and outside `~/.ssh`-style hidden dirs | `packages/vajra/test/linked-worktree.test.mjs` (each shape refused; the CLI refuses with 125) |
| Reach a host pathname socket such as `/run/docker.sock`, the D-Bus socket or a user runtime socket | bubblewrap view does not mount `/run`; restricted mode also has its own network namespace | `packages/vajra/test/view-invisible.test.mjs` (host sockets that exist are absent or refuse the connection). A live Docker `/_ping` through the full restricted stack is not tested |
| Reach a host abstract Unix socket | restricted mode isolates it with the network namespace | not tested in the full stack; a prototype recorded isolation, and open mode does not isolate abstract sockets |
| Connect to a socket inside a granted directory | not stopped: Landlock does not mediate pathname socket connects | `packages/vajra/test/write-names.test.mjs` creates and connects to sockets in granted folders; no attack test exists |
| Send data to an allowed TLS host | not stopped: an allowed host is an outbound channel | not tested as a prevention, by design |
| Read names, types and sizes inside a granted directory | not stopped: granted trees are readable | not tested as a prevention, by design |
| Read tokens exported in the developer's environment | filtered `env` mode in the outer process drops everything except the base set, the chosen agent's variables, `allow` matches and Vajra's own variables; it is the mode for a project with no `.vajra.json` (the balanced default) and for the policy `vajra init --yes` writes. Passthrough mode (a policy file that omits `env`, or `--preset review` with no file) still passes them, with a warning, and `deny` applies in either mode | `packages/vajra/test/env-policy.test.mjs` (pure builder and full-stack `env` runs for passthrough, filtered by agent, allow, deny and Vajra's own variables), `packages/vajra/test/headless.test.mjs` (no file: sentinels dropped by default, the chosen agent's own variable kept, passthrough warning absent by default and present under `--preset review`). Mitigated only when filtered |
| A cloned repo ships a permissive `.vajra.json` (open network, passthrough env, extra allowed hosts) to switch off the developer's per-agent protections | the user configuration (`guard/user-config.ts`) is a floor for `network` and `env`: looser parts of the project file are dropped in the outer process before anything starts — open under restricted, a host outside the user's effective list, passthrough under filtered, an uncovered `allow` entry, a dropped `deny` — with one stderr line naming the key; stricter project settings are honoured. Grants in the user file can never widen access inside the project, into another agent's state, or over the config file itself | `packages/vajra/test/user-config.test.mjs` (each floor case full-stack: looser ignored with one line, stricter honoured, per-agent separation, grant refusals, the config file invisible inside) |
| Reach the OpenCode broker from a web page (DNS rebinding or a cross-origin request) while it listens on loopback | the broker refuses any non-loopback `Host` and any non-loopback `Origin` before auth, and a PTY `ticket` alone earns no injected child credential, so the child itself must validate the ticket | `packages/vajra/test/security-review.test.mjs` (foreign Host/Origin refused with the right password; a bogus ticket fails on HTTP and on the WebSocket upgrade, a genuine one still opens) |
| Flood the broker with distinct directories, swap a validated directory for a symlink while its start is queued, or poison its session map through a non-session response | at most 32 directory children stay alive (the longest-idle is reaped, or the request is refused), every directory is revalidated against the roots at spawn time inside the serialised start chain, and session learning trusts only session/pty-shaped responses | `packages/vajra/test/security-review.test.mjs` (child cap, queued-start symlink swap refused with no spawn outside the roots, poisoned `ses_` claim in a filesystem-shaped response never routes) |
| Disguise a grant over the config directory, the activity records, home or a system directory with a symlink spelling or a bind mount | grants are re-resolved at session time and compared by device+inode against the project, config directory, activity root, caches and other agents' state; a symlinked user-config file or directory is refused by the startup loader | `packages/vajra/test/security-review.test.mjs` (symlinked spelling, activity-covering grants, a real bind mount of the config directory, symlinked config file/dir) |
| Crash startup with a preset named like an `Object.prototype` member, or a project file named `__proto__` | preset names are checked with `Object.hasOwn`, snapshots are null-prototype records compared by own entry | `packages/vajra/test/security-review.test.mjs` (`toString`/`constructor`/`__proto__` presets are policy refusals, not TypeErrors; a `__proto__` project file is stamped and diffed) |
| Type into the developer's terminal, or forge output lines, through agent-controlled strings in `vajra activity` or the learning report | every text line printed is made terminal-safe (`displaySafe` shows controls as `\xNN`); `--json` output is unchanged and escapes through JSON itself | `packages/vajra/test/security-review.test.mjs` (ESC/newline/tab in project paths, argv, hosts, reasons and file paths; the learning report) |
| Make `vajra wrappers check` report ok for a retargeted wrapper | check pins the whole exec form (exact confined `run` arguments for the wrapper's agent and binary) and this build's resolved launcher, not only `--version` agreement with the embedded binary | `packages/vajra/test/security-review.test.mjs` (a marked wrapper with a fake launcher and a same-version fake binary fails check) |
| Exhaust memory through a hostile activity log, baseline or project tree | the events reader streams under a 64 MiB cap, the baseline refuses oversized or symlinked files, snapshot walks stream entries under the existing entry/time limits and never descend a directory that no longer resolves inside the project | `packages/vajra/test/security-review.test.mjs` (padded log stops at the cap, padded baseline refused, symlinked session entries skipped, symlink/FIFO tree pins) |
| Exhaust CPU, memory, disk or process count | not stopped: there are no resource limits (the broker's child cap above is the one bounded exception) | not tested |

The seccomp rows above have per-architecture tests for x86-64 and arm64: `seccomp.rs` builds the filter from the
`libc` crate's `SYS_*` constants and the matching `AUDIT_ARCH_*` value for the architecture it is
compiled for, and the tests in `guard.test.mjs` call the raw syscalls by per-architecture number
(x86_64 and aarch64 tables, verified against the kernel headers). The x86-only calls `iopl`,
`ioperm` and `modify_ldt` have no arm64 equivalent and are denied on x86-64 only. The seccomp tests run on a real
arm64 kernel in CI (Ubuntu 24.04 arm64, kernel 7.0, commit 7dac518) and pass; see [support.md](support.md). The
Rust unit tests in `seccomp.rs` pin the arch constant and syscall numbers for the compiled architecture.

## Non-goals

These are outside the security model:

- **A malicious developer.** Vajra protects the developer from an agent, not the developer from themselves. A person who runs commands outside the shell, edits the policy or the sandbox code, or approves a broader rule is trusted.
- **Kernel exploits and container escapes.** Vajra relies on Landlock, bubblewrap, seccomp and the network namespace. A kernel bug that defeats those mechanisms defeats Vajra.
- **Side channels.** Timing, cache, disk-usage and network metadata can reveal that the agent ran or what it touched. Vajra does not try to hide them.
- **Data sent to an allowed host.** The proxy decides destinations, not content. Every allowed TLS host is a data channel.
- **Malicious code the agent writes that the developer later runs unsandboxed.** A script or package left in the project can do anything the developer can do when run outside Vajra. Review the diff, and treat generated code like any other code.
- **Supply-chain attacks through installed packages.** A dependency installed inside the sandbox runs with the sandbox's rights, but its code can still be malicious, and it can run later outside the sandbox.

## Residual risks

- Open networking is the default. Restricted mode closes the direct route, but the allowlist is a destination list, not a data-loss prevention control.
- In open mode, host abstract Unix sockets and pathname sockets inside granted directories remain reachable. The plain `vajra` shell and a direct shell command grant every agent's existing state, so one agent can read another's login.
- In either mode, a pathname socket inside a granted directory remains reachable. Keep sockets with authority over the host out of the project, the private temporary directory and agent state.
- Git commit mode lets the agent write history and working-tree metadata. Config, hooks and known execution paths stay read-only, but a writable tracked `.gitattributes` can activate a filter the developer already configured, config-referenced scripts can be edited, and hidden states such as `commondir` and rebase `exec` lines are detected after the fact, not prevented.
- In a linked worktree, read-only git needs the main repository's common git directory pieces, so its `config` is readable in the shell — from a scrubbed copy with credentials removed, as in every other mode — and its shared `objects` and `refs` are visible. They stay read-only, and the main working tree and other worktrees' admin directories are not bound; see the linked-worktree rows above. Credentials the scrubber keeps by design (a value under a key that matches none of its rules, anything typed into a comment, credentials arriving through the environment or a credential store) remain readable; see [git-access.md](git-access.md).
- Names, types and sizes under granted paths are visible, even when their contents are not.
- In passthrough env mode (a policy file that omits `env`, or `--preset review` with no file) the environment is inherited unchanged, including tokens, with a warning naming secret-looking variables. Filtered mode — the balanced default with no `.vajra.json`, the `vajra init --yes` proposal, or explicit in `.vajra.json` — drops variables outside the base, chosen-agent, `allow` and Vajra sets, and `deny` removes matches in either mode; Vajra's own variables are never removed. Tokens an agent legitimately needs (its own variables, or a name in `allow`) remain readable to that agent by design.
- There are no CPU, memory, disk or process limits.
- There is no audit log of commands. The change-history library in `packages/sandbox` is not connected to the CLI.
- Vajra runs on the same kernel and as the same user as the developer. It is a sandbox, not a virtual machine.

The mechanisms and their limits are described in [view-design.md](view-design.md), [project-policy.md](project-policy.md), [network-policy.md](network-policy.md) and [git-access.md](git-access.md).
