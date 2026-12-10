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
| Weaken confinement through the `--trace` supervisor, reach its listener fd or trace socket, or switch tracing off from inside | observation only: the trace filter answers `SECCOMP_RET_USER_NOTIF` with CONTINUE and sits below the deny filter (`ERRNO` outranks `USER_NOTIF`), filters are irrevocable, and the socket and listener copy are closed in the guard before the command starts; nothing is enforced by the supervisor, whose reads of notified arguments are TOCTOU-prone by design and decide nothing | `packages/vajra/test/activity-trace.test.mjs` (deny rules still deny with `--trace` on, no listener or socket fd visible inside, tracing still records after the command inspects its own filters); feasibility and overhead in [activity-trace.md](activity-trace.md) |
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
| Move a branch of the main repository, plant a hook/config/module, or rewrite a pointer from a linked worktree with `"git": "commit"` on | the opt-in widens only this worktree's admin directory, the common `objects`, `refs` and `logs/refs` (the pieces a commit writes); config, hooks, `packed-refs`, `info/`, `shallow` and the pointer files stay read-only or absent, `hooks/` and `modules/` are not in the view, and Landlock grants write to exactly the widened list. Moving any branch is the accepted exposure of the opt-in (see the residual risks): branch/tag creation needs a writable refs tree, so one branch cannot be pinned alone | `packages/vajra/test/linked-worktree.test.mjs` (add/commit/amend/branch/tag/stash/restore/merge/rebase work and host `fsck` is clean; config, `config.worktree`, hooks, `commondir`/`gitdir`, modules, `info/`, other worktrees, the main working tree and `worktree add/remove/move` all fail; view mounts equal Landlock grants in both modes) |
| Leave hidden state behind from a linked worktree commit-mode session (`commondir`/`gitdir` rewrite, rebase `exec`, planted module) | audit after the shell, not prevention: the admin pointer files and the common read-only pieces are watched, rebase/sequencer `exec` lines in the admin directory are reported, and undeclared modules under the common `modules/` are reported | `packages/vajra/test/linked-worktree.test.mjs` (each vector detected after planting) |
| Point `.git` at an arbitrary directory, at `/`, at a home credential directory, or at another worktree's admin directory to get it exposed | startup refusal (exit 125) before anything is bound: single-line pointer, real paths with no symlink component, `HEAD`/`commondir`/`gitdir` proof, back-pointer equality, common dir outside the project and outside `~/.ssh`-style hidden dirs | `packages/vajra/test/linked-worktree.test.mjs` (each shape refused; the CLI refuses with 125) |
| Reach a host pathname socket such as `/run/docker.sock`, the D-Bus socket or a user runtime socket | bubblewrap view does not mount `/run`; restricted mode also has its own network namespace | `packages/vajra/test/view-invisible.test.mjs` (host sockets that exist are absent or refuse the connection). A live Docker `/_ping` through the full restricted stack is not tested |
| Reach a host abstract Unix socket | restricted mode isolates it with the network namespace | not tested in the full stack; a prototype recorded isolation, and open mode does not isolate abstract sockets |
| Connect to a socket inside a granted directory | not stopped: Landlock does not mediate pathname socket connects | `packages/vajra/test/write-names.test.mjs` creates and connects to sockets in granted folders; no attack test exists |
| Send data to an allowed TLS host | not stopped: an allowed host is an outbound channel | not tested as a prevention, by design |
| Read names, types and sizes inside a granted directory | not stopped: granted trees are readable | not tested as a prevention, by design |
| Read tokens exported in the developer's environment | filtered `env` mode in the outer process drops everything except the base set, the chosen agent's variables, `allow` matches and Vajra's own variables; it is the mode for a project with no `.vajra.json` (the balanced default) and for the policy `vajra init --yes` writes. Passthrough mode (a policy file that omits `env`, or `--preset review` with no file) still passes them, with a warning, and `deny` applies in either mode | `packages/vajra/test/env-policy.test.mjs` (pure builder and full-stack `env` runs for passthrough, filtered by agent, allow, deny and Vajra's own variables), `packages/vajra/test/headless.test.mjs` (no file: sentinels dropped by default, the chosen agent's own variable kept, passthrough warning absent by default and present under `--preset review`). Mitigated only when filtered |
| A cloned repo ships a permissive `.vajra.json` (open network, passthrough env, extra allowed hosts) to switch off the developer's per-agent protections | the user configuration (`guard/user-config.ts`) is a floor for `network` and `env`: looser parts of the project file are dropped in the outer process before anything starts — open under restricted, a host outside the user's effective list, passthrough under filtered, an uncovered `allow` entry, a dropped `deny` — with one stderr line naming the key; stricter project settings are honoured. Grants in the user file can never widen access inside the project, into another agent's state, or over the config file itself | `packages/vajra/test/user-config.test.mjs` (each floor case full-stack: looser ignored with one line, stricter honoured, per-agent separation, grant refusals, the config file invisible inside) |
| Exhaust CPU, memory, disk or process count | not stopped: there are no resource limits | not tested |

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
- With `"git": "commit"` in a linked worktree (the project file, or the user config where the project file is silent), the writable common `refs` means the agent can move **any** branch or tag of the main repository, not only its own worktree's branch, and can add objects to the shared store. This cannot be narrowed to one branch without breaking ordinary branch and tag creation. Hooks, config and the pointer files stay read-only or absent, and another worktree's index stays out of reach; hidden state planted in the writable admin directory is detected by the audit after the shell, not prevented.
- Names, types and sizes under granted paths are visible, even when their contents are not.
- In passthrough env mode (a policy file that omits `env`, or `--preset review` with no file) the environment is inherited unchanged, including tokens, with a warning naming secret-looking variables. Filtered mode — the balanced default with no `.vajra.json`, the `vajra init --yes` proposal, or explicit in `.vajra.json` — drops variables outside the base, chosen-agent, `allow` and Vajra sets, and `deny` removes matches in either mode; Vajra's own variables are never removed. Tokens an agent legitimately needs (its own variables, or a name in `allow`) remain readable to that agent by design.
- There are no CPU, memory, disk or process limits.
- There is no audit log of commands. The change-history library in `packages/sandbox` is not connected to the CLI.
- Vajra runs on the same kernel and as the same user as the developer. It is a sandbox, not a virtual machine.

The mechanisms and their limits are described in [view-design.md](view-design.md), [project-policy.md](project-policy.md), [network-policy.md](network-policy.md) and [git-access.md](git-access.md).
