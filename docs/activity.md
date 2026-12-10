# Session activity

`vajra activity` shows what each agent session did, so you can tune your settings from evidence instead of guessing: which files the agent changed, which hosts it reached, and (when tracing is available) which commands it ran.

Every session Vajra runs is recorded automatically. The record is private to you: it lives under `$XDG_STATE_HOME/vajra/activity` (else `~/.local/state/vajra/activity`), directories `0700` and files `0600`, written only by the outer Vajra process. That path is under your home directory, which the confined shell cannot see (tested), so an agent cannot read or edit its own record.

## Commands

| Command | What it does |
|---------|--------------|
| `vajra activity` | List recorded sessions, newest first: id, state (`running`, `ended, exit N`, `interrupted`), age, agent, project. |
| `vajra activity show [id\|last] [--json]` | One session: files changed, hosts reached, and — for a `--trace` session — commands run and file operations attempted; notes about what was and was not recorded, and settings to consider. An id can be a unique prefix. For a session still running, the project changes are computed now against the stored baseline. |
| `vajra activity suggest [id\|last]` | Only the suggestions. |
| `vajra activity tail [id\|last]` | Follow the events as they are appended, until the session ends. |

Text output (`show`, `suggest`, `tail`, the list) is made terminal-safe: file names, command lines, host names and reasons are agent-controlled strings, so control characters (including ESC and newlines) are shown as a visible `\xNN` marker rather than printed raw, where they could act on your terminal or forge a line of output. `--json` is unchanged: it carries the exact stored values, escaped by JSON itself.

## At the end of a session

When an interactive (non-headless) session ends, Vajra prints at most a few lines on stderr from what it already computed while closing the record — no second walk of the project — for example:

```
vajra: session: 3 files changed (src/, README.md); 2 hosts refused (example.com:443, pypi.org:443); see vajra activity show last
vajra: suggestion: vajra config set default network.allow example.com:443
```

The suggestion line appears only when a host was refused, and it is one suggestion from `vajra activity suggest` (the exact `vajra config set … network.allow …` command for the first refused host), not a new recommendation invented at exit. Nothing is printed when the session changed nothing and nothing was refused. File and host names pass through the same terminal-safe rendering as the rest of this page, so a hostile name cannot forge a line. A failure to print the summary never changes the session's exit code.

Headless runs print nothing extra — their callers were promised one status line — unless `--summary` is given, which forces the same summary there.

## What is recorded, and from where

Each source is exact about what it sees, and the session header says which sources were on, so an empty list is never mistaken for "nothing happened".

| Source | Records | When |
|--------|---------|------|
| Egress proxy | Every host and port the agent connected to, with `allowed`, `denied` or `failed`; repeats are counted once per target. | Only when the network is **restricted** or in **learning** mode (`--learn-network`). With an **open** network there is no proxy, so hosts are not observed, and the record says so. |
| Before/after comparison | Files created, modified and deleted in the project. Dependency and build folders (`node_modules`, `target`, `dist`, `.venv`, ...) count as one entry each. Git's `HEAD`, `index` and `packed-refs` are stamped so a commit or checkout shows up. | Always. A very large project is compared only in part, and the record says so. |
| Tracing (`--trace`, `--trace-reads`) | The commands the session ran and the files it created, wrote, deleted or renamed — including denied attempts; with `--trace-reads`, files read as well. Observation only: the trace filter lets every call through to the layers above. See [activity-trace.md](activity-trace.md). | Only when the session was started with `--trace` (or `--trace-reads`); the record says so when it was not. |

Limits that follow from how it works: a file written and then restored, or created and deleted inside the session, is not in the comparison; files the agent only read are not either. Command lines are redacted before they are stored (secret-looking `--token=…`, `Authorization:` and `user:password@` values), but the redaction is best effort.

## Settings suggestions

`show` and `suggest` turn the record into concrete next steps, each with the reason, and each only a starting point:

- a host that was **denied** → `vajra config set <agent> network.allow <host>:443`, if the agent needs it;
- a **learning** run → the full list of hosts it used, as `network.allow` commands, to restrict the agent to exactly those once you have reviewed them;
- an **open** network → how to run once with `--learn-network` to find out what the agent needs;
- the **folders the agent changed** → which folders need write rights.

## Recording never stops a session

If the record cannot be made (a full disk, an unwritable state directory), Vajra prints one line (`vajra: activity recording is off: …`) and the session runs normally. A log is capped at 200,000 events; past that it says so once and stops growing.
