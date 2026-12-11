#!/usr/bin/env bash
# Build everything and produce publishable npm tarballs for THIS platform
# under dist-packages/ (gitignored). Nothing is published: see
# docs/releasing.md for the manual release steps that consume these.
#
# Needs what a from-source build needs (Node 22+, pnpm and a Rust
# toolchain); the tarballs it produces are what lets everyone else skip
# all three.
#
# Privacy: a Rust binary normally embeds the absolute path of every
# source file it was compiled from (panic locations) — on a developer
# machine that is their home directory and checkout path. RUSTFLAGS
# remaps those prefixes to /vajra and /cargo before compiling, and the
# grep at the end refuses to keep tarballs that still carry this
# machine's home, user name or checkout path. The TypeScript source maps
# use paths relative to each package, so they need no remapping (the
# same grep covers them).
#
# Beside the tarballs, scripts/package.mjs writes SHA256SUMS and a
# CycloneDX SBOM (scripts/supply-chain.mjs). The grep below covers
# those two files too, and SHA256SUMS is verified with `sha256sum -c`
# before anything is kept. See docs/releasing.md.
set -euo pipefail

unset DISPLAY WAYLAND_DISPLAY XAUTHORITY

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

[ "$(uname -s)" = "Linux" ] || { echo "package: Vajra packages are built on Linux only (this is $(uname -s))" >&2; exit 1; }
case "$(uname -m)" in
  x86_64) platform_suffix="linux-x64-gnu" ;;
  aarch64|arm64) platform_suffix="linux-arm64-gnu" ;;
  *) echo "package: unsupported machine $(uname -m); Vajra ships for x86_64 and aarch64 Linux only" >&2; exit 1 ;;
esac
export VAJRA_PACKAGE_PLATFORM="$platform_suffix"

command -v node >/dev/null || { echo "package: node is required (22 or newer)" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "package: node 22 or newer is required" >&2; exit 1; }
command -v pnpm >/dev/null || { echo "package: pnpm is required to build from source" >&2; exit 1; }
command -v cargo >/dev/null || { echo "package: a Rust toolchain is required to build the native addon: https://rustup.rs" >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "package: sha256sum is required to verify SHA256SUMS" >&2; exit 1; }

# Remap compile-time paths before any cargo invocation below. Longest
# prefixes first: the checkout and the cargo registry both live under
# $HOME on most machines, and the generic $HOME remap is the fallback
# for anything else (a rustup toolchain home, for instance).
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
export RUSTFLAGS="--remap-path-prefix=${root}=/vajra --remap-path-prefix=${cargo_home}=/cargo --remap-path-prefix=${HOME}=/home${RUSTFLAGS:+ $RUSTFLAGS}"
echo "package: building for $platform_suffix (RUSTFLAGS=$RUSTFLAGS)"

pnpm install --frozen-lockfile
pnpm -r build

node scripts/package.mjs

# Privacy gate: unpack every tarball and look for this machine's home
# directory, checkout path and user name — in the text files and in the
# .node binary's strings alike. The bare user name is only checked when
# it is distinctive: a generic name such as "root" or "runner" appears
# in ordinary words and would make the gate meaningless.
echo "package: checking tarballs for build-machine paths..."
check_tmp="$(mktemp -d)"
trap 'rm -rf "$check_tmp"' EXIT
patterns=("$HOME/" "$root")
case "${USER:-}" in
  "") ;;
  *) patterns+=("/home/$USER") ;;
esac
case "${USER:-}" in
  ""|root|runner|node|ubuntu) ;;
  *) patterns+=("$USER") ;;
esac
for tarball in dist-packages/*.tgz; do
  dest="$check_tmp/$(basename "$tarball" .tgz)"
  mkdir -p "$dest"
  tar -xzf "$tarball" -C "$dest"
  for pattern in "${patterns[@]}"; do
    if grep -r -F -l -- "$pattern" "$dest" >/dev/null 2>&1; then
      echo "package: $tarball contains '$pattern'; refusing to keep it. Offenders:" >&2
      grep -r -F -l -- "$pattern" "$dest" >&2 || true
      exit 1
    fi
  done
  echo "package: clean: $tarball"
done

# The same privacy grep over SHA256SUMS and the SBOM (basenames and
# package metadata only, by construction — this is the backstop), then
# prove the sums file actually describes the tarballs beside it.
echo "package: checking SHA256SUMS and the SBOM for build-machine paths..."
sum_files=(dist-packages/SHA256SUMS dist-packages/vajra-sbom.cyclonedx.json)
for sum_file in "${sum_files[@]}"; do
  [ -f "$sum_file" ] || { echo "package: $sum_file is missing; scripts/package.mjs should have written it" >&2; exit 1; }
  for pattern in "${patterns[@]}"; do
    if grep -F -l -- "$pattern" "$sum_file" >/dev/null 2>&1; then
      echo "package: $sum_file contains '$pattern'; refusing to keep it" >&2
      exit 1
    fi
  done
  echo "package: clean: $sum_file"
done
(cd dist-packages && sha256sum -c SHA256SUMS) || { echo "package: SHA256SUMS does not verify against the tarballs" >&2; exit 1; }
echo "package: SHA256SUMS verifies"

ls -lh dist-packages/*.tgz dist-packages/SHA256SUMS dist-packages/vajra-sbom.cyclonedx.json
echo "package: done. Tarballs, SHA256SUMS and the SBOM are in dist-packages/ (nothing was published)."
