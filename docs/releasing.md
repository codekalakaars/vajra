# Releasing Vajra to npm

Nothing in this repository publishes anything. There is no release
automation, no tag, no GitHub release and no npm token anywhere in the
repo or its workflows. This page is the manual procedure a maintainer
follows when cutting a release; the packaging workflow
([`.github/workflows/package.yml`](../.github/workflows/package.yml))
only *builds and verifies* tarballs and uploads them as workflow
artifacts.

## What ships

Five packages, all at the version in their `package.json` (keep them in
step; currently `0.0.1`):

| Package | Contents |
|---------|----------|
| `@codekalakaars/vajra` | The CLI: compiled `dist/`, the `vajra` bin, README, LICENSE. Depends on the sandbox library; lists both platform addons as `optionalDependencies`. |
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

## Before the first release (one-time, not done yet)

These are account and rights questions, deliberately not automated:

1. **npm scope ownership.** The packages live under `@codekalakaars`.
   A maintainer account must own (or be able to create packages under)
   that scope on the npm registry, and the first publish of each name
   claims it. Confirm the scope exists and who administers it before
   announcing any install command.
2. **2FA and credentials.** Use an npm account with two-factor
   authentication and publish interactively (or with a short-lived
   automation token kept only on the maintainer's machine, never in
   this repository or its CI configuration). Do not paste a token into
   a workflow file to "fix" a red run.
3. **Provenance (later).** npm provenance attestations need trusted
   publishing from CI with an OIDC identity; that is a deliberate
   follow-up once publishing is routine, not a prerequisite for a
   first manual release. Until then, releases are tarballs published
   by a named maintainer from a verified local build.

## Cutting a release (manual)

1. Bump the version in all five `package.json` files (and
   `packages/native/Cargo.toml` to match) in one commit; run
   `pnpm install` so the lockfile follows. Do not tag or release from
   automation.
2. On an x86-64 Linux machine (or the `ubuntu-24.04` runner via the
   packaging workflow): `bash scripts/package.sh`, then
   `bash scripts/verify-install.sh`. Keep the four x86-64 tarballs.
3. On an arm64 Linux machine (or `ubuntu-24.04-arm`): the same two
   commands. Keep the four arm64 tarballs; the three platform-neutral
   ones should be identical in content to the x86-64 run's (compare
   listings and hashes when in doubt — timestamps in tarballs may
   differ).
4. In the packaging workflow's artifacts, or from the two local
   `dist-packages/` directories, publish with
   `npm publish --access public <tarball>` in dependency order:
   platform addons first, then `@codekalakaars/vajra-native`, then
   `@codekalakaars/vajra-sandbox`, then `@codekalakaars/vajra`.
   Order matters only so that no published package ever depends on a
   version that is not yet on the registry.
5. Smoke-test from a clean machine or container with only Node:
   `npm install -g @codekalakaars/vajra`, `vajra doctor`, and one
   confined run. Record the result in [support.md](support.md)'s
   tested table.
6. Only after the packages are live: tag the release commit and write
   the GitHub release notes by hand, linking the published versions.

If a published version is bad, `npm deprecate` it with the reason and
publish a fixed patch version; never reuse a version number.
