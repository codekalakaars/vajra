<!-- Generated from docs/dashboard.html by website/build.mjs. Do not edit by hand; edit the HTML and run node build.mjs. -->

# Dashboard

The dashboard is one page over all your sessions — and, for the selected session, where you change its rules. It is the only web page Vajra opens.

On this page

- [Open the dashboard](#ui)
- [What you see](#what-you-see)
- [What you can do](#actions)
- [Automatic start and ports](#automatic)
- [Changing rules](#changing-rules)
- [Security](#security)

## Open the dashboard

A session you start in a terminal starts it and opens it for you. You can also run it yourself:

```
vajra ui --open    # start it (or find the running one) and open it
vajra ui           # start it in the background and print its address
vajra ui --stop    # stop it
vajra ui --new     # start a second one, in this terminal
vajra ui --foreground   # serve from this terminal until Ctrl-C
```

The address is `http://127.0.0.1:7717/#<token>`. The token is the key to the page, so keep it private.

`vajra ui` returns as soon as the dashboard is up; `vajra ui --stop` ends it.

The token is there because listening on `127.0.0.1` keeps out other machines, not other programs on yours. A confined shell in open network mode can reach the port, and the dashboard can change rules, so every API call needs authentication. The token sits after `#` so the browser never sends it in a request line or `Referer`. The page sends it once to a login route and then forgets it: login sets a signed session cookie (with the port in its name) and returns a second secret, derived from a signing key that exists only in the server’s memory for that run and is wiped when it closes. The tab keeps only that second secret in `sessionStorage` and sends it in a custom header beside the cookie; a browser request needs both, because a `127.0.0.1` cookie alone is handed by the browser to every port. Every login to one run hands out the same pair, so tabs do not log each other out, reloading works, and after a restart the old pair is refused with a message to run `vajra ui --open`.

## What you see

**On the left**, an **Agents** / **Commands** switch at the top chooses which kind of session the list shows, grouped **Running** then **Earlier** (at most 100). **Agents** (the default) holds sessions whose record names an agent (`claude`, `opencode` or `codex`), including a headless `vajra run -- claude`; **Commands** holds one-off commands and plain shells, titled by the command that ran (a plain shell is titled simply “shell”). Each switch button shows its view’s count and whether anything there is running. Search (by project, agent, name, id or command) and the status filter act only within the shown view, and the header counts the shown view.

**On the right**, the selected session: its actions, any alerts, then five tabs. An alert such as “2 hosts refused” opens the tab that explains it.

Under the header, one quiet line shows the machine itself — memory, CPU, load, swap when there is any, and each relevant disk as a percentage. **Details** opens a popup dialog (closed with **Esc**, a click on the backdrop, or its **Close** button) with the fuller figures in sections: memory used, available and total; swap or that none is configured; CPU use from a short sample; the 1, 5 and 15 minute load averages; each disk’s used, free, size and percent, including the space the system reserves; uptime; and when the values were last updated. Disks go by plain names — **home disk**, **Vajra data disk** and **project disk** — and the popup says in words what each disk holds, with used space and percent counted the way `df` counts them. A popup left open updates in place as the page polls; when the server cannot be reached, the last figures are labelled stale, and a figure that cannot be read is shown as unavailable, never as zero.

| Tab | What is in it |
| --- | --- |
| **Timeline** | Everything in one list, newest first, with filters. |
| **Overview** | State, command, network and notes. The rest is under *More details*. |
| **Network** | **Rules** (applied against on disk, denials, add a host, mode switch), then **Traffic**: hosts reached and refused. |
| **Files** | **File permissions** and Git access, then **Changes**: files changed, and denied attempts if the session was traced, with **Stage allow** on an attempt a rights change could allow. |
| **Commands** | Commands run, grouped by program. |

## What you can do

- **File permissions and Git access** (Files tab) — tick rights or choose the Git mode for the selected running session. These are staged, not saved: a review panel lists them with the restart preview, and nothing reaches `.vajra.json` until you save.
- **Network rules** (Network tab) — allow a refused host or add one (works at once), or switch open/restricted after the session’s own confirmation (applied on restart).
- **Save changes and restart shell** — in the Files tab’s review panel while changes are staged: writes the reviewed batch together, then restarts. **Discard unsaved changes** beside it forgets the batch and leaves the file unchanged.
- **Apply and restart shell** — shown when a change already saved needs a restart, with its reasons and preview; a live host change instead gets **Apply the network change now**, with no restart. Neither is offered while changes are only staged.
- **Restart session** — rereads `.vajra.json` and resumes the agent.
- **Stop session** — asks you to confirm, then stops it.
- **Remove** (in the Earlier list) — deletes a finished session’s record, after a confirmation. **Remove all** on the Earlier heading deletes the earlier sessions shown in the current view (Agents or Commands; only those shown, when a filter is on). Running sessions cannot be removed.
- **Allow now** — adds a refused host, with no restart.
- **Stage allow** (Files tab) — stages the narrowest rights change that would allow one policy-denied file attempt, for the review panel. It saves nothing on its own. Hidden paths, `.git`, `.vajra.json` and paths outside the project are never offered; their fix text says what to do instead.
- **Export Markdown** or **JSON** — downloads the session report.

Editing appears only for a running session the dashboard can reach. Ended, stale, headless and unreachable sessions are read-only here, with the reason named in one line. Rule changes are sent to the selected session itself, which validates them; the dashboard never writes `.vajra.json` itself.

## Automatic start and ports

- It starts when you run a session in a terminal (not headless).
- It opens a tab unless one is already watching, or you pass `--no-browser`.
- A session `--open` (`vajra --open`, `vajra run --open`, or before an agent name) asks explicitly: the dashboard starts if needed and one tab opens for that command even if a tab is already watching, also under `VAJRA_DASHBOARD=0` or without a terminal. `--no-browser` still wins, and `--headless` wins over both. The token address is never printed; if the browser cannot be opened, the session says to run `vajra ui` for the address.
- `VAJRA_DASHBOARD=0` stops it starting automatically; the session still opens its control socket, so a `vajra ui` you run yourself later can edit it.
- It exits after 10 minutes with no running session and no open tab.
- If it crashes, the session that started it restarts it. After `vajra ui --stop` it stays stopped.
- It tries port 7717 (or `VAJRA_DASHBOARD_PORT`, or `--port <n>`). If that is taken it warns and uses another.
- If one is already running, `vajra ui` prints its address instead of starting another.

## Changing rules

While Vajra runs, rules change here in the dashboard, for the selected session, through its private control socket. There is no second page to open for a session. A session started with `VAJRA_DASHBOARD=0` still opens that socket, so run `vajra ui` yourself when you want to change its rules.

The controls sit in the selected session’s Files tab (permissions and Git) and Network tab (rules above traffic), with the overload and problem banners above its tabs. A refused host that can be allowed is counted on the Network tab.

| Change | When it applies |
| --- | --- |
| Allow a host | Immediately |
| File and folder rights (Read, Write, Delete, Create) | Staged first; saved with **Save changes and restart shell** |
| Remove a host, or switch open and restricted network | After restart |
| Git access | Staged with the file rights; saved and restarted with them |

Staged file and Git changes are held by the session and written nowhere until you save the reviewed batch, which is checked first: a file that could not start is refused and the old text put back. If `.vajra.json` was edited outside the dashboard meanwhile, saving a batch whose rules moved is refused until it is discarded and made again. `vajra undo` restores an earlier version.

Before a restart the page tells you which agent will be resumed, with what command, and which other processes, such as a dev server, will end and not be resumed. From a terminal, `vajra restart` does the same.

## Security

- It listens on `127.0.0.1` only. A browser API call needs both halves of the login — the signed cookie and the derived header secret — while the command line’s own calls use the bearer token; `Host` and `Origin` checks apply either way, login included. A session opens no TCP listener of its own: only its control socket, mode `0600` in a private `0700` directory.
- Recorded names, hosts and commands are shown as plain text, never as HTML.
- A restricted shell cannot reach the page. A shell in open network mode can reach the port but has no token and no login pair.

> **Know the trade-off.** The dashboard’s address, token included, is passed to the browser on its command line, where other local users may be able to read it. With the token they can change each running session’s rules in the dashboard itself. Use `--no-browser` to avoid it.
