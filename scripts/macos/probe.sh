#!/bin/bash
# Probe how Seatbelt (sandbox-exec) behaves on this macOS, so Vajra's profile compiler rests on measured
# behaviour. Version 2: every path is canonical (realpath), because Seatbelt matches resolved paths.
set -u
RAW=$(mktemp -d "${TMPDIR:-/tmp}/vajra-probe.XXXXXX")
T=$(cd "$RAW" && pwd -P)
P="$T/project"; H="$T/hidden"; O="$T/outside"
mkdir -p "$P/sub" "$H" "$O"
echo secret > "$H/s.txt"; echo out > "$O/o.txt"; echo in > "$P/a.txt"; echo in2 > "$P/sub/b.txt"
say() { printf '%s\n' "$*"; }
sb() { local profile=$1; shift; /usr/bin/sandbox-exec -p "$profile" "$@"; }
RUN='(allow process-exec*)(allow process-fork)(allow sysctl-read)(allow mach-lookup)(allow signal (target self))(allow file-write* (literal "/dev/null")(literal "/dev/tty")(literal "/dev/dtracehelper"))'
SYS='(allow file-read* (subpath "/usr")(subpath "/bin")(subpath "/sbin")(subpath "/System")(subpath "/Library")(subpath "/private/etc")(subpath "/dev")(subpath "/private/var/db")(subpath "/opt/homebrew")(subpath "/Applications")(literal "/")(literal "/private")(literal "/var")(literal "/private/var"))'
HEAD='(version 1)(deny default)'
READALL="$HEAD$RUN(allow file-read*)"
ALLOWLIST="$HEAD$RUN$SYS"

say "== system: $(sw_vers -productVersion) $(uname -m); canonical project: $P"

say "== A. rule order, write: allow subpath then deny literal"
sb "$READALL(allow file-write* (subpath \"$P\"))(deny file-write* (literal \"$P/a.txt\"))" /bin/sh -c "echo y >> $P/a.txt && echo A-allow-wins || echo A-deny-wins; echo y > $P/sub/b.txt && echo A-others-writable" 2>&1 | head -3
say "-- deny literal then allow subpath"
sb "$READALL(deny file-write* (literal \"$P/a.txt\"))(allow file-write* (subpath \"$P\"))" /bin/sh -c "echo y >> $P/a.txt && echo B-allow-wins || echo B-deny-wins" 2>&1 | head -2
say "-- allow subpath, deny SUBPATH (a directory pinned read-only)"
sb "$READALL(allow file-write* (subpath \"$P\"))(deny file-write* (subpath \"$P/sub\"))" /bin/sh -c "echo y > $P/sub/b.txt && echo C-allow-wins || echo C-deny-wins; echo y > $P/new.txt && echo C-parent-writable; echo y > $P/sub/new2.txt && echo C-create-in-pinned || echo C-create-blocked" 2>&1 | head -4

say "== B. hiding: allow-all-read then deny file-read* subpath"
sb "$READALL(deny file-read* (subpath \"$H\"))" /bin/sh -c "cat $H/s.txt 2>&1 | head -1; ls $H 2>&1 | head -1; ls $T 2>&1 | tr '\n' ' '; echo; test -e $H/s.txt && echo exists-visible || echo not-visible" 2>&1 | head -5
say "-- plus deny file-read-metadata"
sb "$READALL(deny file-read* (subpath \"$H\"))(deny file-read-metadata (subpath \"$H\"))" /bin/sh -c "cat $H/s.txt 2>&1 | head -1; ls $T 2>&1 | tr '\n' ' '; echo; test -e $H/s.txt && echo exists-visible || echo not-visible; stat $H 2>&1 | head -1" 2>&1 | head -5
say "-- deny only file-read-data (names/metadata stay)"
sb "$READALL(deny file-read-data (subpath \"$H\"))" /bin/sh -c "cat $H/s.txt 2>&1 | head -1; ls $H 2>&1 | head -1" 2>&1 | head -3

say "== C. read allowlist: project + system only"
AL="$ALLOWLIST(allow file-read* (subpath \"$P\"))(allow file-write* (subpath \"$P\"))"
sb "$AL" /bin/sh -c "cat $P/a.txt; cat $O/o.txt 2>&1 | head -1; ls $T 2>&1 | head -2; ls /Users 2>&1 | head -1; echo z > $P/w.txt && echo write-ok; pwd" 2>&1 | head -8
say "-- allowlist + file-read-metadata everywhere (names visible, contents not)"
sb "$AL(allow file-read-metadata)" /bin/sh -c "ls $T 2>&1 | tr '\n' ' '; echo; cat $O/o.txt 2>&1 | head -1; ls $O 2>&1 | head -1" 2>&1 | head -4

