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
#
# Watchdog: the runner's output goes to a log file (forwarded live to this script's stdout), and if no new output
# appears for VAJRA_SUITE_IDLE_TIMEOUT seconds (default 600, safely above the 300 s per-test timeout, so a merely
# slow test is never mistaken for a hung one) the script names the test file still running, dumps a short process
# tree, terminates the runner's own process group (SIGTERM, then SIGKILL after VAJRA_SUITE_KILL_GRACE_SECONDS,
# default 10), and exits 124. The runner starts in its own session (setsid), so its group is exactly this run's
# processes: signalling it can never touch another suite, another user, or a real `opencode serve` or other app on the
# machine. The same group is cleaned up on interrupt (trap), and after every run a one-line leftover check reports
# (without failing) processes of this group still alive, vajra-* temp dirs created during the run, and vajra
# cgroups; group leftovers are then terminated.
#
# VAJRA_SUITE_COMMAND (test knob) replaces the `node --test ...` runner with the given bash -c command string
# (script arguments still become its "$@"), so the watchdog can be tested against a tiny hanging fixture instead
# of the real suite. VAJRA_SUITE_WATCHDOG_POLL_SECONDS sets how often the log is checked (default 5).
set -uo pipefail
unset DISPLAY WAYLAND_DISPLAY XAUTHORITY

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
cd "$script_dir/.."
LOCK="${VAJRA_TEST_LOCK:-/tmp/vajra-suite.lock}"

IDLE_TIMEOUT="${VAJRA_SUITE_IDLE_TIMEOUT:-600}"
KILL_GRACE="${VAJRA_SUITE_KILL_GRACE_SECONDS:-10}"
POLL="${VAJRA_SUITE_WATCHDOG_POLL_SECONDS:-5}"
case "$IDLE_TIMEOUT" in
  ''|*[!0-9]*) echo "run-suite.sh: VAJRA_SUITE_IDLE_TIMEOUT must be a positive whole number of seconds: $IDLE_TIMEOUT" >&2; exit 2 ;;
esac
case "$KILL_GRACE" in
  ''|*[!0-9]*) echo "run-suite.sh: VAJRA_SUITE_KILL_GRACE_SECONDS must be a positive whole number of seconds: $KILL_GRACE" >&2; exit 2 ;;
esac
case "$POLL" in
  ''|*[!0-9.]*) echo "run-suite.sh: VAJRA_SUITE_WATCHDOG_POLL_SECONDS must be a positive number of seconds: $POLL" >&2; exit 2 ;;
esac
if [ "$IDLE_TIMEOUT" -lt 1 ] || [ "$KILL_GRACE" -lt 1 ]; then
  echo "run-suite.sh: idle timeout and kill grace must be at least 1 second" >&2; exit 2
fi

# Take the machine-wide lock on a descriptor this supervisor holds for the whole run. The runner and the tail
# follower close the descriptor before exec (below), so no descendant can keep holding the lock after this
# supervisor exits, and a signal sent to this script's own pid always reaches the trap that cleans up the run's
# group — there is no flock parent in between to orphan the supervisor.
if [ ! -d "$(dirname "$LOCK")" ]; then
  echo "run-suite.sh: lock file directory does not exist: $(dirname "$LOCK") (VAJRA_TEST_LOCK=$LOCK)" >&2
  exit 1
fi
exec {lockfd}>>"$LOCK"
if ! flock -w 7200 "$lockfd"; then
  echo "run-suite.sh: timed out after 7200s waiting for the machine-wide suite lock ($LOCK); another run may still be going" >&2
  exit 75
fi
close_lock="exec ${lockfd}>&-"

