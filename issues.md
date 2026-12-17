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

## The permissions and `--policy` work is on `staging`, not on `main`

**Status:** Open (waiting for the word to promote)

The work merged to `staging` in #51. `main` does not have it, so the CLI there
still reads a checkout's `.vajra.json` on its own. `staging` goes to `main` only
when explicitly asked.

- The three docs pages rolled back on `main` in #50 (`commands`, `overview`,
  `quickstart` under `site/src/content/docs/`) describe the read-only default.
  `staging` already has the updated text, so promoting `staging` brings it back.
- Expect conflicts in `site/` and `ci.yml` when promoting; resolve them in
  favour of `staging`'s versions.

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
