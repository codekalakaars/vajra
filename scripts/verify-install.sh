#!/usr/bin/env bash
# Prove that the tarballs in dist-packages/ (see scripts/package.sh)
# install and run on a machine with Node but NO Rust toolchain, NO pnpm
# and NO source checkout.
#
#   scripts/verify-install.sh [tarball-dir]     # default: dist-packages/
#
# Isolation: a fresh temporary HOME and install prefix, and a PATH built
# from only /usr/bin:/bin plus Node's own directory — cargo, rustc and
# pnpm are asserted absent from it before anything runs. The install is
# exercised twice: once as a local `npm install --prefix`, once as a
# global `npm install -g --prefix`, because the bin shim lands in a
# different place each time and the wrapper launcher resolution depends
# on it. Any failing step exits non-zero.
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

# The whole point of the exercise: this PATH must not offer a Rust
# toolchain or pnpm. Node's own directory often holds them next to node
# (an nvm install puts pnpm there) and some distributions put pnpm in
# /usr/bin, so neither directory can be used as-is: this PATH is built
# from symlinks to the node and npm binaries plus symlinks to every
# /usr/bin and /bin entry except cargo, rustc and pnpm. That keeps the
# system tools the install and the sandbox need (sh, bubblewrap,
# coreutils) while making the forbidden tools genuinely unfindable.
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
mkdir -p "$HOME" "$work/project" "$work/fake-bin"
printf 'inside\n' > "$work/project/a.txt"
npm_cache="$work/npm-cache"
mkdir -p "$npm_cache"

# Run one command in the isolated environment: fresh HOME, minimal PATH,
# no display variables (already unset above).
iso() {
  env -i PATH="$MINIMAL_PATH" HOME="$HOME" npm_config_cache="$npm_cache" "$@"
}
# npm itself runs under the outer PATH to install; what matters is that
# nothing the install or the installed vajra runs can find cargo/pnpm.
# (npm needs no rustc by construction — the assertion above covers the
# PATH the installed command will see.)

fail() { echo "verify-install: FAIL: $1" >&2; exit 1; }

echo "verify-install: tarballs:"
for tarball in "${tarballs[@]}"; do echo "  $(basename "$tarball")"; done
echo "verify-install: isolated PATH=$MINIMAL_PATH"
echo "verify-install: tools correctly absent: cargo rustc pnpm"

# When the packaging step's SHA256SUMS travelled with the tarballs
# (scripts/package.sh writes it; the package workflow uploads it),
# verify it before installing anything. A tarball directory built by
# hand without one is still installable, but that absence is said
# out loud rather than passed over.
if [ -f "$tarball_dir/SHA256SUMS" ]; then
  echo "verify-install: verifying SHA256SUMS in $tarball_dir ..."
  (cd "$tarball_dir" && sha256sum -c SHA256SUMS) || fail "SHA256SUMS verification failed; refusing to install tarballs that do not match their sums"
else
  echo "verify-install: no SHA256SUMS in $tarball_dir; skipping checksum verification (scripts/package.sh writes one)"
fi

# --- Local install -------------------------------------------------------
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

# --- Wrappers from the installed vajra -----------------------------------
# A fake `claude` proves the generated T3 wrapper embeds a launcher that
# works for an npm-installed vajra (here: the .bin symlink), and that the
# wrapper still runs confined and passes its stdout through unchanged.
cat > "$work/fake-bin/claude" <<'FAKE'
#!/bin/sh
if [ "$1" = "--version" ] && [ "$#" -eq 1 ]; then printf 'fake-claude 9.9.9\n'; exit 0; fi
echo "fake-claude ran confined"
FAKE
chmod +x "$work/fake-bin/claude"

wrapper_path="$prefix/node_modules/.bin:$node_only:/usr/bin:/bin"
fake_path="$work/fake-bin:$wrapper_path"
echo "verify-install: vajra wrappers install (from local install)..."
env -i PATH="$fake_path" HOME="$HOME" npm_config_cache="$npm_cache" \
  "$vajra_bin" wrappers install --dir "$work/wrappers" --agent claude \
  || fail "vajra wrappers install failed from local install"
wrapper="$work/wrappers/claude/claude"
[ -x "$wrapper" ] || fail "wrapper was not written to $wrapper"
echo "verify-install: generated wrapper:"
cat "$wrapper"
grep -F "exec \"$prefix/node_modules/.bin/vajra\" run --headless" "$wrapper" >/dev/null \
  || fail "wrapper does not embed the installed vajra launcher ($prefix/node_modules/.bin/vajra)"
wrapper_version="$(cd "$work/project" && env -i PATH="$fake_path" HOME="$HOME" "$wrapper" --version)" \
  || fail "generated wrapper --version failed"
[ "$wrapper_version" = "fake-claude 9.9.9" ] \
  || fail "wrapper --version stdout is '$wrapper_version', expected the real claude output exactly"
echo "verify-install: wrapper --version -> $wrapper_version"

# --- Global install --------------------------------------------------------
global_prefix="$work/global"
echo "verify-install: npm install -g --prefix $global_prefix <tarballs>..."
iso npm install -g --prefix "$global_prefix" --no-audit --no-fund "${tarballs[@]}" \
  || fail "global npm install failed"
global_bin="$global_prefix/bin/vajra"
[ -x "$global_bin" ] || fail "global install did not create $global_bin"

global_version="$(env -i PATH="$MINIMAL_PATH" HOME="$HOME" "$global_bin" --version)" \
  || fail "globally installed vajra --version failed"
echo "verify-install: global vajra --version -> $global_version"

# The package's `man` field ships man/vajra.1 in the tarball. Older npm
# also copies it into share/man/man1 on a global install; npm v12 keeps the
# field for compatibility but no longer registers man pages with the system
# man program, so the checkable invariant is the shipped page itself.
man_page="$global_prefix/lib/node_modules/@codekalakaars/vajra/man/vajra.1"
[ -f "$man_page" ] || fail "global install did not ship the man page at $man_page"
head -1 "$man_page" | grep -q '^\.TH VAJRA 1' || fail "$man_page is not the vajra man page"
echo "verify-install: man page shipped at $man_page"

env -i PATH="$work/fake-bin:$global_prefix/bin:$MINIMAL_PATH" HOME="$HOME" \
  "$global_bin" wrappers install --dir "$work/wrappers-global" --agent claude \
  || fail "vajra wrappers install failed from global install"
global_wrapper="$work/wrappers-global/claude/claude"
[ -x "$global_wrapper" ] || fail "global wrapper was not written"
echo "verify-install: global generated wrapper:"
cat "$global_wrapper"
grep -F "exec \"$global_prefix/bin/vajra\" run --headless" "$global_wrapper" >/dev/null \
  || fail "global wrapper does not embed the global vajra launcher ($global_prefix/bin/vajra)"

run_out="$(cd "$work/project" && env -i PATH="$MINIMAL_PATH" HOME="$HOME" \
  "$global_bin" run --no-browser --headless --agent none -- sh -c 'echo ok')" \
  || fail "confined run failed from global install"
[ "$run_out" = "ok" ] || fail "global confined run did not print exactly 'ok'"
echo "verify-install: global confined run -> ok"

echo "verify-install: PASS (local + global installs run without cargo/rustc/pnpm on PATH)"
