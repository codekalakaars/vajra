# Supported systems

Run `vajra doctor`: it checks your machine and exits 1 if Vajra cannot run.

**On this page:** [Support promise](#support-promise-for-003) ·
[Requirements](#requirements) · [Kernels](#landlock-abi-and-kernels) ·
[Old kernels](#what-vajra-does-on-a-kernel-below-the-floor) ·
[Installing](#installing-without-a-build-toolchain) ·
[State files](#state-files-and-upgrades) · [Testing](#what-has-been-tested)

## Support promise for 0.0.3

0.0.3 is the third public release of the CLI, and it is experimental.

### Supported

| Area | What |
|------|------|
| Platform | Linux with glibc, x86-64 or arm64, kernel 6.2+ with Landlock enabled. x86-64 is the primary tested platform; arm64 has CI evidence |
| Tools | `bubblewrap` (only 0.9.0 measured, no version floor), Node 22.13+; building also needs pnpm and Rust |
| Agents | Claude Code, OpenCode, Codex, with their measured [host lists](agent-hosts.md). Other hosts are allowed by adding `host:443` |
| Ecosystems (measured) | Node (npm, pnpm; yarn and bun via the npm preset), Python pip, Go, Rust (`cargo fetch`), Maven and Gradle (Maven Central; the Gradle plugin portal is not proven enough), Composer, Deno, C/C++ with make or cmake. See [ecosystems.md](ecosystems.md) |
| CLI | Every command in [cli.md](cli.md), explicit policy files (`--policy`), your configuration, the dashboard, restricted networking and loopback, read-only Git with opt-in commit mode, activity and permissions records, [session settings](settings.md), [command rules](command-rules.md), pasting an image (off by default), overload protection and disk caps |

### Experimental

These may change or be removed without notice.

- **Helpers.** Claude hands a task to OpenCode, Codex or another Claude, or OpenCode
  to Codex or Claude, in a sandbox of its own, within limits you choose in the
  [dashboard](dashboard.md#helpers) or with [`--delegate`](cli.md#handing-a-task-to-a-helper).
- **cgroup2 kernel limits.** Automatic where your machine delegates a cgroup to
  you (usual on systemd; `vajra doctor` reports it), or with `--cgroup-dir`.
  Limits processes by default, and memory and CPU only if you set them. Never
  disk, and no total across sessions. `--no-cgroup` turns it off.
- **`VAJRA_ALLOW_DEGRADED=1`** on Landlock ABI 1 or 2.
- **Ecosystems documented but not verified here:** uv, .NET, Ruby, Dart/Flutter,
  Elixir, Haskell, Swift, Zig. Zig also ignores `HTTPS_PROXY`.

### Unsupported

- Windows, musl, other architectures: refused, never run unconfined.
- Kernels below 6.2 (Landlock ABI 3), or without Landlock enabled.
- The Antigravity (`agy`) agent was removed. `vajra run -- agy …` still runs it
  like any command, with no agent state.
- Restricted networking beyond exact `host:443`: no wildcards, IPs, other ports,
  UDP or QUIC. `--network open` shares the host network.

## Requirements

| Requirement | Needed | Checked |
|-------------|--------|---------|
| Linux kernel | 6.2+, `landlock` listed in `/sys/kernel/security/lsm` | At every confined start. `doctor`, help and `why` still run |
| bubblewrap | Any version that can build the view | `vajra doctor` builds a test view and network namespace |
| User namespaces | Allowed for `bwrap`. Ubuntu 24.04+ may need an AppArmor profile | `vajra doctor --fix` offers it |
| Node | 22+ | Before anything loads (exit 125) |
| User | Non-root. Root is refused (125) unless `VAJRA_ALLOW_ROOT=1`, for a disposable container | At every confined start |
| CPU | x86-64 tested; arm64 passed in CI at commit `7dac518` (2026-12-10), a historical result | Not checked |

On a system that is not Linux, or with Node older than 22, Vajra says so and
exits 125.

### Which bubblewrap Vajra runs

`bwrap` builds the whole sandbox, so Vajra never trusts the first one on `PATH`:
a repository can put its own there. It tries, in order:

1. `VAJRA_BWRAP` (absolute path, from your environment only). If it fails the
   checks, the launch is refused.
2. `/usr/bin`, `/bin`, `/usr/local/bin`, NixOS, `/usr/sbin`, Homebrew on Linux.
3. `PATH` entries, so a nix profile or `~/.local/bin` install works.

**A candidate is refused** if it:

- is inside the project;
- is not a regular executable;
- is not owned by root or you (a rootless container, where host-root files show
  as uid 65534, also accepts those);
- is group- or world-writable;
- has a parent folder that is world-writable, or group-writable by a group that
  is not yours in a folder you do not own (a sticky folder like `/tmp` is fine).

If none passes, the launch refuses (125) naming the path, the reason and the
fix. The chosen file is resolved once, used everywhere, and re-checked before it
runs. Tested in `packages/vajra/test/bwrap-resolution.test.mjs`.

## Landlock ABI and kernels

| ABI | Kernel | What Vajra uses it for |
|-----|--------|------------------------|
| 1 | 5.13 | Read, write, create, remove |
| 2 | 5.19 | Moving files between folders |
| 3 | 6.2 | Blocking `truncate` (**required**) |
| 4 | 6.7 | TCP rules (not used; the network namespace does this) |
| 6 | 6.12 | Blocking outside abstract unix sockets (used) |

ABI 5, 7 and 8 are not used. `vajra doctor` lists them, so a newer kernel never
looks safer than it is.

**Why ABI 3:** before it, a process that can read a file can still empty it, so
"read-only" is not true. Before ABI 2, moving files between folders fails, which
breaks `cargo` and `git`.

**Abstract sockets:** below Linux 6.12 with an **open** network, the agent can
reach your X11 and often D-Bus sockets. A restricted network closes this on any
kernel.

### Common distributions

Guidance only, not tested by Vajra. Check with `vajra doctor`.

| System | Default kernel | Vajra |
|--------|----------------|-------|
| Ubuntu 24.04 | 6.8 | Runs (development machine) |
| Ubuntu 22.04 | 5.15, or 6.5+ HWE | Refused on 5.15; runs on HWE |
| Debian 12 | 6.1 | Refused |
| Debian 13, recent Fedora, Arch | 6.12+ | Runs |
| RHEL 9 and clones | 5.14 | Refused |

## What Vajra does on a kernel below the floor

It **refuses** (exit 125) before creating anything:

```text
vajra: will not run: this kernel has Landlock ABI 2, and Vajra needs ABI 3 (Linux 6.2 or later) to enforce every right. kernel supports Landlock ABI 2 only: truncate restrictions are not enforced. On this kernel a read-only project is not truly read-only, so Vajra refuses instead of running a weaker sandbox. Upgrade the kernel, or set VAJRA_ALLOW_DEGRADED=1 to run anyway knowing that. `vajra doctor` shows the steps for your distribution.
```

A kernel with no Landlock is always refused. Tested in
`packages/vajra/test/enforcement.test.mjs`.

### The opt-in

`VAJRA_ALLOW_DEGRADED=1` (exactly `1`) runs on a partly capable kernel, with a
`DEGRADED SANDBOX` warning. On ABI 2 and below files can be truncated; on ABI 1
moves are also unrestricted. The view and seccomp still apply. It is not a
policy key, because accepting a weaker sandbox is your decision.

## Installing without a build toolchain

`npm install -g @codekalakaars/vajra` needs only Node 22.13+ on Linux x86-64 or
arm64 with glibc, and installs the matching native addon. From a checkout, use
`pnpm install:global` (Node 22.13+, pnpm, Rust), which installs a `vajra-local`
launcher beside any npm-installed `vajra`. Publishing is manual; see
[releasing.md](releasing.md).

| Checked | Result |
|---------|--------|
| `package.sh` and `verify-install.sh`: install into a fresh home with no Rust or pnpm, then `--version`, `doctor`, a confined run | Pass, Ubuntu 24.04 x86-64, 2026-12-10, commit `06c2e2f` |
| Tarballs searched for the build machine's paths and user name | Clean, same run |
| `package.yml` workflow (x86-64 and arm64 builds and install checks) | Defined; no recorded run yet |

## State files and upgrades

`<state>` is `$XDG_STATE_HOME/vajra` or `~/.local/state/vajra`; `<config>` is
`$XDG_CONFIG_HOME/vajra` or `~/.config/vajra`.

**One rule:** a version that meets a format it does not know **refuses or ignores
the file, never loosens policy**. A missing `version` means 1. Upgrading is just
replacing the command; [removing it](quickstart.md#remove-vajra) is listed in the
quick start.

| File | Written by | If the version is unknown |
|------|------------|---------------------------|
| `<project>/.vajra.json` | Compatibility exports: `init --yes`, `undo`, legacy `--learn-write` (never read at launch) | Refused when passed with `--policy`; unknown keys too |
| `<config>/config.json` | `config set` | Refused |
| `<state>/vajra.db` | Outer `vajra`: append-only session permission revisions and end records | Existing rows are kept; a database made before a table existed still opens |
| `<state>/activity/<session>/meta.json` | Each session | Skipped in listings |
| `…/events.jsonl` | Tracer, proxy | Unknown event kinds ignored |
| `…/baseline.json` | Session start | Not compared against |
| `<state>/ui.json` | `vajra ui` | Ignored |
| `<state>/control/<pid>.sock` | A running session | A socket; removed at end |
| `<state>/guardrails/<pid>.json` | A session with a disk cap | Not counted in the total |
| `<state>/policy-history/…` | Legacy compatibility file writes (`init`, `--learn-write`, `undo`) | Loaded by the real loader; rolled back if it cannot start |
| `<state>/policy-trust/…` | Legacy `vajra trust` records | Read as empty (the safe side); never authorises a launch |
| `<state>/opencode-state/` | First OpenCode session | The sandbox's own persistent copy of OpenCode's state folder, seeded once from the host folder (never its registration, lock or handoff files, never through a link); the shell sees it at OpenCode's usual state path, and the host folder is not mounted. Deleting it reseeds from the host folder at the next OpenCode session |
| `<state>/opencode-state.seeded` | The seeding above | Empty marker: the copy exists. A version that does not know it reseeds nothing and mounts the folder as it finds it |
| Session cgroup folders | Kernel limits | Removed when the session ends |
| `~/.cache/vajra/projects/…` | Each session | Tool caches; safe to delete |

## What has been tested

Dated runs, not a claim about the current code.

| Environment | Result | Run by |
|-------------|--------|--------|
| Ubuntu 24.04, kernel 6.8.0-136, ABI 4, bwrap 0.9.0, Node 24.16, x86-64, commit `ab93d8d` (2026-12-11) | 1411 TypeScript tests: 1376 pass, 1 fail (a `vajra init` Rust fixture, a temporary-home setup issue), 34 skipped. 48 sandbox, 32 native (1 skipped), 110 Rust pass | By hand |
| Same machine, ABI simulated at 0, 1, 2 | Refusal, opt-in and doctor paths pass | Test suite |
| CI `ubuntu-24.04`, kernel 7.0.0-1020-azure, ABI 8, Node 24 (required job), `7dac518` | 837 tests: 836 pass, 1 skipped (bun) | CI |
| Same, Node 22 | Same | CI |
| CI `ubuntu-22.04`, kernel **6.8.0-1073-azure**, ABI 4, Node 24 | Same | CI |
| CI `ubuntu-24.04-arm`, ABI 8, Node 24, **arm64** | Same; seccomp tests pass on arm64 | CI |
| Anything else | Not tested | |

**What this does not show:** the "22.04" runner has a 6.8 kernel, so it says
nothing about stock 22.04 (5.15, refused). No real ABI 3 or lower kernel has
been run; that is only simulated.

**CI.** `ci.yml` runs the suite on Ubuntu 24.04 (required) and on a matrix that
does not block merges. A job fails if `doctor` cannot confine or a test is
skipped for an unlisted reason. A `registry-presets` job installs packages over
the real network and never blocks.

### Nightly end-to-end tests

`e2e.yml` runs nightly on Ubuntu 24.04 and 22.04 with `VAJRA_E2E_NETWORK=1` and
no secrets:

- `stack-workflows.test.mjs`: real npm, pip, Go and Cargo installs through the
  default restricted network.
- `registry-presets.e2e.test.mjs`: one real install per preset with only its
  hosts, plus one refused request. Missing tools are skipped and listed.

Signed-in agent checks stay manual.

## Simulating an older kernel

`VAJRA_TEST_LANDLOCK_ABI=<n>` makes Vajra act as if the kernel had a lower ABI,
to try the refusal paths. It can only lower it, and changes Vajra's decisions,
not the kernel. For tests only.
