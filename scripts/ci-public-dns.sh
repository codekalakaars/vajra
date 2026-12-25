#!/usr/bin/env bash
# For CI only: make sure GitHub's own hosts resolve to public addresses.
#
# Some GitHub-hosted machines send api.github.com to a proxy of GitHub's on the machine itself (127.0.0.2),
# through a line put first in /etc/resolv.conf. Vajra refuses a name that resolves to the machine itself, as it
# should, so every install that downloads from there fails. The machine's ordinary resolver still works, so this
# points /etc/resolv.conf at it. https://github.com/actions/runner-images/issues/15583
#
# Never fails the job: it says what it found, and the tests report a host they could not check.
set -uo pipefail

stub="${VAJRA_CI_STUB_RESOLV:-/run/systemd/resolve/stub-resolv.conf}"
hosts=(api.github.com codeload.github.com github.com)

redirected() {
  local host address
  for host in "${hosts[@]}"; do
    address="$(getent ahosts "$host" | awk 'NR == 1 { print $1 }')"
    case "$address" in
      127.*|::1) printf '%s resolves to %s\n' "$host" "$address" ;;
    esac
  done
}

found="$(redirected)"
if [ -z "$found" ]; then
  echo "GitHub's hosts resolve to public addresses; nothing to change"
  exit 0
fi
echo "$found"
if [ ! -r "$stub" ]; then
  echo "::warning title=ci-public-dns::$stub is missing, so the DNS of this machine was left as it is"
  exit 0
fi
sudo ln -sf "$stub" /etc/resolv.conf
sudo resolvectl flush-caches || true
left="$(redirected)"
if [ -n "$left" ]; then
  echo "::warning title=ci-public-dns::still redirected after the change: ${left//$'\n'/, }"
else
  echo "::notice title=ci-public-dns::GitHub's proxy redirected its hosts on this machine; switched to the ordinary resolver"
fi