say "== D. interpreters under the allowlist profile (project rw, real tmp rw)"
TMPR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
AL2="$AL(allow file-read* file-write* (subpath \"$TMPR\"))"
for c in "node -e 'console.log(process.version)'" "python3 -c 'print(1)'" "git --version" "git -C $P init -q && echo git-init-ok" "env | wc -l" "ls -la / | head -2" "curl --version | head -1" "npm --version" "make --version | head -1" "cc --version 2>&1 | head -1"; do
  say "-- $c"; sb "$AL2" /bin/sh -c "$c" 2>&1 | head -3
done
say "== E. bsd.sb baseline + exec allowed"
sb "$HEAD"'(import "/System/Library/Sandbox/Profiles/bsd.sb")(allow process-exec*)(allow process-fork)(allow file-read*)' /bin/sh -c 'echo bsd-ok; ls / | head -1; python3 -c "print(2)" 2>&1 | head -1; node -e "console.log(3)" 2>&1 | head -1' 2>&1 | head -5

say "== F. create vs unlink vs rename granularity"
sb "$READALL(allow file-write-data file-write-create (subpath \"$P\"))" /bin/sh -c "echo n > $P/c1.txt && echo F-create-ok; rm $P/c1.txt 2>&1 | head -1; mv $P/a.txt $P/a2.txt 2>&1 | head -1; echo m >> $P/a.txt && echo F-append-ok" 2>&1 | head -5
sb "$READALL(allow file-write-data file-write-create file-write-unlink (subpath \"$P\"))" /bin/sh -c "echo n > $P/c2.txt; rm $P/c2.txt && echo F-unlink-ok; mv $P/sub/b.txt $P/sub/b2.txt && echo F-rename-ok" 2>&1 | head -4

say "== G. network"
python3 -m http.server 38123 --bind 127.0.0.1 --directory "$O" >/dev/null 2>&1 &
SRV=$!; sleep 1
NET="$READALL(allow network-outbound (remote ip \"localhost:38123\"))(allow file-write* (literal \"/dev/null\"))"
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'G-loopback-allowed-port http=%{http_code}\n' http://127.0.0.1:38123/o.txt 2>&1 | head -2
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'G-other-loopback-port http=%{http_code}\n' http://127.0.0.1:38124/ 2>&1 | head -2
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'G-internet http=%{http_code}\n' https://example.com/ 2>&1 | head -2
sb "$NET" /usr/bin/curl -sS -m 5 -o /dev/null -w 'G-proxy-env http=%{http_code}\n' -x http://127.0.0.1:38123 http://example.com/ 2>&1 | head -2
sb "$NET" /usr/bin/python3 -c "import socket; s=socket.socket(); s.settimeout(3)
try:
    s.connect(('1.1.1.1', 443)); print('G-direct-ip CONNECTED')
except Exception as e: print('G-direct-ip blocked:', e)" 2>&1 | head -2
sb "$NET" /usr/bin/python3 -c "import socket; s=socket.socket(); 
try:
    s.bind(('127.0.0.1', 0)); s.listen(1); print('G-bind-loopback ok', s.getsockname()[1])
except Exception as e: print('G-bind-loopback blocked:', e)" 2>&1 | head -2
sb "$NET(allow network-bind (local ip \"localhost:*\"))(allow network-inbound (local ip \"localhost:*\"))" /usr/bin/python3 -c "import socket; s=socket.socket(); 
try:
    s.bind(('127.0.0.1', 0)); s.listen(1); print('G-bind-loopback-allowed ok', s.getsockname()[1])
except Exception as e: print('G-bind-loopback-allowed blocked:', e)" 2>&1 | head -2
sb "$NET" /usr/bin/python3 -c "import socket
try:
    print('G-dns', socket.gethostbyname('example.com'))
except Exception as e: print('G-dns blocked:', e)" 2>&1 | head -2
kill $SRV 2>/dev/null

say "== H. nesting and signals"
sb "$READALL" /usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>&1 | head -1
sb "$READALL" /bin/sh -c "kill -0 $$ 2>&1 | head -1; echo H-signal-parent-rc=\$?" 2>&1 | head -2
say "== I. ptrace / debugger denial"
sb "$READALL" /bin/sh -c "lldb --version 2>&1 | head -1; echo I-done" 2>&1 | head -2
rm -rf "$T"
exit 0
