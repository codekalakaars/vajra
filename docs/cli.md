# Command reference

This page lists the commands, options and exit codes of the `vajra` CLI. The policy format is in [project-policy.md](project-policy.md); what a session can reach is in [view-design.md](view-design.md) and [agents.md](agents.md).

## Commands

| Command | What it does |
|---------|--------------|
| `vajra` | Open an interactive shell confined to the current project |
| `vajra claude`, `vajra opencode`, `vajra codex`, `vajra pi` | Start that agent confined, with only its own state |
| `vajra run -- <command> [args...]` | Run one command confined to the current project |
| `vajra init` | Propose a project policy, and optionally write `.vajra.json` |
| `vajra doctor` | Check whether this machine can run Vajra |

`vajra --version` prints the package version. `vajra --no-browser` opens the shell without trying to open the control page; the address is printed instead. The same option works on `vajra run` and on an agent command, but it must come before the agent name, or before the `--` on `vajra run`: `vajra --no-browser claude`, `vajra run --no-browser -- make test`.

## `vajra` and the direct agent commands

`vajra` starts `$SHELL` (or `/bin/sh`) inside the view. Its startup files are skipped because the home directory is closed, and the prompt is set to `vajra:\w\$ `.

`vajra claude`, `vajra opencode`, `vajra codex` and `vajra pi` are shorthand for `vajra run --agent <name> -- <name> ...`. Everything after the agent name is passed to the agent unchanged, including its own options.

Agent state selection:

- `--agent <name>` grants only that agent's state.
- `--agent none` grants no agent state.
- Without `--agent`, a command whose basename is `claude`, `opencode`, `codex` or `pi` gets that agent's profile.
- A command whose basename is a shell (`sh`, `bash`, `zsh`, `dash`, `fish`, `ksh`) gets every agent's profile, because an agent may be started from it. Use `--agent none` when the command will not start an agent.
- Any other command gets no agent state.

The first three cases are what makes the direct form narrower than the plain shell. The shell case is deliberately like the plain shell, and the other agents' state is then present if it exists. The paths each profile grants are in [agents.md](agents.md).

A direct run also creates the missing state directories for the profiles it resolved: one agent for `vajra <agent>` or `--agent <name>`, all four for a shell command, none for `--agent none` or an unrecognised command. It uses mode 0700, below the real home. It never creates a file such as `~/.claude.json`, refuses a symbolic link or a path outside home, and prints one line naming what it made. The plain shell does not do this, because it does not know which agent will start.

## `vajra run`

```
vajra run [--no-browser] [--agent <name|none>] -- <command> [args...]
```

The command inherits stdin, stdout and stderr, so pipes and a non-interactive run work, and an interactive agent keeps the terminal when there is one. Vajra writes its own messages to stderr only; stdout carries the command's output. The exit code is the command's own, except:

| Exit code | Meaning |
|-----------|---------|
| 125 | Vajra refused to start: an unknown `--agent`, no such project, a policy it cannot enforce, or another setup refusal |
| 126 | the command was found but could not be executed |
| 127 | the command was not found |

A missing command and an unknown top-level option are Commander usage errors and exit 1. An unknown option written after `run` is treated as the command name, so it exits 127 unless a program with that name exists.

## `vajra init`

`vajra init` inspects the current project, then prints:

- the detected ecosystems;
- one row per proposed path, with its rights and the reason;
- the risks, including writable output folders, missing output folders, and secrets it would hide.

It writes `.vajra.json` only after a yes. The proposal is checked with the same policy parser and view planner used at shell startup; a proposal that could not start is refused before it is written.

| Option | Effect |
|--------|--------|
| `--print` | Print the proposal and do not write |
| `--yes` | Write without asking; required when there is no terminal |
| `--force` | Replace an existing `.vajra.json` |
| `--git commit` | Add `"git": "commit"`; the only accepted value |
| `--create-output-dirs` | Create common missing output folders for the detected ecosystem |

Without `--force`, an existing `.vajra.json` is kept; Vajra prints the differences and exits 0. Without a terminal and without `--yes`, nothing is written and the command exits 1.

The generated policy hides detected `.env` files, `secrets/` folders and root `*.pem`/`*.key` files with `"read": false`. When a hidden name is inside a folder the proposal would otherwise make writable, that folder is left read-only, because a hidden name cannot live inside a writable folder. When a secret is at the project root, the proposal does not give the root `create`.

`--create-output-dirs` creates `dist`, `build` and `coverage` for a Node.js project, `target` for Rust, `build` and `__pycache__` for Python, and `build` for Go, when they are missing. With `--print`, it only says which folders it would create.

## `vajra doctor`

`vajra doctor` prints a checklist:

```
Vajra doctor

  ✔  Kernel      6.8.0-136-generic (linux)
  ✔  Landlock    enforced (ABI 4)
  ✔  Bubblewrap  works (/usr/bin/bwrap)
  ✔  Network     isolation: works

ok: Vajra can run on this machine.
```

The Network row is the probe for a private network namespace, which restricted mode needs. `vajra doctor` does not read the project policy file.

| Exit code | Meaning |
|-----------|---------|
| 0 | Vajra can run here; with `--fix`, nothing is left to fix |
| 1 | it cannot |

`vajra doctor --fix` shows each problem, the exact commands that would repair it, and asks before running them. Some commands use `sudo`. With no terminal it asks nothing and runs nothing. It checks again afterwards.

## Restarting after a policy change

The control page is the only place that changes rules while Vajra runs. Edits are written to `.vajra.json` and checked with the startup parser and view planner; an edit that could not start is refused and the old file is restored.

**Apply and restart shell** stops the running session and starts a new one from the new file. A known agent is started again with:

| Agent | Restarted with |
|-------|----------------|
| `claude` | `claude --continue` |
| `opencode` | `opencode --continue` |
| `codex` | `codex resume --last` |
| `pi` | `pi --continue` |

Only the agent name and that one option carry over; the flags it was first started with do not. An unknown command is restarted with the same command and arguments. Anything else that was running in the shell is stopped.

The control page and its protections are described in [control-page.md](control-page.md).
