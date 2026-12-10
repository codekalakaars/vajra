# Vajra

A CLI that confines a shell, so an AI coding agent running inside it cannot go haywire: read your keys, write outside the project, or delete what it was never meant to touch.

Working today: `vajra`, which opens a shell confined to the current project; `vajra claude` (and `opencode`, `codex` and `pi`), which starts one agent directly under the same confinement with only its own state; `vajra run`, which runs any one command confined; `vajra doctor`, which says whether this machine can enforce it; and `vajra init`, which proposes a project policy. Everything else in the repository is either a building block or a leftover, listed below.

## Getting started

```bash
pnpm install:global        # builds, then installs the `vajra` command to ~/.local/bin (no root)

# in any project: review and write a starter policy, then open a confined shell
cd ~/my-project && vajra init
vajra                   # then: claude, opencode, codex or pi

# can this machine enforce it?
vajra doctor
```

`pnpm install:global` (`scripts/install-global.sh`) installs a launcher that runs this checkout's build, so `pnpm build:all` updates it. `--prefix DIR` installs elsewhere, and `pnpm uninstall:global` removes it. It will not overwrite a `vajra` it did not create. It needs Node 22+, pnpm and a Rust toolchain.

`vajra init` looks at existing project folders and manifests, prints the proposed rights and risks, and asks before writing `.vajra.json`. Use `--print` to review without writing, `--yes` for a non-interactive write, and `--create-output-dirs` when you want it to create missing build folders. Existing policies are kept unless `--force` is passed. Git commit access requires the explicit `--git commit` option.

### Run an agent directly

The safest way to use Vajra is to start the agent itself under confinement, not a shell that will start it later:

```bash
vajra claude                 # claude, confined, with only ~/.claude and its cache
vajra opencode --continue    # the agent's own flags pass through unchanged
vajra codex
vajra pi

vajra run -- make test       # any one command, confined
vajra run --agent claude -- claude --model opus
vajra run --no-browser --agent none -- sh -c 'ls'
```

`vajra claude`, `vajra opencode`, `vajra codex` and `vajra pi` are shorthand for `vajra run --agent <name> -- <name> [args...]`. Vajra's own flags go **before** the agent name (`vajra --no-browser claude`); everything after the name is the agent's and is passed through unchanged.

`vajra run [--no-browser] [--agent <name|none>] -- <command> [args...]` runs exactly one command in the same allowlisted view, with Landlock, seccomp and restricted networking when the policy says so. A known `--agent` name grants **only that agent's own directories**; `none` grants no agent state. Without `--agent`, a command whose basename is `claude`, `opencode`, `codex` or `pi` is recognised and gets that profile; anything else gets no agent state. The other agents' state directories do not exist in the view at all, so a prompt-injected agent cannot read another agent's login.

The command inherits stdin, stdout and stderr unchanged. It works with pipes and without a terminal, and an interactive agent keeps the terminal when there is one. Vajra's own messages go only to stderr, so stdout carries nothing but the command's output. The exit code is the command's own, except:

| Exit code | Meaning |
|-----------|---------|
| 125 | Vajra could not start: a bad option, no such project, a policy it cannot enforce, or a setup refusal |
| 126 | the command was found but could not be executed |
| 127 | the command was not found |

The control page works the same way. **Apply and restart shell** stops the running command politely (SIGTERM, then SIGKILL after the grace period), starts a fresh confined session from the new rules, and starts the command again. A known agent is restarted with its own continue option (`claude --continue`, `opencode --continue`, `codex resume --last`, `pi --continue`); an unknown command is restarted with the same command and arguments. The loop ends when the command exits by itself, and its exit code is Vajra's.

The plain `vajra` shell still exists for work that needs an interactive shell with several tools. It cannot know which agent will run, so it must grant every agent's state at once. **Inside that one shell, one agent can read another agent's login.** Prefer `vajra <agent>` when starting an agent.

Inside any session, what the command can read, write and delete in the project is set by a `.vajra.json` file, described below. Without one the project is read-only. Outside the project, only these are allowed:

