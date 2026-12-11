# The dashboard (`vajra ui`)

Each confined session serves its own control page on a random port, so several sessions cannot be watched together. `vajra ui` serves one local page over all of them: every session in the activity record, running first, with what it did so far. It does not edit rights, git access or the environment (that stays on each session's own control page); it can stop a session, ask one to restart, allow a host it was refused, and apply a pending change.

```bash
vajra ui                  # a free loopback port
vajra ui --port 4319      # this loopback port instead
vajra ui --open           # also try to open it in a browser
vajra ui --new            # a second dashboard, even when one is already running
vajra ui --stop           # stop the running dashboard and exit
```

It prints one line and stays up until Ctrl-C (SIGINT, SIGTERM or SIGHUP):

```
vajra: dashboard: http://127.0.0.1:<port>/#<token>
```

The token is in the page address's fragment, which the browser does not send over HTTP; the page script sends it as a Bearer token on every API call. With `--open` the address is printed either way, plus one line saying the browser was opened when that worked. A port already in use is refused with exit 1 and nothing is served; a bad `--port`, an unknown option or an extra argument is a usage error (125).

One dashboard at a time is the default. A running dashboard records itself in `$XDG_STATE_HOME/vajra/ui.json` (else under `~/.local/state/vajra/`), mode `0600` in the private state directory beside the activity record, written atomically, holding its pid, port, token and process start time, and removes it on a clean exit (Ctrl-C, SIGTERM, SIGHUP or a normal close). A later `vajra ui` reads that file first: when the pid is still that same vajra process (owner, command line and start time, as `vajra stop` verifies) and the port still answers, it starts nothing, prints `vajra: dashboard already running: http://127.0.0.1:<port>/#<token>` (and opens it with `--open` if asked), and exits 0. A stale record — a dead or reused pid, or a port that no longer answers — is removed and a new dashboard starts normally. `vajra ui --port <n>` naming a different port than the running dashboard's starts nothing, says where the running one is, and exits 1 (naming its own port is the already-running case above). `--new` forces a second dashboard that does not write the record, so the first stays the one later runs and `vajra status` find. `vajra ui --stop` sends SIGTERM to the recorded dashboard after the same verification and exits 0; with none running it says so and exits 1. `vajra status` ends with `dashboard: http://127.0.0.1:<port>/ (vajra ui)` when one is running, or `dashboard: not running (start it with vajra ui)`; its `--json` carries `dashboard: {running, port}`. Neither status form prints the dashboard token. (A session's own control-page address, with its token, is shown by `vajra status` for running sessions — see the `vajra status` section of [cli.md](cli.md).)

The record is read only by the same user's own `vajra` commands: mode `0600` in a state directory made `0700` and refused when it is not ours or is a link, in the directory the confined shell cannot see (the view hides the state directory, as it hides the activity record). So the token file is a credential of the host user, not something a confined agent can read or plant.

## What it shows

The page has a session list on the left (running and stale sessions first, then recent ended ones, at most 100) and a detail view on the right with six tabs: **Timeline** (what the agent did, in one place), **Overview** (state, agent, project, name when the record has one, start/end, network mode and allowlist size, pid, headless, command, policy, what was recorded), **Commands** (the traced command lines grouped by program), **Network** (hosts reached and refused, with counts), **Files** (project files created, modified and deleted — computed now against the stored baseline for a running session, exactly as `vajra activity show` does — plus traced file operations), and **Notes**. A running session opens on Timeline until another tab is picked; an ended session opens on Overview. A filter box narrows the list by project, agent or name. The page refreshes every 2 seconds without losing the selection or the scroll position, works with no sessions at all (an empty-state message), and is readable at phone width, in light or dark mode following `prefers-color-scheme`. It makes no request anywhere but this server.

The **Timeline** merges everything recorded, newest first: a block of the project files changed so far (change events carry no moment of their own, so they are listed at the top, labelled "so far"), then each command run, each host first reached or refused (one line per first sight and per change of outcome), and each note, by the event's own time. Every row shows a relative time ("12s ago"), a kind badge (`cmd`, `net`, `file` or `note`) and the text. Chips toggle each kind and a text box searches the row text; both hold while the page stays open, across refreshes. The merge happens on the server, in the detail response's bounded `timeline` array, and the dashboard says when it was cut.

The **Commands** tab groups the traced commands by program (the basename of `argv[0]`), with a count of how often each ran and when it was last seen. Expanding a program shows its distinct command lines (secret-looking values redacted, at most 20 each; any more are counted). When the exec events carry a `ppid`, the program that ran it is named too; when they do not, no parent is shown.

Everything is bounded as the control page bounds one session: at most 100 sessions and 100 hosts, 100 files per change kind, 100 command lines, 50 notes, 300 timeline rows and any one name or line cut at 1024 characters; the detail response says when something was not shown. An untraced session reports its commands and file operations as not looked, not as empty, and its Timeline says commands were not recorded for this session rather than showing an empty command list.

