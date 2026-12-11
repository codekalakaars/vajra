#!/usr/bin/env bash
# Prove a release candidate is publishable WITHOUT publishing anything.
#
#   scripts/release-check.sh <version>        # e.g. 0.1.0
#
# What it does, in order:
#   1. Refuses to run if NPM_TOKEN or NODE_AUTH_TOKEN is set, and asserts
#      that every publish invocation in this file carries the dry-run
#      flag (see the self-check below) — so this script cannot publish
#      by accident, whatever token a maintainer's shell happens to hold.
#   2. Checks that CHANGELOG.md (and README.md, reported either way)
#      mention <version>.
#   3. Bumps the five npm package versions and packages/native/Cargo.toml
#      to <version> in the WORKING TREE ONLY. Nothing is committed and
#      nothing is restored for you: committing those bumps is the
#      maintainer's release commit (see docs/releasing.md), and discarding
#      them is a plain `git checkout -- <files>` (listed in the summary).
#   4. Runs scripts/package.sh (which builds, packs, writes
#      SHA256SUMS and a CycloneDX SBOM, and runs its own privacy
#      grep) and then repeats that privacy grep here over the
#      tarballs, SHA256SUMS and the SBOM, verifies the sums with
#      `sha256sum -c`, and checks the SBOM names the five published
#      packages — so the check does not depend on trusting the
#      earlier step.
#   5. Runs scripts/verify-install.sh (tarballs install and run with no
#      cargo, rustc or pnpm on PATH).
#   6. Dry-runs a publish for each tarball in dependency order (platform
#      addon, loader, sandbox library, CLI) and prints what WOULD be
#      published: name, version, file list and size.
#
# It exits non-zero on the first problem it finds. It never creates a
# tag or a release and never reads any credential file.
set -euo pipefail

unset DISPLAY WAYLAND_DISPLAY XAUTHORITY

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
self="$root/scripts/release-check.sh"

fail() { echo "release-check: FAIL: $1" >&2; exit 1; }

usage() {
  echo "usage: bash scripts/release-check.sh <version>   # e.g. 0.1.0" >&2
  exit 2
}
[ "$#" -eq 1 ] || usage
VERSION="$1"
case "$VERSION" in
  -h|--help) usage ;;
esac
# Plain numeric version with optional prerelease/build suffix. A looser
# string would end up verbatim in package.json files, tarball names and
# grep patterns below, so refuse anything else up front.
if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  echo "release-check: '$VERSION' is not a version like 0.1.0" >&2
  usage
fi

# --- 1. This script must be incapable of publishing ---------------------
# Refuse outright when a publish token is in the environment: a dry-run
# needs no credential, and a token present in the shell is exactly the
# accident this guard exists to prevent.
if [ -n "${NPM_TOKEN:-}" ] || [ -n "${NODE_AUTH_TOKEN:-}" ]; then
  fail "NPM_TOKEN or NODE_AUTH_TOKEN is set in the environment; unset it and re-run (this check needs no credential and must never publish)"
fi
# Assert the dry-run flag on every publish line in this file. The grep
# below matches its own line too, so that line carries the flag name in
# its trailing comment and is filtered out of the offenders list.
bad_lines="$(grep -E 'npm publish' "$self" | grep -vF -- '--dry-run' || true)" # every publish line must carry --dry-run
if [ -n "$bad_lines" ]; then
  echo "release-check: refusing to run: a publish line without --dry-run was found in $self:" >&2
  printf '%s\n' "$bad_lines" >&2
  exit 1
fi
echo "release-check: no publish tokens in environment; every publish line carries --dry-run"

command -v node >/dev/null || fail "node is required"
command -v npm >/dev/null || fail "npm is required"
# package.sh needs a Rust toolchain; pick it up from the usual place when
# the caller's shell has not sourced it, rather than failing mysterious.
if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi
command -v cargo >/dev/null || fail "a Rust toolchain is required to build the native addon: https://rustup.rs"

# --- 2. README / CHANGELOG must mention this version --------------------
# CHANGELOG.md is the gate: rename its Unreleased heading to this version
# (keeping a fresh Unreleased above it) before running, as
# docs/releasing.md describes. README.md is checked and reported the same
# way; the first release also updates its install wording by hand.
[ -f CHANGELOG.md ] || fail "CHANGELOG.md is missing at the repository root"
readme_mentions="no"
changelog_mentions="no"
if grep -Fq -- "$VERSION" README.md; then readme_mentions="yes"; fi
if grep -Fq -- "$VERSION" CHANGELOG.md; then changelog_mentions="yes"; fi
echo "release-check: README.md mentions $VERSION: $readme_mentions"
echo "release-check: CHANGELOG.md mentions $VERSION: $changelog_mentions"
[ "$changelog_mentions" = "yes" ] || fail "CHANGELOG.md does not mention $VERSION; rename the Unreleased heading to [$VERSION] - <date> first (see docs/releasing.md)"
if [ "$readme_mentions" = "no" ]; then
  echo "release-check: note: README.md does not mention $VERSION (checked; CHANGELOG.md is the gate — update README's install wording for a first release, see docs/releasing.md)"
