# Session activity

`vajra activity` shows what each session did: files changed, hosts reached and,
when traced, commands run. Use it to tune settings from evidence.

Every session is recorded, in `$XDG_STATE_HOME/vajra/activity` (else
`~/.local/state/vajra/activity`), readable only by you. The confined shell cannot
see it, so an agent cannot read or edit its own record (tested).

**On this page:** [Commands](#commands) · [Names](#session-names) ·
[Export](#exporting-a-session) · [End-of-session summary](#at-the-end-of-a-session) ·
[What is recorded](#what-is-recorded-and-from-where) ·
[Suggestions](#settings-suggestions) · [Retention](#retention)

## Commands

| Command | What it does |
|---------|--------------|
| `vajra activity` | List sessions, newest first, with the record's total size |
| `vajra activity show [id\|last] [--json]` | One session: files, hosts, commands, denied attempts, notes and suggestions |
| `vajra activity suggest [id\|last]` | Just the suggestions |
| `vajra activity tail [id\|last]` | Follow events until the session ends |
| `vajra activity export <id\|last> [--format md\|json] [--output <file>] [--force]` | A report to share |
| `vajra activity prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]` | Remove old sessions |

For a running session, file changes are worked out at the moment you ask.

## Session names

Set one with `--name <label>` (1 to 40 printable characters). The default is
`<agent-or-shell>@<folder>`, such as `claude@api-server`.

A name, or a unique prefix of it, works wherever an id does. An ambiguous one
lists the candidates.

All recorded text is **untrusted**: in terminal output, control characters show
as `\xNN` so they cannot act on your terminal. `--json` keeps the exact values.

## Exporting a session

```bash
vajra activity export last                        # Markdown to stdout
vajra activity export last --format json          # JSON to stdout
vajra activity export last --output report.md     # private file, mode 0600
```

`--output` will not overwrite without `--force`, and never writes through a
link. Unknown or ambiguous session: exit 1. Usage error: 125.

**Markdown** has a header (name, agent, command, project, times, exit code,
policy, network, what was recording), then files changed, hosts, commands, file
operations and denials (traced sessions), and notes. A source that was off has
no section, so "not looked" never reads as "did nothing".

> A report you share is no longer private. Command lines are redacted, but only
> best effort, so **read it first**. All recorded text is escaped in Markdown.
> JSON is not escaped: treat its strings as untrusted.

### The JSON shape

Stable: keys may be added, never removed, renamed or retyped.

| Key | Value |
|-----|-------|
| `version` | `1` |
| `session.id`, `.agent`, `.project` | Id; agent or `null`; project path |
| `session.name` | Stored or default name, or `null` |
| `session.command` | Words, redacted; `null` for a plain shell or old record |
| `session.startedAt`, `.endedAt` | ISO-8601; `endedAt` is `null` while running |
| `session.durationMs`, `.exitCode`, `.running` | Duration, exit code or `null`, still alive |
| `session.policy`, `.policySource` | Policy line and its class: `preset` (`balanced`/`review`), `session` (`imported` or `dashboard`), `file` (a legacy session), or `unknown`. The full rules snapshot and source are in `permissions` |
| `session.network` | `open`, `restricted` or `learning` |
| `session.sources` | `{net, exec, files, changes}`: what was recording |
| `session.liveChanges` | Changes were computed now |
| `filesChanged` | `{created, modified, deleted}` |
| `hosts.reached`, `.refused`, `.failed` | `{host, port, allowed, denied, failed, reason, sent, received}`; the last two are bytes, and absent when they were not recorded |
| `commands` | `{total, programs: [{name, count}], lines}`, or `null` if not traced |
| `fileOperations` | A list of `{zone, byOp, notInView, denied}`, one for each part of the machine, or `null` if not traced. Each denial is `{path, op, kind, rule, fix, count}`; `kind` is `hidden` or `refused` |
| `notes` | Notes, in order |
| `permissions` | The session's permission revisions, oldest first, or `"unknown"` for a session from before they were recorded |

## At the end of a session

An interactive session prints a short summary:

```text
vajra: session claude@api-server: 3 files changed (src/, README.md); 2 hosts refused (example.com:443, pypi.org:443 — not in the allowlist); see vajra activity show last
vajra: suggestion: vajra config set default network.allow example.com:443
```

- Denied file attempts are counted on the same line, with the first few
  paths (inside the project, in the short form used for changed files), and
  the deciding fix follows as a `vajra: suggestion:` line — even when the
  run went on to succeed, because a script's exit code is its last
  command's. They are Vajra's **evaluation** of what was attempted, not the
  kernel's observed answer, and they are seen only in a traced session
  (`--trace` or `--trace-reads`); an untraced session shows no denied count,
  which means not looked, not none.
- Nothing is printed while the session runs, and nothing at all if nothing
  changed, was refused or was denied.
- Headless runs print it only with `--summary`.
- It never changes the exit code.

## What is recorded, and from where

The record says which sources were on.

| Source | Records | When |
|--------|---------|------|
| Network proxy | Hosts and ports: allowed, denied or failed, and the bytes sent and received (TLS overhead included; updated about every 15 seconds while a connection is open) | Restricted or learning network only. Open network: not observed |
| Before/after comparison | Files created, modified, deleted; commits show via Git's `HEAD`, `index` | Always. Build and dependency folders count as one entry each |
| Tracing | Commands; with `--trace`, file writes; with `--trace-reads`, reads | Commands by default interactively (`--no-trace` turns off). Headless needs a `--trace*` flag |

**Tracing details**

- Each file attempt is marked `hidden` or `refused`, with the deciding rule and a
  fix. See [activity-trace.md](activity-trace.md).
- File writes are off by default: they cost about 0.2 ms each (30,000 small files
  went from under 2 s to about 8 s). What it would take to see blocked writes
  without `--trace`, and why that is not the default, is set out in
  [activity-trace.md](activity-trace.md#seeing-blocked-writes-without---trace).
- At most 1000 denied paths per session get a verdict.
- If the tracer cannot start, the session runs untraced and says so.

**Limits of the record**

- A file changed then restored, or created then deleted, is not seen.
- Redaction is best effort. File contents are never recorded.
- A verdict judges the path as written; it can miss symlink effects, a rewrite of
  an existing file in a `create` folder, `io_uring` and inherited descriptors.
- Only what the session **could write** is compared, plus files in the project
  root. In commit mode the whole tree is compared.
- A very large project is compared only in part (300,000 entries or 5 s;
  `VAJRA_ACTIVITY_WALK_MS` from 100 to 60000), and the record says so. A partial
  comparison never invents deletions or creations.

## Settings suggestions

Each is a starting point, with its reason:

| Seen | Suggestion |
|------|------------|
| A denied host | `vajra config set <agent> network.allow <host>:443` |
| A learning run | The commands to allow every host it used |
| An open network | Run `vajra --learn-network <agent>` once |
| Folders changed | Which need write rights |
| Denied file attempts | The path, rule and fix (`vajra why <path>`) |

`network.allow` [adds to the default](user-config.md#your-networkallow-adds-to-the-default),
so the one command is enough.

## Retention

At each session start, old records are pruned to the newest **200** sessions,
none older than **30 days**, **500 MiB** in total, oldest first.

`vajra activity prune` does it on demand; a flag replaces that default for the
run, and `--dry-run` only lists. From the dashboard's Earlier list you can also
remove a finished session's record one at a time (or all shown at once); a
running record is refused there too.

- A **running** session is never removed (so it can push past the limits).
- Permission-only sessions (no activity record) follow the same age and count
  limits on their `vajra.db` rows.
- Age counts from when a session ended.
- Only real session folders are removed; links are unlinked, not followed.

## Recording never stops a session

If the activity record cannot be written, Vajra says
`vajra: activity recording is off: …` and runs normally. A log stops at 200,000
events.

The one exception is the session's permissions record (`vajra.db`, see
[Session permissions](cli.md#session-permissions)). It says what the session
was allowed to do, so a session whose permissions cannot be recorded does not
start.

## The permissions a session had

`vajra session permissions <session>` shows what a session was allowed to do,
and `vajra activity show` links to it. `activity export` includes it as a
`Permissions` section in the Markdown and a `permissions` key in the JSON (an
array of revisions, or `"unknown"` for a session from before it was recorded).
Each revision records the policy source (preset, imported file with its SHA-256,
or dashboard), the rules snapshot, grants, network, environment, Git mode, view
and kernel grants, and when it was in force. `prune` removes the rows with the
session; permission-only sessions with no activity record are pruned under the
same limits.

## The rules a session is running

Current sessions keep append-only permissions revisions in the SQLite database `vajra.db`: one at
start, a new one on each dashboard restart under changed rules, and a new one
when a host is added live. `vajra status` shows `recorded` for such a session,
and `vajra why --session` answers from its latest recorded snapshot. Editing or
creating a checkout `.vajra.json` does not change them. An older session with
no recorded permissions falls back to comparing `.vajra.json` with the hash it
started with (`changed` or `current` in `vajra status`).
