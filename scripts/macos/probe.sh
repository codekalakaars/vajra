#!/bin/bash
# Probe how Seatbelt (sandbox-exec) behaves on this macOS, so Vajra's profile compiler rests on measured
# behaviour rather than memory. Prints one line per finding; never fails the job.
set -u
T=$(mktemp -d "${TMPDIR:-/tmp}/vajra-probe.XXXXXX")
P="$T/project"; H="$T/hidden"; O="$T/outside"
mkdir -p "$P/sub" "$H" "$O"
echo secret > "$H/s.txt"; echo out > "$O/o.txt"; echo in > "$P/a.txt"; echo in2 > "$P/sub/b.txt"
say() { printf '%s\n' "$*"; }
sb() { local profile=$1; shift; /usr/bin/sandbox-exec -p "$profile" "$@"; }

say "== system"
sw_vers 2>&1 | tr '\n' ' '; echo; uname -m; command -v sandbox-exec; csrutil status 2>&1 | head -1
say "TMPDIR=$TMPDIR  realpath=$(cd "$T" && pwd -P)"

say "== 1. allow default runs a program"
sb '(version 1)(allow default)' /usr/bin/true; say "rc=$?"

say "== 2. bsd.sb baseline: what does it allow? (deny default + import bsd.sb)"
BSD='(version 1)(deny default)(import "/System/Library/Sandbox/Profiles/bsd.sb")'
sb "$BSD" /usr/bin/true; say "true rc=$?"
sb "$BSD" /bin/ls "$P" 2>&1 | head -2; say "ls project rc=${PIPESTATUS[0]}"
sb "$BSD" /bin/cat "$P/a.txt" 2>&1 | head -2
sb "$BSD" /bin/sh -c 'echo hi' 2>&1 | head -2

say "== 3. minimal profile: deny default, allow exec/fork/read everything, no writes"
MIN='(version 1)(deny default)(allow process-exec)(allow process-fork)(allow file-read*)(allow sysctl-read)(allow mach-lookup)(allow signal (target self))'
sb "$MIN" /bin/sh -c "cat $P/a.txt; echo x > $P/new.txt" 2>&1 | head -3

say "== 4. write rights with allow subpath"
W="$MIN(allow file-write* (subpath \"$P\"))"
sb "$W" /bin/sh -c "echo x > $P/new.txt && echo wrote-inside; echo x > $O/new.txt || echo blocked-outside" 2>&1 | head -4

say "== 5. rule order: allow subpath then deny literal (last match wins?)"
A_THEN_D="$MIN(allow file-write* (subpath \"$P\"))(deny file-write* (literal \"$P/a.txt\"))"
sb "$A_THEN_D" /bin/sh -c "echo y >> $P/a.txt && echo allow-wins || echo deny-wins; echo y > $P/sub/b.txt && echo others-writable" 2>&1 | head -3
D_THEN_A="$MIN(deny file-write* (literal \"$P/a.txt\"))(allow file-write* (subpath \"$P\"))"
sb "$D_THEN_A" /bin/sh -c "echo y >> $P/a.txt && echo allow-wins || echo deny-wins" 2>&1 | head -2

say "== 6. hiding a directory: deny file-read* (subpath hidden) after allow file-read*"
HID="$MIN(deny file-read* (subpath \"$H\"))"
sb "$HID" /bin/sh -c "cat $H/s.txt 2>&1; ls $H 2>&1; stat $H/s.txt 2>&1 | head -1; ls $T 2>&1" | head -6
say "-- same but deny file-read-data only (names stay visible?)"
HID2="$MIN(deny file-read-data (subpath \"$H\"))"
sb "$HID2" /bin/sh -c "cat $H/s.txt 2>&1; ls $H 2>&1; stat $H/s.txt 2>&1 | head -1" | head -4

say "== 7. read allow-list instead of allow-all-read: only project + system"
RL='(version 1)(deny default)(allow process-exec)(allow process-fork)(allow sysctl-read)(allow mach-lookup)(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System") (subpath "/Library") (subpath "/private/etc") (subpath "/dev") (literal "/") (literal "/private") (literal "/var"))'"(allow file-read* (subpath \"$P\"))"
sb "$RL" /bin/sh -c "cat $P/a.txt; cat $O/o.txt 2>&1; ls /Users 2>&1 | head -1" 2>&1 | head -4

say "== 8. symlinked path spelling: /tmp vs /private/tmp"
REAL=$(cd "$P" && pwd -P)
say "project real path: $REAL (spelled $P)"
SYMP="$MIN(allow file-write* (subpath \"$P\"))"
sb "$SYMP" /bin/sh -c "cd $REAL && echo z > viaReal.txt && echo real-spelling-ok" 2>&1 | head -2
sb "$SYMP" /bin/sh -c "cd $P && echo z > viaSpelled.txt && echo spelled-ok" 2>&1 | head -2

say "== 9. network: deny all, allow one loopback port"
python3 -m http.server 38123 --bind 127.0.0.1 --directory "$O" >/dev/null 2>&1 &
SRV=$!; sleep 1
NET="$MIN(allow network-outbound (remote ip \"localhost:38123\"))"
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'loopback-allowed-port http=%{http_code}\n' http://127.0.0.1:38123/o.txt 2>&1 | head -2
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'example http=%{http_code}\n' https://example.com/ 2>&1 | head -2
sb "$MIN" /usr/bin/curl -sS -m 5 -o /dev/null -w 'no-net-rule http=%{http_code}\n' http://127.0.0.1:38123/o.txt 2>&1 | head -2
sb "$MIN(allow network-outbound)" /usr/bin/curl -sS -m 5 -o /dev/null -w 'all-net http=%{http_code}\n' http://127.0.0.1:38123/o.txt 2>&1 | head -2
kill $SRV 2>/dev/null

say "== 10. interpreters under bsd.sb + read-all + project writes"
BASE="$BSD(allow file-read*)(allow file-write* (subpath \"$P\"))"
for c in "node -e 'console.log(process.version)'" "python3 -c 'print(1)'" "git --version" "/usr/bin/git -C $P init -q && echo git-init-ok" "/usr/bin/env"; do
  say "-- $c"; sb "$BASE" /bin/sh -c "$c" 2>&1 | head -2
done
say "== 11. nested sandbox-exec inside a sandbox"
sb "$MIN" /usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>&1 | head -2; say "rc=${PIPESTATUS[0]}"
say "== 12. process visibility: can sandboxed process signal/see the parent?"
sb "$MIN" /bin/sh -c "ps -p $$ -o pid=,comm= 2>&1 | head -1; kill -0 $$ 2>&1 | head -1" 2>&1 | head -3
say "== 13. dir listing metadata: deny file-read-metadata on hidden"
HID3="$MIN(deny file-read* (subpath \"$H\"))(deny file-read-metadata (subpath \"$H\"))"
sb "$HID3" /bin/sh -c "ls -la $T 2>&1 | head -8; test -e $H/s.txt && echo exists || echo not-visible" 2>&1 | head -10
rm -rf "$T"
exit 0
