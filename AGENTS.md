# Working in this repository

Vajra is a CLI that confines a shell so an AI coding agent running inside it cannot act outside a policy. Read [README.md](README.md) first: it says what is built and what is not.

## Where things are

| You want to change | Look in |
|--------------------|---------|
| The `vajra` command and its options | `packages/vajra/src/cli/` |
| What the guard allows, and how it launches the command | `packages/vajra/src/guard/` (`policy.ts`: the rules; `project-policy.ts`: path rights and validation; `agents.ts`: the claude, opencode and codex profiles) |
| Session policy and the explicit import format | `docs/project-policy.md` (keep it in step with `project-policy.ts` and `cli/session-launch.ts`) |
| The threat model, the layer for each attack, and the test that proves it | `docs/threat-model.md` (keep every security claim backed by a test or by code) |
| What exists in the shell (bubblewrap mounts built from the applied session policy) | `packages/vajra/src/view/` (`plan.ts`: the mounts; `launch.ts`: the bubblewrap command line) |
| The dashboard (`vajra ui`, the only web page), each session's private control socket, and the restart that applies rights changes to that session | `packages/vajra/src/ui/` (the dashboard page and its loopback server, forwarding only known fields; `sidebar.ts`: the session list and its collapse rail) and `packages/vajra/src/panel/` (`rights.ts`: the edits; `control-server.ts`: the session's Unix-socket server, no TCP listener; `control-render.ts`: the shared rendering) and `packages/vajra/src/session/resume.ts` (finding the running agent, its resume option) |
| The notice to the agent inside the shell, and the launchers that deliver it | `packages/vajra/src/session/notice.ts` (add an agent's launcher only after checking, with the agent itself, how it takes instructions) |
| The per-project package manager cache and its environment variables | `packages/vajra/src/session/caches.ts` |
| OpenCode's state folder inside the shell: Vajra's persistent private copy (`<state>/opencode-state`), seeded once from the host folder (never registration, lock or handoff files, never through a link) and mounted at the state path instead of the host folder | `packages/vajra/src/session/opencode-state.ts`, wired in `guard/shell-policy.ts` (the redirected dirs and their Landlock grant) and `cli/session-launch.ts` (the mount); tests in `test/opencode-service.test.mjs` |
| Session settings: the registry (name, type, built-in, live or restart, storage, loosening and default rules), the order built-in → global → project → flags → session, the project defaults in `vajra.db`, the Settings tab and `vajra settings` (`docs/settings.md`) | `packages/vajra/src/settings/registry.ts` (the one table and `resolveSettings`), `settings/layers.ts`, `session/settings-db.ts` (project defaults, append-only), `session/settings-state.ts` (a session's own values and live handlers), `panel/settings.ts` (the tab's answer), the `/api/settings` routes in `panel/control-server.ts` and `/control/settings`, `/defaults` in `ui/server.ts`, the tab in `ui/page.ts`, `cli/settings.ts`; applied in `loadLaunchPolicy` (`cli/session-launch.ts`) and `shell.ts`; tests `test/settings-*.test.mjs` |
| The user-level configuration (`~/.config/vajra/config.json`: per-agent preset, network, env, grants | `packages/vajra/src/guard/user-config.ts` and `packages/vajra/src/cli/config.ts` (`docs/user-config.md`) |
| Per-session permissions (the grants typed for one session and what it was allowed to do, kept in `vajra.db` in the state directory) and `vajra session permissions` | `packages/vajra/src/session/permissions-db.ts` (the table, append-only revisions), `session/permissions-text.ts` (the display), `cli/session-permissions.ts`; the grants are applied in `loadLaunchPolicy` (`cli/session-launch.ts`) and recorded in `startSession` (`cli/shell.ts`), which refuses to start if it cannot record; tests in `test/session-permissions.test.mjs` (`docs/cli.md`) |
| Pasting an image into a session (the clipboard broker: a per-session socket and read-only folder, the `xclip`, `wl-paste` and `vajra-paste` shims, on by default, `--no-clipboard-images`) | `packages/vajra/src/session/clipboard.ts` (the reader and the broker), `session/clipboard-client.ts` (the script the shims run), the shims written by `session/notice.ts`, wired in `cli/session-launch.ts`; tests in `test/clipboard-broker.test.mjs` (`docs/cli.md`) |
| The session activity record (files changed, hosts reached) and `vajra activity` | `packages/vajra/src/activity/` and `packages/vajra/src/cli/activity.ts` (`docs/activity.md`); recorded text is untrusted and printed through `activity/sanitize.ts` |
| The supported ecosystems (caches, outputs, registry presets) | `packages/vajra/src/ecosystems/index.ts` (`docs/ecosystems.md`); `vajra init` follows this table |
| The public website and its HTML documentation (one Astro site in `site/`: home, download, 404 and every docs page as Astro routes, with Markdown/llms/search-index endpoints generated from the same sources; `npm --prefix site run check` checks the built site and CI runs it; `site/README.md` covers editing and Cloudflare Pages) | `site/` |
| File rules, the policy file, secret masking, change history, process freezing | `packages/sandbox/src/` |
| Landlock, seccomp (`seccomp.rs`), running a command with a deadline, paths, env, redaction (Rust) | `packages/native/src/` |

## Commands

```bash
pnpm install
pnpm build:all     # builds everything, including the Rust addon (needs a Rust toolchain)
pnpm test:all      # every package's tests
```

Tests import from `dist/`, so **build before testing**. Run the whole suite with `packages/vajra/scripts/run-suite.sh`, never with a bare `node --test`: several worktrees can be working at once, and the script takes a machine-wide lock so full runs queue instead of piling up (five at once took a 12-core machine to a load of 52 and made timing tests fail for no reason). The script's idle watchdog (no output for `VAJRA_SUITE_IDLE_TIMEOUT` seconds, default 600) names the hung test file, dumps its process tree, terminates only that run's process group and exits 124; see `docs/testing.md`. Never rebuild while a suite runs. To run one package: `pnpm --filter @codekalakaars/vajra-sandbox test`. To run one file: `node --test packages/sandbox/test/<name>.test.mjs`.

While working, run `packages/vajra/scripts/run-suite.sh --changed` (the tests nearest to your change) or name up to 12 files: such runs take one of two small slots and do not wait for a full run. Run the full suite once, when the change is finished. `docs/evals.md` covers the evals, which check whole agent tasks (`packages/vajra/evals/`): run them with a real agent after changing the notice, a refusal's wording or the default rights.

## Rules

- The guard denies by default: a new grant needs a reason, and nothing under the home directory is granted without being named. `packages/vajra/test/guard.test.mjs` uses `test/support/guard-cli.mjs` to check denials against the real kernel, and `guard-project-policy.test.mjs` exercises each path right.
- The session policy sets project rights. A profile or user-config grant inside the project is dropped with a note because the kernel adds rights together. In-project CLI and dashboard grants go through the session policy validator. Rules the kernel cannot express exactly are refused at startup.
- A checkout cannot configure a session by supplying `.vajra.json`. Read a legacy policy only when the developer explicitly requests it, and pass the same validated snapshot to the outer view and inner guard.
- An agent profile names only that agent's own directories, never a shared parent (`~/.local`, `~/.config`, `~/.cache`). Check where a new agent keeps its state with the agent itself (for example `opencode debug paths`) or `strace`, not from memory.
- The view, Landlock and seccomp are separate layers with distinct jobs. In the shell, the view enforces `read: false` by removing those paths, and Landlock does not narrow read for them: Landlock grants add up, so narrowing read would make files created during the session unreadable. When the guard runs without the view, Landlock still narrows read. A new seccomp rule needs a test that fails without the filter (see the `seccomp:` tests in `guard.test.mjs`).
- The dashboard is the only way rules change while Vajra is running, and it must stay unreachable from the shell: loopback only, a signed login cookie plus a derived header secret on every browser API call (the bearer token only at the one login exchange and for the command line's own calls), Host and Origin checks; each session's control socket stays private (0600 in the 0700 state directory the shell cannot see, contacted only after the session's process is verified), a session opens no TCP listener for control, and file names are put on the dashboard page as text, never as HTML.
- Session settings come from one registry (`settings/registry.ts`), never from ad hoc parsers: a new setting is a row there, with its built-in value, whether it is live or needs a restart, which values loosen (they need their confirmation sentence) and which cannot be a stored default (Git commit mode). The order is built-in, global (`config.json`), project (`vajra.db`), flags, session; every change must stay out of the shell's reach and go through the session's control socket. Do not report a setting as protecting anything until its row is `wired` and a test shows it.
- Linux only. Confinement is the product: do not add a fallback that looks like a sandbox and is not one. The sandbox needs Landlock ABI 3 (Linux 6.2+) to enforce every right. A kernel with an older ABI is refused unless the developer sets `VAJRA_ALLOW_DEGRADED=1`, and a kernel with no Landlock is always refused (`packages/vajra/src/guard/enforcement.ts`).
- A guard that cannot be enforced must say so and refuse, never degrade silently.
- Do not claim a layer protects something unless a test or the code shows it. `docs/threat-model.md` is the list; add a row and a test when a claim changes. `node scripts/check-docs.mjs` (from `packages/vajra`; `test/docs-check.test.mjs` runs it in the suite) checks doc links, paths, flags and those rows: fix what it reports rather than deleting the claim.
- Comments explain *why*, in plain sentences. Input is validated by hand; no new dependencies without a reason.
- Never commit unless asked.
