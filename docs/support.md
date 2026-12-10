# Supported systems

Vajra confines files with Landlock, and Landlock gained the controls Vajra relies on in steps. This page says which machines Vajra runs on, what it does on the others, and which combinations have actually been tested. `vajra doctor` is the authority on a given machine: it reports each requirement and exits 1 when Vajra cannot run.

## Requirements

| Requirement | Needed | Checked by Vajra |
|-------------|--------|------------------|
| Linux kernel | 6.2 or later, with `landlock` in the active security modules (`cat /sys/kernel/security/lsm`) | Yes, at every start. Below Landlock ABI 3 Vajra refuses (see below) |
| bubblewrap | Any version that can build the view here; only 0.9.0 has been tested | Yes, `vajra doctor` builds a test view and a test network namespace |
| User namespaces | Allowed for `bwrap`. Ubuntu 24.04 and later need an AppArmor profile for it | Yes, `vajra doctor --fix` offers the profile |
| Node | 22 or later to run; the suite has been run on Node 24 only | No |
| CPU | x86-64 is tested on the development machine. The seccomp filter has per-architecture syscall tables and tests for x86-64 and arm64, and the native code is compile-checked for `aarch64-unknown-linux-gnu`; the first full arm64 run on CI is pending (see below) | No |

Vajra is Linux only. On any other operating system it refuses to start.

## Landlock ABI and kernels

| ABI | First kernel | What it adds that Vajra uses |
|-----|--------------|------------------------------|
| 1 | 5.13 | file read, write, create and remove rights |
| 2 | 5.19 | `REFER`: moving or hard-linking a file between directories |
| 3 | 6.2 | `TRUNCATE`: restricting `truncate(2)` and `O_TRUNC` |
| 4 | 6.7 | TCP port rules (Vajra does not rely on them; the network namespace does the work) |

Vajra needs ABI 3 because of what the earlier ABIs cannot do. Before ABI 3 a process that may read a file can still empty it with `truncate(2)`, so a project the policy says is read-only is not truly read-only. Before ABI 2 a cross-directory move is always refused, which breaks tools such as `cargo` and `git`.

Typical default kernels, to give a sense of the boundary (this is general distribution knowledge, not something Vajra tests; some distributions also ship kernels without Landlock in the active modules, so always check with `vajra doctor`):

| System | Typical default kernel | Landlock ABI | Vajra |
|--------|------------------------|--------------|-------|
| Ubuntu 24.04 | 6.8 | 4 | runs (this is where Vajra is developed and tested) |
| Ubuntu 22.04 | 5.15, or 6.5+ with the HWE kernel | 1 to 3, depending on kernel and whether Landlock is enabled | refused on 5.15; runs on an HWE kernel with Landlock enabled |
| Debian 12 | 6.1 | 2 | refused |
| Debian 13, recent Fedora, Arch | 6.12 or later | 6 or later | runs |
| RHEL 9 and clones | 5.14 | 1 or none | refused |

## What Vajra does on a kernel below the floor

Vajra **refuses**. It prints why, before it creates a proxy, a cache or an agent state folder, and exits with 125:

```
vajra: will not run: this kernel has Landlock ABI 2, and Vajra needs ABI 3 (Linux 6.2 or later) to enforce every right. kernel supports Landlock ABI 2 only: truncate restrictions are not enforced. On this kernel a read-only project is not truly read-only, so Vajra refuses instead of running a weaker sandbox. Upgrade the kernel, or set VAJRA_ALLOW_DEGRADED=1 to run anyway knowing that. `vajra doctor` shows the details.
```

The refusal applies to the plain `vajra` shell, `vajra run`, the direct agent commands, and the guard itself. A kernel with no Landlock at all (the `unsupported` state) is refused with no way around it, because there is nothing to enforce.

### The opt-in

