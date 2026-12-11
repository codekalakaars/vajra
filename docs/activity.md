# Session activity

`vajra activity` shows what each agent session did, so you can tune your settings from evidence instead of guessing: which files the agent changed, which hosts it reached, and (when tracing is available) which commands it ran.

Every session Vajra runs is recorded automatically. The record is private to you: it lives under `$XDG_STATE_HOME/vajra/activity` (else `~/.local/state/vajra/activity`), directories `0700` and files `0600`, written only by the outer Vajra process. That path is under your home directory, which the confined shell cannot see (tested), so an agent cannot read or edit its own record.

## Commands

| Command | What it does |
|---------|--------------|
| `vajra activity` | List recorded sessions, newest first: id, state (`running`, `ended, exit N`, `interrupted`), age, agent, project, name — and, after the list, the total size of the whole record. |
| `vajra activity show [id\|last] [--json]` | One session: files changed, hosts reached, and — for a session whose commands were recorded (the interactive default records commands; `--trace` adds file operations) — commands run and, in a `--trace` session, file operations attempted, with the attempts Vajra's policy evaluation denied grouped by path with the deciding rule and a one-line fix; notes about what was and was not recorded, and settings to consider. An id or a session name can be a unique prefix. For a session still running, the project changes are computed now against the stored baseline. |
| `vajra activity suggest [id\|last]` | Only the suggestions. |
| `vajra activity tail [id\|last]` | Follow the events as they are appended, until the session ends. |
| `vajra activity export <id\|last> [--format md\|json] [--output <file>] [--force]` | Write a shareable report of one session — Markdown by default, or one JSON object — to stdout, or to a private file with `--output`. See Exporting a session, below. |
| `vajra activity prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]` | Remove recorded sessions so the record stays bounded (see Retention, below), printing each removal and why. `--dry-run` prints the same list and removes nothing. |

## Session names

Every session has a name, so several running sessions can be told apart in `vajra status`, this listing, and the plain shell's prompt (`vajra(<name>):\w\$ `). Start a session with `--name <label>` (1 to 40 printable characters, no control characters; it is text only) to choose it. Without `--name` the name is derived automatically as `<agent-or-shell>@<project folder>` — for example `claude@api-server` for `vajra claude` in `~/api-server`, `shell@api-server` for the plain shell — so the dashboard and `vajra status` are readable with no tweaking. The name is stored in the session record.

Where a session is named by id elsewhere (`vajra activity show`, `vajra stop`), the name works too: an exact name, or a unique prefix of one. An ambiguous name is an error listing the candidate sessions. Records written before names were kept show the derived default (or `-` in text output when even that cannot be derived). A name is printed through the same terminal sanitizer as every other recorded string, and escaped in a Markdown export, so a hostile name cannot forge a line or break a table.

Text output (`show`, `suggest`, `tail`, the list) is made terminal-safe: file names, command lines, host names and reasons are agent-controlled strings, so control characters (including ESC and newlines) are shown as a visible `\xNN` marker rather than printed raw, where they could act on your terminal or forge a line of output. `--json` is unchanged: it carries the exact stored values, escaped by JSON itself.

## Exporting a session

`vajra activity export <id|last>` writes one recorded session as a report meant to be shared — attached to a pull request, or sent to a security reviewer — rather than read on this terminal. The session is resolved exactly as in `show` (a full id, a name, a unique prefix of either, or `last`), and for a session still running the project changes are computed now against its stored baseline, as in `show`. An unknown or ambiguous session exits 1; a usage error (a missing or extra argument, a bad `--format`, an unknown option, `--force` without `--output`) exits 125.

```
vajra activity export last                                    # Markdown to stdout
vajra activity export last --format json                      # JSON to stdout
vajra activity export 20260115-100000-ab12 --output report.md # private file, mode 0600
```

The Markdown report (the default) has a header table — name, agent, the command (see below), project, start, end and duration, exit code, the policy source (`.vajra.json`, a file, or `balanced`/`review`, a preset), the network mode, and which sources were recording — then files changed as a table, hosts reached and hosts refused (each with its per-host counts, plus any hosts that failed to answer), commands run only when the session's commands were recorded, file operations attempted (with a policy-evaluation column) and the grouped denials with rule and fix for a traced session, and notes (limits reached, a planted policy moved aside, and the like) when the log has them. When a source was off, its section is absent rather than empty, so "not looked" is never confused with "did nothing"; the header's Recorded row says which sources were on.

