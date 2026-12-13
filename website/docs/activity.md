<!-- Generated from docs/activity.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Activity and tracing

Every session is recorded automatically, privately, outside the sandbox — so you can tune settings from what the agent really did: files changed, hosts reached or refused, and, when tracing was on, commands run and file attempts the policy evaluation denied. File contents are never recorded.

On this page

- [The record](#record)
- [What is recorded, and from where](#sources)
- [Tracing flags](#tracing)
- [Exporting a session](#export)
- [Retention](#retention)

## The record

Sessions are recorded under `$XDG_STATE_HOME/vajra/activity` (else `~/.local/state/vajra/activity`), directories `0700` and files `0600`, written only by the outer `vajra` process.

That path is under your home directory, which the confined shell cannot see, so an agent cannot read or edit its own record.

If the record cannot be made (a full disk, an unwritable state directory), Vajra prints one line — `vajra: activity recording is off: …` — and the session runs normally.

```
vajra activity
vajra activity show last
vajra activity suggest last
vajra activity tail last
```

`vajra activity` lists recorded sessions newest first (plus the record’s total size).

- `show` summarises one session; `suggest` prints only the settings it suggests (such as the exact `vajra config set … network.allow …` command for a refused host, which adds that host to the restricted default); `tail` follows events until the session ends.
- A session is named by full id, by name, by a unique prefix of either, or `last` — names come from `--name`, or are derived as `<agent-or-shell>@<project folder>`.
- Text output is made terminal-safe (control characters in recorded names show as visible `\xNN` markers);
- `--json` carries the exact stored values, escaped by JSON itself.

## What is recorded, and from where

| Source | Records | When |
| --- | --- | --- |
| Egress proxy | Every host and port connected to, with `allowed`, `denied` or `failed`; repeats counted once per target. | Only when the network is restricted or in learning mode. With an open network there is no proxy, so hosts are not observed — and the record says so. |
| Before/after comparison | Files created, modified and deleted in the project. Dependency and build folders count as one entry each. | Always, scoped to the parts of the project the session’s policy let it change (plus the root’s own files). A comparison a stopped walk made says so. |
| Tracing | Commands run; with `--trace`, files created, written, deleted or renamed; each traced file attempt also carries Vajra’s policy evaluation (see below). | Commands by default interactively; file operations only with `--trace`; reads only with `--trace-reads`. Headless runs record nothing unless a trace flag is given. |

An empty section is never mistaken for “nothing happened”: when a source was off, its section is absent and the session header says which sources were recording.

Limits follow from how it works — a file written and then restored, or created and deleted inside the session, is not in the before/after comparison, files the agent only read are not either (unless traced with `--trace-reads`), and command lines are redacted best-effort before storing (secret-looking `--token=…`, `Authorization:` and `user:password@` values).

When an interactive session ends, Vajra prints at most a few lines from what it already computed, for example:

```
vajra: session claude@api-server: 3 files changed (src/, README.md); 2 hosts refused (example.com:443, pypi.org:443 — not in the allowlist); see vajra activity show last
vajra: suggestion: vajra config set default network.allow example.com:443
```

A traced session that was denied file attempts says so on the same line — count and first paths, with the deciding fix as a `vajra: suggestion:` line, even when the run went on to succeed. Nothing is printed when nothing changed, nothing was refused and no file attempt was denied. Headless runs print nothing extra unless `--summary` is given. An untraced session shows no denied count, which means not looked, not none.

## Tracing flags

Tracing is observation only.

It installs a seccomp user-notification filter alongside the existing deny filter and answers every notification with CONTINUE, so it cannot allow anything the deny rules block, and the confined command cannot see or remove it.

Costs follow the notifications: about 0.2 ms per file write and roughly 0.2–1.5 ms per exec in measurements — writing 30,000 small files went from about 1.4–1.9 s to about 8 s with `--trace` — which is why the defaults are staged:

- **Interactive sessions record commands by default** (`--trace-exec` behaviour). `--no-trace` turns that recording off.
- `--trace` adds file operations (creates, writes, deletes, renames).

  - Denied attempts are recorded as attempts, each marked with Vajra’s *policy evaluation*: whether the view hides the path (it fails with `ENOENT`) or the policy gives no right for the operation, the deciding rule, and a one-line fix.
  - That evaluation is not the observed kernel verdict — the tracer stops at syscall entry and cannot learn Landlock’s answer — and nothing about it is printed while the agent runs.
- `--trace-exec` records only commands, no file operations and no denied-file verdicts, so an untraced-for-files session cannot say which writes were blocked — not looked, not none. Seeing them by default would mean tracing writes by default (the cost above, on every interactive session), exact kernel verdicts via ptrace stops, or privileged audit/eBPF hooks; the repository’s tracing notes weigh those options. Headless runs record nothing unless one of `--trace`, `--trace-exec` or `--trace-reads` is given.
- `--trace-reads` (with `--trace`; implies `--trace`) also records files read, each with its policy verdict — the expensive half of tracing (compilers and `git status` open thousands of files), so it is off by default.

If tracing cannot start (an old kernel, a failed handshake), the session starts untraced with one stderr line and a `note` in the record; enforcement is unchanged either way.

## Exporting a session

```
vajra activity export last
vajra activity export last --format json --output report.json
```

`export` writes one session as a shareable report: Markdown by default (header, files changed, hosts reached and refused, traced commands, file operations and grouped denials for a traced session, notes), or one stable JSON object with `--format json`.

`--output <file>` writes mode `0600` and refuses to overwrite without `--force`.

Command lines are redacted again on the way out and Markdown escapes every recorded string, but treat an export as leaving the record’s protection: review it before sharing it widely.

## Retention

The record is bounded both ways, by the same rules.

- Automatically at session start, and on demand with `vajra activity prune`: keep the newest **200** sessions, none ended more than **30 days** ago, under **500M** in total, deleting oldest first.
- Each `prune` flag (`--keep`, `--older-than <days>d`, `--max-size`) overrides its default for that run; a limit not named still applies.
- `--dry-run` prints what would be removed and removes nothing.
- A session still running is never removed, and anything that is not a recognisable session directory is left exactly as it is.
