#!/usr/bin/env bash
# Install this checkout as the `vajra-local` command, or remove it.
#
#   scripts/install-global.sh             build, install to ~/.local/bin/vajra-local
#   scripts/install-global.sh --prefix D  install to D/vajra-local instead
#   scripts/install-global.sh --uninstall remove it (and a leftover old `vajra` launcher of this script's)
#
# The command is a small launcher that runs this checkout's build, so rebuilding
# (pnpm build:all) updates it. Nothing is copied and nothing needs root. It is
# named `vajra-local` so it can sit beside an npm-installed `vajra` (same state
# and configuration folders) instead of replacing or shadowing it.
#
# A leftover `vajra` launcher this script created in the target directory is
# removed after the build succeeds, so a failed build leaves the working
# command in place. An npm or pnpm -g copy is never removed, and a `vajra` or
# `vajra-local` this script did not create is left alone.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="${HOME}/.local/bin"
uninstall=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) dest="${2:?--prefix needs a directory}"; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

target="${dest}/vajra-local"
old_target="${dest}/vajra"
marker="# vajra-launcher"

# Only a regular file carrying this script's marker is ours to remove or
# replace. A symlink (for example the one npm -g creates) or any other file
# is left alone, even if it happens to point at a file carrying the marker.
is_own_launcher() {
  [ -f "$1" ] && [ ! -L "$1" ] && grep -q "$marker" "$1" 2>/dev/null
}

if [ "$uninstall" = 1 ]; then
  removed=0
  for candidate in "$target" "$old_target"; do
    if is_own_launcher "$candidate"; then
      rm "$candidate"; echo "removed ${candidate}"; removed=1
    elif [ -e "$candidate" ] || [ -L "$candidate" ]; then
      echo "left alone ${candidate}: not a launcher this script created" >&2
    fi
  done
  [ "$removed" = 1 ] || echo "nothing to remove: ${target} is not a Vajra launcher installed by this script" >&2
  exit 0
fi

command -v node >/dev/null || { echo "node is required (22 or newer)" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "node 22 or newer is required" >&2; exit 1; }
command -v pnpm >/dev/null || { echo "pnpm is required: https://pnpm.io/installation" >&2; exit 1; }
# rustup puts cargo in ~/.cargo/bin and only a login or interactive shell adds it to PATH, so a shell started by
# a desktop app or an IDE can have Rust installed and still not find it. Load rustup's own env file when it exists.
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
command -v cargo >/dev/null || { echo "a Rust toolchain is required to build the native addon: https://rustup.rs" >&2; exit 1; }

# Refuse to replace a file that is not ours, so a real program of the same name is never lost.
if { [ -e "$target" ] || [ -L "$target" ]; } && ! is_own_launcher "$target"; then
  echo "${target} exists and is not a Vajra launcher this script created; not replacing it" >&2
  exit 1
fi

cd "$root"
pnpm install --frozen-lockfile
pnpm build:all

# Remove a leftover `vajra` launcher of this script's from the target
# directory, now that the new one is built: left there it would shadow an
# npm-installed `vajra`. Nothing else is removed: an npm or pnpm -g copy, and
# any `vajra` or `vajra-local` this script did not create, are left alone.
echo "checking for an old version..."
if is_own_launcher "$old_target"; then
  where="$(sed -n 's/^exec node "\(.*\)\/packages\/vajra\/dist\/cli\/index.js".*/\1/p' "$old_target")"
  if rm -f "$old_target"; then
    echo "  removed old launcher ${old_target}${where:+ (ran ${where})}"
  else
    echo "  could not remove the old launcher ${old_target}; remove it yourself: rm ${old_target}" >&2
  fi
elif [ -e "$old_target" ] || [ -L "$old_target" ]; then
  echo "  left ${old_target} alone: not a launcher this script created" >&2
else
  echo "  none found"
fi

mkdir -p "$dest"
cat > "$target" <<LAUNCHER
#!/bin/sh
${marker}
exec node "${root}/packages/vajra/dist/cli/index.js" "\$@"
LAUNCHER
chmod +x "$target"
echo "installed ${target} (runs ${root})"

case ":${PATH}:" in
  *":${dest}:"*) ;;
  *) echo "note: ${dest} is not on your PATH; add it to your shell profile" >&2 ;;
esac
found="$(command -v vajra-local || true)"
if [ -n "$found" ] && [ "$found" != "$target" ]; then
  echo "note: 'vajra-local' resolves to ${found}, not the launcher just installed. Remove it, or put ${dest} before it on PATH" >&2
fi
hash -r 2>/dev/null || true
echo "next: cd into a project and run 'vajra-local doctor', then 'vajra-local'"
