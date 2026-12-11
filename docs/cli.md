# Command reference

This page lists the commands, options and exit codes of the `vajra` CLI. The policy format is in [project-policy.md](project-policy.md); what a session can reach is in [view-design.md](view-design.md) and [agents.md](agents.md).

## Commands

| Command | What it does |
|---------|--------------|
| `vajra` | Open an interactive shell confined to the current project |
| `vajra claude`, `vajra opencode`, `vajra codex` | Start that agent confined, with only its own state |
| `vajra run -- <command> [args...]` | Run one command confined to the current project |
| `vajra init` | Propose a project policy, and optionally write `.vajra.json` |
| `vajra doctor` | Check whether this machine can run Vajra |
| `vajra why [--agent <list>] [--network open\|restricted] [--json] <path\|host:port>` | Say what a confined agent could do with one path or one host, and which rule decided it, without starting a session |
| `vajra config path\|show\|validate\|set\|unset` | See and change your user-level per-agent configuration (`$XDG_CONFIG_HOME/vajra/config.json`, else `~/.config/vajra/config.json`); see [user-config.md](user-config.md) |
| `vajra activity list\|show\|suggest\|tail\|export\|prune` | Show what recorded sessions did: files changed, hosts reached, and, when they were recorded, commands and file operations (commands by default interactively; file operations with `--trace`, with denied file attempts marked by the policy evaluation that judged them); export one session as a shareable Markdown or JSON report; and prune old recorded sessions so the record stays bounded; see [activity.md](activity.md) |
| `vajra status [--json]` | List the confined sessions running now (one row per session, cross-checked against `/proc`), each running session's control-page address and refused hosts with reasons, or nothing if there are none |
| `vajra stop <session\|all> [--force]` | Stop a running confined session by signalling its outer `vajra` process, or every running session with `all` |
| `vajra ui [--port <n>] [--open] [--new] [--stop]` | Serve one local dashboard over every recorded session (what each did, plus stop, restart, Allow now and apply, through a verified private socket); stays up until Ctrl-C, finds the one already running instead of starting a second (unless `--new`), and `--stop` stops it; see [dashboard.md](dashboard.md) |
| `vajra restart [session]` | Ask a running confined session to restart now, picking up the rules on disk and resuming its agent; with no argument, the one running session in this project |
| `vajra undo [--list] [--steps <n>] [--yes]` | List the saved copies of `.vajra.json` from control-page edits, or restore one of them (see below) |
| `vajra trust [--yes] [--agent <list>] [--project <dir>]`, `vajra trust --revoke`, `vajra trust --list` | Review and trust this project's `.vajra.json` when it asks for more than the built-in protections allow (an open network, passthrough environment, commit mode, raised limits), remove that trust, or list the trusted projects (see below) |
| `vajra wrappers install\|check\|remove\|print` | Generate, check and remove the wrapper scripts T3 Code can use as a provider's binary path |
| `vajra opencode-broker` | Broker loopback OpenCode requests to one confined `opencode serve` child per directory, for per-thread confinement behind T3 Code's external server setting |
| `vajra completion <bash\|zsh\|fish>` | Print a shell completion script; see below |

## Shell completion

`vajra completion <bash|zsh|fish>` prints a completion script to stdout: the subcommands, the agent names, and the flags of `run`, the agent shortcuts and the other commands (including `--network open|restricted` and its values). The lists are generated from the same command tree the parser runs, so they cannot drift from what the CLI accepts. A missing or unknown shell is a usage error: a message and the usage line on stderr, exit 125.

Install it by saving or appending the script for your shell:

```bash
vajra completion bash >> ~/.bashrc
vajra completion zsh > "${fpath[1]}/_vajra"   # then restart the shell (compinit picks it up)
vajra completion fish > ~/.config/fish/completions/vajra.fish
```

The manual page is generated from the same command tree: view it with `man -l packages/vajra/man/vajra.1` (or pipe the hidden `vajra manpage` command to `man -l -`); it ships in the npm package as its `man` page.

`vajra --version` prints the package version. No browser is opened automatically and no control-page address is printed at startup: `vajra status` shows each running session's address on demand (see [control-page.md](control-page.md)). `--open` opens the control page in a browser (and prints its address instead when no opener can run); `--no-browser` is still accepted and does the same as the default now, so existing scripts do not break, and it turns `--open` off if both are given. These options work on `vajra run` and on an agent command too, but they must come before the agent name, or before the `--` on `vajra run`: `vajra --open claude`, `vajra run --no-browser -- make test`. `--verbose` has the same placement rules. Session options may be given before or after `run` (`vajra --project ~/code/app run -- make test` and `vajra run --project ~/code/app -- make test` are the same); when both name an option, the one after `run` wins.

### Options for running under another program

These options work on `vajra`, on `vajra run` (before the `--`), and before an agent name on `vajra claude`/`opencode`/`codex`. An unknown or invalid value is a usage error: Vajra prints the reason and the usage line to stderr, exits 125, and starts nothing.

