#!/usr/bin/env bash
# Run vajra tests without overloading the machine, however many checkouts are testing at once (low priority; build first).
#   scripts/run-suite.sh                     the whole suite: one at a time on this machine, 4 test files at once
#   scripts/run-suite.sh <test files...>     a few files: does not wait for a full run
#   scripts/run-suite.sh --changed [base]    the test files nearest to what changed since the whole suite last passed in this worktree, or since base (origin/staging when there is no such run)
# Full runs share one lock. A run of at most 12 files takes one of 2 small slots instead and runs 2 files at once, so the worst case is 4 + 2 x 2 = 8 test files at once on the machine.
# Watchdog: the idle timeout (default 600s) must stay above the 300s per-test timeout, or a merely slow test is mistaken for a hung one.
set -uo pipefail
unset DISPLAY WAYLAND_DISPLAY XAUTHORITY
# Sessions in a test terminal must not leave a background dashboard behind; the dashboard's own tests turn it back on.
export VAJRA_DASHBOARD=0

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

SMALL_SLOTS=2
SMALL_FILES=12
if [ "${1:-}" = "--changed" ]; then
  picked=$(node scripts/affected-tests.mjs "${@:2}") || exit 2
  if [ -z "$picked" ]; then echo "run-suite.sh: no test file is near the change; run the full suite before calling it done" >&2; exit 0; fi
  mapfile -t files <<< "$picked"
  printf '  %s\n' "${files[@]}" >&2
  echo "run-suite.sh: this is a quick check; run the full suite before calling the change done" >&2
else
  files=("$@")
fi
small=1
if [ ${#files[@]} -eq 0 ] || [ ${#files[@]} -gt "$SMALL_FILES" ]; then small=0; fi
# A pattern can stand for any number of files, so it counts as a full run.
for file in "${files[@]}"; do case "$file" in *[*?[]*) small=0 ;; esac; done
whole=0
[ ${#files[@]} -eq 0 ] && whole=1 && files=("test/**/*.test.mjs")

# Hold the machine-wide lock on a descriptor this supervisor keeps for the whole run (no flock parent to orphan it; the runner closes the descriptor before exec, so no descendant can hold the lock after we exit).
if [ ! -d "$(dirname "$LOCK")" ]; then
  echo "run-suite.sh: lock file directory does not exist: $(dirname "$LOCK") (VAJRA_TEST_LOCK=$LOCK)" >&2
  exit 1
fi
if [ "$small" -eq 1 ]; then
  # The kernel drops a slot when its holder dies, however it dies, so none can be lost.
  concurrency="${VAJRA_TEST_CONCURRENCY:-2}"
  lock_deadline=$((SECONDS + 7200))
  lockfd=""
  while [ -z "$lockfd" ]; do
    for ((slot = 1; slot <= SMALL_SLOTS; slot++)); do
      exec {slotfd}>>"$LOCK.small.$slot"
      if flock -n "$slotfd"; then lockfd=$slotfd; break; fi
      exec {slotfd}>&-
    done
    [ -n "$lockfd" ] && break
    if [ "$SECONDS" -ge "$lock_deadline" ]; then echo "run-suite.sh: timed out after 7200s waiting for a small-run slot ($LOCK.small.*)" >&2; exit 75; fi
    sleep 0.5
  done
else
  concurrency="${VAJRA_TEST_CONCURRENCY:-4}"
  exec {lockfd}>>"$LOCK"
fi
if ! flock -w 7200 "$lockfd"; then
  echo "run-suite.sh: timed out after 7200s waiting for the machine-wide suite lock ($LOCK); another run may still be going" >&2
  exit 75
fi
if [ "$small" -eq 1 ]; then echo "run-suite.sh: small run in slot $slot, ${#files[@]} test file(s), $concurrency at once" >&2; fi
close_lock="exec ${lockfd}>&-"

log_file=$(mktemp "${TMPDIR:-/tmp}/.vajra-suite-log.XXXXXX") || exit 1
marker_file=$(mktemp "${TMPDIR:-/tmp}/.vajra-suite-start.XXXXXX") || { rm -f "$log_file"; exit 1; }

# What this run tests, for --changed afterwards. A stand-in runner tests nothing.
note_file=""
if [ "$whole" -eq 1 ] && [ -z "${VAJRA_SUITE_COMMAND:-}" ]; then
  note_file=$(mktemp "${TMPDIR:-/tmp}/.vajra-suite-note.XXXXXX") || exit 1
  node scripts/suite-record.mjs begin "$note_file" || { rm -f "$note_file"; note_file=""; }
fi

runner_pid=""
tail_pid=""
runner_cgroup=""
runner_started=0
cleaning=0

# Read /proc/<pid>/stat fields 3/4/5; the comm in parentheses may contain spaces, so strip up to the last ')'.
ST_STATE=""; ST_PPID=""; ST_PGRP=""
read_stat() {
  local stat rest
  # `read` in this shell, not a `cat` subshell per pid: the group scans below walk every pid on the machine, and forking `cat` for each took seconds on a busy host.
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

# SIGTERM the group, wait up to the grace, then SIGKILL it. The group is the runner's own session (setsid below), so this names only this run — never another suite or app.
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

# Vajra processes of this checkout, begun since the runner started, that left its group: a dashboard detaches on purpose, so a test that starts one in the background has to stop it. Another session on this checkout could be listed too, so they are named and never killed.
detached_processes() {
  ps -eo pid=,etimes=,pgid=,args= 2>/dev/null \
    | VAJRA_CLI="$PWD/dist/cli/index.js" awk -v group="$runner_pid" -v age="$((SECONDS - runner_started + 1))" '$2 <= age && $3 != group && index($0, ENVIRON["VAJRA_CLI"]) { sub(/^ +/, ""); print "  " substr($0, 1, 400) }'
}

report_leftovers() {
  local detached
  detached=$(detached_processes)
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
    if [ -n "$detached" ]; then echo "vajra suite: still running after this run, in the background (pid, seconds, group, command); stop them if a test left them:"; echo "$detached"; fi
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
  rm -f "$log_file" "$marker_file" ${note_file:+"$note_file"}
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
  setsid bash -c "$close_lock; exec \"\$@\"" _ nice -n 10 node --test --test-concurrency="$concurrency" --test-timeout=300000 --test-reporter=spec "${files[@]}" >>"$log_file" 2>&1 &
fi
runner_pid=$!
runner_started=$SECONDS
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

for _ in 1 2 3 4 5 6 7 8 9 10; do
  size=$(stat -c%s "$log_file" 2>/dev/null || echo 0)
  if [ "$size" = "$last_size" ]; then break; fi
  last_size=$size
  sleep 0.1
done

if [ -n "$note_file" ] && [ "$runner_status" -eq 0 ]; then node scripts/suite-record.mjs save "$note_file" || true; fi
exit "$runner_status"
