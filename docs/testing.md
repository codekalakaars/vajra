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

## Opt-in gates

Two end-to-end groups are off by default and skip with the reason printed:

- `VAJRA_E2E_NETWORK=1` — `registry-presets.e2e.test.mjs` and the install cases in
  `stack-workflows.test.mjs` use the real network registries. The normal suite is
  offline. The registry-presets harness retries a case once, in a fresh fixture,
  only when the install failed on a transient registry response (HTTP 429/5xx) or
  a proxy resolution refusal for a host its preset already allows, and nothing
  outside the preset was denied; a retried case must still pass every check,
  including the refused request to a non-preset host.
- `VAJRA_E2E_T3=1` — `t3-e2e.test.mjs` starts a real T3 Code server and makes real,
  tiny model calls, so it needs a T3 install (`VAJRA_E2E_T3_BIN` or `t3` on PATH) and
  signed-in agents. See `docs/t3-integration.md`, “End-to-end check”.
