# Changelog

All notable changes to Vajra are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once the first release is published.

## [Unreleased]

The first release is planned as version 0.1.0; it has not been published
yet. This section summarises what exists in the tree today, gathered from
the project documentation and history, so a release can be cut from it by
renaming this heading to the release version and date. The npm packages
are built and verified (see [docs/releasing.md](docs/releasing.md)) but no
`npm install -g @codekalakaars/vajra` exists yet.

### Added

- **The `vajra` command line tool** confining a shell or one command so an
  AI coding agent inside it cannot act outside a project policy: a
  bubblewrap view built from an allowlist, Landlock rules (requiring
  Landlock ABI 3, Linux 6.2 or later) and a seccomp filter closing escape
  system calls. If a layer cannot be enforced, Vajra refuses to start
  rather than run a weaker sandbox. `vajra init` proposes and (only after
  agreement) writes a `.vajra.json` policy, `vajra doctor` (and
  `vajra doctor --fix`) reports and repairs setup problems, and
  `vajra run` keeps the confined command's own exit code.
- **Answers before and during a session**: `vajra why <path|host:port>`
  says what a confined agent may do with one path or host and which rule
  decides it, without starting anything. `vajra status` lists the sessions
  running now, with whether their rules have changed on disk, and
  `vajra stop` ends one after checking in `/proc` that the recorded
  process is still that session. `vajra doctor` also starts a throwaway
  restricted run and checks each agent, the T3 wrappers and the activity
  record, with `--json` for scripts.
- **A dashboard for many sessions**: `vajra ui` serves one local page over
  every recorded session: what each did (commands, hosts reached and
  refused, files changed), a **rules changed** badge, and buttons to stop a
  session, restart it, **Allow now** a refused host, and apply a pending
  change. It acts through a private Unix socket each interactive session
  keeps in the 0700 state directory, after verifying the session's process.
  Rights, git and environment edits stay on each session's own page.
- **Changes take effect with as little disruption as possible**: a host
  allowed on the control page or the dashboard reaches the running proxy
  and works on the agent's next attempt, with no restart. A change that
  needs a restart says why, what the agent is resumed with, and which other
  processes in the shell will end. `vajra restart [session]` asks a running
  session to restart from any terminal. Sessions have names (`--name`, else
  `<agent>@<folder>`), shown in `status`, `activity`, the summary and the
  shell prompt.
