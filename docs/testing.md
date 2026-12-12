# Running the tests

The `vajra` package tests are plain `node:test` suites under `packages/vajra/test/`.
They exercise the real CLI and the real sandbox (bubblewrap, Landlock, seccomp) against
throwaway projects and throwaway homes, so a run needs Linux with bubblewrap and a
Landlock-capable kernel, plus whichever toolchains the cases under test need
(Node, Python, Go, Rust, and so on). Cases whose tool is missing skip with the reason.

## Build first

Tests import from `dist/`, so build before testing, and never rebuild while a run is in
progress: a rebuild swaps the files a running suite is importing and produces false
failures that look like flaky tests.

```bash
pnpm install
pnpm -r build        # or pnpm build:all, which also builds the Rust addon the same way
```

## The whole suite

Run the full `vajra` suite through `scripts/run-suite.sh`, which takes a machine-wide
lock so only one full run runs at a time on this machine, and caps parallelism
(`VAJRA_TEST_CONCURRENCY`, default 4). Run it from `packages/vajra`, after a build:

```bash
cd packages/vajra
./scripts/run-suite.sh
```

For reference, the script runs, at low priority and under the lock:

```bash
node --test --test-concurrency=4 --test-timeout=300000 --test-reporter=spec "test/**/*.test.mjs"
```

The script also supervises the run with an idle watchdog. The runner starts in its own session; its output is
forwarded live, and if no new output appears for `VAJRA_SUITE_IDLE_TIMEOUT` seconds (default 600, safely above
the 300 s per-test timeout) the script prints the last output, a short process tree, and the test file still
running (read from descendant command lines in `/proc`), then terminates the runner's process group — SIGTERM,
then SIGKILL after `VAJRA_SUITE_KILL_GRACE_SECONDS` (default 10) — and exits 124. Only that run's own group is
ever signalled, and the same cleanup runs on interrupt. After every run it prints a one-line leftover check
(report only): processes of the run's group still alive, `vajra-*` temp dirs created during the run, and vajra
cgroups. `VAJRA_SUITE_COMMAND` replaces the runner command (a test knob; `test/suite-watchdog.test.mjs` uses it
with hanging/exiting fakes under a private `VAJRA_TEST_LOCK`).

One production timer has a test knob: `VAJRA_DISK_POLL_MS` shortens the guardrails disk poll
(production 10 s, `DISK_POLL_MS` in `session/guardrails.ts`) for the aggregate-disk end-to-end
tests, which set it to 500 in their fixture env (`diskPollIntervalMs` in `cli/shell.ts`; unset,
malformed or under 100 ms means the production interval). The ticks still measure real `du`
growth and assess real registry records, only more often, so those tests can wait on conditions
(published records, a swept record, a breach) instead of idling out several 10 s ticks.

Do not run a bare full `node --test` yourself: several agents may share one machine, and
parallel full runs starve each other into timing failures. One-off runs of single files
(see below) are fine. The other packages have their own suites (`pnpm -r test`, or
`pnpm --filter @codekalakaars/vajra-sandbox test`).

## One file

```bash
node --test --test-timeout=300000 test/status.test.mjs
```

`scripts/run-suite.sh test/status.test.mjs` runs one file under the same lock instead.
If a test fails only while the machine is loaded, rerun that file alone before treating
the failure as real.

Docs are checked too: `node scripts/check-docs.mjs` from `packages/vajra` verifies links, anchors, backticked repo paths, the threat-model tests, backticked flags and `vajra` commands in bash examples, and `test/docs-check.test.mjs` runs it on the real tree in the suite.

## The hermetic-HOME rule

The suite must pass with `HOME` pointed at a fresh empty directory, not just with the
developer’s real home:

```bash
HOME=$(mktemp -d) ./scripts/run-suite.sh
```

So no test may read the real `~/.config`, `~/.cache` or agent state, and none may write
into the real home; every fixture uses a throwaway `HOME`. The one borrowed thing is a
Rust toolchain, when a case runs `cargo`: tests locate the real `~/.rustup`/`~/.cargo`
from the environment (`RUSTUP_HOME`/`CARGO_HOME`, `rustup show home`, the cargo binary’s
own layout, or the passwd home) and symlink/copy from them read-only into the throwaway
home (see `test/support/rust-toolchain.mjs`, following `caches.test.mjs`). Keying that
lookup off the ambient `HOME` breaks the hermetic run, because under a fake `HOME` there
is no `~/.rustup` and the rustup proxy dies trying to create one. When no toolchain is
found, those cases skip with `no rust toolchain found`.

DISPLAY, WAYLAND_DISPLAY and XAUTHORITY must be unset for every process the suite
starts; `run-suite.sh` unsets them, and fixtures that build their own environment leave
them out deliberately.

Tests clean up after themselves (`t.after` removing their temporary directory). A new
`vajra-*` directory left in `/tmp` after a run, or a new project folder under the real
`~/.cache/vajra`, is a leak to fix in the test, not to delete by hand.

