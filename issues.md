# Issues

## Image paste: built, but not yet checked in real agents

**Status:** Open (verification)

The clipboard broker is on `staging` (docs/cli.md, "Pasting an image"), with the
typing check and restart-proof folder on the branch `feat/clipboard-typing-check`.
It is tested with a fake `xclip` and a real terminal, not with the agents.

- Try it with a screenshot in Claude Code (Ctrl+V), Codex and OpenCode (say "look
  at the image I copied"), and report what each does.
- Warp (the terminal in use here) sends the raw Ctrl+V byte for only one of Ctrl+V
  and Ctrl+Shift+V; find out which, because Claude Code's image paste needs the byte.
- Wayland (`wl-paste`) is covered only by unit tests; it needs a real Wayland session.
- Codex reads X11 directly, so it only works through `vajra-paste`; check that
  the notice is enough to make it use it.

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

## The dashboard needs a settings panel: per session, per project and global

**Status:** Open (being worked on in the thread "Dashboard settings panel", branch `feat/dashboard-session-settings`)

**What is missing**

Per-session settings are scattered or only reachable from flags. There is no one
place in the dashboard to see and toggle them, and no way to set defaults that
new sessions pick up. The clipboard image setting (default on, with an opt-out)
is the first one that needs a home, and more will follow.

**Wanted**

- A settings panel for the selected session: each setting, its current value,
  and where the value comes from (session, project default, global default or
  built-in). Toggle or edit it there, and clear an override to fall back.
- Project-wide defaults, stored for the project in `vajra.db` (a checkout's
  `.vajra.json` has no authority any more), that every new session in the
  project starts with.
- Global defaults, in the user configuration, that every new session starts
  with.
- Inheritance for a new session: built-in, then global, then project, then the
  flags typed for that run. The panel overrides only the session it is open on.
- Each setting says whether it applies live or needs a restart of that session,
  and changes to a running session add a revision to its permission record.
- The same defaults reachable from `vajra config` so they are not dashboard-only.

**Constraints**

Everything in `AGENTS.md` about the dashboard stays true: loopback only, signed
cookie plus derived header secret, Host and Origin checks, the private control
socket, no TCP listener for control, and file names shown as text.
