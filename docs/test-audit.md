# Test-suite audit: making the suite fast without losing protection

Date: 2026-12-12. Machine: 12-core Linux (kernel 6.8.0, Node v24.16.0).
Baseline branch: `dev-workflow` at `bf7ed52` (audit branch `test-suite-audit`).

## How the baseline was measured

- Built once with `pnpm build:all` (Turbo cache hit), then ran the full suite once via
  `packages/vajra/scripts/run-suite.sh` from `packages/vajra` (concurrency 4, spec reporter).
- Result: **194.98 s** runner duration (`duration_ms`), 1860 tests, 1829 pass, 0 fail,
  31 skipped. Sum of per-test durations: 592.9 s (tests in one file run sequentially,
  4 files at a time), so wall time is utilisation/imbalance, not just total work.
- Per-test durations are the spec reporter's. Test-to-file mapping is by matching each
  reported name against `test(...)` names/templates in the sources; 18 tests (10.3 s,
  mostly loop-generated names in `many-sessions`/`pty-shell`/`user-config`) did not map.
- Caveat: work done at module load is not in any test duration. `write-matrix.test.mjs`
  runs one batched shell per folder kind at load: 10.0 s wall alone, 0.05 s summed test time.

## Slowest tests (baseline)

| s | test |
|---:|---|
| 26.70 | two sessions under their own caps but over the aggregate: the largest stops 124, the smaller completes |
| 13.76 | a SIGKILLed session record is swept by the next session and no longer counted |
| 13.44 | two sessions whose growth stays under the aggregate both complete untouched |
| 13.40 | a session with the disk cap disabled publishes no record and is counted by nobody |
| 11.41 | the policy vajra init proposes lets output folders be replaced and keeps the rest of the project pinned |
| 8.88 | buildBugreport with fakes: doctor sentinels are scrubbed and the session cap cuts with a note |
| 8.77 | suite watchdog: a hung runner is named, its tree dumped, its group terminated, exit 124 |
| 8.54 | go: test, edit, test, new file and go build output succeed under the default policy |
| 6.65 | two busy loops and 150 MiB for six seconds do not trip the default limits |
| 6.61 | with nothing but the hog to stop, the session is stopped with exit 124 |
| 6.46 | common developer commands keep working in the allowlisted view |
| 6.45 | a memory hog is warned about, then its branch is stopped, and the session carries on |
| 6.42 | a flag wins over the user configuration overload limits |
| 6.41 | python: venv, test, edit, test, new file and bytecode output succeed under the default policy |
| 6.38 | a marker whose pid was reused is dead, and a live one is kept; a second session sees the first one's file |
| 6.25 | a create root keeps every name that existed at launch, at any depth, against remove, rename, replace, link and exchange |
| 5.05 | why agrees with a real confined cat or ls for representative paths outside and inside the project |
| 5.01 | a disk scan that cannot run or cannot finish measures null, never a guessed zero |
| 4.66 | seccomp: the rest of the deny list is refused on the real kernel |
| 4.37 | the same work warns and is acted on under --max-memory 100M with a 2s grace |
| 4.36 | the user floor beats a loosening .vajra.json overload in a real session |
| 4.03 | suite watchdog: SIGTERM to the script cleans up the run group and exits 143 |
| 3.94 | `vajra why`, `vajra status` and `vajra doctor` say that an untrusted file's looser keys are being ignored |
| 3.92 | a quiet session records nothing about overload, and --no-overload-guard is accepted |
| 3.71 | a flag wins over the configured disk cap, and --max-disk 0 turns a configured cap off |
| 3.60 | pty: SIGTERM to a plain vajra shell ends the session (bash ignores SIGTERM) |
| 3.51 | a session past a configured tiny disk cap exits 124 and the breach is recorded; under the cap it completes |
| 3.38 | the user floor beats a loosening .vajra.json limits in a real session |
| 3.20 | doctor prints one Config row: not present, valid, and the refusal reason |
| 2.93 | 5. stop all while sessions are starting and ending: no hang, no wrong signal, no stale sockets |
| 2.86 | a create root in commit mode keeps the pinned git control files and the .git folder |
| 2.82 | docs checker: the real tree has no findings |
| 2.82 | an agent that forks a background process and exits ends the session and takes the background process down |
| 2.72 | trace: verdicts stop at the distinct-denied cap and the record says so |
| 2.70 | a real session records its rules; status and the dashboard say when the file moves on, and restart clears it |
| 2.64 | status and the dashboard list show the level while it lasts |
| 2.60 | 3. a policy edit through one session's control socket is seen by its siblings, and only a named restart picks it up |
| 2.57 | SIGINT and SIGHUP to vajra run end the session just as SIGTERM does |
| 2.56 | a hidden path's rebuilt parent beneath a create folder cannot be removed, replaced or written |
| 2.55 | per-agent separation: one file gives claude, opencode and codex different network, env and preset |