| Option | Effect |
|--------|--------|
| `--headless` | No control page server, no browser attempt, no token URL, and no restart-for-new-rules loop: the command runs once and Vajra exits with its exit code. `VAJRA_HEADLESS=1` in the environment of the `vajra` command means the same; the flag wins over any other value. Network restriction, env policy, Git audit and the kernel floor are unchanged. Vajra's own messages stay on stderr and stdout carries only the command's output. At start it prints one status line (`vajra: headless: writable …; N hidden (…); network: …`), the env counts line in filtered mode, plus only warnings that matter: the degraded-sandbox warning, ignored relative overrides, env secret lines, Git audit findings and protected-config notes, an ignored `--preset`, and the cross-agent or writable-package-folder warnings. Suppressed in headless mode: any token URL (interactive runs print none either; `vajra status` shows the address on demand), the run/shell line, agent-state and tool-cache lines, created-state lines, the separate hidden/writable/creatable lists (folded into the status line), the no-policy note (the balanced default, or read-only under `--preset review`), Git commit-mode and protected-metadata notes (unless they are warnings, above), resume lines, both network banner lines (the status line names the mode), and `Type exit to leave`. SIGINT, SIGTERM and SIGHUP sent to the `vajra` process are forwarded to the confined command, and a command killed by signal *n* makes Vajra exit with 128+*n*; bubblewrap's `--die-with-parent` still kills the command if Vajra itself is killed. |
| `--verbose` | Print the detailed startup lines instead of the one quiet status line: the run/shell line, agent-state and created-state lines, the separate hidden, writable and creatable lists, the no-policy note, tool-cache path, env counts, git-mode/linked-worktree/protected-metadata notes, resume lines, the network banner lines, and `Type exit to leave` for a shell. Warnings are printed either way. `--verbose` does not change headless output. |
| `--summary` | Print the short session-end summary on stderr (files changed and hosts refused — with the shared refusal reason on the same line when every refused host has the same one — and one `vajra config set … network.allow …` suggestion when a host was refused; see [activity.md](activity.md)). Interactive runs print it by default and print nothing when nothing changed and nothing was refused; headless runs print nothing extra unless `--summary` is given. It never changes the exit code. |
| `--open` | Open the control page in a browser. By default no browser is opened and the control-page address is not printed; `vajra status` shows it for a running session. With `--open`, the address is printed instead only when no opener can run. |
| `--no-browser` | Do not open the control page in a browser. This is the default now and the flag is a no-op kept for existing scripts, except that it turns `--open` off when both are given. |
| `--project <path>` | The project root, instead of the current directory. The path must be an existing directory. The command's working directory inside the sandbox is the current directory when it is inside the project, else the project root. |
| `--name <label>` | Name this session: 1 to 40 printable characters, with no control characters or newlines (anything else is a usage error, exit 125, and nothing starts). The name is shown in `vajra status`, in `vajra activity list\|show` and the export header and `session.name`, in the session-end summary, and in the plain shell's prompt (`vajra(<name>):\w\$ `); a name can be given to `vajra stop` and `vajra activity show` in place of the session id (exact, or a unique prefix). The name is text only: it is stored in the session record and printed through the terminal sanitizer. Without `--name` the session is named automatically `<agent-or-shell>@<project folder>` (for example `claude@api-server`, `shell@api-server`), so listings are readable with no tweaking. |
| `--preset <balanced\|review>` | In-memory policy used only when the project has no `.vajra.json`; nothing is written. `balanced` is exactly the proposal `vajra init --yes` would write, filtered `env` included, and it is the default: with no `.vajra.json` and no `--preset`, every launch (`vajra`, `vajra run`, `vajra claude`/`opencode`/`codex`, headless included) uses it in memory. `review` is the read-only policy. A project's own `.vajra.json` always wins, with one stderr line saying an explicitly named preset was ignored. An explicit `--preset` also wins over the `preset` in your user configuration for that run (see [user-config.md](user-config.md)); the preset never comes from a file in the project or an environment variable. The result is checked with the same policy loader and view planner as a real file, and refused with exit 125 if it cannot start. |
| `--no-notice` | Do not install the per-agent launcher shims, so the agent's argv is exactly what the caller passed. Without it the shims are idempotent: a caller-supplied `--append-system-prompt` (Claude) or `-c developer_instructions=…` (Codex) is left alone and nothing extra is added or printed. |
<| `--learn-network` | Run behind the egress proxy in learning mode: every host on port 443 is let through and recorded, and at the end Vajra lists the hosts the program used with a ready-to-paste `network` key for a restricted run. It is a way to build an allowlist for an agent, for example `vajra run --learn-network --agent claude -- claude -p "…"`. It is not a restricted network, and says so in the status line and one warning. It comes from the command line only (never a project file), replaces the policy's own network mode for that run, and keeps the other proxy checks: only port 443, no IP literals, and no name that resolves to a loopback, private or special-use address. The shell still has no direct route out. A host needed only on a path the run did not exercise (an update, a login) is not listed. |
| `--learn` | File learning run: the command runs confined exactly as usual (same view and Landlock rules — learning loosens nothing, and says so in a warning at the start and a headed report at the end), with full file tracing forced on, reads included. At the end Vajra prints proposed `.vajra.json` rights with the evidence for each (path, operation, count), checked by the real policy parser; attempts under an ecosystem output folder collapse to that folder, otherwise to the smallest enclosing existing folder, and never to `/`, the project root's write/delete, or the home directory. Secret-looking paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, browser profiles, other agents' state, `.env` files and key files) and paths the policy hides are reported as touched, not proposed, and outside-project attempts are reported separately because `.vajra.json` cannot grant them. It is a way to make a strict policy painless on first use, for example `vajra run --learn -- make test` or `vajra --learn claude -p "…"` (before the agent name). It comes from the command line only (never a project file: a `learn` key in `.vajra.json` is refused as unknown), implies tracing even beside `--no-trace`, and never changes the exit code. See [learn.md](learn.md). |
| `--learn-write` | With `--learn`, write the proposed rights to `.vajra.json` at the end instead of only printing them (without it, an interactive terminal is asked first and a non-terminal run never prompts). The write goes through the same validate-before-keep path as `vajra init`, with the previous file kept in policy history, so `vajra undo` reverts it. On its own (without `--learn`) it writes nothing. |
| `--max-processes <n>` / `--max-disk <size>` | Resource guardrails. Vajra watches the session from outside and stops it (SIGTERM, then SIGKILL after 3 s, exit code 124) when its process tree grows past `n` processes, or when it has written more than `size` (a number of bytes, or a number with K, M, G or T) under the project and its tool cache since it started. The disk cap is **on by default**: with no flag and no `limits` config, a session may grow by at most half the free space present at its start, and at least 1 GiB, measured from a baseline taken before the command starts. `--max-disk 0` turns that cap off for the run, as does `"maxDisk": "0"` in a config file. The process limit has no default and stays opt-in: set it with `--max-processes`, `limits.maxProcesses` in your user configuration, or `"limits": { "maxProcesses": … }` in `.vajra.json` (see [user-config.md](user-config.md) and [project-policy.md](project-policy.md#the-limits-key)). A flag wins over both files field by field, and your configuration's `limits` floor a project file's (a project may tighten, never loosen). Across concurrent sessions whose cap is on there is also an aggregate disk cap (see [overload.md](overload.md)): their growth together is held to the smallest effective cap among them and never looser than half the smallest free space at any live session's start, so when the total is crossed the largest-growing session is stopped (124, with the total, the cap and the session count in the recorded message) and the others keep running with a warning in their activity record and in `vajra status`; a session with the cap off neither publishes its growth nor counts. They are polling checks, not kernel limits: processes are counted every 2 s and disk growth every 10 s, so a process that forks faster than the poll can overshoot before it is stopped, a disk can overshoot its cap within one disk poll, and a file written and deleted between polls is not counted. A bad value is a usage error (125). The stop is recorded in the session's activity. |
| `--max-memory <size>` / `--max-cpu <cores>` / `--overload-grace <seconds>` / `--no-overload-guard` | Overload protection ([overload.md](overload.md)) is on by default: it warns when the session or the machine crosses a limit, stops the heaviest branch of the session's tree if a hard limit holds past the grace period (default 60 s) and the session is a main cause, then the session (exit code 124). `--max-memory` (resident memory of the whole tree) and `--max-cpu` (cores) set limits of your own, warning at 80% and acting at the limit; `--overload-grace` (1 to 3600) sets the wait; `--no-overload-guard` turns it off. The same settings live in your user configuration (`overload.*`, see [user-config.md](user-config.md)) and in a project's `.vajra.json` `overload` key (see [overload.md](overload.md)); a flag wins over both files field by field, and your configuration floors the project file (it may tighten, never loosen or switch off). A bad value is a usage error (125). |
| `--cgroup-dir <path>` | Enforce this session's effective `--max-processes`, `--max-memory` and `--max-cpu` limits in the kernel with cgroup2, under this delegated parent directory (see [overload.md](overload.md#kernel-limits-with-cgroup2---cgroup-dir)): the outer process creates one session cgroup there (`pids.max` from the process limit — counting threads, including the inner guard's own — `cpu.max` as a cores quota, and `memory.max` with swap off), binds it into the view, and the inner process joins it before Landlock, so the confined command cannot leave it (a fork past `pids.max` fails with `Resource temporarily unavailable` and the session carries on). Without the flag nothing changes and the polling guards are the only bound; with it, a parent that is unwritable, does not enable the needed controllers, or cannot apply a limit refuses the start (exit 125) naming the cause — a session that asked for kernel limits never runs without them quietly. It bounds no disk growth (`io.max` is per-device bandwidth, not a cap; the polling disk caps, per session and in total across capped sessions, still apply) and imposes no cross-session total for processes, memory or CPU, and the polling guards still run alongside it. There is no config-file key for the parent. `vajra doctor`'s Cgroups row reports whether this machine offers a usable delegated parent. |
| `--trace` | Record which commands the session runs and which files it creates, writes, deletes or renames, so settings can be tuned from what the agent really did — off by default, because each file write costs a notification (see below); commands alone are recorded interactively without it. Events go to the session's activity record above (`vajra activity` reads it back) with secret-looking argv values redacted. Tracing is observation only: it installs a seccomp user-notification filter alongside the existing deny filter and answers every notification with CONTINUE, so it cannot allow anything the deny rules block, and the confined command cannot see or remove it. Denied attempts are recorded as attempts, each marked with Vajra's policy evaluation of it: whether the view hides the path (it fails with `ENOENT`) or the policy gives no right for the operation, the deciding rule, and a one-line fix — an evaluation, not an observed kernel verdict, and nothing about it is printed while the agent runs. If tracing cannot start (an old kernel, a failed handshake), the session starts untraced with one stderr line and a `note` in the record, and the record's `sources.exec`/`sources.files` say false; enforcement is unchanged either way. The full trace costs about 1.5 ms per exec and about 0.2 ms per file write: writing 30,000 small files went from about 1.4–1.9 s to about 8 s on the development machine, so use it when you want to see which file operations the policy refused, not for every session; see [activity-trace.md](activity-trace.md). |
| `--trace-exec` | Record only which commands the session runs, no file operations and no denied-file verdicts: measured at roughly 0.2 ms per exec and within noise on git, npm-install and build-like work (`scripts/bench-trace.mjs`; see [activity-trace.md](activity-trace.md)). Headless runs record nothing unless one of `--trace`, `--trace-exec` or `--trace-reads` is given. |
| `--no-trace` | Do not record commands or file operations: turn off the recording an interactive session does by default. |
| `--trace-reads` | With `--trace`, also record files read, each with its policy verdict. Implies `--trace`. Off by default because read opens are the expensive half of tracing (compilers and `git status` open thousands of files; a notified read open costs roughly 0.2 ms on the development machine); turn it on to audit what an agent read, including denied reads of hidden paths. |
| `--network <open\|restricted>` | This run's network, replacing the default, your configuration and the project's file. `restricted` (the default) allows only the agent's model API and the registries of what the project uses, as exact hosts, through the egress proxy; `open` shares the host network and prints a warning. It comes from the command line only, never from a project file or the environment. |
| `--allow-loopback <port>` | Restricted network only, repeatable: the shell may reach this port on the host's `127.0.0.1`; write `'[::1]:<port>'` for the host's `::1` on that port instead. The status line does not list forwarded ports. The family is kept exactly: inside, a listener on `127.0.0.1:<port>` (and, for an IPv6 entry, on `[::1]:<port>` too) carries each connection to the egress proxy, which lets exactly the named (family, port) pairs through to the host's loopback (never another port, never `127.0.0.2`, and never the other family at the same port). Ignored with an open network, which shares the host loopback already. |
| `--allow-parent-loopback` | Restricted network only: also allow the loopback ports the programs that started Vajra are listening on (its ancestors, never other processes), found at start, each in the family it was found on — a `[::1]`-only port opens `[::1]` only, never `127.0.0.1` there. For a caller that hands the agent a URL back to itself after it starts, such as T3 Code's MCP endpoint; `vajra wrappers` writes it into the T3 wrappers. Linux only. |
| `--stop-with-parent` | End the session when the program that started Vajra exits, however it exits (even killed with SIGKILL): the confined command gets SIGTERM, and SIGKILL after 5 s. Implied by `--allow-parent-loopback`, because that hands the session the parent's own ports, and a port can be reused by another program once the parent is gone. The OpenCode broker passes it to every child. Checked every 0.5 s. |
| `--publish <port>` | Restricted network only, repeatable: the host may reach a server the shell runs on `127.0.0.1:<port>`, at the same port on the host's `127.0.0.1`. The shell's side listens on a Unix socket in a private directory shared with the host, made before the guard is applied; the host side listens on loopback only and closes with the session. A port already in use on the host is a refusal. |
| `--allow-home-project` | Accept a project that is exactly `$HOME` (see below); prints a warning. Vajra's state directory (`~/.local/state/vajra`) is then inside the project, which a session refuses (exit 125): set `XDG_STATE_HOME` to a folder outside it. |

**The project is refused when it is the home directory, a parent of the home directory, `/`, or a system directory** (`/usr`, `/etc`, `/var`, `/bin`, `/sbin`, `/lib*`, `/opt`, `/proc`, `/sys`, `/dev`, `/run`, or `/tmp` itself), with exit 125 and a message naming the reason. This applies to the default project (the current directory) in every mode, including plain `vajra`: running Vajra in your home directory would otherwise give the confined process read access to `~/.ssh` and every other project. Paths are compared after resolving symlinks (and by inode, so a bind mount of home onto another path does not disguise it). A project *inside* the home directory, such as `~/code/app`, is fine and needs no flag. The only way past the home-directory refusal is `--allow-home-project`; parents of home, `/` and system directories stay refused even with it.

`--allow-unscrubbed-git-config` (same placement rules) binds the real git config files instead of scrubbed copies. By default Vajra removes credentials from git config before showing it to the shell — URL userinfo, auth headers, secret-named keys, inline credential helpers — because the agent otherwise could simply read a token out of `.git/config` or `~/.gitconfig`. With this flag a warning is printed and those credentials are readable in the shell. A config file the scrubber cannot parse (over 1 MiB, binary, an unterminated quote, a line git would not parse) refuses startup with exit 125 naming the file; this flag is the explicit way past that refusal. See [git-access.md](git-access.md).

## `vajra` and the direct agent commands

`vajra` starts `$SHELL` (or `/bin/sh`) inside the view. Its startup files are skipped because the home directory is closed, and the prompt is set to `vajra(<name>):\w\$ ` with the session's name (see `--name` above).

`vajra claude`, `vajra opencode` and `vajra codex` are shorthand for `vajra run --agent <name> -- <name> ...`. Everything after the agent name is passed to the agent unchanged, including its own options.

Startup output, interactive runs: by default Vajra prints one status line on stderr naming the project, the policy in use (`.vajra.json`, or for the in-memory default `balanced (not saved; run vajra init to save it)`, or `review (read-only, not saved)`), the writable paths, how many paths are hidden and their names, the env mode and the network mode (`network: open` when open) — and then only warnings that matter: a degraded sandbox, the cross-agent warning, secret-passthrough and kept-by-`allow` env lines, Git audit findings and protected-config notes, ignored overrides and an ignored `--preset`. When your user configuration contributed settings to the session, the status line ends with `config: <agent>` (or `config: default`), in headless mode too. If a project's `.vajra.json` tried to loosen your `network`, `env` or `overload` floor, one extra line per key says so (`vajra: ignored .vajra.json network: it is looser than your configuration for claude`); see [user-config.md](user-config.md). `--verbose` prints the detailed lines listed in its option row instead. Headless mode prints its own one status line either way, as its row describes.

Agent state selection (`--agent` takes one name, a comma-separated list such as `claude,codex`, `all`, or `none`; a bad name exits 125 naming the valid choices):

- `--agent <name>` grants only that agent's state; a list grants exactly those agents'.
- `--agent all` grants every agent's existing state. It prints the cross-agent warning and creates nothing.
- `--agent none` grants no agent state.
- Without `--agent`, a command whose basename is `claude`, `opencode` or `codex` gets that agent's profile.
- A command whose basename is a shell (`sh`, `bash`, `zsh`, `dash`, `fish`, `ksh`), or any other command, gets no agent state.

The plain `vajra` shell takes the same `--agent` list (`vajra --agent claude,codex`). With no `--agent` it grants the agents installed on this machine — a binary on `PATH` (never one supplied by the project), or a state directory that already exists, the detection `vajra doctor` reports — falling back to every agent when none is detected, so it works with no tweaking. The startup lines name the scope (`agents: claude, codex (not granted: opencode); change with --agent …`, folded into the one quiet status line as `agents: claude, codex`), and `vajra why` prints the same line. Two or more granted agents can read each other's login, and the shell warns about that and points at the direct form. It creates nothing. The paths each profile grants are in [agents.md](agents.md).

A direct run creates the missing state directories only when it resolves exactly one agent: `vajra <agent>`, `--agent <name>`, or a command recognised by its basename. `--agent all`, `--agent none`, a shell command and any other command create nothing. It also makes the empty read-only config directory an agent makes itself at every start (OpenCode's `~/.config/opencode`: its `mkdir -p` would fail on the read-only home), which the view keeps read-only. It uses mode 0700, below the real home. It never creates a file such as `~/.claude.json`, refuses a symbolic link or a path outside home, and prints one line naming what it made. The plain shell does not do this, because it does not know which agent will start.

An override that is set to a relative path is ignored: the default directory is used, and Vajra prints one line naming the variable and the default (`vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~/.claude`). An override must be an absolute path.

## Environment variables at startup

The confined environment is built once in the outer Vajra process from the developer's environment, the policy's `env` key and the variables Vajra itself sets (see [project-policy.md](project-policy.md) for the key and every refusal; a refused `env` key is a startup refusal, exit 125 for `vajra run`). Vajra's own messages go to stderr only and never contain a variable's value:

- Passthrough mode (the default when a policy file omits the `env` key): if any variable still passed to the shell looks secret, one line such as `vajra: env: passing through 2 secret-looking variables: MY_TOKEN, NPM_TOKEN (values are not shown); see docs/project-policy.md to filter them`. Nothing is printed when none do. `deny` entries are removed in this mode too. The balanced default used when a project has no `.vajra.json`, and the proposal `vajra init --yes` writes, both set `"env": {"mode": "filtered"}`, so a fresh project filters by default and this line does not appear there; it still appears for a project whose own file sets passthrough (or omits `env`).
- Filtered mode: `vajra: env: filtered; kept K of M variables`, where `M` is the developer's original variable count. That counts line is printed in headless mode and with `--verbose`; the quiet interactive status line folds it into `env: filtered` instead. If `allow` kept anything secret-looking, a second line follows: `vajra: env: secret-looking variables kept by allow: MY_TOKEN`, and that one is a warning kept in every mode.

In filtered mode the granted agents decide which agent variables are kept, exactly as they decide agent state: `vajra <agent>` and an inferred `vajra run -- <agent>` keep only that agent's variables, a list keeps the union of its agents, `--agent all` keeps all three, `--agent none` keeps none, and the plain `vajra` shell keeps its granted (chosen or installed) agents'. Restricted-network proxy variables and the per-project cache variables keep the values Vajra computes in filtered mode.

### Startup timings (`VAJRA_TIMING=1`)

A program that starts one confined run per agent thread and per turn (T3 Code does) pays Vajra's startup every time, so where that time goes is measurable. With `VAJRA_TIMING=1` in the environment of the `vajra` command, a session writes one `vajra-timing:` line per startup phase to stderr — module loading (`imports`), the bubblewrap and network-namespace probes, policy resolution and project detection, the view plan and its Git scans, the egress proxy start, the activity baseline, and the inner guard process's own phases (`inner-imports`, `inner-relay-start`, `inner-guard-applied`) — each with its duration in milliseconds. The variable changes no decision and adds no output when unset; stdout stays the confined command's own. It is carried into the inner guard process the same way `VAJRA_ALLOW_DEGRADED` is, as one of Vajra's own environment values, so the env filter cannot strip it.

Two related startup costs are also on the record. The outer process reuses Node's compile cache when a validated one already exists — a 0700 directory under the state directory (`$XDG_STATE_HOME/vajra/compile-cache`, else under `~/.local/state`), owned by the user and never inside the project — and simply does without one when it cannot; `VAJRA_NO_COMPILE_CACHE=1` turns it off. The directory is created by the first session that gets as far as making its activity record, never at startup, so a refused command still creates nothing. The inner guard process never uses it, because the state directory is outside its view on purpose. And an interactive session starts its control page only after the first session is spawned, so loading the page's server module no longer stands between the terminal and the first prompt; if the page cannot start, the session runs without it with one warning line. The measurements behind both, and the rest of what changed about startup and very large projects, are in [performance.md](performance.md).

To measure whole runs rather than one phase, `packages/vajra/scripts/bench-startup.mjs` runs `vajra run --headless --no-notice --agent none -- true` repeatedly in a temporary project with a temporary `HOME` and reports the median and p90 wall time per case: network open vs the restricted default, no `.vajra.json` vs one, and a small project vs one of about 20,000 files (created by the script). `--runs N` sets the repetitions (default 20), `--timing` also prints the last run's `vajra-timing` phases per case, and naming cases (`small-restricted`, `large-open`, …) runs only those:

```bash
node packages/vajra/scripts/bench-startup.mjs --timing
```

## Kernel support

Before anything is created, Vajra checks that Landlock can enforce every right: ABI 3, Linux 6.2 or later. A kernel with an older ABI is refused (exit 125 for `vajra run` and the direct agent commands), and a kernel with no Landlock is always refused. `VAJRA_ALLOW_DEGRADED=1` in the environment of the `vajra` command lets a partly enforced kernel run with a `DEGRADED SANDBOX` warning. `VAJRA_TEST_LANDLOCK_ABI=<n>` makes Vajra behave as if the kernel had a lower ABI, for tests; it can only lower it. The details, and which systems have been tested, are in [support.md](support.md).

Two more startup refusals, also at 125 and before anything is created: a confined start as root (uid 0) is refused so Vajra's state is never created root-owned — `VAJRA_ALLOW_ROOT=1` opts in for a disposable root container — and on a non-Linux platform, or under a Node older than 22, every command refuses before loading anything else, saying what is supported instead. `vajra doctor` reports the root case as its User row; the other two it cannot reach, because the command itself will not start there.

## `vajra run`

```
vajra run [options] -- <command> [args...]
```

The options are the ones in the table above, plus `--agent <list|all|none>` (one name or a comma-separated list, as under Agent state selection above).

The command inherits stdin, stdout and stderr, so pipes and a non-interactive run work, and an interactive agent keeps the terminal when there is one. Vajra writes its own messages to stderr only; stdout carries the command's output. The exit code is the command's own, except:

| Exit code | Meaning |
|-----------|---------|
| 124 | `--max-processes`, `--max-disk` or overload protection stopped the session |
| 125 | Vajra refused to start or did not understand the command line: an unknown option before `--`, a missing command, an unknown `--agent`, an invalid `--preset`, a refused project (home itself, a parent of home, `/`, or a system directory; see above), no such project, a policy it cannot enforce, or another setup refusal |
| 128+*n* | The command was killed by signal *n* (for example 130 for SIGINT, 143 for SIGTERM) |
| 126 | the command was found but could not be executed |
| 127 | the command was not found |

An option before `--` must be one Vajra knows. An unknown one is a usage error: Vajra prints `vajra: unknown option '--bogus'` and the usage line to stderr, exits 125, and starts nothing. `vajra run` with no command, and `vajra run --` with nothing after it, are the same kind of usage error. An option after `--` belongs to the command and is passed through, even if it starts with `-`. `vajra <agent> [agent args]` also passes unknown flags through: Vajra's own flags must come before the agent name.

The top-level `vajra` command uses the same code: an unknown option (`vajra --bogus`) or an unknown word (`vajra nonsense`) is a usage error and exits 125. These are the vajra command's own codes:

| Exit code | Meaning |
|-----------|---------|
| 0 | the command succeeded, or help and version were printed |
| 124 | a session limit (`--max-processes`, `--max-disk`) or overload protection stopped the session |
| 125 | a usage error or a setup refusal (unknown option or command, missing command, unenforceable policy) |
| 126 | a directly started command was found but could not be executed |
| 127 | a directly started command was not found |

`vajra doctor` still exits 1 when the machine cannot run Vajra or a check row is a problem, and `vajra init` exits 1 when there is no terminal and no `--yes` or when the proposal is refused; those are outcomes of the command, not usage errors (a `--git` value other than `commit` is a usage error, 125, like every other bad option value). `vajra wrappers install`, `check` and `remove` likewise exit 1 on a refusal or a failed check (for example a real agent binary that is not on PATH, a symlink or non-wrapper file at the wrapper path, or a wrapper whose `--version` output differs from the real binary's); an unknown `wrappers` option, subcommand or `--agent` name is a usage error and exits 125 like the rest.

Three shared rules, verified by `test/cli-matrix.test.mjs`: repeating an option that takes a single value is not an error — the last one wins, exactly as a session option given before and after `run` does (the repeatable options `--allow-loopback`, `--publish`, `wrappers install --agent` and `opencode-broker --root` add their values instead); `--help` anywhere before `--` asks for help and wins over the surrounding words, exit 0 on stdout; and a stateful command with `HOME` unset or empty refuses at 125 (`HOME is not set; set HOME to your home directory …`) instead of silently falling back to the password entry's home — help, version, `completion` and `manpage`, which only print, still work without one. Every usage error names its own command's usage line on stderr, starts nothing, creates nothing, and writes nothing to stdout.

## `vajra init`

`vajra init` inspects the current project, then prints:

- the detected ecosystems;
- one row per proposed path, with its rights and the reason;
- the risks, including writable output folders, missing output folders, and secrets it would hide.

It writes `.vajra.json` only after a yes. The proposal is checked with the same policy parser and view planner used at shell startup; a proposal that could not start is refused before it is written.

Detection and output folders follow the one ecosystem table in [`packages/vajra/src/ecosystems/index.ts`](../packages/vajra/src/ecosystems/index.ts) — the same table that drives caches, toolchain homes and network presets (see [ecosystems.md](ecosystems.md)). A project is recognised by the table's `detect` file names or simple `*` globs (`*.csproj`, `requirements*.txt`) at the project root, and only when the matching name is a real file: a symbolic link is never followed, so a link to a file outside the project detects nothing. A root declaring several ecosystems (a monorepo) lists every detected label. Each detected ecosystem's existing output folders get the same `write` and `delete` rights the proposal has always given output folders. One table entry is a glob — C/C++ `cmake-build-*/` — and it is expanded only against real folders already at the root: each matching folder gets a rule, and when nothing matches the proposal names the pattern in its risks, gives it no rule, and never creates from a pattern. No policy path ever contains a glob.

The proposal is also workspace-aware. It reads the members declared by `pnpm-workspace.yaml` (`packages:`), `package.json` (`workspaces`, as an array or `{packages: [...]}`), `Cargo.toml` (`[workspace] members`), `go.work` (`use`) and `pyproject.toml` (`[tool.uv.workspace] members`); expands simple globs (`dir/*`, `dir/**` as one level, literal paths) against the real folders on disk, never following a symbolic link and never outside the project; and gives each member the same treatment as the root — its existing source folders and the existing output folders of the ecosystems detected in the member directory, each reasoned `(workspace member "packages/web", pnpm)`. The member directory itself, its manifest, and parents such as `packages/` get no write rule. At most 200 members are proposed, and when the cap is hit the risks say so. A workspace manifest that cannot be read in its simple form is ignored with a risk line, not guessed at. See [ecosystems.md](ecosystems.md).

The proposal includes a restricted network: `"network": {"mode": "restricted", "presets": [...]}` with the presets of every supported agent installed on this machine (found on `PATH`: `anthropic`, `opencode-go`, `openai` and `chatgpt` for Codex) plus each detected ecosystem's registry preset (for example `npm` for Node.js or `nuget` for .NET). It prints one informational line naming the hosts that list allows, and a written `.vajra.json` contains that `network` key. Restricted networking is also the built-in default when a file (or its absence) says nothing about the network, so `vajra init` is stating the default explicitly, not switching a session from open to restricted. Because the file now names a network, it states this project's own complete list: a host added later in your user configuration (`network.allow`, which adds to the built-in default) reaches this project only when it is also in the file's own `network.allow`, and your configuration floors the file's list (it can narrow it, never loosen it beyond your resulting effective list).

| Option | Effect |
|--------|--------|
| `--print` | Print the proposal and do not write |
| `--yes` | Write without asking; required when there is no terminal |
| `--force` | Replace an existing `.vajra.json` |
| `--git commit` | Add `"git": "commit"`; the only accepted value |
| `--create-output-dirs` | Create the missing build output folders of the detected ecosystems |

`vajra init` records the file it writes as trusted for this project (see [`vajra trust`](#vajra-trust)), so a proposal that asks for something looser than the defaults, such as `--git commit`, starts without a question: you asked for it. The proposal itself is restricted and filtered, so it asks nothing.

Without `--force`, an existing `.vajra.json` is kept; Vajra prints the differences (a changed `network` key is not among them) and exits 0. Answering no, and `--print`, also exit 0. Without a terminal and without `--yes`, nothing is written and the command exits 1.

The generated policy sets `"env": {"mode": "filtered"}`, so secret-looking host variables do not reach the confined shell unless the file is edited afterwards; it hides detected `.env` and `.env.*` files (not `.env.example`, `.env.sample` or `.env.template`), `secrets/` and `.secrets/` folders and root `*.pem`/`*.key` files with `"read": false`. When a hidden name is inside a folder the proposal would otherwise make writable, that folder is left read-only, because a hidden name cannot live inside a writable folder. When a secret is at the project root, the proposal does not give the root `create`.

`--create-output-dirs` creates the detected ecosystems' literal output folders from the same table when they are missing — for example `dist`, `build` and `coverage` for Node.js, `target` for Rust, `build`, `dist` and `__pycache__` for Python, `bin` and `build` for Go, and `bin` and `obj` for .NET — and then refreshes the proposal so the new folders have rules. Folders that an install or a tool makes are not created: `node_modules`, `out`, `venv`, `vendor` and every name starting with a dot. They get a rule only when they already exist. Glob entries are skipped: nothing is ever created from a pattern such as `cmake-build-*/`. A name that is already present as a symbolic link (live or dangling) is left alone — it is not created onto or through, and it gets no rule. With `--print`, it only says which folders it would create.

## `vajra doctor`

`vajra doctor` prints a checklist of the whole setup a developer depends on day to day — not only the kernel floor, but whether the default restricted network actually starts here, whether each known agent is installed, whether the T3 wrappers verify, and whether the activity record is private:

```
Vajra doctor

  ✔  Kernel      6.8.0-136-generic (linux)
  ✔  Landlock    enforced (ABI 4)
  ✔  Sockets     host abstract unix sockets: reachable while the network is open (needs Linux 6.12); a restricted network closes this
                 above ABI 3: ABI 4 tcp-port-rules: not used
  ✔  Bubblewrap  works (/usr/bin/bwrap)
  ✔  Network     isolation: works
  ✔  Config      /home/you/.config/vajra/config.json valid
  ✔  Restricted  restricted run of true: works (proxy, namespace and relay started in a throwaway project)
  ✔  Recording   exec tracing of true: works (a throwaway confined true with exec tracing on)
  ✔  Overload guard on (built-in defaults): grace 60s (source: built-in defaults); load warns at 2/core, acts at 4/core; memory warns under 15% available, acts under 5%; processes warn 800, act 3000; session memory no limit (source: built-in), session cpu no limit cores (source: built-in); disk growth limit 7.8 GiB (source: built-in defaults), session processes no limit (source: built-in defaults)
  ✔  claude      2.1.341 (Claude Code) (/home/you/.local/bin/claude); state present: /home/you/.claude
  ℹ  opencode    not installed (no opencode on PATH); state /home/you/.local/share/opencode missing
  ✔  Plain shell the plain `vajra` shell grants: claude (not installed: opencode, codex)
  ℹ  T3 wrappers none in /home/you/.local/share/vajra/wrappers
  ✔  Activity    /home/you/.local/state/vajra/activity (mode 0700); 3 sessions recorded
  ✔  Dashboard   /home/you/.local/state/vajra/control (mode 0700); socket path fits (54 of about 100 bytes)

ok: Vajra can run on this machine.
```

Every row is `ok`, a `problem` (✘, with the cause and the exact fix named under it — never a stack trace), or `info` (ℹ). A passing row always takes one line; only a problem row takes the extra cause and `Fix:` lines. The rows are:

- **Kernel, Landlock, Bubblewrap, Network, Config** — the original floor. The Network row is the probe for a private network namespace, which restricted mode needs. The Config row names your user configuration file (see [user-config.md](user-config.md)): `valid`, `not present`, or the refusal reason startup would give — an invalid user config is a doctor failure, because every startup would refuse.
- **Sockets** — whether host abstract unix sockets (X11, a D-Bus session bus) are reachable from an open-network shell, and the Landlock levels above the ABI 3 floor with whether Vajra uses each: ABI 4 TCP port rules are **not used** (the namespace and egress proxy restrict TCP instead), ABI 5 device-ioctl rules are not used, and ABI 6 abstract-socket scoping — the feature behind this row — **is used** when the kernel has it (Linux 6.12+). ABI 7 (audit-log control) and ABI 8 (pathname-socket scoping/tsync) are likewise listed and not used, so a newer kernel never looks more confined than it is.
- **Restricted** — restricted networking end to end: the namespace probe, a real start of the egress proxy, and a throwaway restricted `vajra run --headless --network restricted -- true` in a temporary project with its own temporary `HOME`/XDG directories — the same path every restricted session takes, and the default since restricted mode became the default. A machine where that default would fail to start (a Unix socket path too long, a namespace refused by AppArmor, the relay failing to bind) says so here first, with the cause and the fix. The probe changes no real state, makes no connection (`true` dials nothing and nothing is allowlisted), and removes its temporary tree afterwards.
- **Recording** — command recording, probed with one tiny confined `true` started the way a session starts it (`vajra run --headless --trace-exec --network open -- true` in a throwaway project, killed at a short deadline). If exec tracing cannot start here the row is `info` — sessions will run without recording commands, confinement unchanged — never a problem, because a session whose tracer cannot start degrades to untraced and says so on stderr.
<- **Overload guard** — overload protection (see [overload.md](overload.md)): `ok` with the effective defaults — grace, load, memory and process thresholds, any session memory/CPU limit, the effective disk growth cap (from the free space now present, when nothing sets it) and any session process limit — and where they come from (the built-in defaults, your configuration's `default` section, or `disabled` for a disk cap set to `0`, which every launch inherits); `info` when your configuration turns the guard off. In `--json` the row's `data` carries `enabled`, `graceSeconds`/`graceMs`, the load/memory/process thresholds, `maxMemory`/`maxMemoryBytes`, `maxCpuCores`, `maxDisk`/`maxDiskBytes`/`maxDiskSource`/`maxDiskDisabled`, `maxProcesses`/`maxProcessesSource`, a `limits` object with the same values, and `source`/`sources` naming where each came from. No existing row or key changes.
- **Cgroups** — whether cgroup2 kernel limits (`--cgroup-dir`, see [overload.md](overload.md#kernel-limits-with-cgroup2---cgroup-dir)) can be used here: a cgroup2 mount, a writable delegated parent (this process's own cgroup, then its ancestors up to the first that qualifies), and cpu, memory and pids enabled for a child cgroup there. `ok` names the parent it found; otherwise `info` with the reason — never a problem, because cgroup enforcement is opt-in and the polling guards run either way, and nothing changes on a machine without delegation. A launch that names a parent still verifies each limit it applies and refuses (125) when one cannot be applied; this row reports what the machine offers. In `--json` the row's `data` carries `available`, `mountPath`, `parentDir`, `ownCgroupDir`, `controllers`, `subtreeControllers` and `missingControllers`.
- **claude, opencode, codex** — one row per known agent: whether it is on `PATH`, its first `--version` stdout line (run with a 5-second timeout, display variables removed, stderr never shown, and never a model call), and whether its primary state directory exists (a missing one is created on the first direct run). An agent that is not installed is `info`, not a failure; an installed agent whose `--version` fails or times out is a problem naming the reinstall/update fix.
- **Plain shell** — one summary line after the agent rows naming what the plain `vajra` shell grants by default, from the same installed-agent detection as the shell itself (`the plain \`vajra\` shell grants: claude, codex (not installed: opencode)`); when no agent is detected the shell grants every agent, and the line says so.
- **T3 wrappers** — when wrappers exist in the default wrapper directory (`$XDG_DATA_HOME/vajra/wrappers`, else `~/.local/share/vajra/wrappers`), each is verified the same way `vajra wrappers check` verifies it (marker, executable regular file, the exact confined exec form, this build's launcher, embedded paths present, and `--version` stdout byte-identical to the real binary's), one row per wrapper. When none exist there is one `info` line saying how to install them (`vajra wrappers install`).
- **Project file** — present only when this directory's project has a `.vajra.json` whose looser keys are being ignored until you trust it (`info`, never a problem): the ignored keys and the command that reviews them (`vajra trust`). No other directory has this row. In `--json` the row's `data` carries `project` and `ignoredKeys`.
- **Activity** — the activity directory (`$XDG_STATE_HOME/vajra/activity`, else `~/.local/state/vajra/activity`) is a real directory with mode `0700`, or does not exist yet and will be created `0700` on the first session; a symbolic link or a looser mode is a problem (the fix names the `chmod 700` or the link to remove yourself), and the row shows how many sessions are recorded. Doctor only reads it.
- **Dashboard** — the dashboard's control directory (`$XDG_STATE_HOME/vajra/control`, else `~/.local/state/vajra/control`): a real directory owned by this user with mode `0700`, or not present yet and created `0700` on the first session, and a session socket path under it (`<pid>.sock`) that fits the roughly 100-byte Unix limit. A symbolic link, another user's directory or a looser mode is a problem with the exact fix; a path that does not fit is only `info` with the fix to shorten `XDG_STATE_HOME`, because the session still runs — the dashboard just cannot control it.

`vajra doctor` runs each agent's `--version` outside the sandbox, so it never runs one found inside the current project (a repository's `node_modules/.bin`, a direnv `PATH_add`): the row says so, and a copy of the agent later on `PATH` is used instead. Each probe is killed with `SIGKILL` at its deadline. `vajra doctor` does not read the project policy file, reads no credentials, makes no network call except to loopback, and changes no state: the fixes it names are for the developer to run, except under `--fix` below.

| Exit code | Meaning |
|-----------|---------|
| 0 | Vajra can run here and no row is a problem (info rows do not count); with `--fix`, nothing is left to fix |
| 1 | it cannot, or a setup row is a problem |
| 125 | bad options (`--json` combined with `--fix`) |

`vajra doctor --fix` shows each kernel/bubblewrap problem, the exact commands that would repair it, and asks before running them. Some commands use `sudo`. With no terminal it asks nothing and runs nothing. It checks again afterwards. The setup rows (Restricted, Recording, agents, wrappers, Activity, Dashboard) have no repair `--fix` runs for you — they are not machine repairs it can make safely unattended — so under `--fix` they are reported with their exact fixes for you to run; if only setup rows are problems, `--fix` says there is nothing it can run and still exits 1.

### `vajra doctor --json`

`--json` prints the same checklist as structured data, for scripts and for T3-style hosts, and nothing else on stdout. The shape is stable — rows are always in display order and always carry the same keys, with `detail`/`fix` set to `null` rather than omitted when absent:

```json
{
  "ready": true,
  "enforced": true,
  "kernel": "6.8.0-136-generic",
  "platform": "linux",
  "landlockAbi": 4,
  "rows": [
    { "id": "kernel", "name": "Kernel", "status": "ok", "text": "6.8.0-136-generic (linux)", "detail": null, "fix": null, "data": { "kernel": "6.8.0-136-generic", "platform": "linux" } },
    { "id": "sockets", "name": "Sockets", "status": "ok", "text": "host abstract unix sockets: reachable …", "detail": "above ABI 3: ABI 4 tcp-port-rules: not used", "fix": null, "data": { "abi": 4, "features": [{ "abi": 4, "feature": "tcp-port-rules", "used": false, "note": "…" }] } },
    { "id": "restricted-network", "name": "Restricted", "status": "ok", "text": "restricted run of true: works …", "detail": null, "fix": null, "data": { "probe": "vajra run --network restricted -- true (throwaway project)" } },
    { "id": "agents.claude", "name": "claude", "status": "ok", "text": "2.1.341 (Claude Code) (…/claude); state present: …", "detail": null, "fix": null, "data": { "agent": "claude", "binary": "claude", "installed": true, "path": "…/claude", "version": "2.1.341 (Claude Code)", "stateDir": "…/.claude", "stateExists": true } },
    { "id": "wrappers.claude", "name": "T3 claude", "status": "ok", "text": "…/wrappers/claude/claude: --version matches …", "detail": null, "fix": null, "data": { "dir": "…", "path": "…", "agent": "claude", "realBinary": "…" } },
    { "id": "activity", "name": "Activity", "status": "ok", "text": "…/activity (mode 0700); 3 sessions recorded", "detail": null, "fix": null, "data": { "path": "…", "exists": true, "mode": "700", "symlink": false, "sessions": 3 } }
  ],
  "problems": [
    { "id": "bubblewrap-apparmor", "message": "…", "fix": "…", "manual": null }
  ]
}
```

`status` is one of `ok`, `problem`, `info`. `ready` is true exactly when no row is a `problem` and the kernel/bubblewrap `problems` list (the `--fix` repairs, each with a `fix` title or a `manual` instruction, the other being `null`) is empty. Row `data` by id: `kernel` `{kernel, platform}`; `landlock` `{abi, filesystem}`; `sockets` `{abi, features}` (each `{abi, feature, used, note}`); `bubblewrap` `{path}`; `network` `{works}`; `config` `{ok}`; `restricted-network` `{probe}`; `command-recording` `{probe, tracingAvailable}` (`tracingAvailable` is false on the `info` row); `overload-guard` `{enabled, graceSeconds, graceMs, loadWarnPerCore, loadHardPerCore, memoryWarnFreeFraction, memoryHardFreeFraction, processesWarn, processesHard, maxMemory, maxMemoryBytes, maxCpuCores, source, sources}`; `cgroup` `{available, mountPath, parentDir, ownCgroupDir, controllers, subtreeControllers, missingControllers}`; `agents.<name>` `{agent, binary, installed, path, version, stateDir, stateExists}` (`path`/`version` are `null` when not installed); `agents.shell` `{granted, installed, notInstalled, fallback}` (profile names; `fallback` is true when no agent was detected and every agent is granted); `wrappers` `{dir, wrappers: []}` when none exist, else `wrappers.<agent>` `{dir, path, agent, realBinary}`; `activity` `{path, exists, mode, symlink, sessions}` (`mode` is the three-digit octal string, or `null` when absent or a link); `dashboard-dir` `{path, dir, exists, mode, symlink, socketPath, socketPathBytes, socketLimitBytes, fits}`. The exit code is the same as without `--json`.

## `vajra bugreport`

```
vajra bugreport [--session <session>] [--output <file>] [--json]
```

`vajra bugreport` writes one Markdown support bundle to read, trim and attach to a GitHub issue. By default the file is `vajra-bugreport-<timestamp>.md` in the current directory; `--output <file>` names another path (its directory must exist). The file is created mode `0600` and refuses to overwrite an existing file or write through a symbolic link. On success the command prints the file's path and three reminder lines — read the file first, remove anything private to you, then attach it to the issue. With `--json` it prints one JSON object instead (`{"path": ..., "sessionIncluded": ..., "truncated": ...}`); the file is still Markdown.

The report holds, in order:

- **System** — the Vajra version, the Node version, the kernel release, the distro (`/etc/os-release` `ID` and `VERSION_ID` only), the architecture, the Landlock ABI, the bubblewrap version (the first line of `bwrap --version`, with where it was found), and whether cgroup v2 delegation is available here (`yes` or `no`).
- **Doctor** — the same rows `vajra doctor --json` prints (status, text, detail, fix and the structured `data`), gathered by the same collector, plus the doctor problems. The three rows whose probe would start a session — Restricted, Recording and the T3 wrappers verification — are `info` rows marked skipped, because gathering a bundle must start no session; run `vajra doctor` for those rows. Everything else (the kernel floor, bubblewrap and namespace probes, each agent's `--version`, the overload guard, cgroups, the activity and dashboard directories) is measured as doctor measures it.
- **Policy and limits** — for the current project: the effective policy source (`.vajra.json`, or the in-memory preset when there is no file, naming a user-configuration preset when that is where it came from), the top-level keys a `.vajra.json` writes, the effective network, git and environment modes, any configuration-floor notes, the effective disk growth limit and session process limit with the source of each (flag values never apply here, so `project`, `user config` or `built-in defaults`, or `disabled`), and the effective overload guard (on or off, session memory and CPU limits, grace). Policy values themselves are never included.
- **Session** — the session named by `--session <session>` (an id, a name, a unique prefix of either, or `last`), or the last recorded session when none is named and one exists: the same sanitised Markdown `vajra activity export` renders — header with agent, command, policy source and exit code, files changed, hosts reached and refused, traced commands redacted, denied file attempts with their deciding rule, and notes. The summary is capped at 65536 bytes and the whole report at 262144 bytes; a cut says so in the file where it happens.

Privacy is applied to the whole finished text, not part by part: the project path becomes `<project>`, the home directory becomes `~`, the user and host names become placeholders, values of environment variables whose names look private (and other long generated-looking environment values) are replaced wherever they appear, private-looking values collected from the policy file are replaced too, well-known credential shapes and `name=value` pairs keep only their names, passwords inside URLs are removed, and terminal escapes become visible `\xNN` text. No file contents and no environment values are included. Read the file before sharing it anyway, and remove anything private to you.

A part that cannot be gathered — no bubblewrap on `PATH`, no `/etc/os-release`, a project directory Vajra would refuse, an unreadable activity record, an unknown `--session` — becomes a plain one-line note in the file naming what is missing, and the command still writes the report and exits 0. It works with no recorded session and no state directory, and it starts no session.

| Exit code | Meaning |
|-----------|---------|
| 0 | the report was written (parts that could not be gathered are notes in the file) |
| 1 | the report file could not be written (it exists, is a symbolic link, or its directory is not writable) |
| 125 | bad options (an unknown option, an empty `--session` or `--output` value, an extra argument) |

## `vajra why`

```
vajra why [--agent <list>] [--network open|restricted] [--json] <path>
vajra why [--agent <list>] [--network open|restricted] [--json] <host>:<port>
```

`vajra why` answers, without starting a session, what a confined agent would be allowed to do with one path or one host in the current project, and which rule decided it. The policy is resolved exactly as a real launch resolves it (`loadLaunchPolicy`: `.vajra.json`, your user configuration, the agent profile and the default restricted network). The argument is read as a host when it matches `host:port` and is not an existing path, so a file actually named that way is still answered as a path. A host:port attempt whose port is missing or not a number, with an empty, `localhost` or dotted host (`example.com:`, `example.com:banana`, `:443`), is a usage error (125) rather than a path answer; a colon in a plain file name (`a:b`) is still judged as a path.

For a path it prints whether the path is visible in the shell, readable and writable — or hidden/masked — and the deciding rule: the `.vajra.json` entry (directly or by inheritance from a folder), a secret mask (`read: false` on a secret-looking name, which removes the name from the view entirely), an agent profile grant for that agent's own directories, a user-config grant, a system default (for example `/usr` read-only), or `not granted (deny by default)`. Project paths are judged with the same view plan and project rights the launcher uses, so the answer matches what a session would start with. Paths outside the project are judged by a separate list of rules, which is wrong in two known cases: with `~/.local/bin` (or another `bin` folder one level below home) on `PATH` it calls everything beside that folder readable, although a session does not contain it, and it calls `~/.rustup` not granted, although a session can read it. `--agent <list>` answers for those agents' launch (`claude`, `opencode`, `codex`, a comma-separated list of them, `all`, or `none`) instead of a plain shell, which grants the installed agents (every agent when none is detected). Either way the printed answer ends with the scope line (`agents: … (not granted: …); change with --agent …`).

For a host it prints `allowed` or `refused` under the resolved network and the preset, project entry or user-configuration entry that allowed it — a host from your configuration is named as added by your configuration (`network.allow`). A refusal also prints the line a session denial already uses — `vajra config set <agent> network.allow <host>:<port>`, which adds the host to the restricted default; see [Your `network.allow` adds to the default](user-config.md#your-networkallow-adds-to-the-default). `--network open|restricted` answers for that mode for this question only, replacing every other source, exactly as it does for a run.

`--json` prints the same answer as structured data with stable keys: a path answer carries `kind`, `target`, `path`, `project`, `agent`, `visible`, `readable`, `writable`, `creatable`, `hidden`, `masked`, `allowed`, `rule` and `source`; a host answer carries `kind`, `target`, `host`, `port`, `agent`, `networkMode`, `allowed`, `rule`, `source` and `hint` (the remedy line, or `null` when allowed). Every path and host is printed through the terminal sanitizer, so a name containing escape sequences cannot act on your terminal.

| Exit code | Meaning |
|-----------|---------|
| 0 | allowed, or the path is visible |
| 1 | refused, or the path is hidden |
| 125 | a usage error (missing or extra argument, unknown `--agent`, invalid `--network` or `host:port`), or a policy a launch would refuse |

When the current project's `.vajra.json` has keys that are looser than the defaults (or than your configuration) and you have not trusted that exact file, the answer is from the policy a start would run, which leaves those keys out, and `vajra why` says so on stderr with the same one line a start prints (`vajra: ignored .vajra.json network, env: looser than the built-in defaults; …: vajra trust`).

## `vajra config`

```
vajra config path
vajra config show [--agent <name>]
vajra config validate
vajra config set <agent|default> <key> <value>
vajra config unset <agent|default> <key> [value]
```

This is the only command that writes your user-level configuration (`$XDG_CONFIG_HOME/vajra/config.json` when that variable is an absolute path, else `~/.config/vajra/config.json`); see [user-config.md](user-config.md) for the file, precedence over and under `.vajra.json`, the network/env floor, and grants. `path` prints the file's path. `show` prints the effective settings for one agent after merging `default` and that agent's section, each line naming its source (`agents.claude`, `default`, or `built-in`); with no file it prints the built-in defaults, and it never prints an environment variable's value. For the network it prints the resolved mode and host list a session would run — `network.mode: restricted (built-in default)` where nothing is set — with the built-in hosts and your added `network.allow` hosts on separate lines and the resulting effective hosts after them. `validate` exits 0 when the file is valid or absent and 125 with the refusal reason when startup would refuse it. `set` accepts only `preset`, `network.mode`, `network.preset` (adds), `network.allow` (adds), `env.mode`, `env.allow` (adds), `env.deny` (adds), `grants.read` (adds), `grants.write` (adds), `overload.maxMemory`, `overload.maxCpu`, `overload.graceSeconds`, `overload.enabled` (`true`/`false`, unsettable like the others), `limits.maxDisk` (a size, or `0` for off) and `limits.maxProcesses` (a whole number of at least 1); adding a preset/host or an env allow implies the restricted/filtered mode when none is set yet. `show` prints the four `overload.*` lines with their sources (built-in defaults when unset: enabled, no memory/CPU limit, grace 60) and the two `limits.*` lines (the configured disk cap or the built-in default sized from the free space here, and the process limit or `none`, each with its source). A `network.allow` entry adds to the built-in default list (an explicit `network.presets` list defines the base instead, and an explicit `network.mode: open` opens); see [user-config.md](user-config.md#your-networkallow-adds-to-the-default). Writes are atomic, validated with the startup loader before replacing, mode `0600` in a `0700` directory, refuse to follow a symlink at the config path, and keep unrelated content. `unset` removes a key, or one list entry when a value is given. An unknown agent (the accepted names are `claude`, `opencode`, `codex`, `default`), an off-whitelist key, or a value startup would refuse is exit 125 and leaves the file untouched.

## `vajra activity`

```
vajra activity [list | show [id|last] [--json] | suggest [id|last] | tail [id|last] | export <id|last> [--format md|json] [--output <file>] [--force] | prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]]
```

What each agent session did: the project files it changed, the hosts it reached (when the network is restricted or learning), and settings to consider. The list also shows the total size of the whole record. Sessions are recorded automatically under `$XDG_STATE_HOME/vajra/activity`, private to you and invisible to the confined shell. See [activity.md](activity.md).

`export` writes one session (by id, by name, by a unique prefix of either, or `last`) as a shareable report: Markdown by default — header (name, agent, command, start/end/duration, exit code, policy source, network mode), files changed as a table, hosts reached and refused with counts, traced commands, file operations and the file attempts Vajra's policy evaluation denied (with the deciding rule and fix for each) only for a traced session, and notes — or, with `--format json`, one stable object whose keys are documented in [activity.md](activity.md). Command lines are redacted again on the way out, and Markdown escapes every recorded string so a hostile name cannot break a table or inject markup. `--output <file>` writes mode `0600` and refuses to overwrite an existing file without `--force`; without `--output` the report goes to stdout. An unknown or ambiguous session exits 1, a usage error exits 125, and an overwrite refusal exits 1 with the existing file untouched.

`prune` removes recorded sessions, oldest first, printing each one and the reason it was selected: `--keep <n>` keeps at most *n* sessions (default 200), `--older-than <days>d` removes sessions ended more than that long ago (default `30d`), and `--max-size <size>` keeps the total under a size such as `500M` (default 500 MiB); a limit not named still applies at its default. The same defaults are applied automatically when a session starts. `--dry-run` prints what would be removed and removes nothing. A session still running is never removed, and nothing that is not a recognisable session directory is touched. See the Retention section of [activity.md](activity.md).

## `vajra status` and `vajra stop`

```
vajra status [--json]
vajra stop <session|all> [--force]
```

`vajra status` lists the confined sessions running now, one row per session, built from the activity record cross-checked against `/proc`. Each row shows the session id (the same id `vajra activity` prints, and the one `stop` takes), the session's name (see `--name` above; a record written before names shows the derived `<agent-or-shell>@<project folder>`, or `-` when even that cannot be derived), whether it is `running` or `stale`, the outer `vajra` process's pid, its age and start time, the agent (or `-`), the project, the network mode with the allowlist size when restricted (`restricted allowlist=3`), whether it is headless, and the directly started command with secret-looking values redacted. A session whose record says running but whose outer process is gone — crashed, or killed with SIGKILL so no end mark was written — is shown as `stale`, not running. Sessions that already ended are history and are not listed. With no such sessions it prints one line, `No confined sessions are running.`, and exits 0. After the rows, each running session gets an on-demand line for its control page — `control page <name>: http://127.0.0.1:<port>/#token=…`, the one place the address is shown since startup no longer prints it — taken from the session's own private panel record and shown only when that record's pid still verifies as the session's vajra process (same owner, command line and start time) and its port still answers; a headless session has none. A running session that was refused a host (or could not reach an allowed one) also gets one line per host: `refused <name>: <host>:<port> (<reason>) — denied ×N` (with `failed ×N` for hosts that failed instead), its reason shortened to the same one phrase the terminal denial line uses, so what was refused and why is visible in seconds from any terminal without opening anything over the agent's screen. The last line is always the dashboard, verified as `vajra ui` verifies it (its recorded pid is still that vajra process and its port still answers): `dashboard: http://127.0.0.1:<port>/ (vajra ui)` when one is running, else `dashboard: not running (start it with vajra ui)`. The dashboard token is never printed. When the project in the current directory has a `.vajra.json` whose looser keys are being ignored until you trust it, one more line follows it: `project: .vajra.json keys ignored until trusted: network, env (review and apply them with: vajra trust)`. The `RULES` column says `changed` when the rules on disk differ from the ones the session started with or last applied (restart it to apply them: `vajra restart`), `current` when they match, and `-` when that cannot be said (an older record); `--json` carries it as `rulesChanged`.

Fields recorded before they were kept (the command, headless, the allowlist size) show as `-` in text and `null` in JSON. Recorded text is untrusted, so every printed string passes through the terminal sanitizer the activity record uses.

`--json` prints `{"sessions": [...], "dashboard": {"running": <bool>, "port": <number|null>}}` where each session entry carries `id`, `name` (the stored name, or the derived default for an older record, or `null`), `state`, `project`, `agent`, `command` (the redacted argv array, or `null` for a plain shell), `startedAt` (ISO time), `ageMs`, `age`, `network`, `allowlistSize` (a number when restricted, else `null`), `pid`, `headless`, `controlPage` (the running session's full control-page address, or `null` when it has none that verifies) and `refusedHosts` (the running session's refused and failed hosts as `{host, port, denied, failed, reason}`, `reason` the first refusal's full words or `null`; empty for a session with none). The `dashboard` port is `null` when none is running, and the dashboard token is never in the JSON.

`vajra stop <session>` sends SIGTERM to the session's outer `vajra` process — the same path a parent's SIGTERM takes, so the agent's own cleanup runs — waits up to 10 s, and reports whether it stopped. With `--force`, a session still running after that wait gets SIGKILL. `vajra stop all` stops every running session. A stale one is reported on stderr and skipped: it is not signalled, and it counts neither as stopped nor as failed. With no running session to stop, the command fails. The session may be a full id, a unique prefix of one, a session name, or a unique prefix of a name, as in `vajra activity`; an ambiguous name is an error listing the candidates.

Before signalling anything, `stop` verifies from `/proc` that the recorded pid is still the same process: same owner as you, still a `vajra` process (its command line), and the same start time (`/proc/<pid>/stat` field 22) recorded when the session started — so a pid the kernel has since reused for something else is never signalled. A record written before start times were kept cannot be verified that way and is refused rather than guessed.

| Exit code | Meaning |
|-----------|---------|
| 0 | the session stopped (or, with `all`, every listed session stopped) |
| 1 | no session to stop, an unknown or stale session, a refusal (not your process, not a vajra process, a reused pid), or the session was still running after the wait; nothing is signalled on a refusal |
| 125 | a usage error (missing or extra argument, unknown option) |

## `vajra ui`

```
vajra ui [--port <n>] [--open] [--new] [--stop]
```

`vajra ui` serves one local dashboard page over every recorded session — running and stale first, then recent ended ones, at most 100 — where each session otherwise serves only its own control page. It listens on `127.0.0.1` (a free port, or `--port <n>`), prints `vajra: dashboard: http://127.0.0.1:<port>/#<token>` (the token is in the fragment and is sent as a Bearer token on every API call, with the same Host, Origin, CSP, `no-store`/`nosniff` and 8 KiB JSON-body protections as the control page; see [dashboard.md](dashboard.md)), optionally opens it in a browser with `--open`, and stays up until Ctrl-C. While it runs it records itself in `$XDG_STATE_HOME/vajra/ui.json` (mode `0600`; removed on a clean exit), so a second `vajra ui` prints `vajra: dashboard already running: http://127.0.0.1:<port>/#<token>`, starts nothing and exits 0 (opening the running one with `--open`); a stale record (dead or reused pid, or a port that no longer answers) is removed and a fresh dashboard starts. `--port <n>` for a different port than the running dashboard's starts nothing, says where the running one is and exits 1. `--new` forces a second dashboard that does not write the record. `vajra ui --stop` SIGTERMs the recorded dashboard after verifying its pid as `vajra stop` does, exits 0 when it stops, and exits 1 saying it is not running when there is none. The left list filters by project, agent or name; the right detail shows Timeline, Overview, Commands, Network, Files and Notes tabs refreshed every 2 seconds, with a copyable `vajra config set <agent> network.allow <host>:443` line for each refused host. Its writes are a **Stop session** button (with in-page confirmation) reusing `vajra stop`'s verified stop, a restart button, and — for a session it can control — **Allow now** and **Apply**, forwarded to that session's own control page, which checks and writes them; rights, git and environment edits stay on the session's own page. With no sessions it shows an empty-state message. Exit codes: 0 on Ctrl-C, on finding the running dashboard, or on a successful `--stop`; 1 when the port cannot be taken, when `--port` conflicts with the running dashboard, or when `--stop` finds none; 125 for a usage error (bad `--port`, unknown option, extra argument).

## `vajra restart`

```
vajra restart [session]
```

Asks a running session to restart, the same restart the control page's **Apply and restart shell** does: the rules on disk are read again, the agent is resumed with its own "continue the last session" option, and the session keeps its `vajra` process. Use it after editing `.vajra.json` by hand. With no argument it means the one running session in the current project (found from the activity record, cross-checked against `/proc`); with several it lists them and asks which, and a session id or unique prefix works from any folder.

It signals only a verified session, with the checks `vajra stop` makes: owned by you, still a `vajra` process, and started when the record says, so a reused pid is never signalled. A headless session has no restart loop and is refused. The signal is SIGUSR2 (SIGUSR1 is Node's debugger signal). Exit codes: 0 restart requested, 1 unknown, stale, headless, several candidates or refused, 125 usage error.

## `vajra undo`

```
vajra undo [--list] [--steps <n>] [--yes]
```

Every edit on the control page saves the `.vajra.json` text it replaces first, under `$XDG_STATE_HOME/vajra/policy-history/<project>/` (else `~/.local/state/vajra/policy-history/<project>/`), mode `0600` in a `0700` directory the confined shell cannot see; only the newest 20 copies are kept, and a copy equal to the newest one is not saved again. Saving is best effort: if the history cannot be written the edit still applies, with one warning, and that edit simply cannot be undone.

- `--list` prints the saved copies newest first, each with its time and a one-line summary of what restoring it would change from the file now (which top-level keys and which `paths` rules differ), and restores nothing.
- With no `--list`, `undo` restores the copy `--steps <n>` back (default 1: the text the last edit replaced). It shows the same summary and asks for confirmation; `--yes` restores without asking, and with no terminal and no `--yes` it refuses and changes nothing, as `vajra init` does. The current text is saved as a copy first, so an undo is itself undoable.
- The restore goes through the same validation as a page edit: the text is written back with the same temporary-file-and-rename replace, recorded as trusted (so a session that began without a policy file does not move the restored file aside as one the confined command planted), then checked with the policy loader and the view planner. A copy that can no longer start — for example one naming a folder that has since been deleted — is refused, the text that was there is put back, and the file is left unchanged.
- The project is the current directory, refused when it is the home directory or a system directory, and a `.vajra.json` that is a symbolic link is never followed.

A running session is not changed by an undo; it keeps the rules it started with until it is restarted, which `vajra restart` does from any terminal.

| Exit code | Meaning |
|-----------|---------|
| 0 | restored, listed, or the restore was declined at the prompt |
| 1 | nothing to restore, refused (no terminal, home or system project, a link at `.vajra.json`), or a saved copy that cannot start |
| 125 | usage error (a bad or zero `--steps`, an unknown option, an extra argument) |

## `vajra trust`

```
vajra trust [--yes] [--agent <list>] [--project <dir>]
vajra trust --revoke [--project <dir>]
vajra trust --list
```

A cloned repository's `.vajra.json` cannot loosen Vajra's protections by being there. The keys that are looser than the floor (your own configuration where you set the key, the built-in balanced default where you did not) apply only for a file you trusted for this project: `network` open or with hosts beyond the agent's model API and the project's registries, `env` passthrough (including a file that omits `env`) or extra `allow` entries, `git` commit mode, an overload grace longer than the built-in 60 s or above your limits, a disk cap above the default or off, and a process limit above yours. A file that is no looser on every key is applied as written and never asks. The definition per key is in [user-config.md](user-config.md#precedence-and-the-floor); the reasoning is in [threat-model.md](threat-model.md).

`vajra trust` with no option judges the `.vajra.json` of the current project (the folder, or `--project`) for a plain `vajra` shell (the agents installed here) or, with `--agent`, for that launch, prints each looser key in one plain line (`network: open — the agent can reach any host`) and asks `Apply these for this project? [y/N]`. A yes records the SHA-256 of the file's bytes for the project's real path in `$XDG_STATE_HOME/vajra/project-trust/` (mode `0700`/`0600`, written by staged rename, outside the project); the looser keys then apply at the next start (a running session keeps its rules until it restarts), until the file changes by even one byte, which revokes the consent. `--yes` answers yes without asking (it still prints the keys), which is what a script or a headless wrapper needs; with no terminal and no `--yes` nothing is trusted and the command exits 1. A file with no looser key says there is nothing to trust. A `.vajra.json` that is a link, a pipe or larger than 1 MiB cannot be trusted.

`--revoke` removes the project's record; `--list` prints the trusted projects (paths shown with `~`), newest first. `--list` cannot be combined with other options, nor `--revoke` with `--yes` or `--agent`.

The same question is asked, once, by `vajra`, `vajra <agent>` and `vajra run` on a terminal (stdin and stdout) before the session starts, and again on a restart only if the file changed after a no. Without a terminal, with `--headless`, or inside a wrapper, nothing is asked: the looser keys are dropped with one stderr line naming them and the command to run. `vajra init` and a save of `.vajra.json` on the control page or by `vajra undo` record the new text as trusted when it replaces no file or a trusted one; a file the confined command writes is never trusted. `vajra why`, `vajra status` and `vajra doctor` say when the current project's file has looser keys being ignored.

| Exit code | Meaning |
|-----------|---------|
| 0 | trusted, revoked, listed, already trusted, nothing to trust (no file, or no key looser than the floor), or answered no |
| 1 | refused: no terminal and no `--yes`, a file that cannot be trusted, or the state directory cannot be written |
| 125 | usage error, or a policy a start would refuse |

## `vajra wrappers`

```
vajra wrappers install [--dir <path>] [--agent <claude>]... [--force]
vajra wrappers check   [--dir <path>]
vajra wrappers remove  [--dir <path>]
vajra wrappers print   [--dir <path>]
```

`vajra wrappers` generates the small wrapper scripts that make confining the agents T3 Code starts a one-command setup (see [t3-integration.md](t3-integration.md)). A generated wrapper execs `vajra run --headless --no-notice --allow-parent-loopback --agent <agent> -- <real agent binary> "$@"` — headless keeps stdout pure and disables the restart loop, `--no-notice` leaves the agent's argv exactly as T3 passed it, and `--allow-parent-loopback` lets the agent reach T3's own MCP endpoint and ends the session when T3 is gone — so every agent T3 starts for a thread is confined to that thread's worktree. The command only ever creates, checks and removes files under its `--dir`; it never reads or changes any T3 settings file.

| Subcommand | What it does |
|------------|--------------|
| `install` | Write `<dir>/<agent-id>/<exe-name>` for each requested agent (default: every supported agent found on `PATH`; one that is not installed is skipped with a line saying so, and naming `--agent` asks for exactly that agent): `claude` for Claude. Mode 0755, written atomically (a temporary file in the same directory, renamed over the target). |
| `check` | For each installed wrapper, run it with `--version` (20 s timeout, no stdin) and compare its stdout byte for byte with the real binary's `--version` output; stdout must contain nothing else, while stderr is reported but allowed. It also verifies the wrapper is executable and marked, that the absolute launcher and real-binary paths embedded in it still exist, and that the command in it is exactly the confined form `install` writes, with this build's launcher. Exits 0 only when every wrapper passes. Run this after installing or updating an agent: it is the check that stops a broken wrapper from taking T3's provider offline silently. |
| `remove` | Remove only files carrying the `# vajra-wrapper v1` marker line, then the empty agent directories and the `--dir` directory itself when they are empty. Nothing else under `--dir` is touched. |
| `print` | Print the exact T3 steps for using the wrappers (also printed after `install`), and nothing is changed automatically. |

`--dir` defaults to `$XDG_DATA_HOME/vajra/wrappers` when `XDG_DATA_HOME` is an absolute path, else `~/.local/share/vajra/wrappers`.

At install time the real agent binary is resolved through `PATH`, skipping any directory this command generated under `--dir` (and any file carrying the wrapper marker), so a wrapper can never call itself even when the wrapper directory is first on `PATH`; if the agent is not found, nothing is written and the command exits 1. The `vajra` launcher is resolved from how the current process was started (`process.argv[1]`, realpath), falling back to the `vajra` found on `PATH` the way `scripts/install-global.sh` finds its launcher, and then to this build's entry point; both resolved paths are printed. Every path is quoted for POSIX `sh`, so directory names containing spaces, quotes, `$` or backticks stay inert.

Safety rails on the files themselves: a symbolic link at a wrapper path is always refused (never followed or overwritten), and an existing regular file without the marker line is never overwritten without `--force`.

Codex and OpenCode get no wrapper, and asking for one is refused with the reason: T3 Code runs one shared Codex `app-server` and one shared OpenCode `serve` process per provider instance, started in the T3 server's own working directory, and gives them each thread's directory later over RPC/HTTP. A sandbox built around the server process's directory would be the wrong project for every thread, so a wrapper there would look confined and not be (see [t3-integration.md](t3-integration.md) sections 2 and 5).

The printed T3 steps are, for Claude, Settings → Providers → Claude → Binary path set to the wrapper path, then start a **new** thread for each provider changed (existing sessions keep the old process). The caveats printed with them: Codex/OpenCode are not confined by this; the project is the thread's worktree; and for a project with no `.vajra.json` the balanced default applies in memory (nothing written) with the headless status line on stderr.

## `vajra opencode-broker`

```
vajra opencode-broker [--listen <host:port>] --root <dir>... [--idle-timeout <seconds>] [--password-env <NAME>] [--allow-loopback <port>]...
```

T3 Code runs one shared `opencode serve` process per provider instance and hands it each thread's directory over HTTP afterwards, so a wrapper script around `opencode` (see `vajra wrappers` above) can only confine that one shared server to the wrong project. The broker closes that gap with no change to T3 Code beyond its existing external-server setting: it listens on loopback and speaks OpenCode's HTTP API, and for every request it routes by the request's directory to a separate confined child — `vajra run --headless --no-notice --stop-with-parent --publish <free> [--allow-loopback <port>]... --agent opencode --project <directory> -- opencode serve --hostname 127.0.0.1 --port <free>` — started lazily, restarted once if it dies, and reaped after the idle timeout. The evidence and the routing rules are in [t3-opencode-per-thread.md](t3-opencode-per-thread.md); the user-facing steps are in the "OpenCode per thread" section of [t3-integration.md](t3-integration.md).

| Option | Effect |
|--------|--------|
| `--listen <host:port>` | Loopback address to listen on (default `127.0.0.1:0`, a free port; the chosen address is printed on stderr). A non-loopback host is refused with exit 125 before anything binds: the broker is meant to sit on loopback behind T3 Code, not on a network. |
| `--root <dir>` (repeatable, at least one required) | The directories every request may name must resolve (realpath, no symlink escape) inside one of these roots. A request naming a directory outside every root, or `$HOME`, a parent of `$HOME`, `/` or a system directory, is refused with 403 and starts nothing — this is the guard that stops an API caller choosing an arbitrary directory for a child. A root that is `/` or a system directory is refused at startup with exit 125. |
| `--idle-timeout <seconds>` | Reap a directory child this long after its last request (default `300`; `0` disables reaping). The neutral child (below) is never reaped while the broker runs. |
| `--allow-loopback <port>` (repeatable) | Let every child reach this port on the host's `127.0.0.1` and no other (`vajra run --allow-loopback` for each child); write `'[::1]:<port>'` to name the host's `::1` on that port instead, in that family only. A child keeps the restricted network, so without this it cannot reach T3 Code's own MCP endpoint, and a confined OpenCode thread has no `t3-code` tools. Name T3's own port (the server's `--port`, 3773 for the desktop app). The broker's own listen port is refused in either family, so a child cannot reach the door that routes to every other directory. |
| `--password-env <NAME>` | Name of the environment variable holding the broker password (default `OPENCODE_PASSWORD`). The password is never a command-line value and never printed; a missing or empty variable refuses startup with exit 125. Set the same value as T3 Code's OpenCode server password. |

Every request must carry `Authorization: Basic` with user `opencode` and that password (the credential T3 Code sends its external server), compared in constant time; anything else is 401. The broker replaces it upstream with each child's own generated password, which is never exposed. The one exception is a PTY WebSocket upgrade carrying a single-use `ticket`, which the child itself validates — a ticket-only request reaches the child with no broker-injected credential, so a bogus ticket fails at the child. Requests with a non-loopback `Host` or a non-loopback `Origin` are refused with 403 before auth, which is what stops a web page the developer visits (DNS rebinding, a cross-origin fetch) from talking to the broker at all. At most 32 directory children are kept alive at once (the neutral child is not counted): past the cap the longest-idle child is reaped to make room, and if none is idle the new request is refused with 503 rather than spawning without bound. Each directory is also revalidated against the roots when its child actually starts, so a directory swapped for a symlink while its start was queued is refused.

How requests are routed, in order: `/api/event` (the SSE stream) is merged from all children, so one subscription sees every directory's events; `/api/session/active` is merged from all live children, because the server answers it per process; a request carrying a session id goes to the child that owns the session (learned from create/get/list responses and recovered from the shared session database after a broker restart); a request naming a directory — `location[directory]` query, `directory` query, `x-opencode-directory` header, or `location.directory` in the session-create body — goes to that directory's child; anything else goes to a neutral child in an empty broker-created directory. WebSocket upgrades (OpenCode's PTY connect) are proxied raw to the routed child. Responses, including streaming ones, pass through unbuffered with their status and headers preserved.

Signals: SIGTERM, SIGINT and SIGHUP stop the listener, forward termination to every child, and leave no orphans; the broker then exits 128+*n*. Children are started one at a time (two first-starts against a fresh OpenCode database race its migrations) and each start is retried once.

What is protected is each thread's directory: a child's tools cannot read another thread's project or the rest of `$HOME`. What is not: all children share the one opencode profile state (login and the shared session database), because OpenCode itself keeps sessions there and they must survive a child restart — a confined agent that read the database file directly could see other threads' transcripts. File reads outside the roots (for example a preview image that is not under the thread directory) are refused rather than routed. See [t3-opencode-per-thread.md](t3-opencode-per-thread.md) for the full account.

## Restarting after a policy change

The control page is the only place that changes rules while Vajra runs. Edits are written to `.vajra.json` and checked with the startup parser and view planner; an edit that could not start is refused and the old file is restored. When the project has no `.vajra.json`, the page starts from the policy actually running (the balanced default, or `--preset review`), and the first edit writes a file that starts from it, filtered `env` included, so the restart keeps those rights plus the edit. A project's own `.vajra.json` is unchanged by this.

**Apply and restart shell** stops the running session and starts a new one from the new file. A known agent is started again from its own running command line, read from the process list at restart time, with its resume option appended:

| Agent | Restarted with |
|-------|----------------|
| `claude` | `claude <kept options> --continue` |
| `opencode` | `opencode <kept options> --continue` |
| `codex` | `codex resume <kept options> --last` |

So a developer who started `claude --model x --permission-mode plan` gets that same model and permission mode back, in the continued conversation, instead of a bare `claude --continue`. The kept options are an allowlist per agent, from what its `--help` documents (for Codex, from `codex --help` and `codex resume --help`, valid after `resume` too; for OpenCode, `--model`/`--agent` as documented by `opencode run --help`): the model (and Claude's fallback model, effort and session name), the permission mode (Claude's `--permission-mode`, Codex's `--sandbox` and `--ask-for-approval`, OpenCode's `--auto`), settings and config files and config overrides (Claude's `--settings`/`--setting-sources`, Codex's `--profile`/`--config`), add-dir style flags (Claude's variadic `--add-dir`, Codex's `--add-dir` and `--cd`), tool, plugin and MCP choices, a system or appended system prompt the person passed themselves, and verbosity flags such as Claude's `--verbose` and OpenCode's `--log-level`. Anything else is not carried over, and the restart line names it (`vajra: rules changed, restarting agent claude without --bogus-flag …`): an unknown flag, a print-mode or one-shot placement flag, and a flag or value that turns the agent's own checks off (`--dangerously-skip-permissions`, `--permission-mode bypassPermissions`, `--sandbox danger-full-access` and the like) are dropped and named, so they can be typed again by hand. Two kinds of flag are dropped without being named. A prompt is never re-sent — a positional prompt, a `-p`/`--print` prompt, an OpenCode `--prompt` value and a Codex image attached to the first prompt are all left behind, because sending them again would run the prompt twice — and a one-shot resume selector (`--resume <id>`, `--session <id>`, Codex's `resume <id>`, `--session-id`) is replaced by the agent's own continue option above. A flag that looks like a credential (an api-key or token flag, or a credential hiding in a kept flag's value) is dropped and named as secret-looking, but its value is never printed and never passed on. The sandbox notice Vajra's own launchers inject is likewise left behind silently: the new session's launcher injects the notice for the new rules.

A direct `vajra run -- <command>` that is not a known agent is restarted with the same command and arguments, unchanged. Anything else that was running in the shell is stopped. Where a platform's process list cannot give the agent's exact argv (macOS `ps` text, where a value holding spaces is already split into words), the restart falls back to the agent name plus its resume option alone, never to a mangled rebuild.

The control page and its protections are described in [control-page.md](control-page.md).
