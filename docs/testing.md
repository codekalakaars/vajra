# Running the tests

The tests are `node:test` files that run the real CLI and sandbox in throwaway
projects and homes. You need Linux with bubblewrap and Landlock. Cases whose tool
is missing are skipped with the reason.

**On this page:** [Build first](#build-first) · [Which run](#which-run-to-use) ·
[Full suite](#the-whole-suite) · [One file](#one-file) · [HOME](#the-hermetic-home-rule) ·
[Writing tests](#writing-tests-that-survive-slow-machines) ·
[Speed](#keeping-the-suite-fast) · [Opt-in](#opt-in-gates)

## Build first

Tests import from `dist/`. Build before testing, and **never rebuild while a run
is going**.

```bash
pnpm install
pnpm build:all
```

## Which run to use

From `packages/vajra`:

| When | Command | Runs beside others? |
|------|---------|---------------------|
| While you work | `./scripts/run-suite.sh --changed` | Yes, in a small slot |
| You know the file | `./scripts/run-suite.sh test/status.test.mjs` | Yes, in a small slot |
| Before you call it done | `./scripts/run-suite.sh` | One full run at a time |

`--changed` picks the test files nearest to what changed since the whole suite last
passed in this worktree, uncommitted work included: the changed tests, the tests that
load a changed source, and those named after it. **It is a shortcut, not a proof.**
Most tests start the CLI and can reach any source, so the full suite decides.

- Without such a run it compares with `origin/staging`. `--changed <base>` always
  compares with `base`.
- A full run that fails, is stopped, or tests an older build leaves nothing to
  compare with, and neither does one during which a file was written. A run with another
  Node or kernel does not count either.

**Run the full suite once, when the change is finished and its review is answered.**
Repeat it after that only for a change to what is allowed, hidden or enforced, to
code or test helpers that many parts share, or to the build, or when you cannot tell
what a change reaches. For anything smaller, run `--changed` and name the files that
had failed: CI runs the full suite before a pull request can be merged, unless the
pull request touches only `site/`.

A run of at most 12 named files takes one of **two small slots** on the machine and
runs two files at once. Anything larger, or a pattern, waits for the full lock. So
however many checkouts are testing, at most 4 + 2 × 2 = 8 test files run at once.
A slot is freed when its run ends, even by SIGKILL.

## The whole suite

```bash
cd packages/vajra
./scripts/run-suite.sh
```

**Never run a bare full `node --test`**: parallel full runs starve each other.
`pnpm test` and `pnpm test:all` go through the script too.
The script:

- takes a machine-wide lock, runs at low priority, with
  `VAJRA_TEST_CONCURRENCY` (default 4) and a 300 s per-test timeout;
- if there is no output for `VAJRA_SUITE_IDLE_TIMEOUT` seconds (default 600),
  prints the hung test file and process tree, stops only its own process group
  (SIGKILL after `VAJRA_SUITE_KILL_GRACE_SECONDS`), and exits 124;
- reports leftover processes, temporary folders and cgroups.

`VAJRA_SUITE_COMMAND` replaces the runner, for testing the watchdog.
`VAJRA_DISK_POLL_MS` shortens the 10 s disk poll in tests (under 100 is ignored).

Other packages: `pnpm --filter @codekalakaars/vajra-sandbox test`.

## One file

```bash
./scripts/run-suite.sh test/status.test.mjs      # in a small slot
```

If a test fails only under load, rerun it alone first.

The docs are tested too: `node scripts/check-docs.mjs` checks links, anchors,
paths, flags, commands and the threat-model tests.

## The hermetic-HOME rule

The suite must pass with an empty `HOME`:

```bash
HOME=$(mktemp -d) ./scripts/run-suite.sh
```

- No test reads your real config, cache or agent state, or writes to your home.
- A Rust toolchain may be borrowed read-only, found through `RUSTUP_HOME`,
  `CARGO_HOME` and the like, not `HOME` (`test/support/rust-toolchain.mjs`).
- Display variables are unset. Only `ui-autostart.test.mjs` sets a dummy
  `DISPLAY`, with a fake `xdg-open`.
- `VAJRA_DASHBOARD=0` is set by the runner and the pty fixture, so tests start no
  dashboard; the autostart tests turn it back on.
- A new `vajra-*` folder left in `/tmp`, or in `~/.cache/vajra`, is a bug in the
  test.

## Writing tests that survive slow machines

Each rule comes from a real failure.

| Rule | Why |
|------|-----|
| **Poll with a generous deadline; do not sleep** | A fixed sleep is too short when stalled, or makes a check pass for nothing. See `waitFor` and `until` |
| **Fixed waits only to prove something did not happen** | Name them as such |
| **A deadline raced against a result must not hold the process open**: `delay(ms, undefined, { ref: false })` | The file sits idle for the rest of the deadline, holding a worker. It once cost 53 s in one file |
| Do not rely on timers for ordering | They can fire early; wait until `Date.now()` passes |
| Give timing assertions 10× headroom | They catch pathology, not slowness. Never loosen a security check |
| **One cleanup hook, in order, that cannot skip** | A throwing hook skips the rest: stop processes first, then remove with `removeTree` |
| **Kill only tracked processes, never by name** | Record the start time; a name match can kill your own apps |
| Bound every wait, with an error path | A leaked handle hangs the whole file |
| Prefer `listen(0)`; never a fixed port or a fixed path in `/tmp` | A "free port" can be taken before use, and another checkout may be running the same test |
| Keep socket paths short | About 100 bytes at most; use short temporary `HOME` and `XDG_STATE_HOME` |
| Do not assert on the order of parallel output | It is not deterministic |

Helpers: `test/support/lifecycle.mjs` and `test/support/remove-tree.mjs`.

<details>
<summary>Known remaining weak spots</summary>

Deliberate waits that could pass for nothing under extreme load: negative windows
in `guardrails`, `pty-shell`, `many-sessions`, `restart-command`, `lifecycle` and
`aggregate-disk` tests; the free-port race in `support/lifecycle.mjs`;
unbounded-until-timeout waits in `network-relay` and `view-launch`; and
synchronous removal in `support/run-in-view.mjs`.

</details>

## Keeping the suite fast

The reporter prints each test's time (work at module load is not in it).

- Wait on conditions, not sleeps.
- Put independent cases in one confined session (see `write-matrix.mjs`).
- Use the smallest durations that still prove the behaviour.
- A test knob defaults to the production value and only makes checks more often.
- A slow test is a finding: profile it (see [test-audit.md](test-audit.md)).

## Opt-in gates

`VAJRA_E2E_NETWORK=1` enables `registry-presets.e2e.test.mjs` and the install
cases in `stack-workflows.test.mjs`, which use real registries. The normal suite
is offline. A transient registry error is retried, and what a run could not verify is
skipped with the reason; [ecosystems.md](ecosystems.md#verifying-the-presets-against-the-real-registries)
lists the cases. Every other check must still pass.
