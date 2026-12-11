#!/bin/bash
# Version 4: does a later deny beat an imported baseline? And what does Apple's system.sb allow?
set -u
echo "== macOS $(sw_vers -productVersion) $(uname -m)"
say() { printf '%s\n' "$*"; }
sb() { local profile=$1; shift; /usr/bin/sandbox-exec -p "$profile" "$@"; }
BASE='(version 1)(deny default)(allow process-exec*)(allow process-fork)(allow file-read*)(allow file-write* (literal "/dev/null"))'
IMP='(import "/System/Library/Sandbox/Profiles/bsd.sb")'

mk() { # $1 = parent directory
  local d; d=$(mktemp -d "$1/vajra-p4.XXXXXX"); d=$(cd "$d" && pwd -P); mkdir -p "$d/sub"; echo old > "$d/a.txt"; echo old > "$d/sub/b.txt"; echo "$d"
}
TMPP=$(mk "${TMPDIR:-/tmp}")
HOMEP=$(mk "$HOME")
say "temp-dir project: $TMPP"; say "home project: $HOMEP"

try() { # $1 label, $2 profile prefix, $3 project
  local label=$1 pre=$2 P=$3
  local prof="$pre(allow file-write* (subpath \"$P\"))(deny file-write* (literal \"$P/a.txt\"))(deny file-write* (subpath \"$P/sub\"))"
  local out; out=$(sb "$prof" /bin/sh -c "echo y >> $P/a.txt 2>/dev/null && echo a-WRITABLE || echo a-denied; echo y >> $P/sub/b.txt 2>/dev/null && echo sub-WRITABLE || echo sub-denied; echo n > $P/new.txt 2>/dev/null && echo new-created || echo new-denied" 2>&1 | tr '\n' ' ')
  say "$label: $out"
}
say "== deny after allow, with and without the import, project under the temp dir and under home"
try "no-import   tmp " "$BASE" "$TMPP"
try "import-first tmp" "$BASE$IMP" "$TMPP"
try "import-first home" "$BASE$IMP" "$HOMEP"
say "-- import placed LAST (after the denies)"
try "import-last  tmp " "$BASE" "$TMPP"
P=$TMPP; prof="$BASE(allow file-write* (subpath \"$P\"))(deny file-write* (literal \"$P/a.txt\"))$IMP"
say "import-after-deny tmp: $(sb "$prof" /bin/sh -c "echo y >> $P/a.txt 2>/dev/null && echo a-WRITABLE || echo a-denied" 2>&1 | tr '\n' ' ')"

say "== does bsd.sb alone (no allow for the project) let us write under the temp dir?"
P=$TMPP; sb "(version 1)(deny default)(allow process-exec*)(allow process-fork)(allow file-read*)$IMP" /bin/sh -c "echo z > $P/imp.txt 2>/dev/null && echo TEMP-WRITABLE-BY-BASELINE || echo temp-denied" 2>&1
P=$HOMEP; sb "(version 1)(deny default)(allow process-exec*)(allow process-fork)(allow file-read*)$IMP" /bin/sh -c "echo z > $P/imp.txt 2>/dev/null && echo HOME-WRITABLE-BY-BASELINE || echo home-denied" 2>&1

say "== system.sb (first 140 lines of its file-write and mach rules)"
grep -n "file-write\|mach-lookup\|user-darwin\|DARWIN_USER\|/private/var\|/var/folders\|subpath" /System/Library/Sandbox/Profiles/system.sb 2>&1 | head -140
