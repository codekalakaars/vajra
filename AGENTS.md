# Working in this repository

Vajra is a CLI that confines a shell so an AI coding agent running inside it cannot act outside a policy. Read [README.md](README.md) first: it says what is built and what is not.

## Where things are

| You want to change | Look in |
|--------------------|---------|
| The `vajra` command and its options | `packages/vajra/src/cli/` |
| What the guard allows, and how it launches the command | `packages/vajra/src/guard/` (`policy.ts`: the rules; `project-policy.ts`: the `.vajra.json` rights; `agents.ts`: the claude, opencode and codex profiles) |
| The `.vajra.json` format, and why some policies are refused | `docs/project-policy.md` (keep it in step with `project-policy.ts`) |
| The threat model, the layer for each attack, and the test that proves it | `docs/threat-model.md` (keep every security claim backed by a test or by code) |
| What exists in the shell (bubblewrap mounts built from `.vajra.json`) | `packages/vajra/src/view/` (`plan.ts`: the mounts; `launch.ts`: the bubblewrap command line) |
| The dashboard (`vajra ui`, the only web page), each session's private control socket behind it (rights per path, saved to `.vajra.json`), and the restart that applies them | `packages/vajra/src/ui/` (the dashboard page and its loopback server, forwarding only known fields) and `packages/vajra/src/panel/` (`rights.ts`: the edits; `control-server.ts`: the session's Unix-socket server, no TCP listener; `control-render.ts`: the shared rendering) and `packages/vajra/src/session/resume.ts` (finding the running agent, its resume option) |
| The notice to the agent inside the shell, and the launchers that deliver it | `packages/vajra/src/session/notice.ts` (add an agent's launcher only after checking, with the agent itself, how it takes instructions) |
| The per-project package manager cache and its environment variables | `packages/vajra/src/session/caches.ts` |
| OpenCode's state folder inside the shell: Vajra's persistent private copy (`<state>/opencode-state`), seeded once from the host folder (never registration, lock or handoff files, never through a link) and mounted at the state path instead of the host folder | `packages/vajra/src/session/opencode-state.ts`, wired in `guard/shell-policy.ts` (the redirected dirs and their Landlock grant) and `cli/session-launch.ts` (the mount); tests in `test/opencode-service.test.mjs` |
| The user-level configuration (`~/.config/vajra/config.json`: per-agent preset, network, env, grants) and its floor over a project's `.vajra.json` | `packages/vajra/src/guard/user-config.ts` and `packages/vajra/src/cli/config.ts` (`docs/user-config.md`) |
| What a project's `.vajra.json` may not loosen without the developer's consent (the floor, the consent record, `vajra trust` and the prompt) | `packages/vajra/src/guard/project-floor.ts` (what is looser, per key), `guard/project-trust.ts` (the record: SHA-256 of the file per project, in the state directory), `cli/trust.ts` and `cli/consent.ts` (the command and the prompt), applied in `loadLaunchPolicy` (`cli/session-launch.ts`); tests in `test/project-trust.test.mjs`, and harnesses that need a permissive file record consent with `test/support/trust.mjs` (`docs/user-config.md`) |
| Per-session permissions (the grants typed for one session and what it was allowed to do, kept in `vajra.db` in the state directory) and `vajra session permissions` | `packages/vajra/src/session/permissions-db.ts` (the table, append-only revisions), `session/permissions-text.ts` (the display), `cli/session-permissions.ts`; the grants are applied in `loadLaunchPolicy` (`cli/session-launch.ts`) and recorded in `startSession` (`cli/shell.ts`), which refuses to start if it cannot record; tests in `test/session-permissions.test.mjs` (`docs/cli.md`) |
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

## Rules

- The guard denies by default: a new grant needs a reason, and nothing under the home directory is granted without being named. A test in `packages/vajra/test/guard.test.mjs` (run through `test/support/guard-cli.mjs`, since the public command has no `guard`) shows each denial against the real kernel; `guard-project-policy.test.mjs` does the same for each right in `.vajra.json`.
- Rights inside the project come only from `.vajra.json` (`guard/project-policy.ts`). A profile or `--allow-*` grant inside the project is dropped with a note, because the kernel adds rights up and would override the file. Rules the kernel cannot express exactly are refused at startup, never loosened.
- An agent profile names only that agent's own directories, never a shared parent (`~/.local`, `~/.config`, `~/.cache`). Check where a new agent keeps its state with the agent itself (for example `opencode debug paths`) or `strace`, not from memory.
- The view, Landlock and seccomp are separate layers with distinct jobs. In the shell, the view enforces `read: false` by removing those paths, and Landlock does not narrow read for them: Landlock grants add up, so narrowing read would make files created during the session unreadable. When the guard runs without the view, Landlock still narrows read. A new seccomp rule needs a test that fails without the filter (see the `seccomp:` tests in `guard.test.mjs`).
- The dashboard is the only way rules change while Vajra is running, and it must stay unreachable from the shell: loopback only, a signed login cookie plus a derived header secret on every browser API call (the bearer token only at the one login exchange and for the command line's own calls), Host and Origin checks; each session's control socket stays private (0600 in the 0700 state directory the shell cannot see, contacted only after the session's process is verified), a session opens no TCP listener for control, and file names are put on the dashboard page as text, never as HTML.
- Linux only. Confinement is the product: do not add a fallback that looks like a sandbox and is not one. The sandbox needs Landlock ABI 3 (Linux 6.2+) to enforce every right. A kernel with an older ABI is refused unless the developer sets `VAJRA_ALLOW_DEGRADED=1`, and a kernel with no Landlock is always refused (`packages/vajra/src/guard/enforcement.ts`).
- A guard that cannot be enforced must say so and refuse, never degrade silently.
- Do not claim a layer protects something unless a test or the code shows it. `docs/threat-model.md` is the list; add a row and a test when a claim changes. `node scripts/check-docs.mjs` (from `packages/vajra`; `test/docs-check.test.mjs` runs it in the suite) checks doc links, paths, flags and those rows: fix what it reports rather than deleting the claim.
- Comments explain *why*, in plain sentences. Input is validated by hand; no new dependencies without a reason.
- Never commit unless asked.
