# Releasing Vajra to npm

Nothing in this repository publishes anything. There is no release
automation, no tag, no GitHub release and no npm token anywhere in the
repo or its workflows. The packaging workflow
([`.github/workflows/package.yml`](../.github/workflows/package.yml))
only *builds and verifies* tarballs and uploads them as workflow
artifacts.

Cutting a release is a two-command job for a maintainer:
[`scripts/release-check.sh`](../scripts/release-check.sh) proves a
candidate version would publish cleanly (and cannot publish anything
itself), and then the maintainer publishes the verified tarballs by
hand, in order, and only then tags. Publish credentials stay on the
maintainer's machine; they are never put in this repository or its CI.

## What ships

Five packages, all kept at one version (in the committed tree that is
currently `0.0.1`; `release-check.sh` bumps them in the working tree
only, see below):

| Package | Contents |
|---------|----------|
| `@codekalakaars/vajra` | The CLI: compiled `dist/`, the `vajra` bin, the `vajra(1)` man page, README, LICENSE. Depends on the sandbox library; lists both platform addons as `optionalDependencies`. |
| `@codekalakaars/vajra-sandbox` | The policy library's `dist/`. |
| `@codekalakaars/vajra-native` | The napi loader only (`index.js`, `index.d.ts`); lists both platform addons as `optionalDependencies`. |
| `@codekalakaars/vajra-native-linux-x64-gnu` | Only `vajra-native.linux-x64-gnu.node`, with `os`/`cpu`/`libc` fields naming its platform. |
| `@codekalakaars/vajra-native-linux-arm64-gnu` | Only `vajra-native.linux-arm64-gnu.node`, likewise. |

`scripts/package.sh` builds everything for the machine it runs on,
stages publishable manifests (real versions instead of pnpm's
`workspace:*`, no build scripts), packs the four tarballs for that
platform into `dist-packages/` and refuses to keep any tarball that
contains the build machine's home path, user name or checkout path.
`scripts/verify-install.sh` then proves those tarballs install and run
with no cargo, rustc or pnpm on PATH.

## What `scripts/release-check.sh X.Y.Z` does

Run from a clean checkout with Node 22+, pnpm and a Rust toolchain:

```bash
bash scripts/release-check.sh 0.1.0
```

It prints a `release-check: ...` line for every step and exits
non-zero on the first problem:

1. **It cannot publish.** It refuses to run while `NPM_TOKEN` or
   `NODE_AUTH_TOKEN` is set in the environment, and it asserts that
   every publish line in its own source carries `--dry-run`. There is
   no code path in it that performs a real publish.
2. **Changelog gate.** `CHANGELOG.md` must mention `X.Y.Z` (rename the
   `Unreleased` heading before running, below); `README.md` is checked
   and reported either way.
3. **Version bump (working tree only).** The five `package.json`
   versions and `packages/native/Cargo.toml` are set to `X.Y.Z`. The
   script commits nothing and restores nothing: committing those bumps
   is the release commit, and discarding them is the `git checkout`
   line printed in its summary.
4. **Build and privacy.** `scripts/package.sh` runs (including its
   privacy grep for build-machine paths), and the same grep is then
   repeated over `dist-packages/*.tgz`.
5. **Install proof.** `scripts/verify-install.sh` runs against the
   tarballs.
