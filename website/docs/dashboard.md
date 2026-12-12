<!-- Generated from docs/dashboard.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Dashboard and control page

The dashboard is one page over all your sessions. Each session also has its own control page, where you change its rules.

On this page

- [Open the dashboard](#ui)
- [What you see](#what-you-see)
- [What you can do](#actions)
- [Automatic start and ports](#automatic)
- [The control page](#control-page)
- [Security](#security)

## Open the dashboard

A session you start in a terminal starts it and opens it for you. You can also run it yourself:

```
vajra ui --open    # start it (or find the running one) and open it
vajra ui           # print its address
vajra ui --stop    # stop it
vajra ui --new     # start a second one
```

The address is `http://127.0.0.1:7717/#<token>`. The token is the key to the page, so keep it private.

## What you see

**On the left**, your sessions, grouped **Running** then **Earlier** (at most 100). Search them, or filter by status.

**On the right**, the selected session: its actions, any alerts, then five tabs. An alert such as “2 hosts refused” opens the tab that explains it.

| Tab | What is in it |
| --- | --- |
| **Timeline** | Everything in one list, newest first, with filters. |
| **Overview** | State, command, network and notes. The rest is under *More details*. |
| **Network** | Hosts reached and refused. |
| **Files** | Files changed, and denied attempts if the session was traced. |
| **Commands** | Commands run, grouped by program. |

## What you can do

- **Configure** — opens the session’s [control page](#control-page).
- **Restart session** — rereads `.vajra.json` and resumes the agent.
- **Stop session** — asks you to confirm, then stops it.
- **Allow now** — adds a refused host, with no restart.
- **Export Markdown** or **JSON** — downloads the session report.

Headless sessions have no control page, so they cannot be configured or restarted here. The dashboard itself never changes file rights, Git access or the environment.

## Automatic start and ports

- It starts when you run a session in a terminal (not headless).
- It opens a tab unless one is already watching, or you pass `--no-browser`.
- `VAJRA_DASHBOARD=0` stops it starting.
- It exits after 10 minutes with no running session and no open tab.
- If it crashes, the session that started it restarts it. After `vajra ui --stop` it stays stopped.
- It tries port 7717 (or `VAJRA_DASHBOARD_PORT`, or `--port <n>`). If that is taken it warns and uses another.
- If one is already running, `vajra ui` prints its address instead of starting another.

## The control page

This is the only place that changes rules while Vajra runs. Open it with **Configure** on the dashboard, from the address `vajra status` shows, or by starting with `--open`.

| Change | When it applies |
| --- | --- |
| Allow a host | Immediately |
| File and folder rights (Read, Write, Delete, Create) | After **Apply and restart shell** |
| Remove a host, or switch open and restricted network | After restart |
| Git access | After restart |

Changes are saved to `.vajra.json` and checked first: a file that could not start is refused. `vajra undo` restores an earlier version.

Before a restart the page tells you which agent will be resumed and which other processes, such as a dev server, will end. From a terminal, `vajra restart` does the same.

## Security

- Both pages listen on `127.0.0.1` only and need a token on every API call, with `Host` and `Origin` checks.
- Recorded names, hosts and commands are shown as plain text, never as HTML.
- A restricted shell cannot reach either page. A shell in open network mode can reach the port but has no token.

> **Know the trade-off.** The dashboard’s address, token included, is passed to the browser on its command line, where other local users may be able to read it. With the token they can reach each session’s control page. Use `--no-browser` to avoid it.
