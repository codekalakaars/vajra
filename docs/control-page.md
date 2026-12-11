# The control page

When a session starts, Vajra serves a local control page on `127.0.0.1` on a port chosen for the session. It does not open a browser by itself, and it does not print the page's address at startup: the token address is shown on demand, by `vajra status` in another terminal, as one `control page <name>: <url>` line per running session (and as `controlPage` in `vajra status --json`). With `--open` it tries to open the page in a browser and prints `vajra: control page opened in your browser` when that works (the address is printed instead when it does not — the one case startup prints it). `--no-browser` is still accepted and is the default now, so existing scripts keep working; it also turns `--open` off when both are given.

With no `.vajra.json`, the page shows the policy the session is actually running — the balanced default, or `--preset review` when that was named — and the first edit writes a `.vajra.json` that starts from it, filtered `env` included, so **Apply and restart shell** keeps those rights plus the edit. A project's own `.vajra.json` is shown and edited as it stands.

## What it shows

The rights section lists one row per file and folder in the project with Read, Write, Delete and Create boxes. The Source column says whether the rights come from a rule, from the folder above, or from `default`, and shows `hidden` for a path with `read: false`.

Some rows are locked:

- the policy file is always read-only for the shell;
- a symbolic link cannot have a rule;
- a path inside `.git` cannot have a rule; use the Git access setting;
- a path deeper than eight folders, unless it is the target of a dependency-folder rule;
- contents inside `node_modules/` or `target/`; only the folder itself can have a rule.

A box that does not apply, such as Delete or Create on a file, is disabled. Create is disabled on `node_modules/` and `target/`.

