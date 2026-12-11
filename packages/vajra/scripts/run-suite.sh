#!/usr/bin/env bash
# Run the whole vajra test suite, one run at a time on this machine.
#
# Several agents and developers can work in different worktrees at once, and each full run starts a dozen test
# processes that each start sandboxes. Five at the same time took a 12-core machine to a load of 52 and made
# timing-sensitive tests fail for no reason. All runs take the same machine-wide lock instead, so a second run waits
# for the first, and they run at low priority with limited parallelism.
#
#   scripts/run-suite.sh                         # everything
#   scripts/run-suite.sh test/status.test.mjs    # extra arguments replace the default file pattern
#
# VAJRA_TEST_CONCURRENCY sets the number of test files run at once (default 4). Run from packages/vajra, after a build.
set -euo pipefail
cd "$(dirname "$0")/.."
files=("$@")
[ ${#files[@]} -eq 0 ] && files=("test/**/*.test.mjs")
unset DISPLAY WAYLAND_DISPLAY XAUTHORITY
exec flock -w 7200 "${VAJRA_TEST_LOCK:-/tmp/vajra-suite.lock}" \
  nice -n 10 node --test --test-concurrency="${VAJRA_TEST_CONCURRENCY:-4}" --test-timeout=300000 --test-reporter=spec "${files[@]}"
