# Vajra CLI: to do

State at 2026-12-12: `main` at `dcd0073` (PR #30 merged: Linux only, CLI only, faster suite, comments stripped). PR #31 (actions pinned by SHA) is open. Full suite 1860 tests, 0 failed, 31 skipped (about 160 s on a 12-core machine); CI green.

Scope: the Linux CLI only. macOS, the T3 Code integration and any desktop or other app are removed (history keeps them); do not re-add agy/Antigravity.

The marketing and docs site lives in `../vajra-website` (outside this repo, not under git yet).

## Next: ship 0.1.0 as a public preview (needs you)

- [ ] **npm**: become owner of the `@codekalakaars` scope and turn on 2FA. Packages are unpublished, versions are `0.0.1`.
- [ ] **Release rehearsal**: run `bash scripts/release-check.sh 0.1.0` on the exact commit you release from, then discard its version bumps with `git checkout -- packages/*/package.json packages/native/Cargo.* pnpm-lock.yaml`.
- [ ] **Sign-in flows**: first-time sign-in inside a restricted session for Claude Code, Codex and OpenCode (`vajra --learn-network <agent>`); add the recorded hosts to the presets and `docs/agent-hosts.md`.
- [ ] **GitHub**: turn on private vulnerability reporting (SECURITY.md points to it).
- [ ] **Code of conduct**: replace the enforcement address in `CODE_OF_CONDUCT.md` with a monitored project address.
- [ ] **Tag and notes**: rename `[Unreleased]` in `CHANGELOG.md` to 0.1.0 and tag.
- [ ] **Website**: after release fill `vajra-website/assets/site-config.js` (URLs, version, package, checksums), hand-edit the "not published yet" prose, run `node check.mjs`, and decide where the folder lives (repo, its own repo, or a static host).
- [x] Pin third-party GitHub Actions by commit SHA (PR #31, enforced by `scripts/check-workflows.mjs`).

## Decisions for you

- [ ] Policy floor: omitted `env` counts as passthrough (prompts once); `git` is floored; a project's `overload.enabled: false` is never applied; trust is per file for every agent. Confirm or change.
- [ ] Root is refused unless `VAJRA_ALLOW_ROOT=1`.
- [ ] `prototypes/network/` is kept because `docs/network-policy.md` cites its output (it shows private LAN addresses from a development machine; scrub or remove).

## Next engineering work (my recommendation, in order)

1. **Real-agent smoke test.** A scheduled job or documented manual run that starts each supported agent confined and checks its first request works, so a stale network preset is caught early.
2. **More agents and user-defined profiles.** Measured profiles for Gemini CLI, Aider, Copilot CLI, Goose; let users define an agent profile in user config without code changes. `vajra run -- <binary>` already works for unknown agents.
3. **Live changes beyond "add a host on 443"**: live removal of a host, non-443 ports.
4. **Manifest writes with one command** (`go.mod`/`go.sum` for one run).
5. **Cross-session memory and CPU totals** (disk already has an aggregate cap).
6. **Packaging**: deb/rpm, musl (Alpine), Homebrew on Linux. A weaker mode for kernels older than 6.2 is deferred: it cuts against "never degrade silently"; `VAJRA_ALLOW_DEGRADED=1` and the distro-specific `doctor` advice cover the Ubuntu 22.04 case.
7. **Quick local run mode** that skips the slowest end-to-end files (CI keeps the full suite). The suite is mostly independent sandbox-launching tests; see `docs/test-audit.md`.

## Known rough edges

- [ ] In a plain-shell restart a prompt flashes before the restart line.
- [ ] With an unwritable state dir the "activity recording is off" warning prints twice.
- [ ] A state dir path too long for a Unix socket (about 100 bytes) refuses to start; no short fallback path.
- [ ] Disk-registry accepts an empty start time (only written when the session's own `/proc` is unreadable); needs a same-user host process to abuse.
- [ ] File denials are policy evaluations, not Landlock's own verdict, and only with `--trace`.
- [ ] `man vajra` does not work after `npm i -g` (npm does not register man pages); docs say `vajra manpage | man -l -`.
- [ ] Registry presets CI job flakes on Maven and Gradle 429s (shared egress IP). Informational only.
- [ ] A `vajra-headless-*` temp dir was once left behind by a test fixture's plain `rmSync` (see `docs/test-audit.md`).
- [ ] Suite wall time is about 160 s alone and up to about 225 s when the machine is busy.

## Not verified yet

- [ ] arm64 seccomp numbers on a real arm64 machine by hand (CI arm64 is green).
- [ ] Real old Node (<22), real root and a real Ubuntu 24.04 AppArmor block were simulated, not run.
- [ ] A real-browser look at the dashboard (`vajra ui`): 360 px layout, download click, contrast.
- [ ] The `pi` agent is not measured at all.

## Done recently

- [x] Linux-only scope: macOS (Seatbelt, workflows, probe) and the T3 Code integration (`vajra wrappers`, `vajra opencode-broker`, docs, e2e) removed.
- [x] Test suite audit: 195 s to 160 s; no tests removed (none qualified); a quadratic regex in `vajra bugreport` fixed; `docs/test-audit.md`.
- [x] Code comments cut from about 6,900 to about 600 (compiled output and token streams verified identical).
- [x] Policy floor and `vajra trust`; bwrap resolved from trusted locations only; automatic cgroup v2 limits; `vajra bugreport`; dashboard search/filter/export; learn mode; file-denial trace; checksums + SBOM + manual rehearsal workflow; suite watchdog; distro-specific kernel advice; live-Allow notice refresh.
