# The control page

Each running session has its own local page. It is the only place to change
rules while Vajra is running.

## Open it

Any one of these:

- Click **Configure** on the session in the [dashboard](dashboard.md).
- Run `vajra status` in another terminal and open the
  `control page <name>: <url>` line.
- Start the session with `--open`, for example `vajra --open claude`.

By default the control page does not open by itself and its address is not
printed. `--no-browser` opens no browser tab at all (neither this page nor the
dashboard), and overrides `--open`.

## What you can change

| Change | How | When it applies |
|--------|-----|-----------------|
| File and folder rights | Tick Read, Write, Delete or Create | After **Apply and restart shell** |
| Allow a host | **Allow** next to a refusal, or the add box | **Immediately** |
| Remove a host | Network section | After restart |
| Open or restricted network | Network section, with a typed confirmation | After restart |
| Git access (read-only or commit) | Git access selector | After restart |

Every change is saved to `.vajra.json`. With no file yet, the page starts from
the policy the session is running (the balanced default, or `--preset review`),
and your first edit creates the file.

## File rights

There is one row per file and folder. The **Source** column says where the
rights come from: a rule, the folder above, or `default`. A path with
`read: false` shows as `hidden`.

Some rows are locked:

- the policy file is always read-only for the shell;
- a symbolic link cannot have a rule;
- a path inside `.git` cannot have a rule (use the Git access setting);
- a path deeper than eight folders, unless a dependency-folder rule targets it;
- anything inside `node_modules/` or `target/` (only the folder itself can).

A box that does not apply is disabled: Delete and Create on a file, and Create
on `node_modules/` and `target/`.

## Network

The page shows the mode, presets, your `allow` entries and the resulting list,
for both the running shell and the file on disk. Refused hosts are listed with
the reason, count and last time.

**Allow** adds exactly that `host:443`, for a valid lowercase DNS name on port
443\. The agent's next attempt works, with no restart, and the shell and agent
are not touched. The add box accepts one entry; an invalid one is refused and
the file is left unchanged.

Only additions are live. Removing a host or switching mode waits for a restart,
because an open connection is not cut quietly and a running shell cannot move
into or out of its network namespace. A host added while a restart is already
pending waits for that restart too.

Switching to open mode clears `presets` and `allow`, which open mode does not
accept.

## Restart

Before restarting, the banner tells you:

- **why** a restart is needed (rights changed, git access changed, a host was
  removed);
- which agent is **resumed**, and with what command (options that look like
  secrets are named, never shown);
- which other processes **end and are not resumed**, such as a dev server.

From a terminal, `vajra restart [session]` does the same. Without an argument it
picks the one running session in this project. A headless session cannot be
restarted.

Edits made while the shell is still starting are refused with "try again in a
moment".

## Session activity

The page also shows, refreshed every few seconds: hosts reached and refused,
files created, modified and deleted, commands run (not for headless sessions or
with `--no-trace`), and notes. A refused host has the same **Allow** button
there. This view changes nothing.

## Trust and undo

- A save you make here is recorded as **trusted** for the project (see
  [`vajra trust`](cli.md#vajra-trust)), if it replaces no file, a trusted file,
  or a file no looser than the defaults. Looser settings from a cloned file you
  never trusted stay ignored.
- The file is written atomically, then checked like at startup. If it could not
  start, the old text is put back and the page says why.
- The previous text is saved first, keeping 20 copies under
  `$XDG_STATE_HOME/vajra/policy-history/<project>/` (else
  `~/.local/state/…`), which the shell cannot see. If saving the copy fails you
  get a warning and the edit still applies.

```bash
vajra undo --list       # saved copies, and what each would change
vajra undo              # restore the previous one
vajra restart           # apply it to the running session
```

## Security

- It listens on `127.0.0.1` only, on a random port.
- Each session has its own random token, kept in the address fragment and sent
  as a Bearer token on every API call.
- A wrong `Host` or `Origin` is refused.
- A strict Content Security Policy; responses are `no-store`, `nosniff` and
  `X-Frame-Options: DENY`; bodies are JSON, 8 KiB at most.
- File and host names are written as text, never as HTML.
- In restricted network mode the shell cannot reach the page at all. In open
  mode it can reach the port, but has no token.
- The dashboard hands out this page's address only to a caller that has the
  dashboard's token, after verifying the session.

`GET /api/activity` is read-only and bounded: 100 hosts, 100 files per change
kind, 100 command lines, 50 notes, 1024 characters per name or line.

## Source and tests

Code: [`server.ts`](../packages/vajra/src/panel/server.ts),
[`page.ts`](../packages/vajra/src/panel/page.ts),
[`network.ts`](../packages/vajra/src/panel/network.ts),
[`activity.ts`](../packages/vajra/src/panel/activity.ts).

Tests: [`panel-server`](../packages/vajra/test/panel-server.test.mjs),
[`panel-rights`](../packages/vajra/test/panel-rights.test.mjs),
[`panel-network`](../packages/vajra/test/panel-network.test.mjs),
[`panel-network-page`](../packages/vajra/test/panel-network-page.test.mjs),
[`panel-activity`](../packages/vajra/test/panel-activity.test.mjs).
