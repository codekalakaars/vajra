# Issues

## Copy-paste of images is not working

**Status:** Open

**What happens**

Pasting an image from the host clipboard into the Vajra shell does not work.
Text pastes fine, but an image is not delivered, so tools and agents inside the
sandbox cannot receive a screenshot or any other copied image.

**Expected**

Images copied on the host should be usable inside the session, the same way
text pasted into the terminal is.

**Why it fails**

Reading the clipboard is not a file read. On Linux it means connecting to the
host process that owns the selection: the X11 server, the Wayland compositor,
or the D-Bus session. Vajra removes all of those channels:

- `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and `SSH_AUTH_SOCK` are stripped
  from the environment (`packages/vajra/src/cli/shell-inner.ts`).
- The bubblewrap view mounts only the project, the named grants and a private
  tmp — the X11 and Wayland sockets are never mounted
  (`packages/vajra/src/view/plan.ts`).
- `~/.Xauthority` is under home, which is not mounted.
- On Landlock ABI 6 (Linux 6.12+), abstract Unix sockets for X11 and D-Bus made
  outside the sandbox are scoped out
  (`packages/vajra/src/cli/doctor-checks.ts`, proven in
  `packages/vajra/test/abstract-socket.test.mjs`).

Text paste still works because the terminal emulator does the paste on the host
and writes the bytes into the pty. Images need a clipboard data channel, which
has no equivalent.

**Possible direction**

Provide a supported way to move binary clipboard content into the session — for
example a host-side command that writes the image to a file in the project, or a
deliberate, narrowly scoped clipboard bridge — rather than granting the display
server wholesale.

## Success messages stay on the dashboard after the work is done

**Status:** Open

**What happens**

The dashboard banner keeps an old success message on screen after the action it
announced has finished. Saving the draft shows "Saved the unsaved changes.
Restarting the shell…", applying a change shows "Restarting the shell...",
restarting shows "Restart requested.", and stopping shows "Stopped." — and the
text stays at the top of the page once the shell has restarted and the session
is running again, until another message replaces it or the tab is reloaded.

**Expected**

A message that reports a completed action should disappear when that work is
done. Once the restart it announced has landed, the session poll should clear
the note: the banner should not describe a restart that is already over. Only
messages that describe current state — a problem with the rules, a lost
connection — are meant to stay.

**Why it stays**

`show(text, isError, kind)` (`packages/vajra/src/ui/page.ts`) sets
`bannerKind` to `'message'` when no kind is given, and nothing ever hides that
kind: the success calls all pass `false` as the error flag and no kind. Only
`'connection'` is cleared when a poll succeeds (`hideConnectionBanner`) and only
`'detail'` is cleared at the end of a detail poll; `'message'` is left alone.
`#banner` is one element shared by every message, so the last success text
outlives the action.

**Possible direction**

Teach the banner which message is a receipt and when the receipt is spent: keep
the text with the action it came from, and hide it on the first successful poll
where the announced change is visible (the restart has completed, the rules now
match, the session is running). Errors, the connection note and the
rules-cannot-be-used banner stay as they are, because they describe the present.
A timer alone is the wrong trigger — the point is that the message ends when the
work ends, not after a fixed delay.

## The permissions and `--policy` work is not in a pull request yet

**Status:** Open

**What is left**

The work is pushed to `fix/dashboard-rights-defaults` (commit `f822fa8`) but has
no PR. `main` and `staging` do not have it, so the CLI there still reads the
project's `.vajra.json` on its own.

- Open the PR into `staging`, then `main`.
- The three docs pages rolled back in #50 (`commands`, `overview`,
  `quickstart` under `site/src/content/docs/`) describe the read-only default
  and must be re-applied when this reaches `main`. The branch already has the
  updated text.
- The branch is far from `main` in `site/` and `ci.yml`; expect conflicts to
  resolve in favour of `main`'s versions, as in the last merge.

## CI still runs everything on the first push of a branch cut from `main`

**Status:** Open

**What happens**

A site-only pull request now skips the Ubuntu matrix and `Registry presets`,
but the push run for a new branch cut from `main` does not. The `changes` job
(`.github/workflows/ci.yml`) compares a new branch against the merge-base with
`origin/staging` first, and `main` is ahead of `staging` after the merges, so
the diff includes `ci.yml` and counts as a code change.

**Possible direction**

Compare against whichever of `origin/staging` and `origin/main` is closer to the
branch. Keep "anything unclear counts as a code change". The skipped matrix job
also shows as `matrix.name` instead of the four OS names; that part is cosmetic.

## `activity-trace` fails when the suite runs inside Claude Code

**Status:** Open

**What happens**

`test/activity-trace.test.mjs` ("exec and file events name what the session ran
and wrote") fails when run from a Claude Code session: `rm` resolves to a
wrapper in `~/.claude/rm-guard/`, which re-runs itself, so the tracer records 15
exec events for one `rm b.txt` instead of 1. It fails the same way on `main`
and passes 7 of 7 with a clean `PATH`.

**Possible direction**

Run the test's shell with a fixed `PATH`, or match the exec by program path so a
wrapper does not break the count.

## Windows through WSL2

**Status:** Open (not started)

**Idea**

Support Windows by running Vajra inside WSL2, which has a real Linux kernel. It
is not verified: it depends on the WSL kernel having Landlock ABI 3 (6.2+) built
in and active. WSL1 has neither Landlock nor namespaces and must be refused.

**First steps**

- Run `vajra doctor` in a WSL2 Ubuntu on a recent WSL kernel and see whether
  Landlock reports ABI 3.
- Test that the shell cannot reach Windows: `/mnt/c` and the interop socket
  (`/run/WSL`) must not be visible, so `powershell.exe` cannot be started. Add a
  threat-model row and test.
- Refuse a project on `/mnt/c` (a 9p mount) and say to use the Linux filesystem.
- Check that the dashboard on loopback is reachable from the Windows browser.
- CI cannot run WSL2 (hosted Windows runners lack nested virtualization), so
  support would rest on manual testing and say so in `docs/support.md`.
