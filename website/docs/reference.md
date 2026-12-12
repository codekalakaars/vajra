<!-- Generated from docs/reference.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Reference

The short tables: exit codes, the environment variables you can set, the files and directories Vajra reads or writes, and where each session flag is explained. Every command’s own page remains the fuller description — start from [Commands](commands.md).

On this page

- [Exit codes](#exit-codes)
- [Environment variables you can set](#environment-variables)
- [Files and directories](#files)
- [Flag index: session options](#flag-index)

## Exit codes

For a confined run (`vajra`, `vajra run` and the direct agent commands) the exit code is the command’s own, except for **124**, **125**, **126**, **127** and **128+*n*** below. The other commands use **0**, **1** and **125** for their own outcomes, as listed.

| Code | Meaning | Applies to |
| --- | --- | --- |
| `0` | Success: the command’s own 0; help and version printed; `doctor` can run with no problem row; `why` allowed/visible; `config validate` valid or absent; `status` (including with no sessions running); `stop` stopped the session; `restart` requested; `undo` restored/listed/declined; `trust` trusted/revoked/listed/nothing to trust/answered no; `ui` Ctrl-C, found the running dashboard, or a successful `--stop`; `bugreport` wrote the report; `init` printed, answered no, or kept an existing file and printed the differences. | All commands; a confined run’s own 0. |
| `1` | The command ran but its outcome is a failure (not a usage error): `doctor` cannot run here or a row is a problem; `why` refused/hidden; `init` with no terminal and no `--yes`, or the proposal refused; `activity` unknown/ambiguous session or a refused export overwrite; `stop` unknown/stale/refused or still running; `restart` unknown/stale/headless/several candidates/refused; `undo` nothing to restore, refused, or a saved copy that cannot start; `trust` refused (no terminal and no `--yes`, an unusable file); `ui` port unavailable/conflicting or `--stop` found none; `bugreport` could not write the report file. | `doctor`, `why`, `init`, `activity`, `stop`, `restart`, `undo`, `trust`, `ui`, `bugreport`. |
| `124` | A session limit or overload protection stopped the session (`--max-processes`, `--max-disk`, the aggregate disk cap, or overload protection). | Confined runs: `vajra`, `vajra run`, `vajra claude\|opencode\|codex`. |
| `125` | Usage error or refusal to start: unknown option or command, missing command, invalid value, no such or a refused project, a policy that cannot be enforced, no trusted bubblewrap, a kernel below the floor without the opt-in, a root start without the opt-in, Node below 22 or a non-Linux platform, `HOME` unset for a stateful command, `doctor --json` with `--fix`, a bad `--git` value, an off-whitelist `config` key, or a missing/unknown completion shell. | All commands; nothing is started on a usage error. |
| `126` | The command was found but could not be executed. | Confined runs (`run`, direct agents, plain shell). |
| `127` | The command was not found. | Confined runs (`run`, direct agents, plain shell). |
| `128+n` | The command was killed by signal *n* (for example 130 for SIGINT, 143 for SIGTERM). | Confined runs. |

Help (`--help` anywhere before `--`) prints to stdout and exits 0. Repeating an option that takes a single value is not an error — the last one wins; the repeatable options (`--allow-loopback`, `--publish`) add their values instead.

## Environment variables you can set

Set these in the environment of the outer `vajra` command (the person starting Vajra), never in a project file. Only the exact value `1` counts for the boolean opt-ins.

| Variable | Effect | Details |
| --- | --- | --- |
| `VAJRA_BWRAP` | Pin the one `bwrap` to use, as an absolute path. Read only from the outer environment, never from a project or user-config file, and not passed into the confined shell. A pin that fails the trust checks refuses the launch (125) instead of falling back. | [Troubleshooting](troubleshooting.md#bwrap) |
| `VAJRA_DASHBOARD` | `VAJRA_DASHBOARD=0` stops a terminal session starting the dashboard. | [Dashboard](dashboard.md#automatic) |
| `VAJRA_DASHBOARD_PORT` | The port the dashboard tries first (7717 by default). | [Dashboard](dashboard.md#automatic) |
| `VAJRA_HEADLESS` | `VAJRA_HEADLESS=1` means the same as `--headless`: no dashboard or restart loop, the command runs once and Vajra exits with its code. | [Commands](commands.md#run) |
| `VAJRA_ALLOW_DEGRADED` | `VAJRA_ALLOW_DEGRADED=1` lets a partly-enforcing kernel (Landlock ABI 1–2) run with a loud `DEGRADED SANDBOX` warning naming what is not enforced. A kernel with no Landlock is refused even with it, and it is deliberately not a `.vajra.json` key. | [Troubleshooting](troubleshooting.md#older-kernels) |
| `VAJRA_ALLOW_ROOT` | `VAJRA_ALLOW_ROOT=1` opts in to a confined start as root (uid 0), for a disposable root container only. Without it the start is refused (125) so state is never created root-owned. | [Troubleshooting](troubleshooting.md#common) |
| `XDG_CONFIG_HOME` | When it is an absolute path, your configuration is `$XDG_CONFIG_HOME/vajra/config.json`; otherwise `~/.config/vajra/config.json`. | [Configuration](configuration.md#user-config) |
| `XDG_STATE_HOME` | The base for Vajra’s private state (`$XDG_STATE_HOME/vajra`, else `~/.local/state/vajra`): the activity record, project-trust records, policy history, control sockets and records, the dashboard record and disk-growth records. A state directory inside the project refuses the start (125). | [Files below](#files) |

The plain shell starts `$SHELL` (or `/bin/sh` when unset). Test and development knobs are deliberately not listed here.

## Files and directories

“State dir” below is `$XDG_STATE_HOME/vajra` (else `~/.local/state/vajra`) and “config dir” is `$XDG_CONFIG_HOME/vajra` (else `~/.config/vajra`). A reader that meets a format it does not know refuses or ignores that file — it never loosens policy because of it.

| Path | What it holds | Who may change it |
| --- | --- | --- |
| `<project>/.vajra.json` | The project policy (version 1; unknown keys refused). | You, outside a session: by hand, `vajra init`, the dashboard, `vajra undo`, or `--learn-write` — each through the same validation. The confined command cannot write its own policy: a file it writes during a session is moved aside as `.vajra.json.untrusted-<time>` and never trusted. |
| `<config dir>/config.json` | Your per-agent configuration outside every project. | You, through `vajra config set\|unset` (the only command that writes it; atomic, mode `0600` in a `0700` directory). The confined shell cannot see it and no grant may name it. |
| `<state dir>/activity/<session>/` | The private session record (`meta.json`, `events.jsonl`, `baseline.json`), directories `0700`, files `0600`. | Written only by the outer `vajra` process of a session. You read it with `vajra activity`; `vajra activity prune` (and session start) removes old sessions. The shell cannot read or edit its own record. |
| `<state dir>/project-trust/` | Trust records: the SHA-256 of an exact `.vajra.json` per project, plus markers for sessions that started without a policy file. | The outer `vajra` process, after your yes (`vajra trust`, the start prompt, `vajra init`) or a qualifying save. You revoke with `vajra trust --revoke`. The shell cannot reach it. |
| `<state dir>/policy-history/<project>/` | Saved copies of replaced `.vajra.json` text (newest 20, mode `0600` in a `0700` directory). | Vajra, when an edit in the dashboard replaces the file (also `vajra init --force` and `--learn-write`). You restore a copy with `vajra undo`. The shell cannot see it; a hand edit makes no copy. |
| `<state dir>/control/<pid>.sock` | A running session’s private control socket (mode `0600` in a `0700` directory). There is no panel record and no per-session TCP listener any more. | The running session’s outer process; removed at the end and swept by the next session when the pid is gone. The dashboard talks to the socket only after verifying the session. The shell cannot see it. A path that does not fit the roughly 100-byte Unix socket limit leaves the session without one. |
| `<state dir>/ui.json` | The running dashboard’s record (pid, port, token, start time). | `vajra ui` while it runs; removed on a clean exit. `vajra ui --stop` verifies and stops it. |
| `<state dir>/guardrails/<pid>.json` | A capped session’s disk-growth record for the aggregate cap. | The session’s outer process while it runs; removed when it ends. A record from a dead session is swept and not counted. |
| `~/.cache/vajra/projects/<project>-<hash>/` | The per-project tool caches (npm, cargo and the rest), created mode `0700` before the shell starts. | Tools inside the session write here, through the cache variables Vajra sets. You may delete a project’s directory while stopped; it is remade on demand, and caches are never shared between projects. |
| Session cgroup under a delegated parent, or under `--cgroup-dir` | Kernel cgroup2 limits for one session (no file format). | Created for the session and removed when it ends, including after a kill. The confined command joins it before Landlock and cannot leave it. |

## Flag index: session options

The session options below work on `vajra`, on `vajra run` (before the `--`), and before an agent name on `vajra claude|opencode|codex`. Each row links to the page that explains it in full; command-specific flags (`doctor`, `config`, `activity` and the rest) are on [Commands](commands.md).

| Option | Explained on |
| --- | --- |
| `--agent <list>` | [Agents](agents.md#direct-and-shell), [Commands](commands.md#run) |
| `--project <path>`, `--name <label>`, `--preset balanced\|review` | [Commands](commands.md#run) |
| `--network open\|restricted` | [Network policy](network.md#restricted-default) |
| `--headless` (and `VAJRA_HEADLESS=1`) | [Commands](commands.md#run), [Environment variables](#environment-variables) |
| `--verbose`, `--summary`, `--open`, `--no-browser` | [Commands](commands.md#run), [Dashboard](dashboard.md) |
| `--no-notice` | [Agents](agents.md#env-notice) |
| `--allow-home-project` | [Overview](overview.md#project-folder), [Troubleshooting](troubleshooting.md#common) |
| `--allow-unscrubbed-git-config` | [Configuration](configuration.md#git-mode) |
| `--allow-loopback <port>`, `--allow-parent-loopback`, `--publish <port>`, `--stop-with-parent` | [Network policy](network.md#loopback) |
| `--learn`, `--learn-write`, `--learn-network` | [Learn mode](learn.md) |
| `--max-processes`, `--max-disk`, `--max-memory`, `--max-cpu`, `--overload-grace`, `--no-overload-guard` | [Resource limits](limits.md#your-limits) |
| `--cgroup-dir <path>`, `--no-cgroup` | [Resource limits](limits.md#cgroups) |
| `--trace`, `--trace-exec`, `--trace-reads`, `--no-trace` | [Activity and tracing](activity.md#tracing) |