## Slowest files by summed test durations (baseline)

| s | tests | file |
|---:|---:|---|
| 67.67 | 13 | aggregate-disk.test.mjs |
| 30.94 | 18 | write-forms.test.mjs |
| 25.37 | 32 | cli-matrix.test.mjs |
| 24.86 | 26 | user-config.test.mjs |
| 22.14 | 27 | run-command.test.mjs |
| 21.98 | 28 | headless.test.mjs |
| 20.06 | 5 | overload-session.test.mjs |
| 18.70 | 33 | project-trust.test.mjs |
| 18.67 | 15 | pty-shell.test.mjs |
| 18.34 | 8 | stack-workflows.test.mjs |
| 15.64 | 11 | limits.test.mjs |
| 15.51 | 19 | policy-trust.test.mjs |
| 15.24 | 3 | suite-watchdog.test.mjs |
| 13.19 | 14 | guardrails.test.mjs |
| 13.04 | 9 | lifecycle.test.mjs |
| 12.69 | 6 | overload-config.test.mjs |
| 11.80 | 8 | many-sessions.test.mjs |
| 11.02 | 2 | overload-quiet.test.mjs |
| 10.89 | 10 | bugreport.test.mjs |
| 10.41 | 30 | guard.test.mjs |
| 9.14 | 10 | view-invisible.test.mjs |
| 8.90 | 36 | workflow.test.mjs |
| 8.20 | 19 | caches.test.mjs |
| 7.69 | 15 | why.test.mjs |
| 7.26 | 11 | shell-agents.test.mjs |
| 6.57 | 9 | loopback-forward.test.mjs |
| 6.56 | 7 | restart-command.test.mjs |
| 5.69 | 19 | linked-worktree.test.mjs |
| 5.62 | 6 | activity-trace.test.mjs |
| 5.59 | 13 | session-name.test.mjs |

Distribution: 1568 tests < 0.5 s, 157 at 0.5–1 s, 75 at 1–2 s, 42 at 2–5 s, 13 at 5–10 s, 5 over 10 s.
Almost all wall time is a short head: the top 5 tests are 67 s, all in one file.

## Files dominated by one mechanism

- `aggregate-disk.test.mjs` (67.7 s): the 4 real-session tests wait out the production 10 s
  disk-poll tick (writers sleep 13–26 s). The unit tests in the same file are milliseconds.
- `bugreport.test.mjs` (8.9 s of 10.9 s in one test): quadratic URL-password redaction regex
  on the fake session's 64 KiB unbroken run. CPU profile: 6935/7113 samples in that regex.
  This is a production defect the test exposed, not test overhead.
- `suite-watchdog.test.mjs` (15.2 s for 3 tests): `run-suite.sh` scans `/proc` with a `cat`
  subshell per pid (361 pids here); a clean fake exit takes 3.4 s, ~3 s of it in cleanup scans.
- `guardrails.test.mjs` disk-scan test (5.0 s): the fake slow `du` is `sleep 5` under a shell,
  so killing `du` leaves `sleep` holding the stdout pipe until it exits.
- `policy-trust.test.mjs` marker test (6.4 s): the first session literally `sleep 6` while the
  second starts; the test then awaits the full sleep.
- `overload-*.test.mjs`: hog tests are bounded by the guard's 2 s sample interval plus the
  configured grace (3 s in `overload-session`), so each warn-then-act cycle costs ~6 s.
