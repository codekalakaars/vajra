# Vajra

Vajra is a Linux command line tool that confines a shell. An AI coding agent running inside that shell can work on the project, but it cannot read the rest of your home, write outside the paths you allow, or delete what it was not given.

Vajra starts the shell (or one command) inside three layers: a bubblewrap view that contains only allowlisted paths, Landlock rules from the project policy file, and a seccomp filter that closes escape system calls. With no `.vajra.json`, the balanced policy `vajra init --yes` would write applies in memory (nothing is written; `--preset review` gives a read-only project instead), and the home directory stays closed. If a layer cannot be enforced, Vajra refuses to start.

Each session serves a local control page where a refused host can be allowed live and rights can be edited for the next restart; `vajra ui` serves one dashboard over every session, and `vajra restart`, `vajra status` and `vajra stop` act on a running session from any terminal. Interactive sessions record the commands they run by default (`--no-trace` turns that off; if the tracer cannot start, the session runs untraced and says so), and every session has a name — `--name`, else `<agent-or-shell>@<project folder>`.

**New here?** Start with the [one-page quick start](docs/quickstart.md): install from a checkout, `vajra doctor`, a first confined run, what the status line and control page mean, allowing a refused host, and restarting a session.

## Requirements

- Linux kernel 6.2 or later with Landlock enabled (Landlock ABI 3). Older kernels are refused, not run in a weaker mode; see [docs/support.md](docs/support.md).
- `bubblewrap` (`apt install bubblewrap`), able to create the user and network namespaces it needs.
- Node 22 or later to run the installed command. Building from source additionally needs pnpm and a Rust toolchain for the native addon.
- No root to install or build. On Ubuntu 24.04 and later, allowing `bwrap` to make user namespaces may need one `sudo` step; see below.

`vajra doctor` reports each requirement, whether command recording can start here, which agents the plain `vajra` shell would grant, and whether the dashboard's control directory can hold a session socket. The recording and dashboard rows are `info` when they cannot — sessions then run unrecorded, or uncontrollable from the dashboard, with confinement unchanged — and never fail doctor. `vajra doctor --fix` shows the exact commands for a missing piece, asks before running anything (some use `sudo`), and checks again afterwards. It never changes the machine without a yes.

**Ubuntu 24.04 and later** set `kernel.apparmor_restrict_unprivileged_userns=1`. `bwrap` then fails with `setting up uid map: Permission denied`. `vajra doctor --fix` offers the narrow fix: an AppArmor profile that allows only `bwrap` to make user namespaces. The same profile can be written by hand as `/etc/apparmor.d/vajra-bwrap`:

