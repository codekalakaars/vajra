<!-- Generated from docs/agents.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Agents

Three agents have direct profiles: Claude Code, OpenCode and Codex. Each profile names only that agent’s own directories — never a shared parent such as `~/.local`, `~/.config` or `~/.cache` — plus its own environment variables and network presets. Any other command can still run confined through `vajra run`, with no agent state granted.

On this page

- [What each agent is granted](#profiles)
- [Environment variables and the sandbox notice](#env-notice)
- [Direct commands vs the plain shell](#direct-and-shell)
- [First run and missing state](#first-run)
- [Restart and resume options](#resume)

## What each agent is granted

| Agent | Writable state | Read-only | Network presets |
| --- | --- | --- | --- |
| **Claude Code** `claude` | `~/.claude`, `~/.claude.json`, `~/.cache/claude-cli-nodejs` | Its install directory, through `PATH` or the command’s own directory | `anthropic`: `api.anthropic.com:443`, `platform.claude.com:443` |
| **OpenCode** `opencode` | `~/.local/share/opencode`, `~/.local/state/opencode`, `~/.cache/opencode` | `~/.config/opencode` | `opencode-go`: `models.opencode.ai:443`, `opencode.ai:443` |
| **Codex** `codex` | `~/.codex` | Its install directory | `openai`: `api.openai.com:443`; `chatgpt`: `chatgpt.com:443`, `auth.openai.com:443` |

- Only paths that exist are granted; a missing directory is skipped (except for first-run creation, below).
- **Overrides move the grant.** `CLAUDE_CONFIG_DIR` moves Claude’s config, and removes `~/.claude` and `~/.claude.json` from the grant. `CODEX_HOME` moves Codex’s state. `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME` move OpenCode’s data, state, cache and config directories respectively.
- Set an override to an absolute path. A relative value is ignored for every override, so the default is used, and Vajra prints one line saying which variable it ignored and what it used instead, for example `vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~/.claude`.
- OpenCode’s config directory is read-only, so the agent cannot edit its own settings or add plugins. A Claude install directory is read-only, so it cannot rewrite itself. Codex applies a sandbox of its own, which stacks inside this one.
- OpenCode always runs with its own private server inside the sandbox (`--standalone`, added on the subcommands that accept it): its background service runs outside, and a client that attached to it would run its commands there, outside the sandbox. Its registration files (`service.json` and its channel spellings, plus the handoff ticket) are hidden in the config and state folders, `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD` are removed from the environment, and a given `--server` is refused. Sessions saved outside still list inside, from the same data folder. See [Threat model](threat-model.md).
- Claude updates `~/.claude.json` in place (its lock and temporary files would otherwise land in the closed home directory), so run one Claude session at a time.

## Environment variables and the sandbox notice

Each profile also declares its own environment variables: Claude `ANTHROPIC_*` and `CLAUDE_*`, Codex `OPENAI_*` and `CODEX_*`, OpenCode `OPENCODE_*` and `XDG_*`.

In filtered environment mode only the granted agents’ variables are kept — a list keeps their union, `--agent all` keeps all three, `--agent none` keeps none, and a plain shell with no choice keeps its installed agents’. See [Configuration](configuration.md#env-scrubbing).

Every session also carries a short notice for the agent, handed over by a small launcher placed first on `PATH` inside the session.

It says what the agent can write, what is hidden, that a refusal is the policy (not a broken disk for it to work around), and that it should stop and name the path it needed.

In restricted network mode the notice also states the exact allowed `host:443` list, that there is no other route, and that a tool ignoring `HTTPS_PROXY` fails closed.

| Agent | Notice channel |
| --- | --- |
| `claude` | `--append-system-prompt` |
| `opencode` | Its `instructions` config, through `OPENCODE_CONFIG_CONTENT` when you have not set one |
| `codex` | `-c developer_instructions=…` |

The same launcher directory holds blockers for the commands an agent reaches for when a write is refused: `sudo`, `su`, `doas`, `mount` (except a read-only listing), `umount`, `fusermount`, `fusermount3`, `unshare`, `nsenter` and `chroot` answer with the notice and exit 1.

- A command run by its full path, such as `/usr/bin/sudo`, gets the kernel’s own refusal instead.
- `--no-notice` installs none of these shims, so the agent’s arguments are exactly what the caller passed — except a directly started OpenCode, which still gets its private server (and still refuses `--server`), because that is confinement, not a notice.
- The notice is advice to the agent, not enforcement — the view, Landlock and seccomp are the enforcement.

## Direct commands vs the plain shell

```
vajra claude
vajra opencode
vajra codex
vajra run --agent claude -- claude --model opus
vajra --agent claude,codex
```

`vajra claude`, `vajra opencode` and `vajra codex` start one agent directly: shorthand for `vajra run --agent <name> -- <name> …`.

- Only that agent’s state, environment variables, launcher shims and default network hosts are granted; the other agents’ directories do not exist in the view at all, so one agent cannot read another’s login.
- `vajra run --agent <name>` and a `vajra run` command whose own name is one of the three agents do the same.
- Everything after the agent name (or after `--` on `run`) is passed to the agent unchanged, including its own options — so Vajra’s own flags must come *before* the agent name. OpenCode is the one exception: it gets `--standalone` where it accepts it, and `--server` is refused (exit 125), because that would run it on a server outside the sandbox.

The plain `vajra` shell is opened before an agent is chosen, so its scope is decided at startup.

With `--agent <list>` that scope is the list (one name, a comma-separated list, `all`, or `none`).

With no `--agent` it is the agents installed on this machine — a binary on `PATH` (never one supplied by the project), or a state directory that already exists, the same detection `vajra doctor` reports — and when none is detected it falls back to every agent, so a first login still works.

> **Shared logins:** one granted agent can read only its own login; two or more granted can read each other’s.
>
> - The shell warns about that, naming who is granted, who is not, and the `--agent` flag that changes it.
> - Use a direct agent command (`vajra claude`) or an explicit single-agent scope when that matters.
> - `--agent all` on `vajra run` likewise grants every agent’s existing state, prints the same warning, and creates nothing.

A command started with `vajra run` gets no agent state unless its own basename is one of the three agents or `--agent` names some; a shell command is a plain command there. See [Commands](commands.md) for the flags.

## First run and missing state

A direct run creates the missing state directories only when it resolves exactly one agent: `vajra <agent>`, `--agent <name>`, or a command whose basename is one of the three agents.

`--agent all`, `--agent none`, a shell command and any other command create nothing.

The plain shell creates no agent state however it is scoped, so log in (or run the agent once outside Vajra first), or use the direct form.

- Creates only directories below the real `HOME`, mode `0700`; every existing component must be a real directory owned by you; refuses a symbolic link or a path outside home; never creates a file such as `~/.claude.json`; prints one line naming what it made.
- A direct run also makes the empty read-only config directory an agent makes itself at every start (OpenCode’s `~/.config/opencode`: its `mkdir -p` would fail on the read-only home), and the view keeps it read-only.

## Restart and resume options

When a session restarts (**Apply and restart shell**, or `vajra restart`), a known agent is resumed with its own continue option, keeping the allowlisted options it was started with — its model, permission mode, settings and config choices, and similar flags its `--help` documents:

| Agent | Restarted with |
| --- | --- |
| `claude` | `claude <kept options> --continue` |
| `opencode` | `opencode <kept options> --standalone -s <session it printed as it closed>` |
| `codex` | `codex resume <kept options> --last` |

Anything else is not carried over, and the restart line names it: an unknown flag, a print-mode or one-shot placement flag, and a flag or value that turns the agent’s own checks off (for example `--dangerously-skip-permissions`) are dropped.

A prompt is never re-sent, a one-shot resume selector is replaced by the continue option above, and a flag that looks like a credential is dropped without its value being printed or passed on. OpenCode is the exception to “continue”: as it closes it prints a `Continue opencode -s <id>` line, and a small launcher relay on its private terminal notes that id for the restart, so the exact conversation reopens even if another terminal has a newer one, and even if you switched conversations inside OpenCode after launching it with a different `-s`. When no id was printed, the launch’s own `-s` is reused if it had one; otherwise OpenCode opens without continuing a conversation and the restart line says so.

A direct `vajra run -- <command>` that is not a known agent restarts with the same command and arguments, unchanged. See [Dashboard](dashboard.md#changing-rules).
