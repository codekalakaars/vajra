## Description

Briefly describe the change and why.

## Related Issue

Closes #...

## Checklist

- [ ] `pnpm build:all` passes (tests import from `dist/`)
- [ ] Tests pass: targeted files while working, and the full `vajra` suite through `packages/vajra/scripts/run-suite.sh` (never a bare full `node --test`)
- [ ] `pnpm test:rust` and `cargo clippy --all-targets -- -D warnings` pass, if the native addon changed
- [ ] Regenerated `packages/native/index.js` / `index.d.ts` are committed, if bindings changed
- [ ] If the command tree changed: man page regenerated (`node scripts/generate-manpage.mjs` from `packages/vajra`) and `vajra --help` still matches `docs/cli.md`
- [ ] If docs or `--help` text changed: `node scripts/check-docs.mjs` (from `packages/vajra`) reports no findings
- [ ] If the change is user-visible: a `CHANGELOG.md` entry under `[Unreleased]`, grouped by feature
- [ ] If a security claim changed: a test that fails without it, and `docs/threat-model.md` updated if the claim belongs there
- [ ] No personal names, email addresses, home-directory paths or credentials in code, tests, docs or this PR
- [ ] Works on Linux (CI matrix is green)
- [ ] Commit messages follow Conventional Commits