```
abi <abi/4.0>,
include <tunables/global>
/usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

then loaded with `sudo apparmor_parser -r /etc/apparmor.d/vajra-bwrap`. Setting `kernel.apparmor_restrict_unprivileged_userns=0` also works, but it is broader than Vajra needs.

## Install

The npm packages are **built and checked but not published yet**: there is no `npm install -g @codekalakaars/vajra` today, and nothing in this repository publishes automatically (see [docs/releasing.md](docs/releasing.md)). Install from a checkout instead, in the next section; that needs Node 22 or later, pnpm and a Rust toolchain, and `vajra doctor` then reports whether the machine can confine (kernel, Landlock, bubblewrap), exiting 1 when it cannot.

When the packages are published, the npm install will bring the compiled command and, as an optional dependency, the prebuilt native addon for your machine — no Rust toolchain, no pnpm and no source checkout needed. Vajra supports Linux with glibc on x86-64 and aarch64 only: on macOS, Windows or a musl system there is no addon to install and the command refuses to start rather than run unconfined. macOS work is paused and macOS is not a supported platform.

The npm packages are built and checked by [.github/workflows/package.yml](.github/workflows/package.yml) and can be reproduced without publishing anything with `scripts/package.sh` (see [docs/releasing.md](docs/releasing.md) for how a release is cut). `scripts/verify-install.sh` proves the packaged install in isolation, with no cargo, rustc or pnpm on PATH.

### Install from source (contributors)

From a checkout of this repository:

```bash
pnpm install:global
```

That builds the native addon and every package, then installs a launcher at `~/.local/bin/vajra` that runs this checkout. It needs Node 22+, pnpm and a Rust toolchain. It does not need root, and it will not replace a `vajra` it did not create. It does remove older Vajra launchers it finds on `PATH`, and a copy of the package installed with `npm -g` or `pnpm -g`. `pnpm build:all` updates the installed command. The script is run through bash, so the executable bit is not needed; `bash scripts/install-global.sh` works the same way. Use `pnpm install:global --prefix <dir>` to install elsewhere, and `pnpm uninstall:global` to remove it.

## Quick start

```bash
cd ~/my-project
vajra doctor                # check this machine can confine, and what the shell would grant
vajra claude                # or: vajra opencode, vajra codex, vajra agy
vajra init                  # inspect the proposal; answer y to write .vajra.json, when you want it saved
```

For a shell instead of one agent:

```bash
vajra                       # a confined shell in this project
vajra run -- make test      # one command, confined
```

The shell grants the agents installed on this machine (a binary on `PATH`, or an existing state directory; every agent when none is detected), so only their logins and model hosts are reachable inside it. Scope it yourself with a list, `vajra --agent claude,codex`, or `--agent all` / `--agent none`; the startup line names who is granted and who is not.

`vajra init` looks at the folders and manifests in the project, prints the proposed rights and risks, and writes `.vajra.json` only after you agree. `--print` shows the proposal without writing; `--yes` writes without asking (required when there is no terminal); `--force` replaces an existing policy; `--create-output-dirs` creates the missing build output folders of the detected ecosystems (dependency folders and tool caches such as `node_modules/` and `.venv/` are left to the tool that makes them); `--git commit` enables the opt-in Git commit mode.

`vajra claude`, `vajra opencode` and `vajra codex` are shorthand for `vajra run --agent <name> -- <name> ...`, and `vajra antigravity` / `vajra agy` are the same shorthand for Antigravity's `agy` binary (`--agent agy` is an alias for `--agent antigravity`). Vajra's own flags go before the agent name (`vajra --open claude`); everything after the name belongs to the agent and passes through unchanged.

A run starts quietly: one status line on stderr naming the project, the policy in use, what is writable, how many paths are hidden and their names, the env mode and the network mode, plus warnings that matter and the control-page address on its own line. No browser is opened for you — add `--open` for that (`--no-browser` is still accepted and is the default now) — and `--verbose` prints the detailed startup lines instead. The session's name (see `--name` above) is shown by `vajra status`, in the activity record and in the shell prompt.

`vajra why <path>` or `vajra why <host>:<port>` says, without starting anything, what a confined agent may do with that path or host and which rule decided it (`--agent claude` for one agent's view; exit 0 allowed, 1 refused). It is the quickest answer to "why was that refused?".

The full command reference, including `vajra run`, exit codes and restart behaviour, is in [docs/cli.md](docs/cli.md), and as a man page: `man packages/vajra/man/vajra.1` from a checkout, or `vajra manpage | man -l -`. Shell completion for bash, zsh and fish: `vajra completion bash` (see [Shell completion](docs/cli.md#shell-completion)).

`vajra restart` asks a running session to restart from any terminal, picking up `.vajra.json` and resuming its agent; `vajra status` lists the confined sessions running now, with a `rules changed` marker when the file on disk has moved on, and `vajra stop <session>` (or `vajra stop all`) ends one, after checking in `/proc` that the recorded process is still that session. `vajra ui` serves one local dashboard over all of them at once, where a refused host can be allowed live, a session restarted and one stopped (see [docs/dashboard.md](docs/dashboard.md)). Interactive sessions record the commands they run by default; `--no-trace` turns that off, and headless runs stay off unless `--trace-exec` or `--trace` is given.

`vajra run` infers an agent only from a known agent's basename (`claude`, `opencode`, `codex`, `agy` or `antigravity`); a shell or any other command gets no agent state. `--agent` takes a comma-separated list on both `vajra run` and the plain shell (`--agent claude,codex` grants only those two). `vajra run --agent all -- ...` grants every agent's existing state to a directly started command, prints the cross-agent warning, and creates nothing.

## Running Vajra from another program

A program that launches an agent with pipes instead of a terminal (for example T3 Code, which starts `claude` with its own arguments over stdio) can put Vajra in front of it with headless mode:

```bash
vajra run --headless --preset balanced --agent claude -- claude "$@"
```

`--headless` (or `VAJRA_HEADLESS=1`) starts no control page, opens no browser, prints no token URL, and disables the restart-for-new-rules loop: the command runs once and Vajra exits with its exit code, while the caller keeps owning the process lifecycle. Vajra prints at most one status line to stderr (what is writable, what is hidden, the network mode) plus warnings that matter; stdout carries only the command's output. SIGINT, SIGTERM and SIGHUP to the `vajra` process are forwarded to the confined command. With `--stop-with-parent` the session also ends when the program that started Vajra goes away without a signal.

As a wrapper script named as the agent's binary, for example `~/.local/bin/vajra-claude`:

```sh
#!/bin/sh
exec "$HOME/.local/bin/vajra" run --headless --preset balanced --agent claude -- claude "$@"
```

`--preset balanced` uses the same in-memory policy `vajra init --yes` would write when the project has no `.vajra.json`, without writing any file; it is also the default with no `.vajra.json` and no `--preset`, and `--preset review` gives the read-only project instead. A project's own `.vajra.json` always wins. `--project <path>` names the project root when the caller's working directory is elsewhere, and `--no-notice` leaves the agent's argv exactly as the caller passed it. Running Vajra with the home directory itself (or a parent of it, `/`, or a system directory) as the project is refused with exit 125; a project inside home such as `~/code/app` is fine, and `--allow-home-project` is the only way past the home refusal. The full reference is in [docs/cli.md](docs/cli.md).

### Stop a runaway agent

Overload protection is on by default: it warns when a session, or the machine because of it, crosses a limit, and if the overload is not cleared within a minute it stops the heaviest branch of the session's process tree, then the session (exit code 124). The defaults are relative to the machine (load above 4 per core, memory under 5% available, thousands of processes), so a long build does not trip them. `--max-memory 4G`, `--max-cpu 4`, `--overload-grace 30` and `--no-overload-guard` adjust it; `--max-processes 500` and `--max-disk 5G` stop a runaway session at once, and the disk cap is on by default even with no flag: a session may grow by at most half the free space at its start (at least 1 GiB), unless `--max-disk 0` or a `limits` setting in a config file says otherwise. See [docs/overload.md](docs/overload.md).

### See what an agent did, then tune your settings

Every session is recorded (privately; the agent cannot see it). `vajra activity` lists sessions, and `vajra activity show last` summarises one: the project files it changed, the hosts it reached, and the settings to consider. Hosts are recorded when the network is restricted, or when you run once with `--learn-network` to find out what an agent needs. `vajra activity export last` writes one session as a Markdown or JSON report to share. The record stays bounded (200 sessions, 30 days, 500 MiB by default); `vajra activity prune --dry-run` shows what would go. See [docs/activity.md](docs/activity.md).

### Confining the agents T3 Code starts

For T3 Code, `vajra wrappers install` writes the wrapper scripts its Claude and Antigravity providers can use as the binary path, one for each of the two that is on `PATH`, and prints the exact settings to change (for Claude: Settings → Providers → Claude → Binary path). Then start a new thread:

```bash
vajra wrappers install   # one wrapper per installed agent, ready to point T3 at
vajra wrappers check     # each wrapper's --version must match the real binary exactly
```

Today this supports T3's Claude and Antigravity providers: T3 starts one `claude` process per thread (and one `agy` process per Antigravity session) with its working directory in the thread's worktree, which is the project Vajra confines it to, so `vajra wrappers install` writes both wrappers. Codex is not confined by this, and `vajra wrappers` refuses to generate a wrapper for it: T3 runs one shared Codex `app-server` and one shared OpenCode `serve` process per provider instance in its own working directory and hands threads their directories later, so a wrapper would confine the wrong project. See [docs/t3-integration.md](docs/t3-integration.md) and [docs/cli.md](docs/cli.md).

OpenCode is confined per thread by a broker instead of a wrapper: `vajra opencode-broker --root <worktrees dir>` listens on loopback, and T3's existing OpenCode external **Server URL**/**Server password** settings point at it. Each thread's directory then gets its own confined `opencode serve` child, started lazily by the broker and reaped when idle. See [docs/t3-integration.md](docs/t3-integration.md) ("OpenCode per thread: the broker") for the exact steps.

## Exit codes

A command started by `vajra run` or `vajra <agent>` keeps its own exit code. Vajra's own codes are:

| Exit code | Meaning |
|-----------|---------|
| 0 | success, or help and version were printed |
| 124 | `--max-processes`, `--max-disk` or overload protection stopped the session |
| 125 | a usage error or setup refusal: unknown option or command, missing command, unknown `--agent`, unenforceable policy, no such project |
| 126 | a directly started command was found but could not be executed |
| 127 | a directly started command was not found |
| 128+*n* | the command was killed by signal *n* |

The same 125 applies to `vajra --bogus`, `vajra nonsense`, `vajra run` without a command, and `vajra run --bogus -- ...`; nothing starts in those cases. `vajra doctor` exits 1 when the machine cannot run Vajra or a check row is a problem, and `vajra init` exits 1 when there is no terminal to ask on and no `--yes`, or when its proposal is refused, because those are outcomes rather than usage errors. `vajra init --print`, answering no, and an existing policy kept without `--force` all exit 0.

## How the policy works

The policy file is `.vajra.json` at the project root. It starts read-only, and a path that is not named inherits from the folder around it.

```json
{
  "version": 1,
  "default": { "read": true, "write": false, "delete": false },
  "paths": {
    "src/":        { "write": true },
    "migrations/": { "write": true, "delete": true },
    "secrets/":    { "read": false },
    "README.md":   { "write": true },
    "docs/":       { "create": true }
  }
}
```

| Right | On a folder | On a file |
|-------|-------------|-----------|
| `read` | List it and open what is inside | Open the file |
| `write` | Make new names and change existing files | Change the file |
| `delete` | Remove or rename what is directly inside | Not allowed on its own |
| `create` | Make new names, and change, rename and remove the ones made in this session; names that existed at launch stay read-only and cannot be removed | Not for files |

Without `.vajra.json`, the balanced proposal `vajra init --yes` would write applies in memory: source, test and existing output folders are writable, detected secrets are hidden, the environment is filtered, and nothing is written to disk. `--preset review` is the read-only alternative. `write` already includes `create`. A folder rule cannot take a right away from a path inside it, and the root cannot have `write` or `delete`, because the policy file itself must stay read-only and undeletable.

The policy format, every refusal and the reasons are in [docs/project-policy.md](docs/project-policy.md). The operations each right actually allows are listed in [docs/rights-matrix.md](docs/rights-matrix.md).

## What the agent can and cannot see

Three layers apply, and the shell and everything it starts cannot lift any of them.

| Layer | What it does |
|-------|--------------|
| bubblewrap view | Builds an allowlisted root. Only the system roots, the project, tool paths, the agent's own state and the project cache are mounted. Other host paths, including the rest of your home and host filesystem sockets, do not exist. A `read: false` path is removed from the view. |
| Landlock | Inside the view, decides what may be read, written, created and removed, and denies everything outside the project and the granted paths. |
| seccomp | Closes the calls that would get around the other two, including `ptrace`, `io_uring_setup`, `mount`, `unshare`, `setns`, new namespaces through `clone`, and typing into your terminal with `TIOCSTI`. |

Outside the project, a session can reach the system programs and libraries, the directories on `PATH`, the command's install directory, a toolchain manager under home when its `bin` or `shims` directory is on `PATH`, your Git config read-only, `~/.rustup` when it exists, the agent state described in [docs/agents.md](docs/agents.md), a private temporary directory, and the project's cache. Everything else is denied, including `~/.ssh`, `~/.aws`, other projects and the shared `/tmp`.

The view, its private `HOME`, and the guarantee that it contains only paths Landlock also grants are described in [docs/view-design.md](docs/view-design.md).

Vajra also records which commands the session ran — by default, for interactive sessions (`--no-trace` turns it off; headless runs stay off unless `--trace-exec` or `--trace` is given) — and, with `--trace`, which files it created, wrote, deleted or renamed (and, with `--trace-reads`, read), including denied attempts, so the settings can be tuned from what the agent really did. This is observation only: a seccomp user-notification filter watches the calls and always lets them through to the layers above, which still decide what is allowed. See [docs/activity-trace.md](docs/activity-trace.md).

## Network

The network is **restricted by default**. With no setting anywhere, a run can reach exactly two kinds of host: the agent's own model API (`api.anthropic.com` for Claude, `api.openai.com` for Codex, and so on; the hosts measured in [docs/agent-hosts.md](docs/agent-hosts.md)) and the package registries of the ecosystems found in the project (`registry.npmjs.org` for a Node project). Everything else, including every direct connection and every other host, is refused, and the first refusal names the host and prints how to open the network for one run (`--network open`) and a `vajra config set <agent> network.allow host:443` command, which **adds** that host to the default list (see [Allow one more host](#allow-one-more-host)). A project's own `.vajra.json` network states that project's complete list and `--network` replaces the default for one run; your own configuration (`vajra config`) adds its `network.allow` hosts to the default (an explicit preset list defines the base, an explicit `open` opens). One guard applies throughout: your configuration is a floor for `network` and `env`, computed on the resulting effective list, so a project file can make them stricter than yours but never looser (see [docs/user-config.md](docs/user-config.md)); a `.vajra.json` that says nothing about the network gets the restricted default (plus your added hosts). The quiet status line says `network: restricted to <hosts>`.

### Allow one more host

The simplest way is the **Allow** button on the control page, next to the refused host. It adds that one host to the list the session is running with and saves it in the project's `.vajra.json`.

To allow a host in every project, use your own configuration. `network.allow` **adds** the host to the default list, so Claude keeps its own API and the project's registries:

```bash
vajra config set claude network.allow example.com:443   # the host you want to add, on top of the default
```

Only an explicit `network.presets` list of your own defines a different base (`vajra config set claude network.preset npm` would make npm, plus your allow entries, the whole list). `vajra why --agent claude api.anthropic.com:443` checks the result, and `vajra config show --agent claude` prints the effective hosts with your additions shown separately from the built-in ones. A project's own `.vajra.json` network is different — it states that project's complete list — so a project whose file names a network (the file `vajra init` writes does) gets only the hosts that are in both lists; add the host there too.

To name the hosts yourself in the policy file:

```json
{
  "version": 1,
  "network": {
    "mode": "restricted",
    "presets": ["opencode-go"],
    "allow": ["api.anthropic.com:443", "registry.npmjs.org:443"]
  }
}
```

`allow` entries are exact lowercase `host:443` names. Wildcards, IP literals and other ports are refused. `presets` are local, versioned host lists: `opencode-go` expands to `models.opencode.ai:443` and `opencode.ai:443`; `anthropic` to `api.anthropic.com:443` and `platform.claude.com:443` (Claude's token endpoint); `openai` to `api.openai.com:443`; `chatgpt` (Codex signed in with ChatGPT; Codex gets both) to `chatgpt.com:443` and `auth.openai.com:443`; `antigravity` to `play.googleapis.com:443` (the one host confined Antigravity startup was measured attempting before sign-in) and `oauth2.googleapis.com:443` (its token endpoint), but not its model API, which is not measured yet (see [agent-hosts](docs/agent-hosts.md)); and `npm`, `pypi`, `go`, `crates`, `maven`, `gradle`, `nuget`, `packagist`, `rubygems`, `jsr`, `pub`, `hex` and `hackage` to their ecosystems' registry hosts (each marked measured or documented in [docs/ecosystems.md](docs/ecosystems.md)).

A restricted shell gets a private network namespace with only namespace-local loopback. Its only route out is a relay inside that namespace, which forwards every TCP connection to a host egress proxy over one read-only mounted Unix socket. The proxy accepts `CONNECT` only, resolves names itself, refuses private or special-use answers, and permits exactly the effective list. Vajra prints `vajra: network: restricted to a:443, b:443` (or `vajra: network: restricted: no hosts allowed`) only after the namespace, proxy, relay and guard are up, and before the command starts. If any step fails, Vajra refuses to start; it never falls back to the host network.

Inside a restricted shell, `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy`, `ALL_PROXY`, `all_proxy` and `NODE_USE_ENV_PROXY=1` are set for the relay, and `NO_PROXY`/`no_proxy` are `127.0.0.1,localhost,::1`. A tool that ignores proxy variables has no route and fails closed. Host services on `127.0.0.1` and the control page are not the shell's loopback; `--allow-loopback <port>` (or `'[::1]:<port>'`) lets the shell reach one named host port, `--allow-parent-loopback` the ports of the program that started Vajra, and `--publish <port>` lets the host reach a server the shell runs. A denied request prints one line such as `vajra: network denied registry.npmjs.org:443 (not in the allowlist)` once per target. The control page lists recent denials and can add a valid denied `host:443` to the policy; the change takes effect after **Apply and restart shell**.

The design, exact proxy behaviour and residual risks are in [docs/network-policy.md](docs/network-policy.md).

## Environment variables

With no `.vajra.json`, and in the policy `vajra init --yes` writes, the environment is filtered by default: secret-looking host variables such as exported tokens do not reach the confined shell (the chosen agent keeps its own variables). A project whose own `.vajra.json` omits the `env` key instead inherits your environment unchanged, including any exported tokens, and Vajra prints one warning line naming (never showing the values of) any secret-looking variables it passes through, for example `vajra: env: passing through 2 secret-looking variables: MY_TOKEN, NPM_TOKEN (values are not shown); see docs/project-policy.md to filter them`; `--preset review` with no policy file behaves the same way.

To filter them in a project with its own file, set the top-level `env` key:

```json
{
  "version": 1,
  "env": {
    "mode": "filtered",
    "allow": ["MY_PROJECT_TOKEN"],
    "deny": ["AWS_*", "DROP_ME"]
  }
}
```

In filtered mode only a base set (such as `PATH`, `HOME`, `TERM` and every `LC_*`), the chosen agent's own variables (for example `ANTHROPIC_*` for Claude), names matching `allow`, and variables Vajra itself sets for the session are kept. `deny` removes matching variables in either mode and wins over `allow`, the base set and agent variables; it can never remove Vajra's own variables, which keep exactly the values Vajra computes. Vajra prints `vajra: env: filtered; kept K of M variables`, plus a second line naming any secret-looking variables kept only because `allow` named them. The full key, every refusal and the secret-looking rule are in [docs/project-policy.md](docs/project-policy.md).

## Configure each agent separately

Your preferences per agent live in one file of your own, outside every project: `$XDG_CONFIG_HOME/vajra/config.json` (else `~/.config/vajra/config.json`). Claude can run restricted with a review preset while OpenCode runs balanced with its own extra hosts, and `agy` keeps its own environment rules — in every project, on every launch path (`vajra claude`, `vajra run --agent …`, the T3 wrappers included). A project's `.vajra.json` still decides rights inside that project, and it can make `network`/`env` stricter than your settings, but never looser: a cloned repo cannot switch your protections off. See [docs/user-config.md](docs/user-config.md) for the floor's exact rules, grants, and refusals.

Claude restricted, with the review preset and only Anthropic's hosts; OpenCode balanced, with its own hosts and the npm registry. Each one names an explicit `network.presets` list, which defines the base its `network.allow` entries would be added to:

```json
{
  "version": 1,
  "agents": {
    "claude": {
      "preset": "review",
      "network": { "mode": "restricted", "presets": ["anthropic"] }
    },
    "opencode": {
      "preset": "balanced",
      "network": { "mode": "restricted", "presets": ["opencode-go", "npm"] }
    }
  }
}
```

Or with the command that writes the same file, one key at a time:

```bash
vajra config set claude network.mode restricted
vajra config set claude network.preset anthropic
vajra config set claude preset review
vajra config set opencode network.mode restricted
vajra config set opencode network.preset opencode-go
vajra config set opencode network.preset npm
vajra config show --agent claude    # effective settings, each with its source
```

Antigravity with its own environment allow list (`agy` and `antigravity` are the same agent):

```json
{
  "version": 1,
  "agents": {
    "antigravity": {
      "env": { "mode": "filtered", "allow": ["AGY_CUSTOM_VAR"] }
    }
  }
}
```

When a session uses your file, its status line says so (`…; config: claude`). `vajra config validate` checks the file the way startup would, and `vajra doctor` prints a Config row for it.

## Git

Git metadata is read-only by default, so `git add`, commits and other history writes fail. Set the top-level key to opt in:

```json
{
  "version": 1,
  "git": "commit"
}
```

Commit mode lets Git write the project's index, objects, refs and logs, so ordinary `git add`, commits, branches and history operations work. Git config, hooks, `.git/info/attributes`, alternates and linked-worktree metadata stay read-only. Commands that change Git configuration or register worktrees or submodules (`git remote add`, tracking setup, `git push -u`, `git submodule add`, `git worktree add`) fail inside the shell; run them outside.

Git config files are shown to the shell from scrubbed copies: credentials are removed in the outer process before the shell starts — userinfo (passwords and tokens) in remote and rewrite URLs, `http.extraHeader`/`http.cookiefile` settings, credential helpers carrying an inline password or token, and any setting whose key name says it is a secret (`token`, `password`, `secret`, `api-key`, and similar). Your real files are never modified, and one startup line reports only what kind of thing was removed, never a value. A config file the scrubber cannot parse refuses startup (exit 125); `--allow-unscrubbed-git-config` is the explicit opt-in that binds the real files instead, with a warning that their credentials will be readable in the shell. Credentials that live outside these files — in your environment or a credential store — are not touched by this. See [docs/git-access.md](docs/git-access.md).

A linked worktree (`git worktree add`, as tools that run one thread per worktree create) has a one-line pointer file for `.git` instead of a directory, and its git metadata lives in the main repository's git directory, outside the project. Vajra validates that pointer at startup — the admin directory must be this worktree's own, under the common git directory's `worktrees/`, or startup refuses — and then binds only the pieces read-only git reads: the common directory's `objects`, `refs`, `info`, `HEAD`, `config` and `packed-refs` when present, and this worktree's own admin directory. The common directory and its `worktrees/` folder are empty skeletons, so the main repository's working tree and other worktrees' admin directories are not in the shell. Read-only commands (`status`, `diff`, `log`, `show`, `branch -a`, `ls-files` and the like) work; in read-only mode anything that writes under `.git` fails. Commit mode works in a linked worktree too: `"git": "commit"` makes this worktree's admin directory and the common `objects`, `refs` and `logs/refs` writable — which means any branch of the main repository can be moved — while config, hooks, `packed-refs`, `info/` and the pointer files stay read-only or absent. What is exposed is plain: the common `config` is bound because git reads it, from a scrubbed copy with credentials removed as described above, and the shared object store and refs of the main repository are visible, as they are to any worktree of it. See [docs/git-access.md](docs/git-access.md).

Some hidden state is detected after the fact, not prevented. A new `.git/commondir` redirect and `exec`/`x` lines in a rebase todo are audited after the shell ends and checked again at the next start. A developer's Git command can use them before that. Safe construction would require `.git` to stay read-only and Git writes to be mediated outside the sandbox; that design is not built. The complete threat table and the measured Git writes are in [docs/git-access.md](docs/git-access.md).

## Package managers and caches

The home directory is denied, so each project gets its own cache at:

```
<home>/.cache/vajra/projects/<project name>-<hash>/
```

Vajra creates it with mode 0700, mounts only that project's directory read-write, and points each package manager at it with its own variable: `npm_config_cache`, `pnpm_config_store_dir`, `PIP_CACHE_DIR`, `GOMODCACHE`, `CARGO_HOME` and the rest listed in [docs/caches.md](docs/caches.md). `HOME` and `XDG_CACHE_HOME` do not move. Another project's cache is not in the view.

Supported ecosystems, declared in one table (`packages/vajra/src/ecosystems/index.ts`): Node.js (npm/pnpm/yarn/bun), Python (pip/uv), Go, Rust, Java/Kotlin (Maven and Gradle, including proxy system properties for the JVM in restricted mode), C/C++ (CMake/Make/Meson, `CCACHE_DIR`), .NET (NuGet), PHP (Composer), Ruby (Bundler/RubyGems), Deno, Dart/Flutter, Elixir, Haskell, Swift (SwiftPM) and Zig. Detection files, redirected variables, build output folders, registry presets and what was actually verified for each are in [docs/ecosystems.md](docs/ecosystems.md); several (.NET, Ruby, uv, ccache, Dart, Elixir, Haskell, Swift, Zig) are documented but not verified locally because the tool is not installed on the machine that measured the rest.

A cache is deliberately not shared between projects. A tool that ignores its variable fails closed. Cargo and rustc rename and remove build artifacts, so an output folder needs both `write` and `delete`, for example `"target/": { "write": true, "delete": true }`. A folder rule lets a tool remove entries inside the folder, but not the folder itself; a build tool that removes and recreates its output folder needs a disposable parent with `delete`, or must be changed to clear the folder instead. The full cache and Cargo notes are in [docs/caches.md](docs/caches.md); the deletion experiments are in [docs/output-folders.md](docs/output-folders.md).

## Troubleshooting

- **`Permission denied` or `Read-only file system` in the project.** That is the policy working. Open the control page and tick the right, or edit `.vajra.json` and run `vajra restart`. (A host you allow on the page works at once, with no restart.) Each operation needs a specific right; see [docs/rights-matrix.md](docs/rights-matrix.md).
- **A path outside the project is needed.** Paths outside the project cannot be granted from the control page. Name only project paths in `.vajra.json`.
- **A new agent fails on a fresh home.** A direct run (`vajra claude`) creates that agent's missing state directories. The plain `vajra` shell creates none and grants only directories that already exist; run the agent once outside Vajra first, or use the direct form.
- **A tool ignores the proxy variables.** It has no route in restricted mode and fails closed. Configure the tool's own proxy setting, or add the host it needs and set the tool's proxy explicitly.
- **A Git write fails.** In read-only mode all Git writes fail. In commit mode, configuration-changing commands still fail. Run the command outside the shell.
- **A build tool cannot remove its output folder.** Give the folder `write` and `delete` for its contents, or place it under a disposable parent with `delete`, or change the tool to clear contents in place.
- **`vajra doctor` says the machine cannot confine.** Run `vajra doctor --fix` and read the cause and the offered command.

## Known gaps

- **A shell granted more than one agent lets one read another's login.** The plain `vajra` shell grants the installed agents by default (every agent when none is detected), or exactly your `--agent <list>`. `vajra run --agent all -- ...` does the same for a directly started command. Use `vajra claude`, `vajra opencode`, `vajra codex` or `vajra agy`, a one-agent list, or `--agent none` when the command will not start another agent. A `vajra run` command that is not itself one of those agents gets no agent state.
- **A policy file that omits `env` passes the environment through unchanged**, including any tokens exported in your shell, with a warning naming secret-looking variables. The balanced default with no `.vajra.json`, the proposal `vajra init --yes` writes, and any explicit filtered `env` mode drop everything except the base set, the chosen agent's own variables, `allow` matches and Vajra's own variables; see [docs/project-policy.md](docs/project-policy.md).
- **Open mode shares the host network, and is no longer the default.** A confined agent can send the project, or anything it can read, to any reachable host. Restricted mode closes the direct route, but every allowed TLS host remains an outbound data channel, and the proxy cannot judge whether a request is appropriate.
- **Open mode isolates abstract Unix sockets only on Linux 6.12 or later** (Landlock ABI 6). On an older kernel a host service listening on one can be reachable. Restricted mode isolates them on every kernel, but a pathname socket inside a granted directory (the project, `TMPDIR`, or agent state) remains reachable in either mode. Keep sockets with authority over the host out of granted directories.
- **Names and metadata inside granted directories are visible**, including the project, toolchains and agent state.
- **Git commit mode has fixed costs.** Configuration-changing commands fail. Hidden state such as a new `.git/commondir` or executable rebase todos is detected after the fact, not prevented. A writable tracked `.gitattributes` can activate a filter the developer already configured, and environment variables on the developer side remain trusted.
- **Overload protection is polling, not a kernel limit.** It checks from the host every two seconds, so a fork faster than that can overshoot once; there is no total across sessions and no cgroup limit yet. See [docs/overload.md](docs/overload.md).
- **The activity record is partial.** `vajra activity` lists the files a session changed and, with a restricted or learning network, the hosts it reached; commands are recorded by default for interactive sessions (`--no-trace` turns them off; headless runs need `--trace-exec` or `--trace`), and file operations need `--trace`. Reads are not recorded unless `--trace-reads` is on.
- **Linux only, kernel 6.2 or later.** There is no macOS or Windows backend, and the CLI refuses to run elsewhere rather than running unconfined; macOS work is paused and macOS is not supported. A kernel with an older Landlock ABI is refused too, because it cannot enforce every right; `VAJRA_ALLOW_DEGRADED=1` runs it anyway with a loud warning. Development and most testing are on Ubuntu 24.04 on x86-64, and CI also records arm64 and other runners; see [docs/support.md](docs/support.md).
- **The same kernel and user account.** Vajra is a sandbox for an agent, not a virtual machine. Kernel exploits and a malicious developer are outside its scope.

## Layout and contributing

| Folder | What |
|--------|------|
| `packages/native` | Rust (napi) addon: Landlock, seccomp, command execution, path and environment handling, secret redaction |
| `packages/sandbox` | TypeScript policy library, platform check, change history, process-tree freezing. The CLI does not read its `.vajra-sandbox.json`; it reads `.vajra.json` |
| `packages/vajra` | The `vajra` command: CLI, shell, bubblewrap view, guard, control page, network proxy and relay, doctor, init |

Working rules are in [AGENTS.md](AGENTS.md); build and pull-request rules in [CONTRIBUTING.md](CONTRIBUTING.md); the security policy in [SECURITY.md](SECURITY.md); the threat model in [docs/threat-model.md](docs/threat-model.md); the documentation index in [docs/README.md](docs/README.md).

The earlier design with a Developer, a Manager and Workers was removed in commit `5916ddd`. It remains in the history before that commit, for example at `9f3be45`.