The header's command is the launch command the record kept, redacted again on the way out: "a shell (vajra with no command)" for a plain `vajra` shell, and "not recorded" for a session recorded before commands were kept, rather than a guess from the trace. (When commands were recorded, the commands section shows what actually ran.)

Treat an export as leaving the record's protection: it is 0600 when written to a file, but a copy you attach or send is no longer private to you. Two safeguards are built in for that journey:

- **Redaction.** Command lines are run through the same redaction the trace recorder applies before storing them (`--token=…`, `Authorization: Bearer …`, `user:password@…` values and known token shapes become `<redacted>`). It is best effort, as it is in the record: review an export before sharing it widely.
- **Escaping.** In Markdown every recorded string is untrusted text. Control characters (newlines and ESC among them) become visible `\xNN` markers via the same sanitizer as the terminal output, and pipes, backticks, brackets and HTML metacharacters are escaped, so a hostile file or host name cannot break out of a table cell, close the fenced command block early (the fence is made longer than any backtick run in it), or inject markup into the rendered report. JSON is not Markdown-escaped: it carries the exact stored strings, escaped by JSON itself, so a consumer must treat them as untrusted text, never as markup.

`--output <file>` writes with mode `0600` and refuses to replace an existing file unless `--force` is given (a symbolic link or a non-regular file at the path is refused either way, exiting 1 with the existing file untouched). Without `--output` the report goes to stdout. `--force` without `--output` is a usage error.

### The JSON shape

One object, with these keys (this shape is stable: keys may be added, but existing ones are not removed, renamed or retyped):