- the system programs and libraries (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc` read-only, `/opt`), and the DNS configuration files under `/run/systemd/resolve` plus whatever `/etc/resolv.conf` resolves to (only those files: the directory also holds systemd-resolved's sockets);
- the directories on `PATH`, plus the install directory of the command itself, so it can start;
- a tool manager kept directly under your home (`~/.nvm`, `~/.pyenv` and the like), when a `bin` or `shims` directory in it is on `PATH`, read-only; `~/.rustup` is also read-only when it exists, for the Rust toolchain and rustup settings;
- a private temporary directory for this run (`TMPDIR` points at it), removed when it ends;
- your git config, read-only;
- the directories each supported agent keeps its login, settings and history in (see [Coding agents](#coding-agents)).

Everything else is denied, including your home directory (`~/.ssh`, `~/.aws`, other projects) and the shared `/tmp`.

Three layers apply, and the shell and everything it starts cannot lift any of them:

| Layer | What it does |
|-------|--------------|
| **bubblewrap** | Builds an allowlisted root: only the system roots, project, tool paths, agent state and caches that Vajra grants are mounted. Other host paths, including home contents and host filesystem sockets, do not exist in the view. The shell gets a private `/tmp`; a project path with `read: false` is removed from the view, and paths with `write` or `delete` are mounted read-write. |
| **Landlock** | Inside the view, decides what may be read, written, created and removed, and denies everything outside the project and the paths above. For paths hidden by the view it does not narrow read: withholding `READ_FILE` from directory grants would also make files created during the session unreadable. A guard run without the view still narrows read, so new files there may be unreadable. |
| **seccomp** | Closes the calls that would get around the other two: `ptrace`, `io_uring_setup`, `mount`, `unshare` and `setns`, new namespaces through `clone`, opening a file by handle, loading kernel code, and typing into your terminal (`TIOCSTI`). |

If the machine cannot enforce any of them, `vajra` refuses to run.

### Changing the rules while you work

None of the three layers can be loosened or tightened in a running shell, so a change means a restart, and `vajra` makes that one click. When it starts it opens a **control page** in your browser (`--no-browser` prints the address instead). The page lists every file and folder with its read, write, delete and create rights and where each comes from (a rule, the folder above, or the default). Ticking a box writes the rule to `.vajra.json` after checking that the shell could start from the result; a change that cannot be enforced is refused with the reason and the file is left as it was.

In restricted network mode the page has a Network section too. It shows the mode, the preset names, the explicit `host:443` entries and the effective list, both for the running shell and for what is on disk, and it lists the running proxy's recent denials (`host:port`, reason, count, last seen). Each denial that is a valid DNS name on port 443 gets one **Allow** button that adds exactly that entry to `allow`; there is also a box for typing another `host:443`. The page can switch between open and restricted mode, but only after showing a confirmation that names what stops working. Every edit goes through the same parser and validate-before-keep writer as the rights, and takes effect after **Apply and restart shell**; the running shell is not changed.

A change does not touch the running session. The page then offers **Apply and restart shell**: `vajra` asks the agent that is running in the terminal to finish (so it saves its session), stops the shell, starts a new one from the new rules, and starts the agent again with its own continue option. For `vajra run` / `vajra <agent>`, it stops the running command the same way, starts a fresh confined session, and restarts a known agent with its continue option or an unknown command with the same command and arguments:

| Agent | Started again with |
|-------|--------------------|
| `claude` | `claude --continue` |
| `opencode` | `opencode --continue` |
| `codex` | `codex resume --last` |
| `pi` | `pi --continue` |

Only the agent's name and that option carry over, not the flags it was first started with. Anything else that was running in the shell is stopped.

The page listens on `127.0.0.1` only. Every request needs a random token that only your browser is given, in the address it was opened with, and requests with another `Host` or `Origin` are refused. In open mode the shell shares your network, so it can reach the port but not the token, and so cannot change its own rules. In restricted mode the page is on host loopback, which is not the shell's loopback, so the shell cannot reach it at all.

### Setting up

You need Linux with kernel 5.13+ (Landlock), `bubblewrap` (`apt install bubblewrap`), and a way for it to make a user namespace. `vajra doctor` shows each of these, and **`vajra doctor --fix` walks through the repairs**: it shows the exact commands for each problem, asks before running them (some use `sudo`), and checks again afterwards. It never changes the machine without a yes.

**Ubuntu 24.04 and later block that by default** (`kernel.apparmor_restrict_unprivileged_userns=1`), and `bwrap` then fails with `setting up uid map: Permission denied`. The narrow fix is an AppArmor profile that allows only `bwrap`, which needs `sudo` once; `vajra doctor --fix` does this for you. To do it by hand, save this as `/etc/apparmor.d/vajra-bwrap`:

```
abi <abi/4.0>,
include <tunables/global>
/usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

then load it with `sudo apparmor_parser -r /etc/apparmor.d/vajra-bwrap`.

Allowing user namespaces for every program (`sysctl kernel.apparmor_restrict_unprivileged_userns=0`) also works but is broader than Vajra needs.

### The project policy: `.vajra.json`

Put this file at the project root to say what the command may read, write and delete in each file and folder. It starts from read-only, and a path that is not named inherits from the folder around it:

```json
{
  "version": 1,
  "git": "commit",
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

Rules come from `.vajra.json`, and from the control page while `vajra` runs, which writes a change back to that file. The `vajra` command has no rule options; `--no-browser` is the only one it adds. `vajra run` adds `--agent`, which chooses the agent profile, not a project right. Without a file the project is read-only, and Vajra says so when the session starts; the first rules can be added on the control page.

Git metadata is read-only by default. Set top-level `"git": "commit"` to opt in to letting Git write the project's index, objects, refs, logs and commit state, so `git add`, commits, branches and ordinary history operations work. Git config, hooks, attributes that Git reads from `.git/info`, alternates and linked-worktree metadata remain read-only. Commands that change Git configuration or register worktrees/submodules (`git remote add`, tracking setup, `git push -u`, `git submodule add`, `git worktree add`) fail inside the shell; ask the developer to run them outside it. The control page has the same Git access switch.

Commit mode does not prevent an agent from creating a `.git/commondir` redirect or adding an executable `exec`/`x` command to an in-progress rebase todo. Vajra audits these states after the shell ends and reports them on the next start if a shell crashed before reporting. They are detected after the fact, not prevented: between the shell ending or crashing and the next `vajra` start, a developer's own Git command can execute them. If a rebase is present that you did not start, run `git rebase --abort` before using Git. Safe-by-construction would require `.git` to stay read-only and Git writes to be mediated outside the sandbox; that is a future design and is not built.

The command cannot write or delete the policy file itself. Some policies cannot be enforced exactly, because the kernel only adds rights below a folder. `vajra` refuses to start for those and says why. The main ones: no `write` or `delete` at the root (use `"default": { "create": true }` to let the shell make new files in the root without changing the ones there, or `"create": true` on a folder; the control page has a Create column), no `delete` on a single file, and no `"hidden": true` (use `"read": false`, which also removes the name from the view). The full format, every refusal and the reasons are in [docs/project-policy.md](docs/project-policy.md). `vajra doctor` says whether this machine can enforce confinement at all; it does not check the policy file.

### Network

The network is **open by default**. `vajra` then shares the host network and prints `vajra: network: NOT restricted`; nothing else changes. To restrict it, opt in in `.vajra.json`:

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

`allow` entries are exact lowercase `host:443` names; wildcards, IP literals and other ports are refused. `presets` are local, versioned API-host lists (`opencode-go`, `anthropic`, `openai`). The effective list, sorted and de-duplicated, is what the shell gets.

A restricted shell runs in a private network namespace with only namespace-local loopback. Its only route out is a small relay inside that namespace, which forwards every TCP connection to a host egress proxy over one read-only mounted Unix socket. The proxy accepts `CONNECT` only, resolves names itself, refuses private or special-use answers, and permits exactly the effective list. `vajra` prints `vajra: network: restricted to a:443, b:443` (or `vajra: network: restricted: no hosts allowed`) only after the namespace, proxy and relay are up and the guard has been applied, and before the shell starts.

Restricted mode is fail-closed. `vajra` refuses to start, with a reason, if bubblewrap cannot make a network namespace, the proxy cannot start, the socket cannot be mounted, or the relay cannot bind; it never retries without the namespace. `vajra doctor` has a `Network isolation` line for the namespace probe.

What changes inside a restricted shell:

- Host services on `127.0.0.1` (a database, a dev server on the host, the control page) are no longer the shell's loopback. Run them inside the shell if you need them there.
- `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy`, `ALL_PROXY` and `all_proxy` point at the relay; `NO_PROXY`/`no_proxy` are `127.0.0.1,localhost,::1`. Vajra also sets `NODE_USE_ENV_PROXY=1`, which Node 24's built-in `fetch` needs.
- A tool that ignores proxy variables has no route and fails closed. Node's `fetch` before Node 24, or an application with its own HTTP stack, needs its own proxy setting.
- Package registries and other services work only after they are named in `allow`. A denied request prints one line for the developer, for example `vajra: network denied registry.npmjs.org:443 (not in the allowlist)`, once per target.
- The control page has the denial list and a one-click **Allow** for each valid `host:443` denial, plus a box for another `host:443`. The startup summary prints `vajra: denied hosts can be allowed on the control page`. A change takes effect after **Apply and restart shell**; the running shell keeps the old allowlist until then.
- The control page stays on host loopback and is unreachable from the shell.

If the proxy dies while the shell runs, the shell still has no network route: Vajra prints one error and keeps the private namespace; it does not open anything.

### Package manager caches

The shell cannot write under your home directory, so a package manager that keeps its cache there fails: npm says `Log files were not written due to an error writing to the directory: ~/.npm/_logs`, and pnpm, yarn, pip, uv, go and bun have the same problem. Each project gets its own cache instead, at:

```
<home>/.cache/vajra/projects/<project name>-<hash>/
```

`vajra` makes that directory (mode 0700) before the shell starts, mounts only that one project's directory read-write, and points each tool at it inside the shell:

| Tool | Environment variable |
|------|----------------------|
| npm | `npm_config_cache` (npm's logs live under it) |
| pnpm | `pnpm_config_store_dir` |
| yarn | `YARN_CACHE_FOLDER` |
| pip | `PIP_CACHE_DIR` |
| uv | `UV_CACHE_DIR` |
| go | `GOCACHE`, `GOMODCACHE` |
| bun | `BUN_INSTALL_CACHE_DIR` |
| Cargo | `CARGO_HOME` |

`HOME` and `XDG_CACHE_HOME` are left alone, so the agent's own state does not move. The rest of `~/.cache` and `~/.cache/vajra` stay denied; a shell on one project cannot read or write another project's cache.

pnpm 11 and later read `pnpm_config_store_dir`; a pnpm version that does not read that name cannot write its store, so it fails closed rather than reaching the denied home directory.

The first install in a project is cold, and later installs in the same project reuse the directory. To free the space, stop the shell and delete that one directory (`rm -rf ~/.cache/vajra/projects/<name>-<hash>`); `vajra` makes a fresh one next time. A cache is deliberately **not** shared between projects: caches hold packages and compiled objects keyed by name and version, so one project could plant a package that another project then trusts. A tool that ignores its variable fails closed; no other path is granted.

**Cargo.** `cargo` and `rustc` can run through the rustup proxy. When `~/.rustup` exists, it is granted read and execute access so rustup can read `settings.toml` and the installed toolchains; it remains read-only. It contains rustup settings, installed toolchain binaries and components, and update metadata. This machine's `.rustup` contains no credential files. A custom toolchain can contain arbitrary user-provided files, so keep private material out of toolchain directories.

Cargo's writable home is the project's `cargo/` cache directory, set with `CARGO_HOME`; registry data, downloaded crates and git checkouts are therefore separate for each project. The shell does not grant `~/.cargo`: its `bin/` directory can be used from `PATH`, while `~/.cargo/credentials.toml`, `config.toml` and registry contents remain denied. Rust build output belongs in a project folder with both `write` and `delete`, usually `"target/": { "write": true, "delete": true }`. Cargo and rustc rename and remove build artifacts there; write alone is not enough.

### Coding agents

Each agent gets exactly the directories it keeps its login, settings and history in, and nothing beside them (never `~/.local`, `~/.config` or the home directory). The table below lists them.

`vajra claude`, `vajra opencode`, `vajra codex` and `vajra pi` (or `vajra run --agent <name> -- ...`) start that agent directly and grant **only its** state. The other agents' state directories are absent from the view (`ENOENT`), so one agent cannot read another's login. A first run also makes the chosen agent's missing state directories, so a fresh home works without starting the agent unguarded first.

The plain `vajra` shell is different: it is opened before the agent is chosen, and a process cannot be given more rights later, so the shell grants every agent at once. **This caveat applies only inside that shell: one agent can read another agent's login.** The shell prints that warning and points at the direct form.

Any session is also where a project gets read-only by default: without a `.vajra.json`, the agent can read the project but not edit it (see the policy above).

| Agent | Writable | Notes |
|-------|----------|-------|
| `claude` | `~/.claude`, `~/.claude.json`, `~/.cache/claude-cli-nodejs`; follows `CLAUDE_CONFIG_DIR` | Tested with a real `claude` in an isolated home. Its install directory stays read-only, so it cannot rewrite itself. It wants a lock file and a temp file for `~/.claude.json` in your home directory, which stays closed, so it updates the file in place without the lock: run one session at a time. |
| `opencode` | data, state and cache under `~/.local/share`, `~/.local/state`, `~/.cache`; follows `XDG_*` | Tested with the real `opencode` and its real sessions. Its config directory is **read-only**, so it cannot edit its own settings or add plugins. |
| `codex` | `~/.codex`; follows `CODEX_HOME` | Checked with the real `codex` 0.162 (run with a scratch home, not logged in): it starts, makes the symlinks to itself that it needs in `~/.codex/tmp`, and gets the sandbox notice. It applies a sandbox of its own, which stacks inside this one. |
| `pi` | `~/.pi/agent`; follows `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR` | Checked with the real `pi` (the `@earendil-works/pi-coding-agent` package, run with a scratch home, not logged in): it writes only under its agent directory. |

**Telling the agent it is sandboxed.** The kernel's wording for a refused write, "Read-only file system" or "Permission denied", says nothing about a policy, and an agent that takes it for a broken disk goes looking for a way past (remounting, `sudo`, a writable copy in `/tmp`). So each shell carries a notice for the agent: what it can write, what is hidden, that a refusal is the policy and not a fault, that it must not try to get around it, and that it should stop and tell you which path it needed so you can allow it on the control page. In restricted network mode the same notice states the exact allowed `host:443` list, that there is no other route, that a failed connection to another host is policy rather than an outage, that tunnelling, another proxy or another DNS setting is not allowed, that tools ignoring `HTTPS_PROXY` fail closed, and that the agent should stop and name the exact `host:443` it needed so you can allow it. It is handed over by a small launcher for each agent that sits first on `PATH` inside the shell: `claude` and `pi` get `--append-system-prompt`, `opencode` gets its `instructions` config, and `codex` gets `-c developer_instructions=...`. Each way was checked against the agent itself, and it is rebuilt for each restart so it names the current rules. `sudo`, `su`, `doas`, `mount` (when it would change something), `umount`, `fusermount`, `fusermount3`, `unshare`, `nsenter` and `chroot` answer with the same message and exit 1.

This is advice to the agent, not enforcement: the sandbox is what stops it, and an agent that runs `/usr/bin/sudo` by full path gets the kernel's own refusal.

A direct command makes the chosen agent's missing state directories before the shell is built, so a fresh home works without running the agent unguarded first. It creates only directories below the real home, with mode 0700, refuses a symbolic link or a path outside home, and never makes a file such as `~/.claude.json`; it prints one line naming what it made. The plain `vajra` shell cannot know which agent will start, so it still grants only directories that already exist: log in or run the agent once, unguarded, before using the shell for a new agent. The agent's install directory is granted read and run, so it starts from inside the shell. A program with no profile cannot write its own state: outside the project, only the agent directories above, the private temporary directory and the usual devices such as `/dev/tty` are writable, and there is no option to add another path. If something fails with "Permission denied", that is the sandbox working; the control page can widen the project rules, but a path outside the project cannot be added yet.

## What it does not do

- **The network is open unless you opt into restricted mode.** A confined agent can still send the project, or anything it can read, over the network; this is the biggest gap. `"network": { "mode": "restricted" }` closes the direct path, but every allowed TLS host remains an outbound data channel, and the proxy cannot judge whether a request is appropriate. Abstract Unix sockets are isolated only in restricted mode; in open mode a host service listening on one can still be reachable. Restricted mode also hides host filesystem sockets by not mounting them, but the full Docker/D-Bus/X11 socket fixture matrix has not been tested.
- **Names and metadata inside granted directories are visible.** The shell can learn names, types and sizes under paths it is allowed to read or run from, including the project, toolchains and agent state. The view hides host paths outside those grants.
- **A socket inside a granted directory is reachable.** Landlock does not restrict connecting to pathname Unix sockets. Keep sockets with authority over the host out of directories granted to the shell.
- **A hidden name cannot be inside a writable folder.** A writable folder is shared with the real project, so every name in it shows. `vajra` refuses that policy; hide the folder itself or make it read-only.
- **The environment is passed through unchanged**, including any tokens exported in your shell.
- **Git commit mode is opt-in and has fixed costs.** Git configuration changes and worktree or submodule setup commands fail because config, hooks, and worktree metadata are read-only. Empty protected placeholders may be left in `.git` and nested Git directories. Repositories present in writable folders at shell startup have their Git config, hooks and related execution paths protected, including nested `.git` pointer files. Repositories created after startup are not protected until Vajra restarts and rescans. A writable tracked `.gitattributes` can activate a filter the developer already configured. A new `.git/commondir` redirect and `exec`/`x` commands in rebase todos are not prevented; Vajra detects them after the shell ends and reports them at the next start. Until then, a developer's own Git command can execute them. Abort rebases you did not start with `git rebase --abort`. Safe-by-construction would require read-only `.git` plus Git operations mediated outside the sandbox, a future design that is not built. Developer-side environment variables remain trusted input.
- **`node_modules/` and `target/` can be made writable with a rule on the folder itself**, such as `"node_modules/": { "write": true, "delete": true }`. The rule applies to the whole folder; only Read, Write and Delete are supported. Rules inside it and rules for files named `node_modules` or `target` are refused. Without a folder rule, the walker gives these folders read and run and does not look inside. A writable `node_modules/` or `target/` prints a warning at startup because changes there do not show in `git diff` and can run when you build or test. Change history for rollback exists in `packages/sandbox` but is not connected.
- **No audit log** of what the command did.

Platform: **Linux only**, kernel 5.13+ (Landlock) and bubblewrap. `sudo` is needed once on Ubuntu 24.04 and later, for the AppArmor profile above.

## What else exists

| Piece | Status |
|-------|--------|
| `vajra`: a shell confined to a project | Landlock, seccomp and the allowlisted bubblewrap view are tested end to end when bubblewrap can make its namespaces; those tests skip without the AppArmor profile above |
| `vajra run` / `vajra <agent>`: one command confined, with only its own agent state | Landlock, seccomp, the view, per-agent ENOENT isolation, stdout purity, exit codes and restart/resume are tested end to end; skips without bubblewrap |
| Restricted networking (`"network": { "mode": "restricted" }`) | Built and tested: private network namespace, in-namespace relay, host CONNECT proxy, allowlist, denial report, fail-closed setup, teardown and restart |
| `vajra doctor`: can this machine enforce it? | Built, tested |
| Landlock confinement in the native addon | Built, tested |
| Glob rules and `.vajra-sandbox.json` in `packages/sandbox` | Built, tested, a library API. **`vajra` does not read it**; it reads `.vajra.json` |
| Change history for rollback | Built, tested, not connected |
| Freeze and thaw a process tree | Built, tested, not connected |

## Layout

| Folder | What |
|--------|------|
| `packages/native` | Rust (napi) addon: Landlock, running a command with a deadline, path and env handling, secret redaction |
| `packages/sandbox` | TypeScript: the policy (rules, config file), the platform check, change history, process-tree freezing |
| `packages/vajra` | The `vajra` command: the shell (`src/cli/shell.ts`), the view (`src/view/`, which turns the policy into bubblewrap mounts), the guard engine (`src/guard/`, which applies Landlock and seccomp and starts the shell) and `doctor` |

Working rules are in [AGENTS.md](AGENTS.md), how to build and contribute in [CONTRIBUTING.md](CONTRIBUTING.md), the security policy in [SECURITY.md](SECURITY.md), and design decisions and reference in [docs/](docs/README.md). The allowlisted root and its relationship to Landlock are described in [docs/view-design.md](docs/view-design.md).

## History

The previous design (a Developer that plans, a Manager that schedules, parallel Workers) was removed in commit `5916ddd`. It is in the history before that commit, for example at `9f3be45`.