- `write-forms.test.mjs` init-proposal test (11.4 s): one confined launch per pinned command
  (9) plus one per ecosystem output folder (~20).
- `view-invisible.test.mjs` common-commands test (6.5 s): one confined launch per command (~22).
- `why.test.mjs` agreement test (5.1 s): one confined `vajra run` per path (10), plus one
  `vajra why` spawn per path.
- `stack-workflows.test.mjs` go/python cases (8.5 s / 6.4 s): real toolchain work (go test ×2 +
  build, venv creation + pytest). Already one launch per case; not sleep-bound.
- `cli-matrix.test.mjs` (25.4 s) and `user-config.test.mjs` (24.9 s): hundreds of sequential
  `spawnSync` CLI processes (~80–200 ms of Node startup each). No sleeps; the cost is process starts.

## Fixed sleeps and polling inventory

158 sleep/timer-looking lines in tests. Most are deadline polls (short interval, generous
deadline), which is the documented pattern in `docs/testing.md`. The fixed waits that cost
real time are the ones listed above, plus the negative windows already catalogued in
`docs/testing.md` ("Remaining, deliberately windowed"), which this audit keeps: proving a
negative ("did not restart", "nothing removed") needs a bounded window, and shrinking it
risks flakes under load. Production timers the e2e tests must outwait: disk poll 10 s
(`DISK_POLL_MS`), process poll 2 s, overload sample 2 s, breach SIGKILL escalation 3 s
(`shell.ts`), doctor probe timeouts 400–500 ms.

## Many sandboxes / processes

`workflow.test.mjs` (56 spawn/run sites), `write-forms`, `caches`, `ecosystems`, `guard`,
`linked-worktree`, `git-config-scrubbed-view`, `view-invisible`, `view-launch`,
`network-isolation` and `cli-matrix` start the most confined sessions/processes per test.
`write-matrix` is the model already in the tree: one launch per kind, all cells as markers.
Every `runInView` also makes and removes a throwaway home (`mkdtemp` + `rmSync`) per launch.
No test rebuilds the same expensive fixture repeatedly in a way that dominates: fixtures
are per-test `mkdtemp` trees (milliseconds), except `write-matrix`'s at load (above).

## The 31 skipped tests (baseline, this machine)

- 19 opt-in network tests: `registry-presets.e2e` (13 presets), `ecosystem-compat.e2e`
  go/python (2), `stack-workflows` network installs (4). Reason: `VAJRA_E2E_NETWORK=1` is off;
  they run in their own CI job. Legitimate, keep.
- 10 tool-not-installed tests in `ecosystems.test.mjs`: composer, deno, dotnet, bundle, gradle,
  mvn, dart, mix, cabal, zig. Reason: tool absent on this machine; they run where installed.
- 2 completion tests: zsh and fish shells not installed (`completion.test.mjs`).

No skip found that is permanently unreachable on Linux: the conditional skips are
bubblewrap/Landlock probes, missing tools, `rawCalls` (raw-syscall helper), and the opt-ins.

## Old / removed-feature tests

- No `darwin`/`macos`/`seatbelt`/`opencode-broker`/T3 references remain in tests.
- `agy`/`antigravity` appear only as *removed* agents: tests assert they are unknown
  (`guard-agents`, `cli-matrix`, `doctor`, `network-policy`, `session-resume`, `user-config`,
  `shell-agents`, `run-command`). These are regressions for the removal, several are
  millisecond unit tests, and one (`run-command`) also proves the generic run path still
  runs a binary of that name confined. KEEP.
- No dead helpers in `test/support`: every file has users, and the apparently unused
  exports (`pageErrors`, `ptyHelper`, `findRustToolchain`, `operationsFor`) are used
  inside their own module.

## Classification

KEEP = unique protection (confinement, documented behaviour, or regression). Every file
not listed as SPEED UP is KEEP, including all files that prove a `docs/threat-model.md` row
(`guard`, `guard-project-policy`, `workflow`, `write-forms`, `write-matrix`, `view-invisible`,
`env-policy`, `network-*`, `loopback-*`, `abstract-socket`, `cgroup`, `enforcement`,
`bwrap-resolution`, `policy-trust`, `project-trust`, `user-config`, `git-config-scrub*`,
`fd-inheritance`, `host-session-env`). The per-file table below is the full file list.