| Key | Value |
|-----|-------|
| `version` | `1` |
| `session.id`, `session.agent`, `session.project` | The session id; the agent name or `null`; the project path |
| `session.name` | The session's name: the stored `--name`, or the derived `<agent-or-shell>@<folder>` default for a record written before names were kept; `null` when neither is known. In JSON it is the exact stored string (escaped by JSON itself); in Markdown it is escaped like every recorded string |
| `session.command` | The launch command as a list of words, redacted; `null` for a plain shell, and for a session recorded before commands were kept |
| `session.startedAt`, `session.endedAt` | ISO-8601 timestamps; `endedAt` is `null` while the session has not ended |
| `session.durationMs` | `endedAt − startedAt`, or, for a session that has not ended, the time to the export |
| `session.exitCode` | The exit code, or `null` when none was recorded |
| `session.running` | True while the owning process exists and recorded no end |
| `session.policy`, `session.policySource` | The stored policy line, and `file`, `preset` or `unknown` for where it came from |
| `session.network` | `open`, `restricted` or `learning` |
| `session.sources` | `{net, exec, files, changes}`, which sources were recording |
| `session.liveChanges` | True when the changes were computed now against the stored baseline |
| `filesChanged` | `{created, modified, deleted}`, each a list of project-relative paths |
| `hosts.reached`, `hosts.refused`, `hosts.failed` | Lists of `{host, port, allowed, denied, failed, reason}` for the hosts in each set (`reason` is the first refusal's full words, present only when the host was refused or failed); a host can appear in more than one list |
| `commands` | `{total, programs: [{name, count}], lines}` with distinct, redacted command lines — or `null` when the session was not traced |
| `fileOperations` | The session's attempts, as in `show --json`: a list of `{zone, byOp: {<op>: [paths]}, notInView, denied}` where `denied` groups the attempts Vajra's policy evaluation denied as `{path, op, kind, rule, fix, count}` (`kind` is `hidden` for a path the view removes, `refused` for one the policy gives no right to; `path2` appears on a denied rename) — or `null` when the session was not traced |
| `notes` | The record's notes, in order |

## At the end of a session

When an interactive (non-headless) session ends, Vajra prints at most a few lines on stderr from what it already computed while closing the record — no second walk of the project — for example:

```
vajra: session claude@api-server: 3 files changed (src/, README.md); 2 hosts refused (example.com:443, pypi.org:443 — not in the allowlist); see vajra activity show last
vajra: suggestion: vajra config set default network.allow example.com:443
```

When every refused host was refused for the same reason, that reason rides on the summary line itself (`— not in the allowlist` above), shortened to one phrase; the full reason per host is in `vajra activity show`, whose hosts line carries the same short reason, and in the record. With `--trace`, `vajra activity show` also names the path of each traced file operation it lists the counts for, in every zone, so a refused write says which file it was.

File attempts the session's policy evaluation denied ride on the same line (for example `2 denied file attempts by policy evaluation (src/old.txt, … +1 more)`), counted over all zones. They are an evaluation of the traced attempts against the policy the session ran — the tracer cannot observe the kernel's verdict (see [activity-trace.md](activity-trace.md)) — and `show` lists each denied path with whether the view hides it (`ENOENT`) or the policy refuses the operation, the deciding rule, and a one-line fix; the dashboard's Files tab shows the same. Nothing about a denial is printed while the session runs, on a terminal or anywhere else: the verdicts are only in the record, the dashboard, and this end-of-session line, exactly as network refusals behave on a terminal an agent is drawing on.

The suggestion line appears only when a host was refused or (with no refused host) file attempts were denied, and for a host it is one suggestion from `vajra activity suggest` (the exact `vajra config set … network.allow …` command for the first refused host), not a new recommendation invented at exit; for a denied file it is the first denial's fix, bounded to one line. The host command sets only that host, so read the note under Settings suggestions before running it. Nothing is printed when the session changed nothing, nothing was refused and no file attempt was denied. The session's name heads the summary line. File, host and session names pass through the same terminal-safe rendering as the rest of this page, so a hostile name cannot forge a line. A failure to print the summary never changes the session's exit code.

Headless runs print nothing extra — their callers were promised one status line — unless `--summary` is given, which forces the same summary there.

## What is recorded, and from where

Each source is exact about what it sees, and the session header says which sources were on, so an empty list is never mistaken for "nothing happened".

| Source | Records | When |
|--------|---------|------|
| Egress proxy | Every host and port the agent connected to, with `allowed`, `denied` or `failed`; repeats are counted once per target. | Only when the network is **restricted** or in **learning** mode (`--learn-network`). With an **open** network there is no proxy, so hosts are not observed, and the record says so. |
| Before/after comparison | Files created, modified and deleted in the project. Dependency and build folders (`node_modules`, `target`, `dist`, `.venv`, ...) count as one entry each. Git's `HEAD`, `index` and `packed-refs` are stamped so a commit or checkout shows up. | Always. The comparison covers the parts of the project the session's policy let it change (plus the project root's own files), and the record says so; a session could not have changed the rest. A very large project is compared only in part when a walk stops at its budget, and the record says so. |
| Tracing | The commands the session ran — by default for interactive sessions, and with `--trace-exec` when headless; the files it created, wrote, deleted or renamed only with `--trace`; with `--trace-reads`, files read as well. Each traced file attempt also carries Vajra's policy evaluation of it: `hidden` when the view removes the path (the attempt fails with `ENOENT`), `refused` when the policy gives no right for the operation, with the deciding rule and a one-line fix. That is an evaluation of the attempt against the session's launch snapshot, not the kernel's observed verdict — the tracer stops at syscall entry and cannot learn Landlock's answer (see [activity-trace.md](activity-trace.md) for what was checked). Observation only: the trace filter lets every call through to the layers above. | Commands are recorded by default interactively (`--no-trace` turns it off); file operations need `--trace`, because notifying each file write costs about 0.2 ms (writing 30,000 small files took 1.4–1.9 s untraced of file operations and about 8 s with `--trace`), which a large install would feel as seconds. Headless runs record nothing unless `--trace`, `--trace-exec` or `--trace-reads` is given. Plain read opens are traced only with `--trace-reads`, so a denied *read* is listed in `--trace-reads` sessions; denied writes are listed in `--trace` sessions. At most 1000 distinct denied paths per session carry a verdict; past that the record keeps the plain attempts and says once that verdicts stopped. If the tracer cannot start, the session runs untraced with one stderr line and the record says `exec: false` — a source is claimed only when it really recorded. |

Limits that follow from how it works: a file written and then restored, or created and deleted inside the session, is not in the comparison; files the agent only read are not either. Command lines are redacted before they are stored (secret-looking `--token=…`, `Authorization:` and `user:password@` values), but the redaction is best effort. A file-denial verdict is the policy model judging the recorded spelling of the path: it cannot see through symlinks the spelling does not cross, a file made during the session in a `create` folder is treated as writable there (so a denied rewrite of a pre-existing name in such a folder is missed), attempts made by `io_uring` or through inherited descriptors never reach the tracer, and plain read opens are not traced unless `--trace-reads` was given. File contents are never recorded — paths, operations and verdicts only.

The comparison is scoped to what the session could write: the folders and files its policy grants write or delete, the folders where it could create new names (a new folder made there is compared in full, because everything in it is the session's work), and the project root's own files. A change a process outside the session makes to a read-only part of the project during the session is therefore not in the record — the session could not have made it, and the view and Landlock would have refused the attempt. When a restart widens what the session may write, the newly writable parts are stamped at the restart and compared from there, and the record says so. On a project with about 150,000 files this takes the baseline and finish walks from roughly three quarters of a second each to a few milliseconds (measured; see [Performance](performance.md)). Two cases still walk the whole tree: a session in git commit mode, and a comparison computed by anything but a session start (a stored baseline from before scoping existed has no scope). A walk also stops at a budget — 300,000 entries or 5 seconds by default, changed with `VAJRA_ACTIVITY_WALK_MS` (a whole number of milliseconds from 100 to 60000) — and a comparison a stopped walk made is partial in a specific way: it never reports a file as deleted merely because the later walk did not reach it, nor as created merely because the baseline walk did not reach it, and the record says the comparison was partial.

## Settings suggestions

`show` and `suggest` turn the record into concrete next steps, each with the reason, and each only a starting point:

- a host that was **denied** → `vajra config set <agent> network.allow <host>:443`, if the agent needs it (`default` in place of the agent when the session had none);
- a **learning** run → the full list of hosts it used, as `network.allow` commands, to restrict the agent to exactly those once you have reviewed them;
- an **open** network → how to run once with `--learn-network` to find out what the agent needs;
- the **folders the agent changed** → which folders need write rights;
- **file attempts the policy evaluation denied** → the paths, the deciding rule for each, and the first one's fix (`vajra why <path>` checks any of them against the policy as it stands now).

A `network.allow` command **adds** the host to the restricted default list — the agent keeps its model API and the project's registries — so after a denial the one command is the whole remedy; see [Your `network.allow` adds to the default](user-config.md#your-networkallow-adds-to-the-default). After a learning run the commands name every host the run used, which is the point; running them all adds exactly those hosts.

For an open run of a named agent the suggestion prints `vajra --learn-network <agent>`: Vajra's own flags go before the agent name, and after the name the flag would go to the agent.

## Retention

The record would otherwise grow forever — a long `--trace` session can be large on its own. So it is bounded in two ways, by the same rules:

- **Automatically, when a session starts.** Before recording the new session, Vajra prunes the existing record to: the newest **200** sessions, none ended more than **30 days** ago, and **500 MiB** in total, deleting the oldest first. This uses only a directory listing and file sizes, so it adds nothing noticeable to a session start (a thousand sessions prune in well under a second), and a failure to prune never stops the session being recorded.
- **On demand, with `vajra activity prune`.** Each flag overrides the corresponding default for that run; a limit you do not name still applies at its default. `--dry-run` prints what would be removed, with the reason for each, and removes nothing. A prune that could not remove some session it selected prints that too and exits 1.

The rules, whichever way they are triggered:

- A session that is **still running** (its owning process is alive and it recorded no end) is never removed, however old or large it is. Running sessions do count toward the 200 and the 500 MiB, so those limits can be exceeded by running sessions alone until they end.
- Age is judged from when a session **ended** (or started, for one that never recorded an end), so a long session that ended yesterday is a recent record.
- Only a real directory with a session-shaped name holding a real `meta.json` for that name is ever removed. Anything else in the directory — a foreign file or folder, a session-shaped entry with no matching meta, a symlink — is left exactly as it is, and symlinks inside a removed session are unlinked rather than followed, so deleting a session cannot reach a file outside it.

The defaults are built in, not part of your user configuration file; to apply different limits, name them on the `prune` command for that run.

## Recording never stops a session

If the record cannot be made (a full disk, an unwritable state directory), Vajra prints one line (`vajra: activity recording is off: …`) and the session runs normally. A log is capped at 200,000 events; past that it says so once and stops growing. Retention (above) is housekeeping on the same terms: if pruning at session start fails, the session runs and records normally, and the next start tries again.

## The rules a session is running

The record keeps a hash of the policy file a session started from (`none` when it started with no file), moved forward when a restart or a live network edit changes what it runs. `vajra status` and the dashboard compare it to the file on disk to say whether the rules have changed since; the hash is not in `vajra activity export`, and the file's text is never stored.