A refused host shows a copyable `vajra config set <agent> network.allow <host>:443` line with a Copy button (that command adds the host to the agent's default list in every project), and, for a session the dashboard can control (below), an **Allow now** button that adds it to this project's `.vajra.json` and takes effect at once.

## Stopping a session

A running session shows a **rules changed** badge, in the list and in its detail, when the rules on disk (`.vajra.json`) differ from the ones it started with or last applied. Each session records a hash of its policy file at each start and live network edit, and the dashboard compares it to the file now (a read only: a link, a folder or a file over 1 MiB counts as changed, and nothing is moved or trusted). A session recorded by an older build, or one that cannot be checked, shows no badge. The detail has a **Restart session** button for a running, non-headless session (worded **Restart to apply the new rules** when the badge shows): it asks the session to restart, as `vajra restart` does, which reads the rules again and resumes the agent. A headless session has no restart loop and no button.

A running or stale session's detail has a **Stop session** button, which asks for confirmation in the page before doing anything. Confirming sends SIGTERM to the session's outer `vajra` process through the same verified stop `vajra stop` uses: from `/proc`, the recorded pid must still be that session's own vajra process, owned by you, started at the recorded time — a reused pid, another user's process, or a record from before start times were kept is refused and nothing is signalled. A stale or already-ended session is reported, not signalled. The dashboard's other writes are the verified restart signal and, for a session it can control, **Allow now** and **Apply** forwarded to that session's own control page (see "Acting on a session" below), which validates and writes them; the dashboard itself never edits rights, git access or the environment.

## The protections

The dashboard copies the control page's ([control-page.md](control-page.md)):

- It listens on `127.0.0.1` only.
- A random token per dashboard run, in the printed address's fragment, sent as a Bearer token on every API call; calls without it (or with the wrong one) are refused. The record of a running dashboard (`ui.json`, with the token) is mode `0600` in the `0700` state directory the confined shell cannot see, read only by the same user's `vajra` commands, and a record whose pid no longer verifies (dead, reused, or not a vajra process) or whose port no longer answers is stale and removed, never trusted or signalled.
- A `Host` other than `127.0.0.1:<port>` is refused, and a present `Origin` must be exactly `http://127.0.0.1:<port>`.
- The page's Content Security Policy allows only its own script by nonce and requests back to the same server. Responses are `no-store`, `nosniff` and `X-Frame-Options: DENY`.
- Request bodies must be JSON and are limited to 8 KiB.
- Everything recorded is untrusted — it comes from inside the confined shell — so names, hosts and command lines travel only as JSON strings, are bounded and made terminal-safe (with secret-looking values redacted) before they leave, and are written on the page with `textContent`, never as HTML.

### Acting on a session

An interactive session also listens on a private Unix socket, `$XDG_STATE_HOME/vajra/control/<pid>.sock` (else under `~/.local/state`), in a directory made 0700 and owned by you, beside the activity record the shell cannot see. It answers the same API as the session's own control page, with no token, because the file's permissions are the authority: nothing the shell runs can reach that directory. The dashboard talks to it only after verifying the session (it is running, the recorded pid is still that session's own `vajra` process, same owner, same start time), so a socket left by a dead process or a reused pid is never contacted. A headless session has no page and no socket, and a state directory path too long for a Unix socket (about 100 bytes) gives none either; those sessions show as read-only here.

Through it the dashboard forwards three things, and nothing else, each checked again by the session's own page:

- `GET /api/sessions/<id>/control`: what the session says a pending change needs (nothing, a live network addition, or a restart, with the reasons and a preview of what a restart ends) and the hosts it was refused;
- `POST /api/sessions/<id>/control/allow` with `{"host": "<host>:443"}`: the **Allow now** button. The host must be one the session was actually refused and a valid host name on port 443; it is written to the project's `.vajra.json` and given to the running proxy, so the agent's next attempt works with no restart;
- `POST /api/sessions/<id>/control/apply`: the same as **Apply** on the session's page: a live network change is applied, anything else restarts the session, and nothing pending does nothing.

Rights, git access and environment edits are not forwarded; they need the session's own page.

The API is `GET /api/sessions`, `GET /api/sessions/<id>`, `POST /api/sessions/<id>/restart` (the verified restart signal; 409 when refused, stale, ended or headless) and `POST /api/sessions/<id>/stop` (an optional `{"force": true}` body asks for SIGKILL after the SIGTERM wait, as `vajra stop --force` does; the page's button does not use it). An unknown session is 404; a stop that is refused, stale, already ended, or still running after the wait is 409 with the reason.

The server code is in [`packages/vajra/src/ui/server.ts`](../packages/vajra/src/ui/server.ts), the bounded data in [`data.ts`](../packages/vajra/src/ui/data.ts), the page in [`page.ts`](../packages/vajra/src/ui/page.ts), and the command in [`src/cli/ui.ts`](../packages/vajra/src/cli/ui.ts); the verified stop is shared with `vajra stop` in [`src/cli/session-control.ts`](../packages/vajra/src/cli/session-control.ts). The tests are [`ui.test.mjs`](../packages/vajra/test/ui.test.mjs), [`ui-timeline.test.mjs`](../packages/vajra/test/ui-timeline.test.mjs), [`ui-control.test.mjs`](../packages/vajra/test/ui-control.test.mjs) (acting on a real session) and, for the one-dashboard record, `--new`, `--stop` and the `vajra status` line, [`ui-single.test.mjs`](../packages/vajra/test/ui-single.test.mjs).
