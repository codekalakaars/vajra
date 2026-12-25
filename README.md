# Vajra

Vajra is a Linux command-line tool that confines a shell so an AI coding
agent running inside it cannot go haywire. It is for you if you let a coding
agent (Claude Code, OpenCode or Codex) work on a real project on your own
machine and want an enforceable boundary around it, rather than a prompt
asking it to behave.

Vajra starts the shell, one agent, or one command inside three layers — a
bubblewrap view containing only allowlisted paths, Landlock rules from the
session policy, and a seccomp filter closing escape system calls — with the
network restricted by default. A policy file inside a checkout
(`.vajra.json`) is **never read at launch**: a cloned repository cannot
configure your session. If a layer cannot be enforced, Vajra refuses to
start rather than run a weaker sandbox.

## Install

Vajra 0.0.2 is experimental. It needs Linux on x86_64 or arm64 with glibc,
Node 22.13 or later and bubblewrap:

```bash
npm install -g @codekalakaars/vajra
vajra doctor
```

The package brings the prebuilt native addon for your machine, with no Rust
toolchain or source checkout needed. Publishing is manual (see
[docs/releasing.md](docs/releasing.md)); how to verify a release against its
checksums is in [SECURITY.md](SECURITY.md) and
[docs/releasing.md#checksums-sbom-and-reproducibility](docs/releasing.md#checksums-sbom-and-reproducibility).

To install from a checkout instead:

```bash
pnpm install:global
```

That builds everything and installs a `vajra-local` launcher at
`~/.local/bin/vajra-local` that runs the checkout (no root; rebuilding with
`pnpm build:all` updates it), named so it can sit beside an npm-installed
`vajra` — both use the same state and configuration folders, so run the
checkout one as `vajra-local doctor`, `vajra-local claude` and so on. It
needs Node 22.13 or later, pnpm and a Rust toolchain. The [one-page quick start](docs/quickstart.md) walks through
install, `vajra doctor`, a first confined run and proposing a policy, and
[docs/development.md](docs/development.md) is the full setup guide for a
checkout (tools per distribution, build, tests, checks).

## Requirements

- **Linux kernel 6.2 or later** with Landlock enabled (Landlock ABI 3).
  Older kernels are refused, not run in a weaker mode; see
  [docs/support.md](docs/support.md) for the one explicit degraded opt-in.
- **bubblewrap** installed and able to create user namespaces
  (`vajra doctor` probes it; on Ubuntu 24.04 and later you may need the
  narrow AppArmor profile that `vajra doctor --fix` offers — see the
  [quick start](docs/quickstart.md)).
- **Node 22.13 or later** to run the command. Building from source additionally
  needs pnpm and a Rust toolchain.
- **Linux only (x86_64 and arm64)**, with glibc. There is no Windows or
  musl build: on those the command refuses to start rather than run
  unconfined.
- No root is needed to install or build.

## 30-second quick start

```bash
vajra doctor              # can this machine confine an agent?
vajra claude              # Claude Code confined to this project (or: vajra opencode, vajra codex)
vajra                       # a confined shell in this project
vajra run -- make test      # one command, confined
```

Good to know:

- **No policy file needed, and a checkout one does not count.** Only the
  current directory is confined, under the balanced preset (or your
  configuration) in memory: it is read-only, except that new files can be
  created in its root (unless a hidden secret sits directly there). Let one session edit a folder with
  `--allow-edit <path>` (or set single rights with `--allow-write`,
  `--allow-delete` and `--deny-read`), reuse an earlier session's grants with
  `--permissions-from <session>`, or apply a policy file for that run alone
  with `--policy <path>` (passing the flag is the consent; the source and
  its hash are recorded with the session). `vajra init` prints or exports a
  proposal (`--print`, `--json`); writing a `.vajra.json` is an explicit
  compatibility step only.
- **Dashboard edits stay inside the session.** Drafts apply in the same
  session — rights and Git changes restart it, adding or removing
  a network host applies live — and every start, restart and live host change appends a
  permissions revision (`vajra session permissions`). Neither the dashboard
  nor a session writes a checkout file.
- **A dashboard opens** when you start a session in a terminal. Configure,
  restart or stop your sessions there; it is the only web page. With
  `VAJRA_DASHBOARD=0` no dashboard is started for you, but the session still
  answers to a `vajra ui` you run yourself; `--no-browser` stops it opening.
- **Blocked on something?** `vajra why <path-or-host:port>` explains it, and a
  refused host can be allowed live.

The [quick start](docs/quickstart.md) walks through it, and the
[command reference](docs/cli.md) lists every option and exit code (also in
`vajra manpage | man -l -`).

## What it protects

- **Your home outside the project** — `~/.ssh`, `~/.aws`, other projects
  and (for a direct agent run) the other agents' state do not exist in the
  shell's view.
- **Paths the policy does not name** — no writing, creating or deleting
  outside the granted paths; the project itself starts read-only except
  where the policy grants a right.
- **Secret-looking environment variables** — the balanced default filters
  the environment, and detected `.env` files are hidden.
- **The network, by default** — a restricted run can reach only the agent's
  own model API and the package registries of the ecosystems found in the
  project; every other host is refused and named. See
  [docs/network-policy.md](docs/network-policy.md).
- **Git metadata** — read-only by default, with credential-scrubbed config;
  commit mode is an explicit opt-in (see [docs/git-access.md](docs/git-access.md)).
- **Commands you did not intend, as a guard against mistakes** — publishing a
  package or changing infrastructure (`npm publish`, `terraform apply`) is
  refused until you allow it. See [docs/command-rules.md](docs/command-rules.md).
- **The machine's resources, partially** — overload protection and a
  disk-growth cap are on by default, so a runaway session is stopped
  (exit 124) instead of filling the disk or starving the machine. See
  [docs/overload.md](docs/overload.md).

## What it does not protect against

Read this before trusting Vajra with an agent you do not trust:

- **Allowed hosts are data channels.** Anything the agent can read can be
  sent to a host on the allowlist; the proxy cannot judge whether a request
  is appropriate. `--network open` shares the host network entirely.
- **A multi-agent shell shares logins.** The plain `vajra` shell grants the
  installed agents by default, so one agent inside it can read another's
  login. Use `vajra claude`, `vajra opencode` or `vajra codex` (one agent)
  when that matters.
- **OpenCode inside always uses its own private server.** It never attaches
  to the background server OpenCode runs outside (whose commands would run
  there, unconfined), its state folder on this machine is not mounted in the
  shell at all (Vajra mounts its own persistent copy instead, so no
  registration file or password of the outside server can enter, and OpenCode
  state changes made inside stay in the copy), and `--server` is refused. In
  `--network open` mode a passwordless local service is still reachable;
  passwords are what stay hidden.
- **Secrets inside the project are readable** unless the session policy
  hides them with `"read": false`; paths are read-only, not unreadable. A
  session policy that omits the `env` key also passes your exported
  environment through unchanged (with a warning naming secret-looking
  variables).
- **Names and metadata inside granted directories are visible**, and a
  pathname Unix socket inside a granted directory remains reachable.
- **A command rule with words stops mistakes, not a determined agent.** The
  full path, another tool or a few lines of code get round `npm publish`. Keep
  the registry off the allowlist if publishing must be impossible.
- **An image you copy can be read by the agent** in a session started with
  `--clipboard-images` (off by default), even while you are away. Clipboard text
  is never read.
- **A helper's reading can come back to the main agent** (experimental, off until
  you allow helpers), including the helper's own login and, for OpenCode, its
  saved conversations.
