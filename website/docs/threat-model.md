<!-- Generated from docs/threat-model.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Threat model and limits

Vajra confines a coding agent that runs arbitrary code as your user. This page states honestly what the layers stop, and what they deliberately do not — read it before trusting Vajra with an agent you do not trust. Every protection claim here is backed by a test or by the code in the source repository.

## Attacker and assets

The attacker is an AI coding agent, or code the agent runs, that is prompt-injected, buggy or malicious and can execute arbitrary commands as your user *inside* the shell.

It does not already control your account, the host `vajra` process, or the kernel.

What is being protected: credentials and personal files in your home directory (`~/.ssh`, `~/.aws`, tokens, browser data, shell history), other projects and their Git metadata, the host’s processes, devices, loopback services and Unix sockets, data that can leave over the network, and the integrity of the project, its `.vajra.json` policy and its Git history.

## What each layer stops

| Attack | Layer that stops it |
| --- | --- |
| Reading `~/.ssh`, `~/.aws`, shell history, another project, or another agent’s login | Bubblewrap view (the paths do not exist inside) and Landlock. Running Vajra *in* the home directory itself is refused at startup (125) unless `--allow-home-project` is passed. |
| Attaching to OpenCode’s background server running outside the sandbox, so its commands execute on the host | OpenCode always runs with its own private server inside (`--standalone`) on the subcommands that accept it, its registration files (`service.json` and kin) are hidden by the view’s folder rebuild — including ones written on the host during the session — its password environment variables are removed, and `--server` is refused. In open network mode the outside server’s port stays dialable but refuses callers without the now-hidden password; a local service with no authentication remains reachable. |
| Writing, renaming or deleting a project path without the right; touching the policy file | Landlock rights from `.vajra.json`, with the view mounting existing names read-only where a `create` folder is granted. |
| Listing or opening a path hidden with `"read": false` | The view rebuilds the folder without it — name and content are both absent. |
| Tracing other processes, mounting, creating namespaces, `io_uring`, terminal injection, loading kernel code or BPF, netlink/packet/raw sockets, opening files by handle | The seccomp deny filter. |
| Reaching an arbitrary host, a host loopback service, or the LAN, when nothing was configured | A private network namespace (no direct route, no DNS) plus the egress proxy’s exact `host:443` allowlist. Host abstract Unix sockets are unreachable in the restricted namespace on every kernel. |
| Extending the allowlist from inside the shell, or changing rules through the dashboard | The proxy accepts CONNECT only and its allow operation exists only in the host process. The dashboard is loopback-bound, logged into once with its token for a signed cookie plus a derived header secret (both are needed; the signing key lives only in that server run’s memory), with Host/Origin checks, and each session’s private socket is one the shell cannot see. |
| A cloned repo shipping a permissive `.vajra.json` — open network, passthrough environment, commit mode, raised limits | The policy floor: your configuration, or the built-in defaults, floor those keys. Looser parts apply only for the exact file bytes you trusted (`vajra trust`); a file the confined command wrote is moved aside and never trusted. |
| Reading credentials stored in Git config; planting hooks or config for you to run later | A scrubbed, read-only copy of Git config is bound in place of the real files; hooks, config, `core.hooksPath` and includes stay read-only, and some left-behind state is audited after the session. The audit report escapes control characters and prints recorded file content only on lines marked `\|`, so Git metadata cannot pose as Vajra’s own messages. |
| Running on a kernel that enforces Landlock only partly | Startup refusal unless you explicitly opt in with `VAJRA_ALLOW_DEGRADED=1`, which prints a loud warning naming what is not enforced. A kernel with no Landlock is always refused. |
| A runaway session exhausting processes, memory, CPU or disk | Partly: overload protection warns, stops the heaviest branch, then the session (124); the disk cap is on by default, per session and in aggregate. Kernel cgroup2 limits apply where the machine delegates a parent. Polling can overshoot — see below. |

## What it does not protect against

- **Allowed hosts are data channels.** Anything the agent can read can be sent to a host on the allowlist; the proxy cannot judge whether a request is appropriate, and CONNECT leaves TLS end-to-end. `--network open` shares the host network entirely.
- **A multi-agent shell shares logins.** The plain `vajra` shell grants the installed agents by default, so one agent inside it can read another’s login. Use `vajra claude`, `vajra opencode` or `vajra codex` (one agent) when that matters.
- **OpenCode inside always uses its own private server.** It never attaches to the background server OpenCode runs outside (whose commands would run there, unconfined), its registration files are hidden, and `--server` is refused. In `--network open` mode a passwordless local service is still reachable; passwords are what stay hidden.
- **Secrets inside the project are readable** unless the policy hides them with `"read": false`; paths are read-only, not unreadable. Names, types and sizes inside granted directories are visible, and a pathname Unix socket inside a granted directory remains reachable — keep authority sockets out of granted trees.
- **The environment can still pass secrets through** where the policy says passthrough — including a trusted project file that omits the `env` key (with a warning naming secret-looking variables, never values). The balanced default and `vajra init` proposals filter instead.
- **Git commit mode widens trust.** The agent can move any branch (in a linked worktree, any branch of the main repository), and some hidden Git state — a new `commondir`, a rebase `exec` line — is detected after the fact rather than prevented. Git later runs on what commit mode leaves behind, outside the sandbox.
- **Polling limits can overshoot.** Overload and disk checks poll (processes about every 2 s, disk about every 10 s), so a fast fork or write burst can pass a cap before the next poll; a file written and deleted between polls is not counted. Kernel process limits are automatic only where the machine delegates a cgroup2 subtree.
- **It is a sandbox, not a virtual machine.** It runs on the same kernel and user account. Kernel exploits, a malicious developer, supply-chain attacks through installed packages, and code the agent writes that you later run outside Vajra are outside its scope.
- **The activity record is partial.** File-denial verdicts are Vajra’s policy evaluation of traced attempts, not the kernel’s observed verdict; the tracer can miss what `io_uring` or inherited descriptors do (the former is refused, the latter are closed before the command starts); and a file changed then restored inside a session does not appear in the before/after comparison. It is evidence, not a complete audit.
- **Resolver and published-port trust remain yours.** The host proxy performs DNS resolution, so DNS names and timing are visible to your configured resolver. A `--publish`ed port is reachable by every local process (and web pages through a browser): the server behind it must authenticate.

> **Bottom line:** Vajra makes the project boundary, the network destinations, the environment, Git metadata and resource use *kernel-enforced defaults with named exceptions* — and refuses to start when it cannot enforce them. It does not make an untrusted agent trustworthy, and it does not judge what the agent sends to the hosts you allowed.