| file | class |
|---|---|
| abstract-socket.test.mjs | KEEP |
| activity-export.test.mjs | KEEP |
| activity-log.test.mjs | KEEP |
| activity-retention.test.mjs | KEEP |
| activity-trace.test.mjs | KEEP |
| activity.test.mjs | KEEP |
| agent-override.test.mjs | KEEP |
| aggregate-disk.test.mjs | SPEED UP |
| bugreport.test.mjs | SPEED UP (production regex, see below) |
| bwrap-resolution.test.mjs | KEEP |
| caches.test.mjs | KEEP |
| cgroup.test.mjs | KEEP |
| cli-matrix.test.mjs | KEEP (parallelisation deferred, see unsure) |
| cli-options.test.mjs | KEEP |
| compile-cache.test.mjs | KEEP |
| completion.test.mjs | KEEP |
| config-network-allow.test.mjs | KEEP |
| control-dir.test.mjs | KEEP |
| docs-check.test.mjs | KEEP |
| doctor-fix.test.mjs | KEEP |
| doctor-hardening.test.mjs | KEEP |
| doctor-rows.test.mjs | KEEP |
| doctor.test.mjs | KEEP |
| ecosystem-compat.e2e.test.mjs | KEEP |
| ecosystems.test.mjs | KEEP |
| enforcement.test.mjs | KEEP |
| env-policy.test.mjs | KEEP |
| fd-inheritance.test.mjs | KEEP |
| file-denials.test.mjs | KEEP |
| git-config-scrub.test.mjs | KEEP |
| git-config-scrubbed-view.test.mjs | KEEP |
| guard-agents.test.mjs | KEEP |
| guard-policy.test.mjs | KEEP |
| guard-project-policy.test.mjs | KEEP |
| guard.test.mjs | KEEP |
| guardrails.test.mjs | SPEED UP |
| headless.test.mjs | KEEP |
| host-session-env.test.mjs | KEEP |
| hostile-names.test.mjs | KEEP |
| init-workspaces.test.mjs | KEEP |
| init.test.mjs | KEEP |
| learn.test.mjs | KEEP |
| lifecycle.test.mjs | KEEP |
| limits.test.mjs | KEEP |
| linked-worktree.test.mjs | KEEP |
| live-session.test.mjs | KEEP |
| loopback-forward.test.mjs | KEEP |
| loopback-hardening.test.mjs | KEEP |
| manpage.test.mjs | KEEP |
| many-sessions.test.mjs | KEEP |
| network-default-hardening.test.mjs | KEEP |
| network-default.test.mjs | KEEP |
| network-isolation.test.mjs | KEEP |
| network-learn.test.mjs | KEEP |
| network-policy.test.mjs | KEEP |
| network-proxy.test.mjs | KEEP |
| network-relay.test.mjs | KEEP |
| option-placement.test.mjs | KEEP |
| overload-config.test.mjs | KEEP |
| overload-guard.test.mjs | KEEP |
| overload-quiet.test.mjs | KEEP (workload is the point; see unsure) |
| overload-session.test.mjs | SPEED UP |
| overload.test.mjs | KEEP |
| page-runtime.test.mjs | KEEP |
| panel-activity.test.mjs | KEEP |
| panel-base-network.test.mjs | KEEP |
| control-live.test.mjs | KEEP |
| panel-network-page.test.mjs | KEEP |
| panel-network.test.mjs | KEEP |
| panel-rights.test.mjs | KEEP |
| control-server.test.mjs | KEEP |
| platform-processes.test.mjs | KEEP |
| policy-drift.test.mjs | KEEP |
| policy-history.test.mjs | KEEP |
| policy-trust.test.mjs | SPEED UP |
| project-trust.test.mjs | KEEP |
| pty-shell.test.mjs | KEEP |
| quiet-startup.test.mjs | KEEP |
| refer.test.mjs | KEEP |
| registry-presets.e2e.test.mjs | KEEP |
| release-scripts.test.mjs | KEEP |
| restart-command.test.mjs | KEEP |
| restart-preview.test.mjs | KEEP |
| run-command.test.mjs | KEEP |
| security-review.test.mjs | KEEP |
| session-change.test.mjs | KEEP |
| session-launch.test.mjs | KEEP |
| session-name.test.mjs | KEEP |
| session-notice.test.mjs | KEEP |
| session-resume-hardening.test.mjs | KEEP |
| session-resume.test.mjs | KEEP |
| session-summary-hardening.test.mjs | KEEP |
| session-summary.test.mjs | KEEP |
| shell-agents.test.mjs | KEEP |
| snapshot-scope.test.mjs | KEEP |
| stack-workflows.test.mjs | KEEP |
| startup-routing.test.mjs | KEEP |
| state-in-project.test.mjs | KEEP |
| status.test.mjs | KEEP |
| suite-watchdog.test.mjs | SPEED UP |
| teardown-robust.test.mjs | KEEP |
| terminal-denials.test.mjs | KEEP |
| trace-default.test.mjs | KEEP |
| ui-control.test.mjs | KEEP |
| ui-single.test.mjs | KEEP |
| ui-timeline.test.mjs | KEEP |
| ui.test.mjs | KEEP |
| user-config.test.mjs | KEEP |
| view-invisible.test.mjs | SPEED UP |
| view-launch.test.mjs | KEEP |
| view-plan.test.mjs | KEEP |
| why.test.mjs | SPEED UP |
| workflow.test.mjs | KEEP |
| write-forms.test.mjs | SPEED UP |
| write-matrix.test.mjs | KEEP |
| write-names.test.mjs | KEEP |