- **Git commit mode** lets the agent move any branch, and some hidden Git
  state is detected after the fact rather than prevented.
- **The dashboard token is powerful, and sits on a command line.** Anyone
  holding it can change each running session's rules in the dashboard itself;
  at a terminal the token address is handed to the browser opener, where
  other local users can read it from `/proc` unless it is hidden. A confined
  shell in open network mode can reach the dashboard port but has no token,
  and the session control sockets are outside its view. See
  [docs/threat-model.md](docs/threat-model.md).
- **Polling limits can overshoot.** Overload and disk checks poll, so a
  fast fork or write burst can pass a cap before the next poll. Kernel
  (cgroup2) process limits are automatic where the machine delegates a
  cgroup2 subtree to this user (see `vajra doctor`), and polling-only
  where it does not.
- **It is a sandbox, not a virtual machine.** It runs on the same kernel
  and user account. Kernel exploits, a malicious developer, supply-chain
  attacks through installed packages, and code the agent writes that you
  later run outside Vajra are outside its scope. The activity record is
  also partial: it is evidence, not a complete audit.

The full threat model — each attack, the layer that stops it, the test
that proves it, and the residual risks — is in
[docs/threat-model.md](docs/threat-model.md).

## Documentation

- [Quick start](docs/quickstart.md) — install, first run,
  allowing a host, restarting a session.
- [Command reference](docs/cli.md) — every command, flag and exit code.
- [Supported systems](docs/support.md) — the 0.0.2 support promise:
  kernel, architecture, agents and ecosystems.
- [Session policy](docs/project-policy.md) — the policy-file format you can
  pass for one run with `--policy`, and why a checkout `.vajra.json` is
  ignored.
- [Your configuration](docs/user-config.md) — per-agent settings outside
  every project (`vajra config`).
- [Session settings](docs/settings.md) — defaults for new sessions, global and
  per project, and one session's own choices in the dashboard (`vajra settings`).
- [Command rules](docs/command-rules.md) — which commands are refused at first,
  and how to block or allow one.
- [Agents](docs/agents.md) and [measured agent hosts](docs/agent-hosts.md)
  — what each profile grants and reaches.
- [Network policy](docs/network-policy.md), [ecosystems](docs/ecosystems.md),
  [caches](docs/caches.md), [overload](docs/overload.md),
  [activity](docs/activity.md) and [dashboard](docs/dashboard.md).
- [Threat model](docs/threat-model.md), [changelog](CHANGELOG.md),
  [security policy](SECURITY.md), [contributing](CONTRIBUTING.md) and
  [releasing](docs/releasing.md). The [documentation index](docs/README.md)
  lists every page.

## Layout

| Folder | What |
|--------|------|
| `packages/vajra` | The `vajra` command: CLI, shell, bubblewrap view, guard, dashboard, network proxy |
| `packages/sandbox` | TypeScript policy library, platform check, change history |
| `packages/native` | Rust (napi) addon: Landlock, seccomp, command execution, path and environment handling |

Vajra is free software under the Apache License 2.0 (see [LICENSE](LICENSE)).
