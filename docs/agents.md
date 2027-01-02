# Coding agents

Vajra supports **Claude Code**, **OpenCode** and **Codex**. Each gets only the
folders that hold its own login, settings and history, never a shared parent such
as `~/.config`. There is no `pi` agent.

Profiles: [`agents.ts`](../packages/vajra/src/guard/agents.ts). Tests:
[`guard-agents`](../packages/vajra/test/guard-agents.test.mjs),
[`run-command`](../packages/vajra/test/run-command.test.mjs).

## Direct form and shell form

| You run | Agent state granted |
|---------|---------------------|
| `vajra claude` (or `opencode`, `codex`) | That agent only |
| `vajra run -- claude …` | That agent only |
| `--agent claude,codex` | Exactly those |
| `vajra` (plain shell) | Every installed agent (all if none is found) |
| `--agent all` | All, with a warning; creates no agent home directories |
| Any other command | None |

Another agent's folder does not exist inside the sandbox, so one agent cannot
read another's login. **Two or more agents in one shell can**, and the shell says
so. The plain shell decides its scope at start because rights cannot be added
later. See [cli.md](cli.md).

## What each profile grants

| Agent | Writable | Read-only | Overrides |
|-------|----------|-----------|-----------|
| `claude` | `~/.claude`, `~/.claude.json`, `~/.cache/claude-cli-nodejs` | Its install folder | `CLAUDE_CONFIG_DIR` (replaces the first two) |
| `opencode` | `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.cache/opencode` | `~/.config/opencode` | `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `OPENCODE_CONFIG_DIR` |
| `codex` | `~/.codex` | Its install folder | `CODEX_HOME` |

- **Environment variables** kept in filtered mode: claude `ANTHROPIC_*`,
  `CLAUDE_*`; codex `OPENAI_*`, `CODEX_*`; opencode `OPENCODE_*`, `XDG_*`.
  See [project-policy.md](project-policy.md#the-env-key).
- Only existing folders are granted. A relative override is ignored, with a
  warning.
- OpenCode cannot edit its own settings or add plugins; Claude cannot rewrite its
  install.
- An agent installed inside a folder it writes, as Codex's own installer does with
  `~/.codex/packages`, cannot change that part of it, so it cannot update itself in a
  session: update it outside. If a link in a writable folder leads to the program, the
  session does not start.
- Codex's own command sandbox cannot start inside Vajra (seen with Codex
  0.180.0): it needs namespaces, which Vajra refuses, so the commands Codex runs
  fail. Turn it off with `vajra codex --sandbox danger-full-access`. Despite the
  name, Vajra's limits on files, network and commands still apply; what you lose
  is Codex's own second layer. Do not use that option outside Vajra. Vajra leaves
  it out of the resume command it prints, so type it again when you resume.
- Codex as a [helper](cli.md#handing-a-task-to-a-helper) is different: its own
  sandbox is already off, and its Codex home is a temporary folder. With a ChatGPT
  account there is no login in it: all helpers share one Codex, which you sign in to
  once with `vajra helper-login`.
- Claude as a helper gets an empty Claude folder, so it can run beside your own
  Claude session. It needs a token or key you set yourself.
- Codex's `app-server-control` and `app-server-daemon` directories are mounted
  empty in each session, so host service files stay outside and session files
  written there are temporary. Ordinary login, settings, history and session
  files still save to the Codex home. If the Codex home exists, Vajra creates
  any missing service directories there as empty owner-only mountpoints
  (mode `0700`). Existing directories keep their contents and permissions.
  Vajra refuses to start if either mount cannot be set up.
- Run one Claude session at a time: it updates `~/.claude.json` in place, because
  the home folder is closed to lock and temporary files.
- OpenCode always runs with its own private server inside the sandbox
  (`--standalone`, added on the subcommands that accept it): its background
  service runs outside, and a client that attached to it would run its commands
  there, outside the sandbox. Its registration files (`service.json` and its
  channel spellings, plus the handoff ticket) never enter the sandbox:
  `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD` are removed from the
  environment, a given `--server` is refused, the read-only config folder is
  rebuilt without them, and the state folder on this machine is not mounted
  at all. In its place the shell gets Vajra's own persistent copy of the state
  folder (under Vajra's state directory, `opencode-state`), mounted writable
  at the usual path and seeded once, on first use, from the ordinary files of
  the host folder — never the registration, lock or handoff files, and never
  through a symbolic link. From then on the two are separate: safe-save
  renames and new files inside persist across sessions in the copy, changes
  made inside do not reach the outside OpenCode, and changes made outside do
  not enter. Two OpenCode sessions at once share the one copy, as they shared
  the host folder before. Saved conversations still list inside, from the
  same data folder, which stays shared. The config folder keeps its snapshot
  behaviour: it is read-only inside, rebuilt from launch, so a settings file
  added on this machine during a session appears at the next launch. See
  [threat-model.md](threat-model.md).

## First run on a fresh home

A direct run that resolves **one** agent creates its missing folders: only under
your home, mode 0700, never through a link, never a file such as
`~/.claude.json`, and it prints what it made.

The plain shell creates nothing, so log in once outside Vajra, or use the direct
form.

## The sandbox notice

A refused write says only `Read-only file system`, which an agent may take for a
broken disk and try to work around. So each session tells the agent what it can
write, what is hidden, that a refusal is policy, and to stop and name the path it
needs.

| Agent | Delivered through |
|-------|-------------------|
| `claude` | `--append-system-prompt` |
| `opencode` | `instructions` via `OPENCODE_CONFIG_CONTENT`, if you have not set it |
| `codex` | `-c developer_instructions=…` |

On a restricted network it also lists the allowed hosts and says not to tunnel
around them.

`sudo`, `su`, `doas`, `mount` (except listing), `umount`, `fusermount`, `fusermount3`, `unshare`,
`nsenter` and `chroot` are replaced with stubs that show the notice. A full path
such as `/usr/bin/sudo` gets the kernel's own refusal.

**This is advice, not enforcement.** The view, Landlock and seccomp enforce.