Changing a box writes `.vajra.json` through a temporary file and an atomic rename, then checks the result with the same policy parser and view planner used at startup. If the result could not start, the old text is put back and the page shows the reason. A save is your own edit, so the text it writes is recorded as trusted for the project (see [`vajra trust`](cli.md#vajra-trust)) when it replaces no file, a file you trusted, or a file that asked for nothing looser than the defaults; an edit on a cloned file whose looser keys you never agreed to is not trusted, so those keys stay ignored (run `vajra trust` to apply them). A change to rights, git access or the environment never touches the running session; it takes effect after **Apply and restart shell**. A host added to the network allowlist is different, as the next section describes.

Before an edit replaces the file, the text it replaces is saved under `$XDG_STATE_HOME/vajra/policy-history/<project>/` (else `~/.local/state/vajra/policy-history/<project>/`), mode `0600` in a `0700` directory the shell cannot see, keeping the newest 20 copies; a copy equal to the newest is not saved again, and a failure to save is best effort — one warning, and the edit still applies. `vajra undo --list` shows the saved copies with what each would change, and `vajra undo [--steps <n>] [--yes]` restores one through the same validate-before-keep path, leaving a copy that cannot start refused and the file unchanged; the restore saves the current text first, so it is itself undoable. Undoing does not touch a running session: `vajra restart` applies the restored rules to it. See the `vajra undo` section of [cli.md](cli.md).

The Git access selector switches between read-only and commit mode through the same validate-before-keep path.

## The Network section

The Network section is shown in every mode. It lists the mode, the preset names, the explicit `allow` entries and the effective list, both for the running shell and for the file on disk. It also lists recent denials from the running proxy, grouped by target, with the reason, count and last-seen time.

A denial that is a valid lowercase DNS name on port 443 gets one **Allow** button that adds exactly that `host:443`. The add box accepts one typed entry, which goes through the same parser as the policy file. An entry the parser refuses is refused with its reason, and the file is left unchanged.

Switching between open and restricted mode requires the exact confirmation text the page shows, which names what stops working. Switching to open clears `presets` and `allow`, because the parser refuses open mode with either.

**An Allow works at once.** The egress proxy runs on the host and the shell cannot reach it, so a host added to the allowlist is handed to the running proxy and is usable on the agent's next attempt: no restart, and the shell, the agent and whatever runs in them are untouched. The page says "Allowed <host> now, with no restart. Ask the agent to try again." The change is also written to `.vajra.json`, so the next start has it, and the session's activity record notes it.

Only additions are live. Removing a host, or switching between open and restricted, takes effect after **Apply and restart shell**: a tunnel that is already open is not cut quietly, and a shell cannot move into or out of its network namespace. A host added while a restart is already pending for something else (a rights change) is saved and waits with the rest, so what is running never diverges from the file in two ways at once.

### Restarting

The banner says what a pending change needs. For a restart it lists why (`rights changed (a path rule)`, `git access changed`, `a host was removed (...)`), then what will happen: which agent is resumed and with which command (options that look like secrets are never shown, only named as not carried over), and which other processes in the shell will end and are not resumed (a dev server or a build started in the shell, named from the command line, such as `node vite` or `sleep ×2`). A restart with nothing else running says so. **Apply** with nothing pending, or with only a live change, does not restart.

`vajra restart [session]` asks a running session to restart from any terminal, as **Apply and restart shell** does: it reads `.vajra.json` again, resumes the agent and keeps the session's own `vajra` process. With no argument it means the one running session in the current project, and with several it names them. It makes the same checks as `vajra stop` before signalling (owner, a `vajra` command line, the recorded start time), and a headless session, which has no restart loop, is refused.

Edits made on the page wait until the shell is up. The page starts before the shell, and a policy file rewritten while the view is still being laid down is not the file the view pinned, so the start would refuse it; an edit sent in that moment gets "the shell is still starting; try again in a moment".

## Session activity on the page

The Session activity section shows what the running session has done so far, refreshed every few seconds from `GET /api/activity` (which has the same token, Host and Origin checks as every other API call): the hosts it reached and was refused, with counts and, for a refused or failed host, the refusal's reason in the proxy's words, the project files created, modified and deleted so far (computed now against the session's stored baseline, as `vajra activity show` does for a running session), the commands it ran (recorded by default for an interactive session; not for a headless one or with `--no-trace`), and the record's notes. When no activity record is running, the section says so.

A refused host that is a valid lowercase DNS name on port 443 gets the same one-click **Allow** button as a Network denial, through the same endpoint, which re-checks it against the running proxy's denial log and validates it with the policy parser before writing `.vajra.json`; like an Allow in the Network section it is live: no restart, the agent's next attempt works. A refused host the parser cannot accept gets an explanation instead of a button.

`GET /api/activity` is read-only: it writes no file and changes no rule, and it is bounded whatever the stored record holds (at most 100 hosts, 100 files per change kind, 100 command lines and 50 notes, with any one name or line cut at 1024 characters; the response says when something was not shown). Host names, file names and command lines are untrusted — they come from inside the shell — so they travel only as JSON strings and the page writes them with `textContent`, never as HTML.

## The protections

- The server listens on `127.0.0.1` only.
- A random token is generated for each session. It is put in the browser address as a fragment, which the browser does not send in HTTP requests, and the page script sends it as a Bearer token on every API call.
- Every API request must carry that token. Requests with a `Host` other than `127.0.0.1:<port>` are refused, and a present `Origin` must be exactly `http://127.0.0.1:<port>`.
- The page's Content Security Policy allows only its own script by nonce and requests back to the same server. Responses are `no-store`, `nosniff` and `X-Frame-Options: DENY`.
- File and host names are written with `textContent`, never as HTML. The page script is tested as valid JavaScript.
- Request bodies must be JSON and are limited to 8 KiB.

In open network mode the shell shares the host network, so it can reach the port. It does not receive the token and cannot list the host home, so it cannot authenticate an edit. In restricted mode the page is on host loopback, which is not the shell's loopback, so the shell cannot reach it at all.

The server code is in [`packages/vajra/src/panel/server.ts`](../packages/vajra/src/panel/server.ts), the page in [`page.ts`](../packages/vajra/src/panel/page.ts), the network edits in [`network.ts`](../packages/vajra/src/panel/network.ts), and the activity snapshot (the running session's stored record, bounded for the page) in [`activity.ts`](../packages/vajra/src/panel/activity.ts). The tests are [`panel-server.test.mjs`](../packages/vajra/test/panel-server.test.mjs), [`panel-rights.test.mjs`](../packages/vajra/test/panel-rights.test.mjs), [`panel-network.test.mjs`](../packages/vajra/test/panel-network.test.mjs), [`panel-network-page.test.mjs`](../packages/vajra/test/panel-network-page.test.mjs) and [`panel-activity.test.mjs`](../packages/vajra/test/panel-activity.test.mjs).