- **Overload protection**, on by default: a session that overloads itself or
  the machine is warned about (in the record, `vajra status` and the
  dashboard, not onto an agent's screen), then if the overload lasts past a
  grace period its heaviest branch is stopped, then the session (exit code
  124). Defaults are relative to the machine, so a long build does not trip
  them; `--max-memory`, `--max-cpu`, `--overload-grace` and
  `--no-overload-guard` adjust it. See [docs/overload.md](docs/overload.md).
- **Safer defaults for the plain shell and the terminal**: a bare `vajra`
  shell grants the agents installed on the machine (or exactly
  `--agent claude,codex`) instead of every agent's login and API hosts;
  `vajra config set <agent> network.allow <host>` adds to the default list
  instead of replacing it; commands a session runs are recorded by default
  (exec-only tracing, about 0.2 ms per exec; `--no-trace` turns it off);
  while an agent runs on a terminal, network denial lines are not printed
  onto its screen (the summary, the page and the dashboard carry them); and a
  session refuses to start when Vajra's state directory is inside the
  project, where the shell could read it and reach a control socket.
- **Shell completion and a man page**: `vajra completion bash|zsh|fish`
  and `vajra(1)` (also printed by the hidden `vajra manpage`), both
  generated from the command tree the parser runs.
- **Workspace-aware `vajra init`**: the members declared by pnpm, npm,
  Cargo, `go.work` and uv workspaces get rules for their own source and
  output folders, at most 200 members.
- **Project policy in `.vajra.json`**: per-path `read`, `write`, `delete`
  and `create` rights that inherit outward-in, discovered secrets hidden,
  git metadata read-only by default with an opt-in commit mode (including
  in linked worktrees) and credential-scrubbed git configuration, plus
  per-project package-manager caches. With no policy file, the balanced
  in-memory preset applies (nothing is written) and `review` gives a
  read-only project. A loopback-only control page edits the rights of the
  running session and restarts it with the agent's original options;
  options that switch the agent's own checks off, and anything that looks
  like a credential, are dropped and named.
- **Saving and removing new files in a `create` folder**: the command may
  rename and remove the names it made during the session, so editors that
  write a temporary file and rename it can save. Names that existed at
  launch stay pinned. A rename that would leave a whiteout device node is
  refused. See the known limitation below.
- **A policy file an agent wrote is never loaded**: a `.vajra.json` that
  appears while a session runs without one is moved aside to
  `.vajra.json.untrusted-<time>`, unless the control page or `vajra init`
  wrote its text. Vajra also warns when the sessions of an enclosing
  project could have written the policy file it is about to use.
- **Agent profiles** for Claude, OpenCode, Codex and Antigravity (the
  `agy` binary), with direct commands (`vajra claude`, `vajra opencode`,
  `vajra codex`, `vajra agy`, `vajra antigravity`) and per-agent state
  granted only to the agent that owns it. `agy` keeps its sign-in in a
  file in its own state directory inside Vajra, because the desktop
  keyring is out of reach there; its preset includes the token endpoint
  that sign-in needs, but not its model API, which is not measured yet. Per-agent user configuration
  (`~/.config/vajra/config.json`) sets preset, network and environment
  rules per agent, acting as a floor a project file can tighten but never
  loosen. The environment is filtered in the balanced preset so
  secret-looking variables do not reach the shell.
- **Restricted-by-default networking**: a run can reach only the agent's
  own model API and the package registries of the ecosystems found in the
  project, through a namespace-local relay and egress proxy; everything
  else is refused, and the refused host is named.
  Registry and provider presets, `--learn-network` host discovery, and an
  explicit `--network open` opt-in are included. Supported ecosystems
  cover Node.js, Python, Go, Rust, Java/Kotlin, C/C++ toolchains, .NET,
  PHP, Ruby, Deno, Dart/Flutter, Elixir, Haskell, Swift and Zig.
- **Loopback forwarding** inside a restricted network: `--allow-loopback`
  (shell to a named host loopback port, `127.0.0.1` by default and `::1`
  when written `'[::1]:<port>'`), `--allow-parent-loopback` (the
  ports of the programs that started Vajra, for a caller that hands its
  own URL to the agent after it starts), and `--publish` (a server the
  shell runs, reachable on the host's loopback at the same port). The
  address family is kept from end to end.
- **Session lifecycle**: nothing confined outlives what started it. A
  session ends with its signals, `--stop-with-parent` (implied by
  `--allow-parent-loopback`) ends it when the program that started it is
  gone, and a helper removes the session's directories after a SIGKILL.
- **Session activity**: every session is recorded privately, and
  `vajra activity` lists sessions and summarises files changed and hosts
  reached, with a short summary at session end, live activity on the
  control page, optional `--trace`/`--trace-reads` syscall-level records,
  and opt-in `--max-processes` / `--max-disk` guardrails for runaway
  sessions. `vajra activity export` writes one session as a Markdown or
  JSON report. The record is bounded (200 sessions, 30 days, 500 MiB) at
  each session start, and `vajra activity prune` applies the same limits
  or your own on demand.
- **T3 Code support**: `vajra wrappers install` writes the wrapper
  scripts T3's Claude and Antigravity providers can use as their binary
  path (`vajra wrappers check` verifies them), a loopback broker
  (`vajra opencode-broker`) confines OpenCode per thread behind T3's
  existing external-server setting, and headless mode runs a command
  once for callers that launch agents over pipes.
- **npm packaging**: five packages under the `@codekalakaars` scope (the
  CLI, the sandbox library, the native loader, and one prebuilt native
  addon package per Linux platform) that install with Node only — no
  Rust toolchain or source checkout — verified by an install proof that
  runs with no cargo, rustc or pnpm available. `scripts/release-check.sh
  <version>` rehearses a release and cannot publish anything.
- **Nightly end-to-end tests**: a workflow runs the opt-in tests that
  install real packages through the restricted network.

### Known limitations

- **Linux only**: glibc on x86-64 and aarch64, kernel 6.2 or later with
  Landlock ABI 3. **macOS is not supported** (macOS work is paused), and
  neither are Windows nor musl systems; on an unsupported platform the
  command refuses to start rather than run unconfined.
- Node 22 or later is required to run the installed command; building
  from source additionally needs pnpm and a Rust toolchain.
- See the "Known gaps" section of the README for the current limits of
  the plain shell, open networking, git commit mode and the activity
  record.
