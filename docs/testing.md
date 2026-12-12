# Running the tests

The tests are `node:test` files that run the real CLI and sandbox in throwaway
projects and homes. You need Linux with bubblewrap and Landlock. Cases whose tool
is missing are skipped with the reason.

**On this page:** [Build first](#build-first) · [Full suite](#the-whole-suite) ·
[One file](#one-file) · [HOME](#the-hermetic-home-rule) ·
[Writing tests](#writing-tests-that-survive-slow-machines) ·
[Speed](#keeping-the-suite-fast) · [Opt-in](#opt-in-gates)

## Build first

Tests import from `dist/`. Build before testing, and **never rebuild while a run
is going**.

```bash
pnpm install
pnpm build:all
```

## The whole suite

```bash
cd packages/vajra
./scripts/run-suite.sh
```

**Never run a bare full `node --test`**: parallel full runs starve each other.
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
node --test --test-timeout=300000 test/status.test.mjs
./scripts/run-suite.sh test/status.test.mjs      # under the same lock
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
| Do not rely on timers for ordering | They can fire early; wait until `Date.now()` passes |
| Give timing assertions 10× headroom | They catch pathology, not slowness. Never loosen a security check |
| **One cleanup hook, in order, that cannot skip** | A throwing hook skips the rest: stop processes first, then remove with `removeTree` |
| **Kill only tracked processes, never by name** | Record the start time; a name match can kill your own apps |
| Bound every wait, with an error path | A leaked handle hangs the whole file |
| Prefer `listen(0)` | A "free port" can be taken before use |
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
is offline. A transient registry error is retried once, and every check must still
pass.
