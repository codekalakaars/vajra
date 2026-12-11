# Coding agents

Vajra supports Claude Code, OpenCode and Codex directly. Each profile names only the directories that agent keeps its login, settings and history in, never a shared parent such as `~/.local`, `~/.config` or `~/.cache`.

`pi` is not a supported agent in this build: there is no `pi` profile in `guard/agents.ts` and no `vajra pi` command. Support for it was removed.

The profiles are in [`packages/vajra/src/guard/agents.ts`](../packages/vajra/src/guard/agents.ts). The tests in [`guard-agents.test.mjs`](../packages/vajra/test/guard-agents.test.mjs) and [`run-command.test.mjs`](../packages/vajra/test/run-command.test.mjs) assert the paths and the isolation described here.

## Direct form and shell form

`vajra claude`, `vajra opencode` and `vajra codex` start one agent directly. They grant only that agent's state; the other agents' directories are absent from the view with `ENOENT`, so one agent cannot read another's login.

`vajra run --agent <name> -- ...` and `vajra run -- <name> ...` do the same. `--agent` also takes a comma-separated list, `--agent claude,codex`, on `vajra run` and on the plain shell: exactly those agents' state, environment variables, launcher shims and default network hosts are granted, and the others' directories are absent. See [cli.md](cli.md) for how a command is matched to a profile.

The plain `vajra` shell is opened before an agent is chosen, and a process cannot be given more rights later, so it needs its scope decided at startup. With `--agent <list>` that scope is the list. With no `--agent` it is the agents installed on this machine — a binary on `PATH` (never one supplied by the project), or a state directory that already exists, the same detection `vajra doctor` reports — and when none is detected it falls back to every agent, so a first login still works. One agent granted can read only its own login; two or more granted can read each other's, and the shell says so, naming who is granted, who is not, and the `--agent` flag that changes it. A command started with `vajra run` gets no agent state unless its own basename is one of the three agents or `--agent` names some; a shell command is a plain command there. Use `--agent all` when a command really needs every agent's existing state: it grants them, prints the cross-agent warning, and creates nothing.

## What each profile grants

| Agent | Writable | Read-only | Overrides |
|-------|----------|-----------|-----------|
| `claude` | `~/.claude`, `~/.claude.json`, `~/.cache/claude-cli-nodejs` | its install directory, through `PATH` or the command's own directory | `CLAUDE_CONFIG_DIR` moves the config and removes `~/.claude` and `~/.claude.json` from the grant |
| `opencode` | `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.cache/opencode` | `~/.config/opencode` | `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME` |
| `codex` | `~/.codex` | its install directory | `CODEX_HOME` |

Each profile also declares its own environment variables in the same file (`env`): claude `ANTHROPIC_*` and `CLAUDE_*`, codex `OPENAI_*` and `CODEX_*`, opencode `OPENCODE_*` and `XDG_*`. In filtered env mode only the granted agents' variables are kept (a list keeps their union, `--agent all` keeps all three, `--agent none` keeps none, and a plain shell with no choice keeps its installed agents'); see [project-policy.md](project-policy.md).

Only paths that exist are granted; a missing directory is skipped. Set an override to an absolute path. A relative value is ignored for every override, so the default is used, and Vajra prints one line saying which variable it ignored and what it used instead (`vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~/.claude`).

The OpenCode config directory is read-only, so the agent cannot edit its own settings or add plugins. A Claude install directory is read-only, so it cannot rewrite itself. Codex applies a sandbox of its own, which stacks inside this one.

The profile notes in the source record one operational detail: Claude would put a lock file and a temporary file for `~/.claude.json` in the home directory, which stays closed, so it updates the file in place; run one Claude session at a time.

## First run on a fresh home

A direct run creates the missing state directories only when it resolves exactly one agent: `vajra <agent>`, `--agent <name>`, or a command whose basename is one of the three agents. `--agent all`, `--agent none`, a shell command and any other command create nothing. The rules are:

- create only directories below the real `HOME`;
- mode 0700;
- every existing component must be a real directory owned by the current user;
- refuse a symbolic link or a path outside home;
- never create a file such as `~/.claude.json`;
- print one line naming what it made.

The plain shell creates no agent state, however it is scoped. It grants only directories that already exist, so log in or run a new agent once outside Vajra first, or use the direct form.

## The sandbox notice

The kernel's wording for a refused write, `Read-only file system` or `Permission denied`, says nothing about a policy. An agent that reads it as a broken disk may try to remount, use `sudo`, or copy the project to `/tmp`. Each session therefore carries a notice for the agent: what it can write, what is hidden, that a refusal is the policy, that it must not try to get around it, and that it should stop and name the path it needed.

The notice is handed over by a small launcher placed first on `PATH` inside the shell:

| Agent | Channel |
|-------|---------|
| `claude` | `--append-system-prompt` |
| `opencode` | its `instructions` config, through `OPENCODE_CONFIG_CONTENT` when the person has not set one |
| `codex` | `-c developer_instructions=...` |

In restricted network mode the notice also states the exact allowed `host:443` list, that there is no other route, that a failed connection is policy, that tunnelling or another proxy or DNS setting is not allowed, and that a tool ignoring `HTTPS_PROXY` fails closed.

The same directory holds blockers for commands an agent reaches for when a write is refused: `sudo`, `su`, `doas`, `mount` (except a read-only listing), `umount`, `fusermount`, `fusermount3`, `unshare`, `nsenter` and `chroot` answer with the notice and exit 1. A command run by its full path, such as `/usr/bin/sudo`, gets the kernel's own refusal instead.

This is advice to the agent, not enforcement. The view, Landlock and seccomp are the enforcement.