## Writing tests that survive slow machines

CI runners and shared dev machines stall unpredictably; a test that passes locally can fail, or hang the whole
file, under load. The rules that keep this suite robust, each learned from a real incident:

- **Poll on a condition with a generous deadline; never sleep as synchronisation.** A fixed `delay`/`setTimeout`
  used to "give it time to happen" races the load: too short on a stalled machine (false failure), and the
  assertion that follows a too-long sleep can pass vacuously. The suite's correct pattern is a deadline loop
  (for example `waitFor` in `packages/vajra/test/headless.test.mjs`, `until` in
  `packages/vajra/test/support/lifecycle.mjs`) where the *interval* between polls is short but the *deadline* is
  generous (15–60 s). The only fixed waits that remain legitimate are negative windows — proving something did
  *not* happen needs a bounded window; keep them, and name them as windows (see the remaining findings below).
- **Timers can fire slightly early, and clocks are coarse.** Two edits that must land in different milliseconds
  (history file names are millisecond timestamps) cannot be separated by `setTimeout(2)`; poll until
  `Date.now()` has passed the first edit's millisecond.
- **Elapsed-wall-time assertions need an order of magnitude of headroom.** They exist to catch pathological
  behaviour (a listing that forks a process per record), not scheduler latency. Local-work bounds are 10 s
  (`packages/vajra/test/many-sessions.test.mjs:591`, `packages/vajra/test/activity-retention.test.mjs:245`),
  and timeout-escape bounds sit at a generous multiple of the mechanism's own timeout
  (`packages/vajra/test/doctor-hardening.test.mjs:72` and `:100` against 400–500 ms timeouts). Never loosen an
  assertion that checks a security property to make a timing bound pass.
- **Teardown is one hook, in the right order, and it cannot skip itself.** `t.after` hooks run in registration
  order, and a hook that throws skips every later hook. A fixture once registered tree removal first
  and process stops later: removal threw `ENOTEMPTY` while a started process tree was still writing, the stops never
  ran, and the leaked process kept the file process alive forever — the per-test timeout cannot end a finished
  file whose leaked handles keep its event loop open, so the suite hung at 0% CPU. The pattern now (lifecycle fixture
  `packages/vajra/test/support/lifecycle.mjs:54`): a single cleanup that stops the
  processes it started, closes tracked servers, and only then removes the tree — attempting every step and
  reporting failures together. Removal uses `removeTree` in `packages/vajra/test/support/remove-tree.mjs`,
  which retries `ENOTEMPTY`/`EBUSY` for a bounded window instead of a fixed settle sleep.
- **Kill by tracked pid/process group, never by name.** Teardown may only signal pids it started: record them
  with their `/proc` start time and re-check before signalling (a recycled pid is a different process), or
  start the process detached in its own group and signal the verified group. This machine also runs a real
  `opencode serve` or other apps; a name pattern can kill a person's work. The lifecycle fixture kills by
  tracked pid and start time (`packages/vajra/test/support/lifecycle.mjs:54`).
- **Every await has a bound, including readiness waits.** A promise that settles only on a socket/child event
  with no timeout and no error path hangs the test body; worse, a leaked ref'd handle then keeps the *file*
  process alive after the test has timed out, which no per-test timeout can fix (the suite watchdog above is
  the backstop, not the cure). Give connects, subscriptions, listener binds and child readiness both a timeout
  and an error path, and destroy the handle on failure.
- **Ports: prefer `listen(0)`.** A `freePort()` that binds, closes and hands the port to a child has a race —
  another process can take the port in between (`packages/vajra/test/support/lifecycle.mjs:206`).
  It is tolerable where the child cannot report its actual port;
  where it can, pass port 0 and read back the bound port.
- **Socket paths are limited to about 100 bytes.** Keep fixture roots short and directly under the temp
  directory with short prefixes, so socket-bearing paths (egress/control sockets under a fixture state dir)
  stay well under the limit even when `TMPDIR` is itself nested (`packages/vajra/test/doctor-rows.test.mjs:277`
  builds a deliberately over-limit path to test the refusal). Tests must use a temporary `HOME` and a short
  temporary `XDG_STATE_HOME` under `/tmp` for the same reason.
- **Never assert on the interleaving of concurrent output.** Poll for content; completion order between
  parallel children is not deterministic under load.

Findings from the sweep that produced these rules — fixed, and what remains:

Fixed:

- `packages/vajra/test/support/lifecycle.mjs:54` and `packages/vajra/test/support/remove-tree.mjs` — kill,
  wait-for-death, retrying removal, shared by the fixtures below.
- Fixed settle sleeps before `rmSync` in `packages/vajra/test/limits.test.mjs:38`,
  `packages/vajra/test/overload-quiet.test.mjs:54`, `packages/vajra/test/overload-config.test.mjs:30`,
  `packages/vajra/test/overload-session.test.mjs:44`, `packages/vajra/test/policy-drift.test.mjs:98`,
  `packages/vajra/test/aggregate-disk.test.mjs:309` and the pty fixture in
  `packages/vajra/test/pty-shell.test.mjs` — now exit polls plus `removeTree`.
