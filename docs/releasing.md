# Releasing Vajra to npm

Nothing in this repository publishes anything. There is no release
automation, no tag, no GitHub release and no npm token anywhere in the
repo or its workflows. The packaging workflow
([`.github/workflows/package.yml`](../.github/workflows/package.yml))
only *builds and verifies* tarballs and uploads them as workflow
artifacts, and the release rehearsal workflow
([`.github/workflows/release-rehearsal.yml`](../.github/workflows/release-rehearsal.yml))
does the same by manual dispatch only, for both platforms at a named
version (see [Release rehearsal](#release-rehearsal-manual-dispatch-only)).

Cutting a release is a two-command job for a maintainer:
[`scripts/release-check.sh`](../scripts/release-check.sh) proves a
candidate version would publish cleanly (and cannot publish anything
itself), and then the maintainer publishes the verified tarballs by
hand, in order, and only then tags. Publish credentials stay on the
maintainer's machine; they are never put in this repository or its CI.
Beside the tarballs the packaging step writes `SHA256SUMS` and a
CycloneDX SBOM, so the set a maintainer verifies is the set a user can
verify after publication (see
[Checksums, SBOM and reproducibility](#checksums-sbom-and-reproducibility)).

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
platform into `dist-packages/`, writes `SHA256SUMS` and
`vajra-sbom.cyclonedx.json` beside them, and refuses to keep any
tarball — or either of those two files — that contains the build
machine's home path, user name or checkout path.
`scripts/verify-install.sh` then proves those tarballs install and run
with no cargo, rustc or pnpm on PATH (verifying `SHA256SUMS` first
when the file travelled with the tarballs).

Neither file is inside a tarball: a tarball cannot contain its own
checksum. They live beside the tarballs in `dist-packages/`, in the
packaging and rehearsal workflow artifacts, and (attached by hand at
release time, step 7 below) on the GitHub release.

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
4. **Build, checksums, SBOM and privacy.** `scripts/package.sh` runs
   (including its privacy grep for build-machine paths), the same
   grep is then repeated here over `dist-packages/*.tgz`,
   `dist-packages/SHA256SUMS` and `dist-packages/vajra-sbom.cyclonedx.json`,
   `sha256sum -c SHA256SUMS` must pass, and the SBOM must list exactly
   the five published packages at the candidate version, each with a
   license.
5. **Install proof.** `scripts/verify-install.sh` runs against the
   tarballs (checking `SHA256SUMS` first, as above).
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

## Checksums, SBOM and reproducibility

Every `scripts/package.sh` run writes two files beside the tarballs,
through `scripts/package.mjs` calling the pure-Node generator in
`scripts/supply-chain.mjs` (no new dependency, nothing to install
before it can check a release — the same reason
`scripts/check-workflows.mjs` uses plain Node):

- **`SHA256SUMS`** — one `<sha256>  <basename>` line per tarball,
  sorted by basename, in `sha256sum -c` format. Basenames only: no
  directories, so the file verifies from inside whatever folder the
  tarballs were copied to.
- **`vajra-sbom.cyclonedx.json`** — a CycloneDX 1.5 document whose
  components are exactly the five packages in the table above, each
  with its version, license (`Apache-2.0`), package URL, and — for
  each tarball present in the directory — its SHA-256 hash, plus the
  dependencies between those five packages. The scope is deliberately
  the *published* packages: external runtime dependencies (installed
  from the registry ranges in the manifests) and the Rust crate graph
  are not itemised, so treat the SBOM as the inventory of what this
  repository ships, not as a full transitive-dependency SBOM.

A per-platform run (the packaging and rehearsal workflows) lists all
five components but hashes only the four tarballs built there; the
other platform's addon component carries no hash. That is the honest
state of that artifact, not a missing entry. For the combined set a
maintainer publishes, put all five tarballs in one directory and
regenerate both files before attaching them to the release:

```bash
node scripts/supply-chain.mjs --dir <dir holding all five tarballs>
(cd <dir> && sha256sum -c SHA256SUMS)
```

The combined SBOM then hashes all five components and the combined
`SHA256SUMS` has all five lines. How a user verifies a published
release with these files is in [SECURITY.md](../SECURITY.md).

**Privacy.** Neither file has anywhere for a build-machine path to
enter: sums are basenames, the SBOM is package metadata from the
workspace manifests, and no timestamp is written unless
`SOURCE_DATE_EPOCH` is set (then it becomes the SBOM timestamp).
`scripts/package.sh` still greps both files for the home path, the
checkout path and a distinctive user name and refuses to keep them on
a match; `scripts/release-check.sh` repeats the grep independently;
and `packages/vajra/test/release-scripts.test.mjs` asserts the same
property on fixture output.

**Reproducibility — what was verified, and what was not.** Packing
the same built tree twice with `scripts/package.sh` (TypeScript
rebuilt on each run) produced byte-identical tarballs — identical
`SHA256SUMS` and SBOM — and forcing the Rust crate to recompile
(touching its source, content unchanged) still produced the identical
native addon and tarballs. That is mostly npm's packer doing the work:
`npm pack` writes a fixed entry timestamp (1985-10-26) for every file,
portable ownership, and a zero-mtime gzip header, so file mtimes and
staging order do not reach the output; the release-scripts test
asserts this directly by packing a fixture package twice with
different mtimes and creation order. Two honest qualifications:

- `SOURCE_DATE_EPOCH` does **not** change `npm pack` output (verified:
  identical tarball hashes with and without it). Nothing in this
  repository claims otherwise; the variable only dates the SBOM when
  set. Do not set it expecting it to normalise tarballs.
- A clean-room rebuild — another machine, another Rust or npm version,
  an empty cargo cache — is **not** claimed reproducible, because it
  was not verified. Lockfiles pin dependencies but not toolchains,
  and npm's fixed timestamp is its implementation detail (the
  determinism test above is the tripwire if a future npm changes it).
  The Rust path remapping in `scripts/package.sh` removes checkout
  and cargo-home paths from the binary; it does not make different
  compilers agree. Cross-check available today: the three
  platform-neutral tarballs from the x64 and arm64 bundles carry the
  same `SHA256SUMS` lines if — and only if — they really are identical.

## Release rehearsal (manual dispatch only)

[`.github/workflows/release-rehearsal.yml`](../.github/workflows/release-rehearsal.yml)
rehearses a release on GitHub without publishing anything:

- It triggers on `workflow_dispatch` only — never on push, a tag or a
  pull request — and takes one required input, `version`, which must
  already be named in `CHANGELOG.md` (the check underneath refuses
  otherwise). The input reaches the shell through the environment,
  not interpolated into the script text.
- Its only permission is `contents: read`. There is no `id-token:
  write`: provenance attestations are minted only by a real publish
  from a trusted-publishing workflow (below), so a dry-run rehearsal
  needs no OIDC identity and must not gain one by habit. It
  references no secrets.
- Matrix jobs build on `ubuntu-22.04` (the publishable linux-x64
  glibc, as in the packaging workflow) and `ubuntu-24.04-arm`
  (linux-arm64), install bubblewrap, and run
  `scripts/release-check.sh <version>` — which builds, packs, writes
  the sums and SBOM, proves the install without a Rust toolchain and
  dry-runs every publish.
- Each job uploads its tarballs with `SHA256SUMS` and the SBOM as
  artifacts (`vajra-release-rehearsal-<platform>`). Nothing is tagged,
  released or published.

`scripts/check-workflows.mjs` enforces the shape of this file and of
every other workflow: no workflow other than the rehearsal may run
`npm publish` at all (and there only with `--dry-run`), no
`pull_request_target`, no secrets in the rehearsal. Run it with
`node scripts/check-workflows.mjs`. The other workflows pin actions
by major-version tag (`actions/checkout@v5` and so on), not by commit
SHA; the rehearsal follows that existing convention rather than
introducing a second, unverified pinning style in one file. Pinning
every workflow by full SHA, together, is a reasonable maintainer
follow-up — it is not done here.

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
3. **Provenance and trusted publishing (not set up yet).** npm
   provenance attestations need trusted publishing from GitHub Actions
   with an OIDC identity. That setup — configuring a trusted
   publisher for each package on npm, and adding the dedicated publish
   workflow it trusts — has **not** been done, and nothing in this
   change performs it. It is a follow-up once publishing is routine,
   not a prerequisite for a first manual release; until then releases
   are tarballs published by a named maintainer from a verified local
   build, with no provenance attestation. The exact future steps, and
   the local alternative that works today, are in
   [Publishing with provenance](#publishing-with-provenance-maintainer-action-not-done).
   The rehearsal workflow above deliberately cannot mint provenance:
   it never publishes, so it holds no `id-token` permission.

## Publishing with provenance (maintainer action, NOT done)

> **Status: not set up, not performed, not verified against a live
> registry.** No trusted publisher has been configured for any of the
> five packages, no publish workflow exists, and no package has been
> published with provenance. Everything below is the maintainer's
> future setup, recorded so it is done deliberately rather than
> improvised during a release. Until it is done, use the local
> alternative in step 5 of [Cutting a release](#cutting-a-release-manual).

npm provenance is an attestation, generated at publish time from the
OIDC identity of the publishing job, that a package was built by a
specific workflow in a specific repository. It therefore only exists
when the publish itself runs in GitHub Actions under trusted
publishing — a `--provenance` flag on a laptop, or on the rehearsal
workflow's dry runs, mints nothing.

A maintainer setting this up would, in order:

1. **Confirm the scope and the account** (items 1–2 above): the
   `@codekalakaars` scope is owned by the publishing account, and that
   account has two-factor authentication enabled.
2. **Configure a trusted publisher for each of the five packages** on
   npmjs.com, in each package's Trusted Publisher settings: provider
   GitHub Actions; organisation/user `codekalakaars`; repository
   `vajra`; workflow filename exactly the name of the dedicated
   publish workflow from step 3 (including `.yml`); environment left
   unset unless that workflow declares one (then the values must
   match). If npm requires a package to exist before its settings can
   be saved, publish that name's first version by the local
   alternative, configure trusted publishing immediately after, and
   let provenance start with the next version — a version published
   locally cannot be republished to acquire provenance afterwards.
3. **Add the dedicated publish workflow in a separate, reviewed
   change.** It does not exist today, and it must not be the rehearsal
   workflow (which is registered nowhere and must stay unable to
   publish). The trusted workflow would check out the exact verified
   commit, download or rebuild the tarballs, run `sha256sum -c
   SHA256SUMS` and the release check, and only then — in dependency
   order, platform addons first — run for each tarball:

   ```bash
   npm publish --provenance --access public <tarball>
   ```

   with `id-token: write` granted to that job alone, Node set up with
   the npm registry URL trusted publishing requires, and **no**
   `NPM_TOKEN`/`NODE_AUTH_TOKEN` in the environment (token auth and
   trusted publishing are alternatives; a token present would defeat
   the point). The workflow filename registered in step 2 must be
   this file's name, byte for byte.
4. **Verify the attestation after publishing.** The npm package page
   shows the provenance/build attestation for a package published that
   way, naming the source repository, workflow and commit; record the
   workflow run alongside the `SHA256SUMS` and SBOM on the GitHub
   release. There is no attestation to check for a locally published
   version, and its absence is visible on the package page — that is
   the honest difference between the two paths, not a defect in the
   tarball.

## Cutting a release (manual)

Replace `X.Y.Z` with the version being cut, e.g. `0.1.0`.

1. **Prepare the tree.** In `CHANGELOG.md`, rename the `Unreleased`
   heading to `[X.Y.Z] - <date>` and leave a fresh `Unreleased`
   section above it. For the first release, also update the README's
   install section that currently says the packages are not published
   yet. Work from a clean tree. Before that, the tree must be
   release-clean: `node packages/vajra/scripts/check-docs.mjs` reports
   no findings, `node scripts/check-workflows.mjs` reports no
   findings, regenerating the man page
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
   show `SHA256SUMS` verifying and the SBOM clean, and leave the five
   version bumps plus `Cargo.toml`/`Cargo.lock` in the
   working tree, with the tarballs, `SHA256SUMS` and
   `vajra-sbom.cyclonedx.json` in `dist-packages/`.
3. **Get the arm64 platform tarball** the same way on an arm64 Linux
   machine (or take the packaging workflow's artifacts, preferring the
   `ubuntu-22.04` build for linux-x64): `bash scripts/release-check.sh X.Y.Z`
   there, and keep only
   `dist-packages/codekalakaars-vajra-native-linux-arm64-gnu-X.Y.Z.tgz`
   from that run. Then assemble all five tarballs in one directory,
   regenerate the combined `SHA256SUMS` and SBOM for that set
   (`node scripts/supply-chain.mjs --dir <dir>`, see
   [Checksums, SBOM and reproducibility](#checksums-sbom-and-reproducibility)),
   and verify them there before publishing anything.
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

   These are the local alternative: a named maintainer publishing
   interactively (2FA prompt at each step), which produces **no**
   npm provenance attestation. The provenance path —
   `npm publish --provenance --access public <tarball>` in the same
   order, from a GitHub Actions trusted-publishing workflow — is
   documented in
   [Publishing with provenance](#publishing-with-provenance-maintainer-action-not-done)
   and is **not set up yet**; do not add the flag to these local
   commands expecting an attestation.
6. **Smoke-test from a clean machine or container with only Node:**
   `npm install -g @codekalakaars/vajra`, `vajra doctor`, and one
   confined run. Record the result in [support.md](support.md)'s
   tested table.
7. **Only after all five packages are live:** tag the release commit
   (`vX.Y.Z`) and write the GitHub release notes by hand, linking the
   published versions and attaching the combined `SHA256SUMS` and
   `vajra-sbom.cyclonedx.json` from step 3, so users can verify the
   tarballs they download from npm (see [SECURITY.md](../SECURITY.md)).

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