For a kernel that enforces Landlock partly, set `VAJRA_ALLOW_DEGRADED=1` in the environment of the `vajra` command. Vajra then runs, and prints `vajra: warning: DEGRADED SANDBOX ...` once at startup naming what is not enforced. Only the exact value `1` counts. It is deliberately not a key in `.vajra.json`: the policy file is project content, and the decision to accept a weaker sandbox belongs to the person starting Vajra. In a filtered `env` policy the opt-in still reaches Vajra's inner guard, because the outer process passes it down as one of Vajra's own variables.

What stays unenforced in that mode is whatever the older ABI cannot restrict: on ABI 2 and below, truncating files (so a read-only project can be emptied by a command that can read it), and on ABI 1 also moving files between directories. The view and the seccomp filter still apply.

## What has been tested

| Environment | Result | Who ran it |
|-------------|--------|------------|
| Ubuntu 24.04, kernel 6.8.0-136, Landlock ABI 4, bubblewrap 0.9.0, Node 24.16, x86-64 | The whole suite passes: 836 TypeScript, 43 sandbox, 32 native and 97 Rust tests | The development machine, by hand |
| The same machine with the Landlock ABI **simulated** at 0, 1 and 2 | Refusal, opt-in and doctor paths verified by `packages/vajra/test/enforcement.test.mjs` | The test suite; the simulation can only lower the ABI |
| GitHub runner `ubuntu-24.04`, kernel 7.0.0-1020-azure, Landlock ABI 8, Node 24, x86-64 | `vajra doctor` ready. The full suite has not yet run there: the first run stopped at a Clippy error, since fixed | CI, commit 652a3e5 |
| GitHub runner `ubuntu-24.04`, kernel 7.0.0-1018-aws, Landlock ABI 8, Node 22.23, x86-64 | `vajra doctor` ready. 836 TypeScript tests: 835 pass, 0 fail, 1 skipped (bun is not installed) | CI, commit 652a3e5 |
| GitHub runner `ubuntu-22.04`, kernel **6.8.0-1073-azure** (not the stock 5.15), Landlock ABI 4, Node 24, x86-64 | `vajra doctor` ready. 836 tests: 834 pass, 1 skipped (bun), **1 failed**: the pip cache test, which depends on the pip version. The other pip, npm, pnpm, yarn, go and cargo cache tests pass | CI, commit 652a3e5 |
| GitHub runner `ubuntu-24.04-arm`, kernel 7.0.0-1020-azure, Landlock ABI 8, Node 24, **arm64** | `vajra doctor` ready. 836 tests: 832 pass, 0 fail, 4 skipped: bun, and the three seccomp tests, which then called syscalls only by their x86-64 numbers. The seccomp tests now have per-architecture syscall tables for x86-64 and arm64 and run on the CI arm64 runner; the first result is pending | CI, commit 652a3e5 (skips recorded then) |
| Any other system | Not tested | |

Two things these runs do **not** show. First, the "Ubuntu 22.04" runner runs a 6.8 kernel, so it says nothing about a stock 22.04 machine (kernel 5.15), which Vajra refuses. Second, no run exercised a kernel with Landlock ABI 3 or lower for real; that path is covered only by the simulated tests above.

The continuous-integration workflow in `.github/workflows/ci.yml` runs the suite on Ubuntu 24.04 and on a matrix of other runners that are allowed to fail while their results are being collected. It fails when Vajra cannot confine on the runner, and when a Vajra test is skipped for any reason other than an optional tool being absent, so a green run means the sandbox was exercised. The seccomp raw-syscall tests run on both x86-64 and arm64 runners; they skip only when perl is not installed or the machine cannot confine.

## Simulating an older kernel

The environment variable `VAJRA_TEST_LANDLOCK_ABI=<n>` makes Vajra behave as if the kernel had Landlock ABI `n`, to try the refusal and opt-in paths on a capable machine. It can only lower the ABI: a value at or above the real one is ignored, so it cannot make a sandbox look stronger. It changes what Vajra decides, not what the kernel enforces. It is for tests and documentation, not for production use.