files=("$@")
[ ${#files[@]} -eq 0 ] && files=("test/**/*.test.mjs")

log_file=$(mktemp "${TMPDIR:-/tmp}/.vajra-suite-log.XXXXXX") || exit 1
marker_file=$(mktemp "${TMPDIR:-/tmp}/.vajra-suite-start.XXXXXX") || { rm -f "$log_file"; exit 1; }

runner_pid=""
tail_pid=""
runner_cgroup=""
cleaning=0

# Read /proc/<pid>/stat into ST_STATE/ST_PPID/ST_PGRP (fields 3/4/5; the comm
# in parentheses may contain spaces, so strip up to the last ')'). Returns 1
# when the process is gone.
ST_STATE=""; ST_PPID=""; ST_PGRP=""
read_stat() {
  local stat rest
  # `read` in this shell, not a `cat` subshell per pid: the group scans below walk every pid on
  # the machine, and forking `cat` for each one took seconds of cleanup on a busy host.
  { IFS= read -r stat || return 1; } 2>/dev/null < "/proc/$1/stat" || return 1
  rest=${stat##*) }
  local -a f=($rest)
  ST_STATE="${f[0]:-}"; ST_PPID="${f[1]:-}"; ST_PGRP="${f[2]:-}"
}

proc_alive() {
  read_stat "$1" || return 1
  [ -n "$ST_STATE" ] && [ "$ST_STATE" != "Z" ] && [ "$ST_STATE" != "X" ]
}

group_pids() {
  local d pid
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    read_stat "$pid" || continue
    if [ "$ST_PGRP" = "$1" ] && [ "$ST_STATE" != "Z" ] && [ "$ST_STATE" != "X" ]; then
      echo "$pid"
    fi
  done
}

group_alive() {
  [ -n "$(group_pids "$1")" ]
}

# Every descendant of $1, breadth-first, one pid per line.
descendant_pids() {
  local -A kids=()
  local d pid cur child i=0
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    read_stat "$pid" || continue
    kids[$ST_PPID]+="$pid "
  done
  local -a queue=("$1")
  while [ "$i" -lt "${#queue[@]}" ]; do
    cur=${queue[$i]}; i=$((i + 1))
    for child in ${kids[$cur]:-}; do
      [ "$child" = "$1" ] && continue
      echo "$child"
      queue+=("$child")
    done
  done
}

# SIGTERM the group, wait up to the grace, then SIGKILL it. The group is the
# runner's own session (setsid below), so this names only this run.
terminate_group() {
  local deadline
  kill -TERM -- "-$1" 2>/dev/null || true
  deadline=$((SECONDS + $2))
  while group_alive "$1" && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.1; done
  if group_alive "$1"; then kill -KILL -- "-$1" 2>/dev/null || true; fi
  wait "$1" 2>/dev/null || true
}

dump_tree() {
  local root=$1 pids list
  if command -v pstree >/dev/null 2>&1; then
    pstree -p "$root" 2>/dev/null | head -n 40 >&2 || true
  fi
  pids=$(descendant_pids "$root")
  if [ -n "$pids" ]; then
    # shellcheck disable=SC2086
    list=$(echo $pids | tr ' ' '\n' | head -n 40 | paste -sd, -)
    ps -o pid,ppid,pgid,etime,pcpu,args -p "$list" 2>/dev/null | cut -c1-220 >&2 || true
  fi
}

# The test file(s) still running, from descendant command lines: the runner's
# node children carry the actual file path as an argument.
running_files() {
  local pid cmd arg found=0
  for pid in $(descendant_pids "$1"); do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || continue
    case "$cmd" in
      *.test.mjs*)
        found=1
        for arg in $cmd; do
          case "$arg" in *.test.mjs) echo "  pid $pid: $arg" ;; esac
        done
        ;;
    esac
  done
  return $((1 - found))
}

report_leftovers() {
  local gpids count=0 tmpcount cgcount=0 tmpdirs cgdirs="" pid
  gpids=$(group_pids "$runner_pid")
  for pid in $gpids; do count=$((count + 1)); done
  tmpdirs=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'vajra-*' -newer "$marker_file" 2>/dev/null | head -n 3)
  tmpcount=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'vajra-*' -newer "$marker_file" 2>/dev/null | wc -l)
  if [ -n "$runner_cgroup" ] && [ -d "/sys/fs/cgroup$runner_cgroup" ]; then
    cgdirs=$(find "/sys/fs/cgroup$runner_cgroup" -maxdepth 4 -name 'vajra-*' 2>/dev/null | head -n 3)
    cgcount=$(find "/sys/fs/cgroup$runner_cgroup" -maxdepth 4 -name 'vajra-*' 2>/dev/null | wc -l)
  fi
  {
    echo "vajra suite: leftover check: $count process(es) of this run's group still alive, $tmpcount vajra-* temp dir(s) newer than this run's start, $cgcount vajra cgroup(s) under this run's cgroup (report only)"
    if [ -n "$gpids" ]; then printf '  group pids: %s\n' "$(echo $gpids | cut -c1-200)"; fi
    if [ -n "$tmpdirs" ]; then echo "$tmpdirs" | sed 's/^/  temp: /'; fi
    if [ -n "$cgdirs" ]; then echo "$cgdirs" | sed 's/^/  cgroup: /'; fi
  } >&2
}

