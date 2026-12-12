# The dashboard (`vajra ui`)

One local web page over all your sessions: what each one did, and buttons to
configure, restart or stop it.

## Open it

A session you start in a terminal starts the dashboard and opens it for you.
You can also run it yourself:

```bash
vajra ui --open           # start it (or find the running one) and open it
vajra ui                  # start it and print its address
vajra ui --port 4319      # try this port first
vajra ui --stop           # stop it
vajra ui --new            # start a second one beside the first
```

The address looks like `http://127.0.0.1:7717/#<token>`. The token is the key
to the page, so keep it private. A `vajra ui` you run yourself stays up until
Ctrl-C.

## What you see

**On the left**, your sessions, grouped **Running** then **Earlier** (100 at
most). Search by project, agent, name or id, or filter by status: all,
running, ended, stale (the process is gone) or failed (ended with a non-zero
exit code).

**On the right**, the selected session: its actions, then any alerts, then five
tabs. An alert such as "2 hosts refused" is a button that opens the tab that
explains it.

| Tab | What is in it |
|-----|---------------|
| **Timeline** | Everything in one list, newest first. Filter by kind (`cmd`, `net`, `file`, `note`) or search the text. A running session opens here. |
| **Overview** | State, start time, command and network mode, with notes. Ids, paths and limits are under **More details**. An ended session opens here. |
| **Network** | Hosts reached and refused, with counts. |
| **Files** | Files created, modified and deleted, and, for a traced session, the attempts the policy denied. |
| **Commands** | Commands the session ran, grouped by program. |

The page refreshes every 2 seconds and keeps your selection and filters. If it
loses the server it says so and retries by itself.

## What you can do

| Action | What it does |
|--------|--------------|
| **Configure** | Opens the session's own [control page](control-page.md), where rights, network and git access are changed. |
| **Restart session** | Restarts it so it reads `.vajra.json` again and resumes the agent. The button reads **Restart to apply the new rules** when the file has changed. |
| **Stop session** | Asks you to confirm, then stops it, as `vajra stop` does. |
| **Allow now** (Network tab) | Adds a refused host to this project's `.vajra.json`. It works on the agent's next attempt, with no restart. |
| **Copy** (Network tab) | Copies the `vajra config set <agent> network.allow <host>:443` command, which allows the host in every project. |
| **Export Markdown / JSON** | Downloads the same report `vajra activity export` writes. |

The dashboard itself never changes rights, git access or the environment.

A **headless** session has no control page, so it has no Configure or Restart.
The same applies to **Allow now** when the state directory path is too long for
a Unix socket (about 100 bytes).

## Automatic start

A session starts the dashboard when **stdin and stderr are both a terminal**,
it is not headless, and `VAJRA_DASHBOARD` is not `0`.

- It starts in the background, before the sandbox.
- It opens a browser tab, unless a tab is already watching or you passed
  `--no-browser`.
- The token address is not printed. Run `vajra ui` to see it.
- If it cannot start, you get a warning and the session runs without it.
- It exits after 10 minutes with no running session and no open tab.
- If it crashes, the session that started it restarts it.
- If you stop it with `vajra ui --stop`, it stays stopped until another session
  starts.

## Ports and running copies

It tries port **7717** (or `VAJRA_DASHBOARD_PORT`, or `--port <n>`). If the
port is taken it tries the following ones, then any free port, and warns:

```text
vajra: warning: port 7717 is not available; the dashboard is on port 7718
```

Only one dashboard runs by default:

- A second `vajra ui` prints the running one's address and exits 0.
- Asking for a *different* port with `--port` while one is running starts
  nothing and exits 1.
- A record left by a dead process is removed, and a new dashboard starts.
- `--new` starts an extra dashboard that `vajra status` and later runs ignore.

`vajra status` shows the running dashboard's address **without** the token.

## Security

- It listens on `127.0.0.1` only.
- Every API call needs the token. A wrong `Host` or `Origin` is refused.
- The token is kept in `ui.json` under the state directory
  (`$XDG_STATE_HOME/vajra/`, else `~/.local/state/vajra/`), mode `0600`. The
  confined shell cannot see that directory.
- A record is trusted only if its process is still that same `vajra` process
  and the port answers.
- Recorded names, hosts and commands come from inside the sandbox, so they are
  treated as untrusted: bounded, secrets redacted, and shown as plain text.
- The page's Content Security Policy allows only its own script. It loads
  nothing external and works offline.
- A shell in open network mode can reach the port, but has no token.

**Know the trade-off:** the address, token included, is passed to the browser on
its command line, where other local users may be able to read it. With the
token they can reach each session's control page. See the
[threat model](threat-model.md). Use `--no-browser` to avoid it.

## Limits

At most 100 sessions, 100 hosts, 100 files per change kind, 100 command lines,
50 notes and 300 timeline rows are sent; a name or line is cut at 1024
characters. The page says when something is left out. An untraced session shows
its commands and file operations as "not recorded", not as empty.

## API

All `/api/` calls need `Authorization: Bearer <token>`.

| Request | Result |
|---------|--------|
| `GET /api/sessions` | Every listed session. |
| `GET /api/sessions/<id>` | One session's detail. |
| `GET /api/sessions/<id>/panel` | Its control-page address, only after verifying it; otherwise the reason. |
| `GET /api/sessions/<id>/export?format=md\|json` | The export (`md` by default; another format is 400). |
| `GET /api/sessions/<id>/control` | What a pending change needs, and refused hosts. |
| `POST /api/sessions/<id>/control/allow` | Body `{"host": "<host>:443"}`; only a host that was refused. |
| `POST /api/sessions/<id>/control/apply` | Applies the pending change, restarting if needed. |
| `POST /api/sessions/<id>/restart` | Restarts the session; 409 if it cannot. |
| `POST /api/sessions/<id>/stop` | Stops it. `{"force": true}` adds SIGKILL after the wait. 409 if it cannot. |
| `GET /api/viewers` | Whether a tab has polled recently. |

An unknown session is 404. Request bodies are JSON, 8 KiB at most.

The `control` calls go to a private Unix socket each interactive session opens
(`<state>/control/<pid>.sock`, in a `0700` directory the shell cannot see). The
dashboard contacts it only after verifying the session's process.

## Source and tests

Code: [`server.ts`](../packages/vajra/src/ui/server.ts),
[`data.ts`](../packages/vajra/src/ui/data.ts),
[`page.ts`](../packages/vajra/src/ui/page.ts),
[`autostart.ts`](../packages/vajra/src/ui/autostart.ts),
[`browser.ts`](../packages/vajra/src/ui/browser.ts),
[`panel-link.ts`](../packages/vajra/src/ui/panel-link.ts),
[`cli/ui.ts`](../packages/vajra/src/cli/ui.ts).

Tests: [`ui`](../packages/vajra/test/ui.test.mjs),
[`ui-server`](../packages/vajra/test/ui-server.test.mjs),
[`ui-autostart`](../packages/vajra/test/ui-autostart.test.mjs),
[`ui-control`](../packages/vajra/test/ui-control.test.mjs),
[`ui-single`](../packages/vajra/test/ui-single.test.mjs),
[`ui-timeline`](../packages/vajra/test/ui-timeline.test.mjs),
[`page-runtime`](../packages/vajra/test/page-runtime.test.mjs).