fi

# --- 3. Bump versions in the working tree only -------------------------
echo "release-check: bumping all five npm packages and Cargo.toml to $VERSION (working tree only)"
node - "$VERSION" "$root" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [version, root] = process.argv.slice(2)
const jsonFiles = [
  'packages/vajra/package.json',
  'packages/sandbox/package.json',
  'packages/native/package.json',
  'packages/native-linux-x64-gnu/package.json',
  'packages/native-linux-arm64-gnu/package.json',
]
for (const file of jsonFiles) {
  const target = path.join(root, file)
  const source = fs.readFileSync(target, 'utf-8')
  if (!/"version"\s*:\s*"[^"]*"/.test(source)) {
    throw new Error(`release-check: no "version" field found in ${file}`)
  }
  fs.writeFileSync(target, source.replace(/"version"\s*:\s*"[^"]*"/, `"version": "${version}"`))
  console.log(`release-check: bumped ${file} -> ${version}`)
}
const cargoPath = path.join(root, 'packages/native/Cargo.toml')
const cargo = fs.readFileSync(cargoPath, 'utf-8')
if (!/^version\s*=.*$/m.test(cargo)) {
  throw new Error('release-check: no version line found in packages/native/Cargo.toml')
}
fs.writeFileSync(cargoPath, cargo.replace(/^version\s*=.*$/m, `version = "${version}"`))
console.log(`release-check: bumped packages/native/Cargo.toml -> ${version}`)
NODE

for file in \
  packages/vajra/package.json \
  packages/sandbox/package.json \
  packages/native/package.json \
  packages/native-linux-x64-gnu/package.json \
  packages/native-linux-arm64-gnu/package.json; do
  grep -Fq "\"version\": \"$VERSION\"" "$file" || fail "$file does not carry version $VERSION after the bump"
done
grep -Eq "^version = \"$VERSION\"$" packages/native/Cargo.toml || fail "packages/native/Cargo.toml does not carry version $VERSION after the bump"
echo "release-check: all five package versions and Cargo.toml now read $VERSION"

# --- 4. Build and pack, then repeat the privacy grep --------------------
echo "release-check: running scripts/package.sh ..."
bash scripts/package.sh

echo "release-check: repeating the privacy grep over dist-packages/*.tgz ..."
privacy_tmp="$(mktemp -d)"
trap 'rm -rf "$privacy_tmp"' EXIT
patterns=("$HOME/" "$root")
if [ -n "${USER:-}" ]; then
  patterns+=("/home/$USER")
  case "$USER" in
    root|runner|node|ubuntu) ;;
    *) patterns+=("$USER") ;;
  esac
