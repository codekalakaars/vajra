#!/usr/bin/env bash
# Prove the tarballs in dist-packages/ install and run on a machine with Node but NO Rust toolchain, NO pnpm and NO source checkout.
#   scripts/verify-install.sh [tarball-dir]     # default: dist-packages/
# Isolation: a fresh temporary HOME and install prefix, with cargo/rustc/pnpm asserted absent from PATH; installed twice (local and global) because the bin shim lands in a different place each time.
set -euo pipefail

unset DISPLAY WAYLAND_DISPLAY XAUTHORITY

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tarball_dir="${1:-$root/dist-packages}"
case "$tarball_dir" in
  /*) ;;
  *) tarball_dir="$root/$tarball_dir" ;;
esac

[ "$(uname -s)" = "Linux" ] || { echo "verify-install: Linux only" >&2; exit 1; }
case "$(uname -m)" in
  x86_64) suffix="linux-x64-gnu" ;;
  aarch64|arm64) suffix="linux-arm64-gnu" ;;
  *) echo "verify-install: unsupported machine $(uname -m)" >&2; exit 1 ;;
esac

command -v node >/dev/null || { echo "verify-install: node is required" >&2; exit 1; }
command -v npm >/dev/null || { echo "verify-install: npm is required" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Build this PATH from symlinks: Node's own directory often holds pnpm/cargo next to node (an nvm install puts pnpm there) and some distributions put pnpm in /usr/bin, so neither directory can be used as-is.
node_only="$work/node-bin"
mkdir -p "$node_only"
ln -s "$(command -v node)" "$node_only/node"
ln -s "$(command -v npm)" "$node_only/npm"
sys_bin="$work/sys-bin"
mkdir -p "$sys_bin"
for dir in /usr/bin /bin; do
  for entry in "$dir"/*; do
    [ -e "$entry" ] || continue
    name="$(basename "$entry")"
    case "$name" in cargo|rustc|pnpm) continue ;; esac
    [ -e "$sys_bin/$name" ] || ln -s "$entry" "$sys_bin/$name" 2>/dev/null || true
  done
done
MINIMAL_PATH="$node_only:$sys_bin"
for tool in cargo rustc pnpm; do
  if PATH="$MINIMAL_PATH" command -v "$tool" >/dev/null 2>&1; then
    echo "verify-install: $tool is on the minimal PATH ($MINIMAL_PATH); the isolation this script proves would be void. Refusing." >&2
    exit 1
  fi
done

shopt -s nullglob
tarballs=("$tarball_dir"/*.tgz)
[ "${#tarballs[@]}" -gt 0 ] || { echo "verify-install: no tarballs in $tarball_dir; run scripts/package.sh first" >&2; exit 1; }
main_tarball=""
for tarball in "${tarballs[@]}"; do
  case "$(basename "$tarball")" in
    codekalakaars-vajra-[0-9]*.tgz) main_tarball="$tarball" ;;
  esac
done
[ -n "$main_tarball" ] || { echo "verify-install: no @codekalakaars/vajra tarball in $tarball_dir" >&2; exit 1; }
platform_tarball=""
for tarball in "${tarballs[@]}"; do
  case "$(basename "$tarball")" in
    *vajra-native-$suffix-*.tgz) platform_tarball="$tarball" ;;
  esac
done
[ -n "$platform_tarball" ] || { echo "verify-install: no native addon tarball for $suffix in $tarball_dir" >&2; exit 1; }

export HOME="$work/home"
mkdir -p "$HOME" "$work/project"
printf 'inside\n' > "$work/project/a.txt"
npm_cache="$work/npm-cache"
mkdir -p "$npm_cache"

iso() {
  env -i PATH="$MINIMAL_PATH" HOME="$HOME" npm_config_cache="$npm_cache" "$@"
}

fail() { echo "verify-install: FAIL: $1" >&2; exit 1; }

echo "verify-install: tarballs:"
for tarball in "${tarballs[@]}"; do echo "  $(basename "$tarball")"; done
echo "verify-install: isolated PATH=$MINIMAL_PATH"
echo "verify-install: tools correctly absent: cargo rustc pnpm"

if [ -f "$tarball_dir/SHA256SUMS" ]; then
  echo "verify-install: verifying SHA256SUMS in $tarball_dir ..."
  (cd "$tarball_dir" && sha256sum -c SHA256SUMS) || fail "SHA256SUMS verification failed; refusing to install tarballs that do not match their sums"
else
  echo "verify-install: no SHA256SUMS in $tarball_dir; skipping checksum verification (scripts/package.sh writes one)"
fi

prefix="$work/prefix"
echo "verify-install: npm install --prefix $prefix <tarballs>..."
iso npm install --prefix "$prefix" --no-audit --no-fund "${tarballs[@]}" \
  || fail "local npm install failed"
vajra_bin="$prefix/node_modules/.bin/vajra"
[ -x "$vajra_bin" ] || fail "local install did not create $vajra_bin"

version_out="$(env -i PATH="$MINIMAL_PATH" HOME="$HOME" "$vajra_bin" --version)" \
  || fail "vajra --version failed after local install"
echo "verify-install: vajra --version -> $version_out"

env -i PATH="$MINIMAL_PATH" HOME="$HOME" "$vajra_bin" doctor \
  || fail "vajra doctor failed after local install"

run_out="$(cd "$work/project" && env -i PATH="$MINIMAL_PATH" HOME="$HOME" \
  "$vajra_bin" run --no-browser --headless --agent none -- sh -c 'echo ok')" \
  || fail "confined vajra run failed after local install"
echo "verify-install: confined run stdout: $run_out"
[ "$run_out" = "ok" ] || fail "confined run did not print exactly 'ok'"

global_prefix="$work/global"
echo "verify-install: npm install -g --prefix $global_prefix <tarballs>..."
iso npm install -g --prefix "$global_prefix" --no-audit --no-fund "${tarballs[@]}" \
  || fail "global npm install failed"
global_bin="$global_prefix/bin/vajra"
[ -x "$global_bin" ] || fail "global install did not create $global_bin"

global_version="$(env -i PATH="$MINIMAL_PATH" HOME="$HOME" "$global_bin" --version)" \
  || fail "globally installed vajra --version failed"
echo "verify-install: global vajra --version -> $global_version"

man_page="$global_prefix/lib/node_modules/@codekalakaars/vajra/man/vajra.1"
[ -f "$man_page" ] || fail "global install did not ship the man page at $man_page"
head -1 "$man_page" | grep -q '^\.TH VAJRA 1' || fail "$man_page is not the vajra man page"
echo "verify-install: man page shipped at $man_page"

run_out="$(cd "$work/project" && env -i PATH="$MINIMAL_PATH" HOME="$HOME" \
  "$global_bin" run --no-browser --headless --agent none -- sh -c 'echo ok')" \
  || fail "confined run failed from global install"
[ "$run_out" = "ok" ] || fail "global confined run did not print exactly 'ok'"
echo "verify-install: global confined run -> ok"

echo "verify-install: PASS (local + global installs run without cargo/rustc/pnpm on PATH)"