## REMOVE / MERGE candidates

None proposed for removal. No two tests share a name (exact-duplicate scan: 0), no test
targets only a removed feature (above), and the expensive tests each carry a distinct
confinement or precedence assertion. Removing any of them would need naming a stronger
covering test, and none qualifies: the overlaps checked (`limits` vs `guardrails` disk
caps, `project-trust` vs `policy-trust`, `caches` vs `ecosystems` tool rows) are
different layers (unit rule vs e2e precedence vs per-tool env), not duplicates.
Merges are done instead as *launch batching* (several independent cases in one confined
session, one assertion per case preserved): `view-invisible` common commands, the
confined side of `why` agreement, and `write-forms` init-proposal output folders.

## Unsure (kept, listed for a human)

- `cli-matrix.test.mjs` parallelisation: running its ~300 sequential CLI spawns 4-wide
  would save roughly 15 s of CPU wall, but `refuses()` snapshots the whole fixture tree
  around every case; parallel cases in one fixture would weaken that check unless each
  case got its own fixture. Left sequential.
- Raising `VAJRA_TEST_CONCURRENCY` above 4: on this 12-core machine 4 sequential files use
  ~4 cores, so 6–8 would cut wall time, but the default is a shared-machine safety choice
  (see `run-suite.sh` header) and timing-sensitive tests are tuned for 4. Not changed.
- `overload-session` quiet-session `sleep 3` (3.9 s) overlaps `overload-quiet`'s busy-work
  false-positive check; kept because idle-vs-busy are different false-positive modes and
  the idle session also checks the recorded `meta.overload` absence.
- `suite-watchdog` idle timeout of 3 s in the fake-runner test: kept at 3 s (with the
  `/proc` scan fix it is now the floor, not the overhead); 1 s would race a loaded machine.
- `overload-quiet` six-second busy workload under defaults: kept at 6 s (three guard
  samples); shortening it would weaken the no-false-trip proof for a ~2 s saving.
- `headless` per-signal forwarding tests and `run-command` agent-state tests: each case
  already is one launch; merging cases into one test would save only fixture setup.
- `headless.test.mjs` fixture cleanup is a plain `rmSync` (not the retrying `removeTree`):
  the second verification run's leftover check reported one `vajra-headless-*` temp directory
  (report only; its process was gone, the directory was removed afterwards). Intermittent —
  not seen in the baseline or first verification run — and a cleanup race to fix in that
  fixture, not a failure.