6. **Dry-run publishes.** Each tarball is dry-run in dependency order —
   platform addon, `@codekalakaars/vajra-native`, sandbox, CLI — and
   what would be published is printed (name, version, file list and
   size from the tarball, plus npm's own dry-run output).

A full release needs both platforms: one tarball set per arch. Run the
check once on x86-64 and once on arm64; keep the platform tarball from
each run (the other three are platform-neutral and should be identical
in content — compare listings and hashes when in doubt; timestamps in
tarballs may differ). The packaging workflow does the same builds as
artifacts, including an `ubuntu-22.04` x86-64 build whose older glibc
is the publishable linux-x64 binary, verified on `ubuntu-22.04` by the
`verify-x64-ubuntu2204` job.

## Before the first release (one-time, not done yet)

These are account and rights questions, deliberately not automated:

1. **npm scope ownership.** The packages live under `@codekalakaars`.
   Before any first publish, check that the scope exists on the npm
   registry and that the publishing account owns it or can create
   packages under it (for example `npm view @codekalakaars/vajra` and
   the account's package settings). The first publish of each name
   claims it, so confirm who administers the scope before announcing
   any install command.
2. **2FA and credentials.** Use an npm account with two-factor
   authentication enabled, sign in interactively (`npm login`), and
   answer the one-time-password prompt at publish time. Keep any
   token on the maintainer's machine only — never in this repository,
   any workflow file or a pasted log — and unset `NPM_TOKEN` /
   `NODE_AUTH_TOKEN` in the shell used for `release-check.sh` (it
   refuses to run while either is set, by design). Do not paste a
   token into a workflow file to "fix" a red run.
3. **Provenance (later).** npm provenance attestations need trusted
   publishing from CI with an OIDC identity; that is a deliberate
   follow-up once publishing is routine, not a prerequisite for a
   first manual release. Until then, releases are tarballs published
   by a named maintainer from a verified local build.

## Cutting a release (manual)

Replace `X.Y.Z` with the version being cut, e.g. `0.1.0`.

1. **Prepare the tree.** In `CHANGELOG.md`, rename the `Unreleased`
   heading to `[X.Y.Z] - <date>` and leave a fresh `Unreleased`
   section above it. For the first release, also update the README's
   install section that currently says the packages are not published
   yet. Work from a clean tree. Before that, the tree must be
   release-clean: `node packages/vajra/scripts/check-docs.mjs` reports
   no findings, regenerating the man page
   (`node packages/vajra/scripts/generate-manpage.mjs` from
   `packages/vajra`, deterministic output) leaves
   `packages/vajra/man/vajra.1` unchanged — the manpage test fails
   when it drifts — and one full test run through
   `packages/vajra/scripts/run-suite.sh` passes (never a bare full
   `node --test`; see [testing.md](testing.md)).
2. **Check the candidate (command 1).** The shell must have no publish
   token in it:

   ```bash
   unset NPM_TOKEN NODE_AUTH_TOKEN
   bash scripts/release-check.sh X.Y.Z
   ```

   Read the summary: it must end in `release-check: PASS for X.Y.Z —
   nothing was published`, list all four tarballs in dependency order,
   and leave the five version bumps plus `Cargo.toml`/`Cargo.lock` in
   the working tree.
3. **Get the arm64 platform tarball** the same way on an arm64 Linux
   machine (or take the packaging workflow's artifacts, preferring the
   `ubuntu-22.04` build for linux-x64): `bash scripts/release-check.sh X.Y.Z`
   there, and keep only
   `dist-packages/codekalakaars-vajra-native-linux-arm64-gnu-X.Y.Z.tgz`
   from that run.
4. **Commit the release.** Commit the version bumps, the `CHANGELOG.md`
   heading and any README wording from step 1 as the release commit.
   Do not tag yet.
5. **Publish (command 2), in dependency order.** From the directory
   holding the verified tarballs, with the 2FA prompt answered at each
   step — platform addons first (both arches), then the loader, then
   the sandbox library, then the CLI:

   ```bash
   npm publish --access public ./dist-packages/codekalakaars-vajra-native-linux-x64-gnu-X.Y.Z.tgz
   npm publish --access public ./dist-packages/codekalakaars-vajra-native-linux-arm64-gnu-X.Y.Z.tgz
   npm publish --access public ./dist-packages/codekalakaars-vajra-native-X.Y.Z.tgz
   npm publish --access public ./dist-packages/codekalakaars-vajra-sandbox-X.Y.Z.tgz
   npm publish --access public ./dist-packages/codekalakaars-vajra-X.Y.Z.tgz
   ```

   Order matters only so that no published package ever depends on a
   version that is not yet on the registry.
6. **Smoke-test from a clean machine or container with only Node:**
   `npm install -g @codekalakaars/vajra`, `vajra doctor`, and one
   confined run. Record the result in [support.md](support.md)'s
   tested table.
7. **Only after all five packages are live:** tag the release commit
   (`vX.Y.Z`) and write the GitHub release notes by hand, linking the
   published versions.

If you only wanted the check and not the release, discard the working
tree bumps instead of step 4 (`git checkout --` on the five
`package.json` files, `packages/native/Cargo.toml`,
`packages/native/Cargo.lock` and `pnpm-lock.yaml`, as printed in the
check's summary) — the committed tree keeps the current versions.

## If a publish half-fails

Stop at the failed step; do not re-run blindly and do not tag. Work
out what actually landed before doing anything else:

```bash
npm view @codekalakaars/vajra-native-linux-x64-gnu@X.Y.Z version
npm view @codekalakaars/vajra-native-linux-arm64-gnu@X.Y.Z version
npm view @codekalakaars/vajra-native@X.Y.Z version
npm view @codekalakaars/vajra-sandbox@X.Y.Z version
npm view @codekalakaars/vajra@X.Y.Z version
```

A missing line means that package is not on the registry yet.

- **Failure before the registry accepted anything** (expired login,
  2FA prompt missed, network drop, wrong scope): fix the cause and
  publish the remaining tarballs in the same order from step 5.
  Packages already published will refuse a second publish of the same
  version ("cannot publish over existing version") — that is expected;
  skip those and continue with the rest. The set is complete only when
  all five `npm view` lines above resolve.
- **Something wrong was published** (bad binary, wrong files, a
  build-machine path slipped through): do not try to reuse `X.Y.Z`,
  and do not unpublish to rewrite it. Deprecate every published
  package at that version with the reason, for example
  `npm deprecate @codekalakaars/vajra@X.Y.Z "reason: ...; use the next patch release"`,
  fix the cause, bump to the next patch version, rename the changelog
  heading again, re-run `scripts/release-check.sh` at the new version,
  and publish the new set in order. Never reuse a version number.
- **In every case** the git tag waits until all five packages are live
  and the smoke test passes. A tag never substitutes for a registry
  check.