fi
shopt -s nullglob
tarballs=(dist-packages/*.tgz)
[ "${#tarballs[@]}" -gt 0 ] || fail "scripts/package.sh produced no tarballs in dist-packages/"
for tarball in "${tarballs[@]}"; do
  dest="$privacy_tmp/$(basename "$tarball" .tgz)"
  mkdir -p "$dest"
  tar -xzf "$tarball" -C "$dest"
  for pattern in "${patterns[@]}"; do
    if grep -r -F -l -- "$pattern" "$dest" >/dev/null 2>&1; then
      echo "release-check: $tarball contains '$pattern'; refusing:" >&2
      grep -r -F -l -- "$pattern" "$dest" >&2 || true
      fail "privacy grep found a build-machine path in $tarball"
    fi
  done
  echo "release-check: clean: $tarball"
done

# The same grep over SHA256SUMS and the SBOM: basenames and package
# metadata only by construction (scripts/supply-chain.mjs), checked
# here anyway. Then the sums must verify, and the SBOM must list
# exactly the five published packages at the candidate version.
echo "release-check: checking SHA256SUMS and the SBOM ..."
[ -f dist-packages/SHA256SUMS ] || fail "scripts/package.sh produced no dist-packages/SHA256SUMS"
[ -f dist-packages/vajra-sbom.cyclonedx.json ] || fail "scripts/package.sh produced no dist-packages/vajra-sbom.cyclonedx.json"
for sum_file in dist-packages/SHA256SUMS dist-packages/vajra-sbom.cyclonedx.json; do
  for pattern in "${patterns[@]}"; do
    if grep -F -l -- "$pattern" "$sum_file" >/dev/null 2>&1; then
      echo "release-check: $sum_file contains '$pattern'; refusing:" >&2
      fail "privacy grep found a build-machine path in $sum_file"
    fi
  done
  echo "release-check: clean: $sum_file"
done
(cd dist-packages && sha256sum -c SHA256SUMS) || fail "SHA256SUMS does not verify against the tarballs in dist-packages/"
node - "$VERSION" "$root" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [version, root] = process.argv.slice(2)
const sbom = JSON.parse(fs.readFileSync(path.join(root, 'dist-packages/vajra-sbom.cyclonedx.json'), 'utf-8'))
if (sbom.bomFormat !== 'CycloneDX') throw new Error('release-check: SBOM is not CycloneDX')
const expected = [
  'packages/native-linux-x64-gnu/package.json',
  'packages/native-linux-arm64-gnu/package.json',
  'packages/native/package.json',
  'packages/sandbox/package.json',
  'packages/vajra/package.json',
].map(file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf-8')))
  .map(pkg => `${pkg.name}@${pkg.version}`)
  .sort()
const actual = (sbom.components ?? []).map(component => `${component.name}@${component.version}`).sort()
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  throw new Error(`release-check: SBOM components [${actual.join(', ')}] do not match the published packages [${expected.join(', ')}]`)
}
for (const component of sbom.components) {
  if (component.version !== version) throw new Error(`release-check: SBOM component ${component.name} is ${component.version}, expected ${version}`)
  if (!component.licenses?.length) throw new Error(`release-check: SBOM component ${component.name} has no license`)
}
console.log('release-check: SBOM lists the five published packages at this version, with licenses')
NODE
echo "release-check: SHA256SUMS verifies and the SBOM is clean"

# --- 5. Prove the tarballs install and run ------------------------------
echo "release-check: running scripts/verify-install.sh ..."
bash scripts/verify-install.sh

# --- 6. Dry-run every publish, in dependency order ----------------------
case "$(uname -m)" in
  x86_64) suffix="linux-x64-gnu" ;;
  aarch64|arm64) suffix="linux-arm64-gnu" ;;
  *) fail "unsupported machine $(uname -m); Vajra ships for x86_64 and aarch64 Linux only" ;;
esac

# Dependency order: the platform addon first, then the loader that
# requires it, then the sandbox library, then the CLI on top. A version
# must never be reachable on the registry before what it depends on.
ordered_tarballs=(
  "dist-packages/codekalakaars-vajra-native-$suffix-$VERSION.tgz"
  "dist-packages/codekalakaars-vajra-native-$VERSION.tgz"
  "dist-packages/codekalakaars-vajra-sandbox-$VERSION.tgz"
  "dist-packages/codekalakaars-vajra-$VERSION.tgz"
)

dry_log="$(mktemp)"
trap 'rm -rf "$privacy_tmp" "$dry_log"' EXIT
summary_lines=()
for tarball in "${ordered_tarballs[@]}"; do
  [ -f "$tarball" ] || fail "expected tarball $tarball is missing; scripts/package.sh should have built it for $suffix at $VERSION"
  meta="$(tar -xzOf "$tarball" package/package.json)"
  name="$(printf '%s' "$meta" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).name))')"
  pkg_version="$(printf '%s' "$meta" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).version))')"
  [ "$pkg_version" = "$VERSION" ] || fail "$tarball carries version $pkg_version, expected $VERSION"
  size_bytes="$(stat -c%s "$tarball")"
  size_kib="$(awk -v b="$size_bytes" 'BEGIN{printf "%.1f", b/1024}')"
  file_count="$(tar -tzf "$tarball" | wc -l | tr -d ' ')"

  echo "release-check: would publish $name@$pkg_version"
  echo "release-check:   tarball: $tarball ($size_bytes bytes, $size_kib KiB, $file_count files)"
  echo "release-check:   files:"
  tar -tzf "$tarball" | sed 's/^/release-check:     /'

  if ! npm publish --dry-run --access public "./$tarball" >"$dry_log" 2>&1; then
    echo "release-check: dry-run publish failed for $tarball:" >&2
    cat "$dry_log" >&2
    fail "npm publish --dry-run failed for $name@$pkg_version (nothing was published)"
  fi
  cat "$dry_log"
  summary_lines+=("$name@$pkg_version  $tarball  $size_bytes bytes  $file_count files")
done

echo "release-check: PASS for $VERSION — nothing was published"
echo "release-check: would publish, in order:"
for line in "${summary_lines[@]}"; do
  echo "release-check:   $line"
done
echo "release-check: versions were bumped in the working tree only. Keep them in the release commit, or discard them with:"
echo "release-check:   git checkout -- packages/vajra/package.json packages/sandbox/package.json packages/native/package.json packages/native-linux-x64-gnu/package.json packages/native-linux-arm64-gnu/package.json packages/native/Cargo.toml packages/native/Cargo.lock pnpm-lock.yaml"
echo "release-check: tarballs, SHA256SUMS and vajra-sbom.cyclonedx.json are in dist-packages/ (two platforms are needed for a full release; see docs/releasing.md)"