## Verification (after the changes)

Two full runs via `scripts/run-suite.sh`, same machine and commands as the baseline, no rebuild
between them:

| run | runner duration | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|---:|
| baseline | 194.98 s | 1860 | 1829 | 0 | 31 |
| after, run 1 | 159.09 s | 1860 | 1829 | 0 | 31 |
| after, run 2 | 160.74 s | 1860 | 1829 | 0 | 31 |

Summed per-test durations: 592.9 s -> 472.5 s (run 1). No test was removed and none weakened:
1860 tests and the same 31 skips in every run, and the two after-runs agree (no new flakes;
the run-2 leftover temp directory above is the report-only fixture cleanup race).

Biggest per-test wins (baseline -> after run 1, both in-suite under load):

| s before | s after | test |
|---:|---:|---|
| 26.70 | 1.30 | aggregate-disk: largest grower stops 124, smaller completes |
| 13.76 | 1.18 | aggregate-disk: SIGKILLed record swept by the next session |
| 13.44 | 0.99 | aggregate-disk: both under the aggregate complete untouched |
| 13.40 | 0.48 | aggregate-disk: disabled cap publishes no record |
| 11.41 | 3.16 | write-forms: init proposal lets output folders be replaced |
| 8.88 | 0.04 | bugreport: buildBugreport with fakes (quadratic regex fix) |
| 8.77 | 3.80 | suite-watchdog: hung runner named and terminated, exit 124 |
| 6.46 | 1.51 | view-invisible: common developer commands keep working |
| 6.45 | 4.40 | overload-session: memory hog warned, branch stopped, shell spared |
| 6.61 | 4.28 | overload-session: nothing but the hog, session stops 124 |
| 6.38 | 0.82 | policy-trust: reused-pid marker dead, second session sees first's file |
| 5.05 | 1.74 | why: agrees with a real confined cat or ls |
| 5.01 | 0.21 | guardrails: disk scan that cannot finish measures null |

Slowest files after (summed test durations, run 1; same mapping method as the baseline):

| s | tests | file |
|---:|---:|---|
| 25.88 | 26 | user-config.test.mjs |
| 25.50 | 32 | cli-matrix.test.mjs |
| 23.41 | 18 | write-forms.test.mjs |
| 21.89 | 27 | run-command.test.mjs |
| 18.90 | 28 | headless.test.mjs |
| 18.60 | 15 | pty-shell.test.mjs |
| 17.63 | 8 | stack-workflows.test.mjs |
| 17.57 | 33 | project-trust.test.mjs |
| 15.32 | 5 | overload-session.test.mjs |
| 14.45 | 6 | overload-config.test.mjs |

The remaining head is sequential CLI process starts (`cli-matrix`, `user-config`,
`run-command`, `headless` — see the unsure list) and real toolchain work
(`stack-workflows`), not sleeps. `node scripts/check-docs.mjs` from `packages/vajra` passes
(exit 0; the two threat-model notes it prints are the pre-existing allowed ones). No workflow
files were touched, so `check-workflows.mjs` was not needed, and no man-page source changed.

## Follow-up, 2026-12-22: why the suite got slow again, and how many workers

Same 12-core machine, 139 files at `1ba377c`. Other work was going on beside the later runs, so
read the times as approximate.

| Run | Duration | Highest load | Time some task waited for a CPU |
|---|---:|---:|---:|
| Before, 4 workers | 270 s | 8 | 8% |
| Leaked timers fixed, 4 workers | 222 s | 11 | 7% |
| Leaked timers fixed, 8 workers | 222 s | 20 | 27% |

- **Leaked timers.** `Promise.race([exited, delay(60_000)])` left the timer running after the
  process had exited, so the test file idled until it fired and held a worker. `init` took 61 s
  for 3 s of work; it now takes 8 s. `pty-shell` went from 61 s to 33 s, `ui-autostart` from 75 s
  to 53 s and `ui-server` from 27 s to 15 s. No assertion changed.
- **Workers.** Eight are no faster than four and nearly double the load, so the default stays 4.
- **Small runs** no longer wait for a full one: see [testing.md](testing.md#which-run-to-use).
