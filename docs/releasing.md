# Releasing Vajra to npm

**Nothing in this repository publishes anything.** A maintainer publishes by
hand. Workflows only build and check.

**On this page:** [Cutting a release](#cutting-a-release-manual) ·
[If it half-fails](#if-a-publish-half-fails) ·
[What ships](#what-ships) · [The release check](#what-scriptsrelease-checksh-xyz-does) ·
[Checksums](#checksums-sbom-and-reproducibility) ·
[Rehearsal](#release-rehearsal-manual-dispatch-only) ·
[One-time setup](#one-time-setup) ·
[Provenance](#publishing-with-provenance-maintainer-action-not-done)

## Cutting a release (manual)

Replace `X.Y.Z` with the version, for example `0.0.2`.

**1. Prepare the tree** (clean):

- In `CHANGELOG.md`, rename `Unreleased` to `[X.Y.Z] - <date>` and add a new
  `Unreleased`.
- Name the new version in `README.md`, `docs/support.md`, and the website:
  `site/src/config/site-config.mjs`, `site/src/data/pages.mjs`,
  `site/src/pages/download.astro` and `site/src/components/Hero.astro`. Update
  any page that describes what changed, and add the release to the changelog
  page, `site/src/pages/changelog.astro` (the site check fails without it).
- These must pass:

  ```bash
  node packages/vajra/scripts/check-docs.mjs
  node scripts/check-workflows.mjs
  node packages/vajra/scripts/generate-manpage.mjs   # in packages/vajra; after a bump and build, only the version changes
  npm --prefix site run build && npm --prefix site run check
  packages/vajra/scripts/run-suite.sh                # never a bare full node --test
  ```

**2. Check the candidate:**

```bash
unset NPM_TOKEN NODE_AUTH_TOKEN
bash scripts/release-check.sh X.Y.Z
```

It must end `release-check: PASS for X.Y.Z — nothing was published`.

**3. Get the arm64 tarball** by running the same check on arm64 (or from the
packaging workflow). Keep only
`codekalakaars-vajra-native-linux-arm64-gnu-X.Y.Z.tgz`, put all five tarballs in
one folder, and regenerate and verify the sums:

```bash
node scripts/supply-chain.mjs --dir <dir>
(cd <dir> && sha256sum -c SHA256SUMS)
```

Prefer the `ubuntu-22.04` builds for both architectures (older glibc).

**4. Commit** the version bumps, changelog, README and website. Do not tag yet.
The website deploys when this reaches `main`, and its links to the release notes,
checksums and SBOM work only after step 7, so finish the steps below soon after
the merge.

**5. Publish, in this order**, answering the 2FA prompt each time:

```bash
npm publish --access public ./dist-packages/codekalakaars-vajra-native-linux-x64-gnu-X.Y.Z.tgz
npm publish --access public ./dist-packages/codekalakaars-vajra-native-linux-arm64-gnu-X.Y.Z.tgz
npm publish --access public ./dist-packages/codekalakaars-vajra-native-X.Y.Z.tgz
npm publish --access public ./dist-packages/codekalakaars-vajra-sandbox-X.Y.Z.tgz
npm publish --access public ./dist-packages/codekalakaars-vajra-X.Y.Z.tgz
```

The order means nothing depends on an unpublished version. These have **no
provenance**; do not add `--provenance` locally.

**6. Smoke test** on a clean machine with only Node:
`npm install -g @codekalakaars/vajra`, `vajra doctor`, one confined run. Record it
in [support.md](support.md).

**7. Only when all five are live**, tag `vX.Y.Z`, write the release notes, and
attach `SHA256SUMS` and the SBOM.

Only wanted the check? Discard the bumps with `git checkout --` on the five
`package.json` files, `packages/native/Cargo.toml`, `Cargo.lock` and
`pnpm-lock.yaml`.

## If a publish half-fails

**Stop. Do not tag or re-run blindly.** See what landed:

```bash
npm view @codekalakaars/vajra-native-linux-x64-gnu@X.Y.Z version
npm view @codekalakaars/vajra-native-linux-arm64-gnu@X.Y.Z version
npm view @codekalakaars/vajra-native@X.Y.Z version
npm view @codekalakaars/vajra-sandbox@X.Y.Z version
npm view @codekalakaars/vajra@X.Y.Z version
```

| Case | Do |
|------|----|
| Nothing wrong was published (login, 2FA, network) | Publish the rest, in order. "Cannot publish over existing version" means skip it |
| Something wrong was published | Do not reuse or unpublish. `npm deprecate` each package at that version, fix, and release the next patch |

## What ships

Five packages at one version (currently `0.0.2` in the tree):

| Package | Contents |
|---------|----------|
| `@codekalakaars/vajra` | CLI, man page, README, LICENSE |
| `@codekalakaars/vajra-sandbox` | Policy library |
| `@codekalakaars/vajra-native` | Native loader |
| `@codekalakaars/vajra-native-linux-x64-gnu` | x64 binary |
| `@codekalakaars/vajra-native-linux-arm64-gnu` | arm64 binary |

`scripts/package.sh` packs this machine's four into `dist-packages/` with
`SHA256SUMS` and an SBOM, and **rejects any file containing your home path, user
name or checkout path**. `scripts/verify-install.sh` checks they install and run
without Rust or pnpm.

## What `scripts/release-check.sh X.Y.Z` does

It cannot publish: it refuses if `NPM_TOKEN` or `NODE_AUTH_TOKEN` is set, and every
publish line in it is `--dry-run`.

1. `CHANGELOG.md` must name `X.Y.Z`.
2. Bumps versions in your working tree only (commits nothing).
3. Builds, checks privacy, verifies sums and the SBOM.
4. Proves the install.
5. Dry-runs each publish in order and shows what would go up.

Run it once per architecture. The three platform-neutral tarballs should match
apart from timestamps.

## Checksums, SBOM and reproducibility

| File | What |
|------|------|
| `SHA256SUMS` | One line per tarball, checkable with `sha256sum -c` |
| `vajra-sbom.cyclonedx.json` | CycloneDX 1.5: the five published packages, versions, licences and hashes. **Not** a full dependency list |

They sit beside the tarballs, not inside. A single-platform run hashes only four;
regenerate for the combined set. Users verify with
[SECURITY.md](../SECURITY.md). No timestamp is written unless
`SOURCE_DATE_EPOCH` is set.

**Reproducible:** packing the same built tree twice gave identical tarballs,
including after forcing a Rust rebuild (tested). **Not claimed:** identical output
on another machine or toolchain. `SOURCE_DATE_EPOCH` does not change
`npm pack` output.

## Release rehearsal (manual dispatch only)

[`release-rehearsal.yml`](../.github/workflows/release-rehearsal.yml) runs the
check on both architectures and uploads the results. It triggers only by hand
with a `version`, has `contents: read` only, no secrets and no `id-token`.

`node scripts/check-workflows.mjs` enforces that no other workflow can run
`npm publish`, and that every action is pinned by commit SHA. To update one:
`gh api repos/<owner>/<action>/commits/<tag> --jq .sha`.

## One-time setup

1. **The `@codekalakaars` npm scope** is claimed: 0.0.1 was published under it.
2. **Use 2FA** and `npm login`. Keep tokens off the repository and workflows.
3. **Provenance** is not set up (below). Releases until then have none.

## Publishing with provenance (maintainer action, NOT done)

> **Not set up, performed or verified.** No trusted publisher or publish workflow
> exists.

Provenance records that a package was built by a given workflow, so it only exists
when GitHub Actions publishes. To set it up:

1. Confirm the scope and 2FA.
2. On npmjs.com, add a Trusted Publisher to each package: GitHub Actions,
   `codekalakaars/vajra`, the exact workflow filename. A package may need a first
   local publish; it cannot gain provenance afterwards.
3. Add a **separate** publish workflow in a reviewed change (never the rehearsal).
   It checks out the verified commit, verifies the sums, and publishes in order:

   ```bash
   npm publish --provenance --access public <tarball>
   ```

   with `id-token: write` on that job only and **no** npm token.
4. Check the attestation on the npm page and record the run with the release.
