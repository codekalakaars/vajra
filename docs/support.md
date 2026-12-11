# Supported systems

Vajra confines files with Landlock, and Landlock gained the controls Vajra relies on in steps. This page says which machines Vajra runs on, what it does on the others, and which combinations have actually been tested. `vajra doctor` is the authority on a given machine: it reports each requirement and exits 1 when Vajra cannot run.

## Support promise for 0.1.0

0.1.0 is the first public release of the CLI. This section is the whole support promise for it: what is supported, what is experimental (present and usable, but may change or be removed without notice — do not build on it), and what is unsupported (refused, or no promise at all). The detail and the dated test evidence behind each line are below and in the linked pages.

**Supported**

- **Platform.** Linux with glibc on x86-64 or arm64, kernel 6.2 or later with Landlock enabled in the active LSMs (Landlock ABI 3 or later; see the Requirements table below for what `vajra doctor` checks). x86-64 is the primary tested platform; arm64 is supported with CI evidence (the dated rows below record a full-suite pass, seccomp tests included, on an arm64 runner). `bubblewrap` must be installed and able to build the view here — Vajra enforces no version floor and probes the installed one; only bubblewrap 0.9.0 has been measured. Node 22 or later runs the installed CLI; building from a checkout additionally needs pnpm and a Rust toolchain.
- **Agents.** Direct profiles and commands for Claude Code, OpenCode and Codex (`vajra claude`, `vajra opencode`, `vajra codex`), with the network host lists measured for them in [agent-hosts.md](agent-hosts.md) (credential-free measurement, plus the signed-in runs recorded there: Claude's model API and token endpoint, Codex for both API-key and ChatGPT login, OpenCode Go). A different OpenCode provider, a login or update flow, or any other host an agent turns out to need is allowed by adding that exact `host:443` — that is supported, the host list itself is not promised closed.
- **Ecosystems (measured).** Cache redirects, output folders and registry presets measured in restricted sessions: Node (npm/pnpm; yarn/bun through the npm preset), Python pip, Go, Rust (`cargo fetch`), Maven and Gradle (core resolved from Maven Central; the Gradle plugin portal is not proven sufficient), Composer, Deno, and C/C++ with make/cmake. See the verified table in [ecosystems.md](ecosystems.md).
- **CLI.** The commands in [cli.md](cli.md) — the confined shell, `run` and the direct agent commands, `init`, `doctor` (including the interactive `--fix`, which changes nothing without a yes), `why`, `config`, `activity`, `status`, `stop`, `restart`, `undo`, `ui`, `completion` and the man page — with `.vajra.json` project policy, per-agent user configuration, the control page, restricted networking with loopback forwarding, read-only git with opt-in commit mode, the activity record, overload protection and the disk caps.

**Experimental**

- **T3 Code integration** (`vajra wrappers`, `vajra opencode-broker`): **experimental, the integration work is paused, and it is not part of the 0.1.0 support promise.** It may change or be removed without notice. Codex through T3 is not confined at all (there is no wrapper for it), and running the whole T3 app in one sandbox ([t3-whole-app.md](t3-whole-app.md)) is a design, not built.
- **cgroup2 kernel limits**: automatic where the machine delegates a writable, user-owned cgroup2 parent to this user (the usual systemd user session; `vajra doctor`'s Cgroups row reports `auto: active (<parent>)` or `auto: unavailable`, info-only, and sessions then run on the polling guards), or under an explicit `--cgroup-dir` parent (fail-closed); bounds processes by default (your limit or a built-in cap) and memory/CPU only for limits you set — not disk — and imposes no cross-session total. `--no-cgroup` turns the automatic layer off.
- **`VAJRA_ALLOW_DEGRADED=1`** on an ABI 1–2 kernel: refused by default; the opt-in runs with a loud warning and whatever the older ABI cannot enforce (truncation, and on ABI 1 cross-directory moves) unenforced.
- **Ecosystems (documented, not verified locally):** uv, .NET, Ruby, Dart/Flutter, Elixir, Haskell, Swift and Zig — table entries, cache variables and registry presets ship, but the toolchain was not installed on the measuring machine, so no measured promise is made for them. Zig's HTTP client also ignores `HTTPS_PROXY`.

**Unsupported**

- macOS, Windows, musl systems, and architectures other than x86-64/arm64: no addon exists and the CLI refuses to start rather than run unconfined.
- A kernel below 6.2 / Landlock ABI 3 (refused; the experimental degraded opt-in above is the only way past, and a kernel with no Landlock is refused even with it), or a kernel without `landlock` in the active LSMs.
- The Antigravity (`agy`) agent: profile, commands, preset and wrappers were removed. (Running an `agy` binary as a plain command through `vajra run -- …` still works, confined like any other command, with no agent state granted.)
- Restricted-network destinations beyond exact `host:443`: no wildcards, IP literals, other ports, UDP or QUIC. Open mode (`--network open`) is a deliberate opt-out that shares the host network, with the abstract-socket caveat below ABI 6.

## Requirements

| Requirement | Needed | Checked by Vajra |
|-------------|--------|------------------|
| Linux kernel | 6.2 or later, with `landlock` in the active security modules (`cat /sys/kernel/security/lsm`) | Yes, at every confined start: the plain shell, `vajra run`, the direct agent commands and the inner guard. Commands that start no sandbox (help, version, `vajra why`) are not refused this way; `vajra doctor` reports the problem and exits 1. Below Landlock ABI 3 a confined start refuses (see below) |
| bubblewrap | No version floor is enforced: Vajra probes whether the installed `bwrap` can build the view here. Only 0.9.0 has been tested (dated runs below). Which `bwrap` is used is resolved safely, never by `PATH` order alone (see below) | Yes, `vajra doctor` builds a test view and a test network namespace with the resolved `bwrap`, and refuses to run a candidate found inside the current project |
| User namespaces | Allowed for `bwrap`. On Ubuntu 24.04 and later, when `kernel.apparmor_restrict_unprivileged_userns=1`, `bwrap` needs an AppArmor profile for it | Yes, `vajra doctor --fix` offers the profile for that cause |
| Node | 22 or later to run (the `engines` field of `@codekalakaars/vajra`). The development machine runs Node 24; the CI matrix also has an experimental Node 22 job (dated rows below) | Yes, before anything else loads: an older Node is refused at 125, naming the version found and where to get a current one |
| User | A normal (non-root) user account. A confined start as root (uid 0) is refused at 125, because the session's state (activity record, control sockets, caches) would be root-owned and an escaped agent would start from uid 0; `VAJRA_ALLOW_ROOT=1` opts in for a disposable container that is root by design | Yes, at every confined start; `vajra doctor` shows a User row when it runs as root outside the opt-in |
| CPU | x86-64 is tested on the development machine. The seccomp raw-syscall tests have per-architecture tables for x86-64 and arm64, CI builds and runs the suite on an `ubuntu-24.04-arm` runner, and at commit `7dac518` (2026-12-10) that arm64 run passed, seccomp tests included (dated row below). That is a historical result at that commit, not a claim about the current tree on arm64 | No |

Vajra is Linux only. On any other operating system it refuses to start — it prints that it supports Linux only and why, and exits 125, before the native addon is even loaded, so there is no loader error and no stack trace. macOS is not supported (macOS work is paused), and neither is Windows. The same 125 refusal, with the version named, covers a Node older than 22.

### Which bubblewrap Vajra runs

`bwrap` builds the whole view, so Vajra never trusts the first `bwrap` on `PATH`: an absolute `PATH` entry inside a repository (`node_modules/.bin`, a direnv `PATH_add`, a `.envrc`) would otherwise put the repository's own program first for every launch. Resolution (`view/bwrap-resolution.ts`, tested in `packages/vajra/test/bwrap-resolution.test.mjs`) tries, in order:

1. `VAJRA_BWRAP`, when set to an absolute path in the environment of the outer `vajra` process — an explicit pin by the person starting Vajra. It is read only from that environment, never from `.vajra.json`, the user configuration or any project file, and it is not passed into the confined shell. A pin that fails the checks below refuses the launch instead of silently using a different program.
2. The system locations: `/usr/bin/bwrap`, `/bin/bwrap`, `/usr/local/bin/bwrap`, `/run/current-system/sw/bin/bwrap` (NixOS; its real path is the root-owned file in the Nix store), `/usr/sbin/bwrap`, and `/home/linuxbrew/.linuxbrew/bin/bwrap` (Homebrew on Linux, accepted under the same ownership and writability rules as every other candidate).
3. `PATH` entries, in order. This is what makes a nix profile (`~/.nix-profile/bin`, whose real path is in the store) and `~/.local/bin` installs work: user-owned, outside the project, not group/world-writable — the developer put them there, so they are trusted.

A candidate is refused when its real path (links resolved) is inside the project being confined; when it is not a regular executable file that can be opened and `fstat`-ed; when it is not owned by root or by the current user (a caller that is root only inside a user namespace — a rootless container — also accepts the overflow uid 65534 that host-root files show as there, under all the other rules); when it is group-writable or world-writable; or when an ancestor directory of its real path is writable by other users — world-writable, or group-writable by a group that is neither the directory owner's nor one of yours. A sticky directory such as `/tmp` (mode 1777) is exempt from the ancestor rule, because the sticky bit stops other users replacing names they do not own inside it. A refused candidate is skipped when a later one passes; when none passes, a launch refuses at exit 125 naming the refused path, why, and the fix — install bubblewrap from the distribution's package manager, remove the refused `PATH` entry, or unset `VAJRA_BWRAP` if it names the refused file — and `vajra doctor`'s Bubblewrap row says the same instead of "not installed". The resolved absolute real path (with its `fstat` device and inode) is what is exec'd everywhere — the outer launch, the doctor probes, `vajra bugreport`'s version probe, and, pinned through `VAJRA_BWRAP`, the throwaway doctor runs and the broker's children — and it is re-verified by `fstat` at the exec point (`prepareLaunch`), so nothing re-resolves through `PATH` after resolution. Checking that `bwrap --version` looks like a bubblewrap version only adds a note to the probe detail; it is never a trust decision.

## Landlock ABI and kernels

| ABI | First kernel | What it adds that Vajra uses |
|-----|--------------|------------------------------|
| 1 | 5.13 | file read, write, create and remove rights |
| 2 | 5.19 | `REFER`: moving or hard-linking a file between directories |
| 3 | 6.2 | `TRUNCATE`: restricting `truncate(2)` and `O_TRUNC` |
| 4 | 6.7 | TCP port rules (Vajra does not rely on them; the network namespace does the work) |
| 6 | 6.12 | scoping: no connecting to abstract unix sockets created outside the sandbox (Vajra turns this on; see below). The same ABI's signal scoping is not used |

ABI 5 (device ioctl restriction) and ABI 7–8 also exist above ABI 3; Vajra does not use them. `vajra doctor`'s Sockets row lists every feature above ABI 3 and whether Vajra uses it, so a newer kernel never looks more confined than it is: of the above-floor features, only ABI 6 abstract-unix-socket scoping is turned on.

**Abstract unix sockets.** Landlock ABI 6 (Linux 6.12) can forbid connecting to an abstract unix socket created outside the sandbox, and Vajra turns that on when the kernel has it. Below ABI 6, with the network open, a confined process shares the host's network namespace and can reach the host's abstract sockets (the X11 server; on many desktops the D-Bus session bus). A restricted network (`network.mode: restricted`) gives the shell its own namespace and closes the gap on every kernel. Until your kernel is 6.12 or later, prefer a restricted network for agents you do not trust. The Ubuntu 24.04 stock kernel (6.8) is below ABI 6.

Vajra needs ABI 3 because of what the earlier ABIs cannot do. Before ABI 3 a process that may read a file can still empty it with `truncate(2)`, so a project the policy says is read-only is not truly read-only. Before ABI 2 a cross-directory move is always refused, which breaks tools such as `cargo` and `git`.

Typical default kernels as of 2026-12-11, to give a sense of the boundary (this is general distribution knowledge, not something Vajra tests; distributions move their default kernels, and some ship kernels without Landlock in the active modules, so always check with `vajra doctor`):

| System | Typical default kernel | Landlock ABI | Vajra |
|--------|------------------------|--------------|-------|
| Ubuntu 24.04 | 6.8 | 4 | runs (this is where Vajra is developed and tested) |
| Ubuntu 22.04 | 5.15, or 6.5+ with the HWE kernel | 1 on 5.15; 3 or 4 on an HWE kernel, when Landlock is enabled | refused on 5.15; runs on an HWE kernel with Landlock enabled |
| Debian 12 | 6.1 | 2 | refused |
| Debian 13, recent Fedora, Arch | 6.12 or later | 6 or later | runs |
| RHEL 9 and clones | 5.14 | 1 or none | refused |

## What Vajra does on a kernel below the floor

Vajra **refuses**. It prints why, before it creates a proxy, a cache or an agent state folder, and exits with 125:

```
vajra: will not run: this kernel has Landlock ABI 2, and Vajra needs ABI 3 (Linux 6.2 or later) to enforce every right. kernel supports Landlock ABI 2 only: truncate restrictions are not enforced. On this kernel a read-only project is not truly read-only, so Vajra refuses instead of running a weaker sandbox. Upgrade the kernel, or set VAJRA_ALLOW_DEGRADED=1 to run anyway knowing that. `vajra doctor` shows the steps for your distribution.
```

The refusal applies to the plain `vajra` shell, `vajra run`, the direct agent commands (which are shorthand for `vajra run`), and the guard itself; `packages/vajra/test/enforcement.test.mjs` exercises the `vajra run`, plain-shell and guard paths. A kernel with no Landlock at all (the `unsupported` state) is refused with no way around it, because there is nothing to enforce.

### The opt-in

For a kernel that enforces Landlock partly, set `VAJRA_ALLOW_DEGRADED=1` in the environment of the `vajra` command. Vajra then runs, and prints `vajra: warning: DEGRADED SANDBOX ...` once at startup naming what is not enforced. Only the exact value `1` counts. It is deliberately not a key in `.vajra.json`: the policy file is project content, and the decision to accept a weaker sandbox belongs to the person starting Vajra. In a filtered `env` policy the opt-in still reaches Vajra's inner guard, because the outer process passes it down as one of Vajra's own variables.

What stays unenforced in that mode is whatever the older ABI cannot restrict: on ABI 2 and below, truncating files (so a read-only project can be emptied by a command that can read it), and on ABI 1 also moving files between directories. The view and the seccomp filter still apply.

## Installing without a build toolchain

The npm packages are built and verified but **not published yet**, so there is no `npm install -g @codekalakaars/vajra` (or `npx`) today: install from a checkout with `pnpm install:global`, which needs Node 22 or later, pnpm and a Rust toolchain. When the packages are published, that npm install will need only Node 22 or later on Linux/glibc x86-64 or arm64: the CLI package carries the compiled TypeScript and lists the per-platform native addons (`@codekalakaars/vajra-native-linux-x64-gnu`, `@codekalakaars/vajra-native-linux-arm64-gnu`) as optional dependencies, so npm installs exactly the addon for the machine and skips the other, with no Rust, pnpm or checkout involved at install time. On a machine with no matching addon — another architecture, a musl libc, macOS or Windows — the loader stops with a message naming the platform and the missing package instead of a bare module error, and the CLI's platform check refuses non-Linux systems before the addon is even loaded. Nothing publishes from automation; how the packages are built and will be released by hand is in [releasing.md](releasing.md).

Verified so far:

| What | Result | Who ran it |
|------|--------|------------|
| `scripts/package.sh` + `scripts/verify-install.sh`: tarballs installed into a fresh HOME/prefix under a PATH with no cargo, rustc or pnpm; `vajra --version`, `vajra doctor`, a confined `vajra run --agent none -- sh -c 'echo ok'`, and generated T3 wrappers embedding the installed launcher — for both a local and a global (`-g --prefix`) install — on Ubuntu 24.04, kernel 6.8, Node 24, x86-64 | Pass (2026-12-10, commit `06c2e2f`) | The development machine, by hand, against tarballs built from that commit's tree |
| The same tarballs' contents grepped for the build machine's home path, user name and checkout path (including the `.node` binary and source maps; the Rust build remaps paths with `--remap-path-prefix`) | Clean (2026-12-10, commit `06c2e2f`) | `scripts/package.sh`, same run as above |
| `.github/workflows/package.yml`: builds the `linux-x64-gnu` tarballs on `ubuntu-24.04` and on `ubuntu-22.04` (the oldest glibc, whose build is the publishable x86-64 addon) and the `linux-arm64-gnu` tarballs on `ubuntu-24.04-arm`, uploads them as artifacts, and re-runs `scripts/verify-install.sh` per platform on matching runners (`ubuntu-24.04`, `ubuntu-22.04`, `ubuntu-24.04-arm`) with no Rust toolchain installed | Defined in this repository; the GitHub run itself is recorded here once it has happened | CI definition, not yet a recorded result |

The arm64 *suite* passing on a real arm64 runner is recorded in the table below (at commit `7dac518`); the arm64 *tarball* install proof is the packaging workflow's verify job on `ubuntu-24.04-arm`.

## State files and upgrades

Everything Vajra persists, and what a different version reading it does. "State dir" below is `$XDG_STATE_HOME/vajra` (else `~/.local/state/vajra`); "config dir" is `$XDG_CONFIG_HOME/vajra` (else `~/.config/vajra`). The rule everywhere is the same: **a reader that meets a format it does not know refuses or ignores that file — it never loosens policy because of it.** Policy-bearing files fail the start with the file and the key named; records fail safe (skipped, or not trusted). A file with no `version` field was written before the field existed and reads as version 1.

| File | Written by | Version handling |
|------|------------|------------------|
| `<project>/.vajra.json` | `vajra init`, the control page, `vajra undo` | `"version": 1` is required and unknown keys are refused, so an older Vajra refuses a newer file (and its reasons) instead of enforcing half of it |
| `<config dir>/config.json` | `vajra config set` | Same: version 1 required, unknown keys refused at startup |
| `<state dir>/activity/<session>/meta.json` | every session start | `version: 1` required; a session whose meta is another version is skipped in listings, never acted on |
| `<state dir>/activity/<session>/events.jsonl` | the tracer, the proxy, the change diff | No version field: one JSON event per line, and kinds a reader does not know are ignored, so newer events do not break older readers |
| `<state dir>/activity/<session>/baseline.json` | session start (`--trace` summaries, `activity show`) | `version: 1`, shape-checked (the files map, each stamp's two numbers, and the walk's scope paths when it has them); another version or a malformed shape is not diffed against — the summary says no baseline instead of reporting phantom changes |
| `<state dir>/ui.json` | `vajra ui` | `version: 1` (absent reads as 1); another version is not this dashboard's record |
| `<state dir>/control/<pid>.panel.json` | a running session | Same rule as `ui.json` |
| `<state dir>/control/<pid>.sock` | a running session | A Unix socket, not a file format: removed at the end, and swept by the next session when its pid is gone |
| `<state dir>/guardrails/<pid>.json` | a session with a disk cap | `version: 1`; another version is not counted toward the aggregate cap (the session's own cap still applies) |
| `<state dir>/policy-history/<project>/<time>-<hash>.json` | control-page edits | The replaced `.vajra.json` text itself, so it carries that format's version; `vajra undo` loads it with the real policy loader and rolls back a copy that cannot start |
| `<state dir>/policy-trust/<project>/trusted.json` and `session-*` marker files | sessions that start without a policy file, and Vajra's own policy writes | A plain list of text hashes plus one marker file per no-policy session. A file that is not that shape reads as empty — the fail-safe side, where a policy file Vajra did not write is set aside |
| cgroup dirs under the auto-discovered delegated parent, or under a `--cgroup-dir` parent | a session running with kernel limits active (automatic where delegation exists, or explicit) | No format (kernel files only): created for the session, removed when it ends, including after a kill |
| `~/.cache/vajra/projects/<project>-<hash>/` | every session | Tool caches (npm, cargo and the rest), never parsed by Vajra; safe to delete at any time, they are remade on demand |
| `<data dir>/vajra/wrappers/…` (else `~/.local/share/vajra/wrappers/…`) | `vajra wrappers install` | Generated scripts with a marker line, parsed strictly by `vajra wrappers check`; `vajra wrappers remove` deletes only files Vajra generated |

Upgrading is therefore just replacing the command (see [quickstart.md](quickstart.md#remove-vajra) for the reverse): today’s files are read as version 1 by the next release, and if a future release bumps a format version, the version before it refuses that one file with its reason rather than running on a guess. Downgrading is the same story in the other direction. The one thing no version migrates automatically is a `.vajra.json` or `config.json` whose version it does not know: that refusal is deliberate, because silently dropping keys from a policy file is how a sandbox ends up weaker than its owner believes.

## What has been tested

These are dated historical runs at the commits named, not a claim that the current tree passes with these counts; the test count grows as tests are added.

| Environment | Result | Who ran it |
|-------------|--------|------------|
| Ubuntu 24.04, kernel 6.8.0-136, Landlock ABI 4, bubblewrap 0.9.0, Node 24.16, x86-64 | At commit `ab93d8d` (2026-12-11): 1411 TypeScript tests: 1376 pass, 1 fails (the `vajra init` Rust fixture: rustup cannot create its home directory through the symlinked `.rustup` in this temporary-HOME run), 34 skipped; 48 sandbox, 32 native (1 skipped) and 110 Rust tests pass. Counts from a full build-then-test run of that commit's tree | The development machine, by hand, at commit `ab93d8d` |
| The same machine with the Landlock ABI **simulated** at 0, 1 and 2 | Refusal, opt-in and doctor paths verified by `packages/vajra/test/enforcement.test.mjs` | The test suite; the simulation can only lower the ABI |
| GitHub runner `ubuntu-24.04`, kernel 7.0.0-1020-azure, Landlock ABI 8, Node 24, x86-64 (the required job) | At commit `7dac518` (2026-12-10): `vajra doctor` ready. 837 tests: 836 pass, 0 fail, 1 skipped (bun is not installed) | CI, at commit `7dac518` |
| GitHub runner `ubuntu-24.04`, kernel 7.0.0-1020-azure, Landlock ABI 8, Node 22, x86-64 | At commit `7dac518` (2026-12-10): `vajra doctor` ready. 837 tests: 836 pass, 0 fail, 1 skipped (bun) | CI, at commit `7dac518` |
| GitHub runner `ubuntu-22.04`, kernel **6.8.0-1073-azure** (not the stock 5.15), Landlock ABI 4, Node 24, x86-64 | At commit `7dac518` (2026-12-10): `vajra doctor` ready. 837 tests: 836 pass, 0 fail, 1 skipped (bun). The earlier pip failure on this runner was a test that assumed pip's newer cache folder; fixed | CI, at commit `7dac518` |
| GitHub runner `ubuntu-24.04-arm`, kernel 7.0.0-1020-azure, Landlock ABI 8, Node 24, **arm64** | At commit `7dac518` (2026-12-10): `vajra doctor` ready. 837 tests: 836 pass, 0 fail, 1 skipped (bun). **The seccomp tests run on arm64 and pass**, using per-architecture syscall tables checked against the kernel headers and `libc` | CI, at commit `7dac518` |
| Any other system | Not tested | |

Two things these runs do **not** show. First, the "Ubuntu 22.04" runner runs a 6.8 kernel, so it says nothing about a stock 22.04 machine (kernel 5.15), which Vajra refuses. Second, no run exercised a kernel with Landlock ABI 3 or lower for real; that path is covered only by the simulated tests above.

The continuous-integration workflow in `.github/workflows/ci.yml` runs the suite on Ubuntu 24.04 (Node 24, the required job that gates a merge) and on a matrix of other runners (Ubuntu 24.04 on Node 22, Ubuntu 22.04, and Ubuntu 24.04 arm64) marked experimental, whose failures do not gate while their results are being collected. A `check` job fails when `vajra doctor` shows Vajra cannot confine on that runner, and its skip gate fails the job when a Vajra test is skipped for a reason outside its allowed list (an optional tool such as bun or perl not installed, the opt-in network/T3 gates being off, user namespaces unavailable here, or not macOS), so a green required job means the sandbox was exercised. The seccomp raw-syscall tests run on both x86-64 and arm64 runners; they skip only when perl is not installed, the machine cannot confine, or the architecture has no syscall table. The same workflow also has a separate informational `registry-presets` job (continue-on-error) that runs the real-network preset installs described under Nightly e2e below on every push and pull request; it never gates the `check` jobs.

### Nightly end-to-end tests

`.github/workflows/e2e.yml` runs nightly (and on manual dispatch, with `contents: read` and no secrets) on `ubuntu-24.04` and `ubuntu-22.04` runners, with the same bubblewrap, AppArmor, Rust, Node and `pnpm build:all` setup as CI. It turns on `VAJRA_E2E_NETWORK=1`, the one opt-in gate that needs only the public internet, and so covers what the CI `check` job skips:

- `packages/vajra/test/stack-workflows.test.mjs`: a real `npm install`, `pip install`, `go mod download` and `cargo fetch` of one tiny pinned dependency each, through the default restricted network with no `.vajra.json`.
- `packages/vajra/test/registry-presets.e2e.test.mjs`: one tiny pinned real install per registry preset through `vajra run` with only that preset's hosts allowed, plus a refused request to example.com. A case whose tool is not on the runner (for example Dart, Elixir or Haskell) skips and is listed as skipped in the run summary; Maven, Gradle, Deno and Composer are downloaded best-effort, as in CI.

It cannot cover the other opt-in gate, `VAJRA_E2E_T3=1` in `packages/vajra/test/t3-e2e.test.mjs`: that starts a real T3 Code server and makes real model calls through a signed-in Claude and OpenCode, so it needs a T3 install, signed-in agents and credentials a hosted runner does not and must not have. Anything needing a signed-in agent (Claude, Codex, OpenCode) or a secret stays a local, manual check. On failure the workflow uploads the test log and the per-preset results as a build artifact.

## Simulating an older kernel

The environment variable `VAJRA_TEST_LANDLOCK_ABI=<n>` makes Vajra behave as if the kernel had Landlock ABI `n`, to try the refusal and opt-in paths on a capable machine. It can only lower the ABI: a value at or above the real one is ignored, so it cannot make a sandbox look stronger. It changes what Vajra decides, not what the kernel enforces. It is for tests and documentation, not for production use.
