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
- **Project policy in `.vajra.json`**: per-path `read`, `write`, `delete`
  and `create` rights that inherit outward-in, discovered secrets hidden,
  git metadata read-only by default with an opt-in commit mode (including
  in linked worktrees) and credential-scrubbed git configuration, plus
  per-project package-manager caches. With no policy file, the balanced
  in-memory preset applies (nothing is written) and `review` gives a
  read-only project. A loopback-only control page edits the rights of the
  running session and restarts it with the agent's original options.
- **Agent profiles** for Claude, OpenCode, Codex and Antigravity (the
  `agy` binary), with direct commands (`vajra claude`, `vajra opencode`,
  `vajra codex`, `vajra agy`, `vajra antigravity`) and per-agent state
  granted only to the agent that owns it. Per-agent user configuration
  (`~/.config/vajra/config.json`) sets preset, network and environment
  rules per agent, acting as a floor a project file can tighten but never
  loosen. The environment is filtered in the balanced preset so
  secret-looking variables do not reach the shell.
- **Restricted-by-default networking**: a run can reach only the agent's
  own model API and the package registries of the ecosystems found in the
  project, through a namespace-local relay and egress proxy; everything
  else is refused, with the exact command to allow a host printed.
  Registry and provider presets, `--learn-network` host discovery, and an
  explicit `--network open` opt-in are included. Supported ecosystems
  cover Node.js, Python, Go, Rust, Java/Kotlin, C/C++ toolchains, .NET,
  PHP, Ruby, Deno, Dart/Flutter, Elixir, Haskell, Swift and Zig.
- **Loopback forwarding** inside a restricted network: `--allow-loopback`
  (shell to a named host loopback port), `--allow-parent-loopback` (the
  ports of the programs that started Vajra, for a caller that hands its
  own URL to the agent after it starts), and `--publish` (a server the
  shell runs, reachable on the host's loopback at the same port).
- **Session activity**: every session is recorded privately, and
  `vajra activity` lists sessions and summarises files changed and hosts
  reached, with a short summary at session end, live activity on the
  control page, optional `--trace`/`--trace-reads` syscall-level records,
  and opt-in `--max-processes` / `--max-disk` guardrails for runaway
  sessions.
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
  runs with no cargo, rustc or pnpm available.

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
