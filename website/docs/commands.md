<!-- Generated from docs/commands.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Commands

Every command in the current CLI, in the order you are likely to reach for them. Vajra’s own messages go to stderr only; in a confined run, stdout carries only the command’s output. An unknown option or command is a usage error: Vajra prints the reason and its usage line to stderr, exits 125, and starts nothing. Run `vajra <command> --help` for the exact flags on your version.

On this page

- [The plain shell — vajra](#shell)
- [vajra run — one command, confined](#run)
- [vajra claude — Claude Code, confined](#claude)
- [vajra opencode — OpenCode, confined](#opencode)
- [vajra codex — Codex, confined](#codex)
- [vajra doctor — can this machine confine?](#doctor)
- [vajra init — propose a project policy](#init)
- [vajra why — what would be allowed, and why](#why)
- [vajra config — your per-agent configuration](#config)
- [vajra activity — what sessions did](#activity-cmd)
- [vajra status — what is running now](#status)
- [vajra stop — end a session](#stop)
- [vajra restart — apply rules on disk](#restart)
- [vajra undo — restore a saved policy copy](#undo)
- [vajra trust — consent to one exact file](#trust)
- [vajra ui — the dashboard](#ui-cmd)
- [vajra bugreport — a private support bundle](#bugreport)
- [vajra completion — shell completion](#completion)
- [Man page](#manpage)

## The plain shell — `vajra`

```
vajra
vajra --agent claude,codex
vajra --project /path/to/project
```

Starts `$SHELL` (or `/bin/sh`) confined to the current project.

- Its usual startup files are skipped because the home directory is closed, and the prompt is `vajra(<name>):\w$ ` with the session name.
- With no `--agent`, the shell grants every agent installed on this machine — a binary on `PATH` (never one supplied by the project), or an existing state directory — falling back to every agent when none is detected.
- `--agent <name>`, a comma-separated list, `all`, or `none` scopes that deliberately.

> **Shared logins:** two or more granted agents can read each other’s login, and the shell warns about that. Use a direct agent command (below) when that matters.

## vajra run — one command, confined

```
vajra run [options] -- <command> [args...]
vajra run -- make test
vajra run --agent claude -- claude --model opus
```

Runs one command confined to the current project.

- The command inherits stdin, stdout and stderr, so pipes and non-interactive runs work.
- Options go *before* the `--`; everything after it belongs to the command, even if it starts with a dash.
- The exit code is the command’s own, except: **124** when a session limit or overload protection stopped the session, **125** when Vajra refused to start, **126** when the command was found but could not be executed, **127** when it was not found, and **128+*n*** when a signal killed it.

Session options may also be given before `run` (`vajra --project ~/code/app run -- make test`); when both name an option, the one after `run` wins. The flags that matter most:

| Option | Effect |
| --- | --- |
| `--agent <list>` | Grant only those agents’ state (one name, a comma-separated list such as `claude,codex`, `all`, or `none`). Without it, a command named `claude`, `opencode` or `codex` gets that agent’s profile; anything else gets none. |
| `--project <path>` | Project root instead of the current directory. An interactive launch from a subdirectory offers the nearest enclosing policy. Noninteractive runs use the current directory unless this option is given. |
| `--name <label>` | Name the session (1–40 printable characters). Shown in `vajra status`, the activity record and the shell prompt; accepted by `vajra stop` and `vajra activity show` in place of the id. |
| `--preset balanced\|review` | In-memory policy only when the project has no `.vajra.json`; nothing is written. `balanced` is the default (the `vajra init` proposal, filtered environment included); `review` is read-only. A project’s own file always wins. |
| `--network open\|restricted` | This run’s network only — never from a project file. `restricted` is the default: only the agent’s model API and the project’s registries, as exact hosts, through the proxy. `open` shares the host network and prints a warning. See [Network policy](network.md). |
| `--headless` | No dashboard, no restart loop: the command runs once and Vajra exits with its code. A short status summary on stderr; stdout is only the command’s output. `VAJRA_HEADLESS=1` in the outer environment means the same. |
| `--verbose` / `--summary` / `--open` / `--no-browser` | Detailed startup lines instead of the quiet status lines; the short session-end summary (files changed, hosts refused) even when headless; `--no-browser` opens no browser tab for the dashboard (kept for existing scripts). A session `--open` opens the dashboard (the only page) in a browser: it starts if needed and opens one tab for that command even if a tab is already watching, also under `VAJRA_DASHBOARD=0` or without a terminal; `--no-browser` still wins and `--headless` turns it off, and the token address is never printed. |
| `--no-notice` | Do not install the per-agent launcher shims, so the agent’s arguments are exactly what the caller passed. |
| `--allow-loopback <port>`, `--allow-parent-loopback`, `--publish <port>`, `--stop-with-parent` | Restricted network only: reach a named host loopback port (or the starting program’s own loopback ports), let the host reach a server the shell runs, or end the session when the starting program exits. See [Network policy](network.md#loopback). |
| `--learn`, `--learn-write`, `--learn-network` | Learning runs: propose file rights from traced attempts, optionally write them, or record which hosts a program uses. Nothing is loosened by learning. See [Learn mode](learn.md). |
| `--max-processes`, `--max-disk`, `--max-memory`, `--max-cpu`, `--overload-grace`, `--no-overload-guard`, `--cgroup-dir`, `--no-cgroup` | Resource guardrails: polling stops and overload stages, plus optional kernel cgroup2 limits. See [Resource limits](limits.md). |
| `--trace`, `--trace-exec`, `--trace-reads`, `--no-trace` | What the activity record captures beyond file changes and hosts. See [Activity and tracing](activity.md#tracing). |
| `--allow-home-project`, `--allow-unscrubbed-git-config`, `--git commit` | Deliberate exceptions: allow the project to be the home directory itself (with a warning), show Git config unscrubbed so credentials in it become readable inside, or turn Git commit mode on for this run only (writes under `.git` allowed; config, hooks and protected pieces stay read-only; nothing is written or trusted). |

There is no `vajra allow` command. Hosts are allowed with `vajra config set <agent> network.allow <host>:443`, live from the dashboard, or for one run with `--network open`.

## vajra claude — Claude Code, confined

```
vajra claude [claude args...]
vajra --no-browser claude
```

Shorthand for `vajra run --agent claude -- claude …`: only Claude’s own state is granted, and its missing state directories are created when needed. Everything after the agent name is passed to Claude unchanged, including its own options — so Vajra’s own flags must come *before* the agent name.

## vajra opencode — OpenCode, confined

```
vajra opencode [opencode args...]
```

Shorthand for `vajra run --agent opencode -- opencode …`, with only OpenCode’s own state granted. Arguments after the name pass through unchanged; Vajra flags go before it.

## vajra codex — Codex, confined

```
vajra codex [codex args...]
```

Shorthand for `vajra run --agent codex -- codex …`, with only Codex’s own state granted (presets `openai` and `chatgpt`). Arguments after the name pass through unchanged; Vajra flags go before it.

For all three: a direct run creates missing agent state (mode `0700`) only when exactly one agent is resolved. The plain shell, `--agent all`, `--agent none` and other commands create nothing. See [Agents](agents.md) for what each profile grants, the shared-login warning, and resume options.

## vajra doctor — can this machine confine?

```
vajra doctor
vajra doctor --fix
vajra doctor --json
```

Prints a checklist of the whole setup: kernel and Landlock ABI, bubblewrap, network namespace, your configuration, a throwaway restricted run, command recording, the overload guard, cgroup2 delegation, one row per known agent, the activity record and the dashboard directory. Row text aligns in one column; on a terminal, a long row wraps under that column instead of running off the edge (piped output stays one line per row).

- Each row is `ok`, a `problem` (with cause and exact fix, never a stack trace), or `info`.
- Exit 0 when Vajra can run and no row is a problem; 1 otherwise.
- `--json` prints the same rows as structured data for scripts.
- All probes run outside the project’s `PATH` tricks and change no real state.

`--fix` shows each kernel/bubblewrap problem, the exact repair commands, and asks before running any (some use `sudo`), then checks again. Setup rows have no automatic repair — `--fix` reports their exact fixes for you to run. `--json` combined with `--fix` is a usage error (125).

## vajra init — propose a project policy

```
vajra init
vajra init --print
vajra init --yes
```

Inspects the current project, prints the detected ecosystems, one row per proposed path with its rights and the reason, and the risks — then writes `.vajra.json` only after a yes.

- The proposal is checked with the same parser and view planner used at startup, so a proposal that could not start is refused before it is written.
- Flags: `--print` (show only), `--yes` (write without asking; required with no terminal), `--force` (replace an existing `.vajra.json`), `--git commit` (the only accepted value: add commit mode), `--create-output-dirs` (create missing literal output folders of detected ecosystems, such as `dist` or `target`; nothing is created from a pattern).
- At a terminal it names the top-level folders left read-only and asks which to make writable (by number or name) before asking to write; `--yes` and `--print` never ask. A folder holding a hidden secret stays read-only as a whole with its other existing paths listed individually, and startup under the default names the blocking file and the remedy.
- Without `--force`, an existing file is kept and the differences are printed.
- The file `vajra init` writes — filtered environment, restricted network — is recorded as trusted for the project.

## vajra why — what would be allowed, and why

```
vajra why src/app.ts
vajra why example.com:443
vajra why --op write src/app.ts
vajra why --project /path/to/project src/app.ts
vajra why --session SESSION_ID --op write src/app.ts
vajra why --agent claude --json ~/.ssh/id_rsa
```

Answers, without starting a session, what a confined agent could do with one path (visible, readable, writable — or hidden) or one host (`allowed` or `refused`), and which rule decided it, using the same policy resolution as a real launch.

- `--agent <list>` answers for those agents’ launch instead of a plain shell; `--network open|restricted` answers for that mode for this question only; `--json` gives stable structured keys.
- `--op` checks read, write, create, delete, execute or connect against Vajra’s policy. `--project` selects another project.
- `--session` shows a running session’s recorded context. The record does not contain its full policy, so file and restricted-network verdicts are unknown and the displayed rules are estimates from current settings.
- Exit 0 when allowed or visible, 1 when refused or hidden, 125 for a usage error or a policy a launch would refuse.
- A refusal prints the remedy line a session denial uses, such as `vajra config set claude network.allow example.com:443`.

## vajra config — your per-agent configuration

```
vajra config path
vajra config show --agent claude
vajra config set claude network.allow example.com:443
vajra config unset claude network.allow example.com:443
```

Reads and changes the one user-level file outside every project (`$XDG_CONFIG_HOME/vajra/config.json`, else `~/.config/vajra/config.json`) — the only command that writes it.

- Subcommands: `path` prints the file’s path; `show [--agent <name>]` prints effective settings with their source and never prints a variable’s value;
- `validate` checks it the way startup would (exit 0 valid or absent, 125 refused); `set <agent|default> <key> <value>` and `unset <agent|default> <key> [value]` edit whitelisted keys atomically.
- For the effective network list, `show` prints the built-in hosts and your added `network.allow` hosts separately, then the resulting list. See [Configuration](configuration.md#user-config) for every key.

## vajra activity — what sessions did

```
vajra activity
vajra activity show last
vajra activity export last --output report.md
```

Subcommands: `list` (recorded sessions, newest first, with the record’s total size), `show [id|last] [--json]` (one session: files changed, hosts reached, recorded commands and file operations when traced, suggestions), `suggest [id|last]` (only the suggestions), `tail [id|last]` (follow events until the session ends), `export <id|last> [--format md|json] [--output <file>] [--force]` (a shareable report; a file is written mode `0600` and is not overwritten without `--force`), and `prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]` (remove old sessions; defaults keep 200, ended within 30 days, under 500M in total; a running session is never removed).

Sessions are named by id, by name, by a unique prefix of either, or `last`. See [Activity and tracing](activity.md).

## vajra status — what is running now

```
vajra status
vajra status --json
```

Lists confined sessions running now, cross-checked against `/proc` (a session whose process is gone shows as `stale`, not running).

- Each row names the session, its project, agent, network mode and — under the rows — any refused hosts with reasons, whether kernel (cgroup2) limits are active, and whether the rules on disk have changed since the session started (`changed`: restart to apply). The last line always reports the dashboard.
- On a terminal too narrow for the whole table, each session prints as a short labelled block instead; piped output is always the aligned table, one line per session.
- With none running it prints `No confined sessions are running.` and exits 0.
- `--json` carries the same facts with stable keys; the dashboard token is never printed.

## vajra stop — end a session

```
vajra stop <session>
vajra stop all
vajra stop <session> --force
```

Sends SIGTERM to the session’s outer `vajra` process — the same path a parent’s SIGTERM takes, so the agent’s own cleanup runs — waits up to 10 seconds, and reports whether it stopped.

With `--force`, a session still running gets SIGKILL. `all` stops every running session.

Before signalling anything, `stop` verifies from `/proc` that the recorded pid is still the same process (same owner, still a `vajra` command line, same start time), so a reused pid is never signalled; a stale session is reported and skipped, not signalled.

## vajra restart — apply rules on disk

```
vajra restart
vajra restart <session>
```

Asks a running session to restart: the rules on disk are read again, the agent is resumed in the conversation it was in (Claude `--continue`, OpenCode `-s` with the session it printed as it closed, Codex `resume … --last`), and the session keeps its `vajra` process. OpenCode is never resumed with `--continue`, which would reopen the newest conversation in the project; when no session id was printed as it closed, its launch `-s` is reused if it had one, and otherwise it opens without continuing one and the restart line says so.

With no argument it means the one running session in this project, or in the nearest enclosing project with a policy file if none is running here; with several, it lists them and asks which. Use it after editing `.vajra.json` by hand.

Like `stop`, it signals only a verified session; a headless session has no restart loop and is refused.

## vajra undo — restore a saved policy copy

```
vajra undo --list
vajra undo
vajra undo --steps 2 --yes
```

Every edit made in the dashboard first saves the `.vajra.json` text it replaces (newest 20 copies, mode `0600`, outside the shell’s view); a `--learn-write` write and `vajra init --force` likewise keep the text they replace.

- `--list` shows the copies newest first with a one-line summary of what restoring each would change.
- Without `--list`, `undo` restores the copy `--steps <n>` back (default 1), shows the summary, and asks — `--yes` skips the question and is required with no terminal.
- The current text is saved first, so an undo is itself undoable, and a saved copy that can no longer start is refused with the file left unchanged.
- A running session keeps its rules until restarted.

## vajra trust — consent to one exact file

```
vajra trust
vajra trust --revoke
vajra trust --list
```

Reviews this project’s `.vajra.json` when it asks for more than the built-in protections allow — an open network or extra hosts, a passthrough environment, commit mode, raised limits — prints each looser key in one plain line (`network: open — the agent can reach any host`), and asks `Apply these for this project? [y/N]`.

- A yes records the SHA-256 of the file’s exact bytes for this project, outside the project; any change, even one byte, revokes it.
- `--yes` answers without asking (the keys are still printed) and is required with no terminal.
- `--revoke` removes the record; `--list` prints trusted projects.
- `--agent <list>` judges the keys for that launch; `--project <dir>` names the project. See [Configuration](configuration.md#floor-and-trust).

## vajra ui — the dashboard

```
vajra ui
vajra ui --port 4319 --open
vajra ui --stop
```

Runs one local dashboard over all your sessions, in the background, on port 7717 by default.

| Option | Effect |
| --- | --- |
| `--port <n>` | Try this port first. If it is taken, warn and use another. |
| `--open` | Open it in a browser — on a background start, when one is already running, with `--foreground`, and with `--new`. |
| `--new` | Start a second dashboard beside the running one, in this terminal. |
| `--stop` | Stop the running dashboard. |
| `--foreground` | Serve from this terminal until Ctrl-C instead of in the background. |

A session in a terminal starts it for you. See [Dashboard](dashboard.md).

## vajra bugreport — a private support bundle

```
vajra bugreport
vajra bugreport --session last --output report.md
```

Writes one Markdown support bundle (default `vajra-bugreport-<timestamp>.md` in the current directory, mode `0600`, refusing to overwrite or follow a link): system versions, the `vajra doctor --json` rows, the effective policy source and limits for the current project (never policy values), and one sanitised session summary.

- Privacy is applied to the whole finished text — project paths, home directory, user and host names, secret-looking environment values and credential shapes are replaced.
- A part that cannot be gathered becomes a one-line note in the file; the command still writes the report and starts no session.
- `--json` prints the output path as one JSON object instead of the reminder lines.
- Read the file before sharing it, and remove anything private to you.

## vajra completion — shell completion

```
vajra completion bash >> ~/.bashrc
vajra completion zsh > "${fpath[1]}/_vajra"
vajra completion fish > ~/.config/fish/completions/vajra.fish
```

Prints a completion script for `bash`, `zsh` or `fish` to stdout: subcommands, agent names, and the flags of `run`, the agent shortcuts and the other commands.

- The lists are generated from the same command tree the parser runs, so they cannot drift from what the CLI accepts.
- A missing or unknown shell is a usage error (125).
- For zsh, restart the shell afterwards so `compinit` picks the file up.

## Man page

The manual page is generated from the same command tree. View the hidden `vajra manpage` command’s output through a pager — `vajra manpage | man -l -` — or your copy of the `vajra(1)` page; it ships in the npm package as its `man` page. `vajra --version` prints the package version, and `--help` anywhere before `--` asks for help and wins over the surrounding words.
