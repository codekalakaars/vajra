#!/usr/bin/env bash
set -euo pipefail
# All fixtures are local; the only optional Internet request is the allowed example.com HTTPS GET.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
SOCKET="$TMP/proxy.sock"
python3 - "$TMP" <<'PY' >"$TMP/host.log" 2>&1 &
import os, socket, sys, threading
root = sys.argv[1]
tcp = socket.socket(); tcp.bind(('127.0.0.1', 0)); tcp.listen()
open(root + '/port', 'w').write(str(tcp.getsockname()[1]))
udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); udp.bind(('127.0.0.1', 0))
open(root + '/udp-port', 'w').write(str(udp.getsockname()[1]))
abstract = socket.socket(socket.AF_UNIX); abstract.bind(b'\0vajra-netns-probe'); abstract.listen()
def serve(s):
 while True:
  c, _ = s.accept(); c.sendall(b'host-service\n'); c.close()
threading.Thread(target=serve, args=(tcp,), daemon=True).start()
def udp_serve():
 while True:
  data, addr = udp.recvfrom(2048); udp.sendto(b'udp-ok', addr)
threading.Thread(target=udp_serve, daemon=True).start()
serve(abstract)
PY
HOST_PID=$!
cleanup() {
  kill "${PROXY_PID:-}" "$HOST_PID" 2>/dev/null || true
  wait "${PROXY_PID:-}" "$HOST_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
for _ in $(seq 1 50); do [[ -s "$TMP/port" ]] && break; sleep .02; done
test -s "$TMP/port" || { echo 'FAIL host fixture did not start'; exit 1; }
export PROXY_SOCKET="$SOCKET"
export ALLOW='example.com:443,example.com:8443,loopback.test:443'
export TEST_RESOLVE='loopback.test=127.0.0.1'
node "$ROOT/prototypes/network/proxy.mjs" >"$TMP/proxy.log" 2>&1 &
PROXY_PID=$!
for _ in $(seq 1 50); do [[ -S "$SOCKET" ]] && break; sleep .02; done
test -S "$SOCKET" || { cat "$TMP/proxy.log"; echo 'FAIL proxy did not start'; exit 1; }
HOST_PORT="$(cat "$TMP/port")"
python3 - "$HOST_PORT" <<'PY'
import socket, sys
s=socket.create_connection(('127.0.0.1', int(sys.argv[1])), 1)
print('host fixture preflight: PASS listening on 127.0.0.1:' + sys.argv[1] + ' (' + s.recv(64).decode().strip() + ')')
s.close()
s=socket.socket(socket.AF_UNIX); s.connect(b'\0vajra-netns-probe')
print('host abstract fixture preflight: PASS listening on @vajra-netns-probe (' + s.recv(64).decode().strip() + ')')
s.close()
PY
gcc -Wall -Wextra -O2 "$ROOT/prototypes/network/landlock-net.c" -o "$TMP/landlock-net"
"$TMP/landlock-net" "$HOST_PORT" "$(cat "$TMP/udp-port")"
bwrap --die-with-parent --unshare-net --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
  --ro-bind "$SOCKET" /tmp/vajra-egress.sock --chdir "$ROOT" \
  --setenv PROXY_SOCKET /tmp/vajra-egress.sock --setenv HOST_PORT "$HOST_PORT" \
  --setenv TEST_RESOLVE "$TEST_RESOLVE" --setenv ALLOW "$ALLOW" \
  --setenv HTTP_PROXY http://127.0.0.1:18080 --setenv HTTPS_PROXY http://127.0.0.1:18080 \
  --setenv ALL_PROXY http://127.0.0.1:18080 --setenv http_proxy http://127.0.0.1:18080 \
  --setenv https_proxy http://127.0.0.1:18080 --setenv all_proxy http://127.0.0.1:18080 \
  --setenv NO_PROXY localhost,127.0.0.1,::1 --setenv no_proxy localhost,127.0.0.1,::1 \
  -- node prototypes/network/inside-launch.mjs