- `packages/vajra/test/policy-history.test.mjs:92` — same-millisecond name collision (above).
- `packages/vajra/test/write-forms.test.mjs:331` — host file written on a fixed 1500 ms timer could precede
  the view and pass vacuously; now gated on an in-view started-waiting marker (`:335`).
- `packages/vajra/test/abstract-socket.test.mjs:50` — unbounded readiness wait before the `try/finally` that
  kills the server; now bounded with kill-on-failure.
- `packages/vajra/test/pty-shell.test.mjs:192` (`:212`), `:318`, `:494`, `:517` — Ctrl-C/Ctrl-Z/fg/sh and
  leftover-process waits poll for markers/output instead of fixed sleeps.
- `packages/vajra/test/many-sessions.test.mjs:591`, `packages/vajra/test/activity-retention.test.mjs:245` —
  1 s elapsed bounds loosened to 10 s (above).

Remaining, deliberately windowed or low-risk (each can pass vacuously under extreme load rather than fail
spuriously, except where noted):

- `packages/vajra/test/guardrails.test.mjs:67`, `:139`, `:143`, `:222` — windows for first-poll/baseline and
  unchanged-counter observations; the poller exposes no "has polled" signal to wait on.
- `packages/vajra/test/pty-shell.test.mjs:200` (idle Ctrl-C), `:242` (resize reaching bash's `COLUMNS`
  cache), `:329` (denial quiet) — negative/resize windows; `:455` is a generous-multiple responsiveness bound.
- `packages/vajra/test/many-sessions.test.mjs:333`, `:431`, `:544`, `packages/vajra/test/restart-command.test.mjs:79`
  and `:109`, `packages/vajra/test/lifecycle.test.mjs:140` and `:144`, `packages/vajra/test/aggregate-disk.test.mjs:428`
  — negative windows ("the sibling was *not* restarted", "nothing is removed while the parent lives").
- `packages/vajra/test/support/lifecycle.mjs:206` — the `freePort`
  close-and-rebind race (above).
- `packages/vajra/test/network-relay.test.mjs:73`, `packages/vajra/test/view-launch.test.mjs:264` and `:331` —
  `once('data')`/`once('exit')` waits whose only bound is the per-test timeout; the counterparties are local
  and always answer or exit, but converting them to deadline polls is worthwhile if they ever flake.
- `packages/vajra/test/support/run-in-view.mjs:106` and `:178` — synchronous `rmSync` of a temporary home
  after an awaited child; detached helpers of a finished session can still be writing, the same race
  `removeTree` retries elsewhere (the sync helper cannot await).

## Keeping the suite fast

The spec reporter prints every test's duration, so the slowest tests are visible in one full run
(`./scripts/run-suite.sh` from `packages/vajra`); a single file's wall time is its `duration_ms`
under `time node --test --test-timeout=300000 test/<file>`. Note that work done at module load
(`write-matrix.test.mjs` runs its batched shells there) is in no test's duration.

- **No fixed sleep as synchronisation.** Wait on the condition (a file appears, a record is
  published, a process exits) with a short poll interval and a generous deadline. Fixed waits
  remain only as named negative windows, proving something did *not* happen.
- **One launch for independent cases.** Cases that do not interfere (read-only probes, per-folder
  operations on disjoint folders) belong in one confined session with a marker per case, as
  `test/support/write-matrix.mjs` does; keep separate launches when the host must observe or
  reset state between cases (a snapshot comparison, a planted file).
- **Tie durations to the mechanism, at its minimum.** A hog test costs one guard sample plus the
  configured grace; use the smallest grace that still proves warn-then-act, and a workload's
  length in whole samples, not margin beyond them.
- **Test knobs default to production.** If a timer must shorten in tests, expose it the way
  `VAJRA_DISK_POLL_MS` does (see above): unset, malformed or out of range means the production
  value, and the test still measures and assesses the real thing, only more often.
- **A slow test is a finding, not a constant.** Profile before accepting a duration: the audit in
  `docs/test-audit.md` found a quadratic production regex and per-pid `cat` forks in
  `run-suite.sh` hiding inside test times.

## Opt-in gates

One end-to-end group is off by default and skips with the reason printed:

- `VAJRA_E2E_NETWORK=1` — `registry-presets.e2e.test.mjs` and the install cases in
  `stack-workflows.test.mjs` use the real network registries. The normal suite is
  offline. The registry-presets harness retries a case once, in a fresh fixture,
  only when the install failed on a transient registry response (HTTP 429/5xx) or
  a proxy resolution refusal for a host its preset already allows, and nothing
  outside the preset was denied; a retried case must still pass every check,
  including the refused request to a non-preset host.