cleanup_run() {
  [ "$cleaning" -eq 1 ] && return
  cleaning=1
  trap - EXIT INT TERM HUP
  if [ -n "$runner_pid" ]; then
    report_leftovers
    if group_alive "$runner_pid"; then
      echo "vajra suite: terminating leftover process(es) of this run's group ($runner_pid)" >&2
      terminate_group "$runner_pid" "$KILL_GRACE"
    fi
  fi
  if [ -n "$tail_pid" ]; then kill "$tail_pid" 2>/dev/null || true; fi
  rm -f "$log_file" "$marker_file"
}

on_signal() {
  echo "vajra suite: interrupted by signal $1; cleaning up this run's process group" >&2
  cleanup_run
  exit $((128 + $1))
}
trap 'on_signal 2' INT
trap 'on_signal 15' TERM
trap 'on_signal 1' HUP
trap cleanup_run EXIT

watchdog_fire() {
  {
    echo "vajra suite watchdog: no new output for ${IDLE_TIMEOUT}s (idle limit ${IDLE_TIMEOUT}s); terminating the hung runner (pid $runner_pid)"
    echo "--- last 20 lines of suite output ---"
    tail -n 20 "$log_file" 2>/dev/null
    echo "--- process tree of runner $runner_pid ---"
    dump_tree "$runner_pid"
    echo "--- test file(s) still running ---"
    running_files "$runner_pid" || echo "  (none identified from descendant command lines)"
  } >&2
  terminate_group "$runner_pid" "$KILL_GRACE"
  echo "vajra suite watchdog: runner process group $runner_pid terminated; exiting 124" >&2
  exit 124
}

if [ -n "${VAJRA_SUITE_COMMAND:-}" ]; then
  setsid bash -c "$close_lock; exec nice -n 10 bash -c \"\$VAJRA_SUITE_COMMAND\" _ \"\$@\"" _ "${files[@]}" >>"$log_file" 2>&1 &
else
  setsid bash -c "$close_lock; exec \"\$@\"" _ nice -n 10 node --test --test-concurrency="${VAJRA_TEST_CONCURRENCY:-4}" --test-timeout=300000 --test-reporter=spec "${files[@]}" >>"$log_file" 2>&1 &
fi
runner_pid=$!
runner_cgroup=$(awk -F: '/^0::/{print $3}' "/proc/$runner_pid/cgroup" 2>/dev/null || true)

bash -c "$close_lock; exec tail -F -s 0.2 -n +1 \"\$1\"" _ "$log_file" 2>/dev/null &
tail_pid=$!

last_size=-1
idle_since=$SECONDS
while proc_alive "$runner_pid"; do
  size=$(stat -c%s "$log_file" 2>/dev/null || echo 0)
  if [ "$size" != "$last_size" ]; then
    last_size=$size
    idle_since=$SECONDS
  fi
  if [ $((SECONDS - idle_since)) -ge "$IDLE_TIMEOUT" ]; then
    watchdog_fire
  fi
  sleep "$POLL"
done
wait "$runner_pid" 2>/dev/null
runner_status=$?

# Let the tail follower drain the last output before it is stopped.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  size=$(stat -c%s "$log_file" 2>/dev/null || echo 0)
  if [ "$size" = "$last_size" ]; then break; fi
  last_size=$size
  sleep 0.1
done

exit "$runner_status"
