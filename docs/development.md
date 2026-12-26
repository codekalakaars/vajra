# Setting up Vajra for development

This page takes a clean Linux machine to a working checkout: tools, build,
install, a first confined run, the tests, and the checks a pull request must
pass. The short rules for contributors are in [../CONTRIBUTING.md](../CONTRIBUTING.md);
this page is the full walk-through.

## 1. What you need

| Need | Why | Check |
|------|-----|-------|
| Linux (x86-64 or arm64) with kernel 6.2 or later | Landlock ABI 3 is the floor; older kernels are refused (see [support.md](support.md#landlock-abi-and-kernels)) | `uname -r` |
| bubblewrap | Builds the filesystem view the confined shell sees | `bwrap --version` |
| Node.js 22.13 or later | Runs the CLI and the tests | `node --version` |
| pnpm | The workspace package manager | `pnpm --version` |
| A stable Rust toolchain | The sandbox core (Landlock, seccomp, command execution) is a Rust addon built during `pnpm build:all` | `cargo --version` |
| A C compiler and `make` | Needed by the Rust build for the native addon | `cc --version` |

Building needs no `sudo`. Running a confined shell can need one `sudo` step on
Ubuntu 24.04 and later (see step 4).

### Install the tools

bubblewrap and a compiler, from the distribution's package manager:

```bash
# Debian, Ubuntu
sudo apt install bubblewrap build-essential git curl

# Fedora
sudo dnf install bubblewrap gcc make git curl

# Arch
sudo pacman -S bubblewrap base-devel git curl
```

Rust through [rustup](https://rustup.rs/) (follow its prompt, then open a new
shell or `source ~/.cargo/env`):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

Node.js 22.13 or later from your preferred manager (nvm, fnm, the distribution's
packages, or [nodejs.org](https://nodejs.org/)), then pnpm. The repository pins
its pnpm version in the root `package.json`; Corepack picks it up:

```bash
corepack enable pnpm
```

If your Node install has no Corepack, `npm install -g pnpm` also works.

### If the kernel is too old

Vajra refuses to start below Landlock ABI 3 instead of running without the
protection. `vajra-local doctor` (step 3) says exactly what is missing and, for the
common distributions, how to get a newer kernel. A development machine on
Ubuntu 22.04 needs its hardware-enablement kernel (6.5 or later). The reasons
for the floor and the one deliberate escape hatch for testing are in
[support.md](support.md#what-vajra-does-on-a-kernel-below-the-floor).

## 2. Get the code and build

```bash
git clone https://github.com/codekalakaars/vajra.git
cd vajra
pnpm install
pnpm build:all
```

`pnpm build:all` builds the Rust addon and every TypeScript package.
Rebuild after changing source: the tests and the installed command run from the
built `dist/` folders. `pnpm build:all` also regenerates
`packages/native/index.js` and `index.d.ts`, which are committed and must not
be edited by hand.

## 3. Install the command from your checkout and check the machine

```bash
pnpm install:global
vajra-local doctor
```

`pnpm install:global` puts a small `vajra-local` launcher at
`~/.local/bin/vajra-local` that runs this checkout, so a later
`pnpm build:all` updates the command. Nothing is copied and no root is
needed. It is named `vajra-local` so it can sit beside an npm-installed
`vajra` (both use the same state and configuration folders). It will not
replace a `vajra` or `vajra-local` it did not create — an older `vajra`
launcher it created in the same directory is removed instead, and an
npm-installed copy is never removed — and `pnpm uninstall:global` removes the
`vajra-local` launcher. Make sure `~/.local/bin` is on your `PATH`. One thing
does not follow the rename: the shell completion scripts the command prints
are written for the name `vajra`, so they complete an npm-installed `vajra`,
not `vajra-local`.

`vajra-local doctor` checks the kernel, Landlock, bubblewrap, the network
namespace and your configuration, and runs a throwaway confined command. It exits 1 when
Vajra cannot run on this machine, with a cause and the exact fix per row.

To run the checkout without installing the launcher:

```bash
node packages/vajra/dist/cli/index.js doctor
```

## 4. Ubuntu 24.04 and later: allow bubblewrap

Ubuntu 24.04 can block unprivileged user namespaces with AppArmor, which makes
bubblewrap fail. `vajra-local doctor` reports it as a bubblewrap problem and

```bash
vajra-local doctor --fix
```

shows the narrow AppArmor profile that allows only `bwrap`, asks before running
each command (some use `sudo`), and checks again. It changes nothing without a
yes.

## 5. A first confined run

```bash
mkdir /tmp/vajra-try && cd /tmp/vajra-try
vajra-local run -- ls ~          # prints nothing from your real home: it is not visible inside
vajra-local init --print         # shows a proposed policy (--json exports it; --yes writes a compatibility .vajra.json)
vajra-local activity show last   # what the session changed and which hosts it reached
```

`vajra-local claude`, `vajra-local codex` and `vajra-local opencode` start those agents confined
once they are installed and signed in. The [quick start](quickstart.md) covers
the plain shell, restarts and the dashboard.

### Working on this repository inside Vajra

A checkout's `.vajra.json` configures nothing, so the rights for working on Vajra
with an agent are given for the session. This grants write and delete on the
source, tests and build folders of the three packages and on `site/`, and
leaves everything else, such as `docs/` and the root files, read-only:

```bash
rights=()
for dir in packages/native/{src,test,node_modules,.turbo,target} \
           packages/sandbox/{src,test,node_modules,dist,.turbo} \
           packages/vajra/{src,test,scripts,node_modules,dist,.turbo} site; do
  rights+=(--allow-write "$dir" --allow-delete "$dir")
done
vajra-local claude "${rights[@]}"
```

Add a folder to the list when a task needs it, or change rights for a running
session from the dashboard. Nothing is written to the repository, and the next
session starts without these rights. `vajra-local session permissions last`
shows what the session was given.

## 6. Run the tests

Tests import from `dist/`, so build first and never rebuild while a suite is
running.

| What | Command |
|------|---------|
| The whole `vajra` suite | from `packages/vajra`: `./scripts/run-suite.sh` |
| The tests nearest to your change | from `packages/vajra`: `./scripts/run-suite.sh --changed` |
| One test file | from `packages/vajra`: `./scripts/run-suite.sh test/status.test.mjs` |
| One other package | `pnpm --filter @codekalakaars/vajra-sandbox test` |
| Every package | `pnpm test:all` |
| The [evals](evals.md) | from `packages/vajra`: `node evals/run-evals.mjs` |

From the repository root, `pnpm test:rust` runs the Rust addon's Cargo tests, and
`pnpm lint` runs Clippy on all Rust targets and treats warnings as errors.

Always use `run-suite.sh` for the full suite. It takes a machine-wide lock so
only one full run happens at a time, runs at low priority with limited
parallelism (`VAJRA_TEST_CONCURRENCY`, default 4), and has an idle watchdog
that names a hung test file and cleans up its process group. A full run takes
a few minutes. Tests use a temporary `HOME` and a short temporary
`XDG_STATE_HOME`; they never write to your real home. Cases whose tool is
missing (a toolchain, bubblewrap on a restricted runner) skip with the reason
printed. [testing.md](testing.md) has the rest: the hermetic-HOME rule, writing
tests that survive a slow machine, and the opt-in end-to-end gate
`VAJRA_E2E_NETWORK=1`, which uses the real network registries.

## 7. Checks a pull request must pass

Run from `packages/vajra` unless noted:

```bash
node scripts/check-docs.mjs             # docs links, anchors, repo paths, flags and the threat-model tests
node scripts/generate-manpage.mjs       # if you changed the command tree or help text: a test fails if man/vajra.1 drifts
```

From the repository root:

```bash
node scripts/check-workflows.mjs        # workflow rules, including every action pinned by commit SHA
npm ci --prefix site && npm --prefix site run build && npm --prefix site run check   # the website (one Astro site in site/; see site/README.md)
```

Also: add a `CHANGELOG.md` entry under `[Unreleased]` for a user-visible
change; for a security claim, add or update the test and the row in
[threat-model.md](threat-model.md); and never commit personal paths, names,
email addresses or credentials.

## 8. The packaged install, and the release rehearsal

For changes that touch packaging or the native loader, prove what a user gets,
not just the checkout:

```bash
bash scripts/package.sh                 # builds npm tarballs for this platform into dist-packages/; publishes nothing
bash scripts/verify-install.sh          # installs them in a throwaway home with no Rust, pnpm or source tree on PATH
```

`bash scripts/release-check.sh 0.0.3` rehearses a release end to end without
publishing anything. It bumps the package versions in your working tree only,
so afterwards discard them with
`git checkout -- packages/*/package.json packages/native/Cargo.* pnpm-lock.yaml`.
How a release is cut, signed and verified is in [releasing.md](releasing.md).

## 9. When something fails

| Symptom | Likely cause and fix |
|---------|----------------------|
| `Vajra supports Linux only` | Not a Linux host. Vajra has no other platform. |
| The kernel is refused at start | Below Landlock ABI 3. Run `vajra-local doctor` for the fix for your distribution. |
| bubblewrap "not installed" or a refused path | Install it from the distribution. Vajra resolves `bwrap` from trusted locations only, never from the project; see [support.md](support.md#which-bubblewrap-vajra-runs). `VAJRA_BWRAP=/path` pins one. |
| `bwrap` cannot create a user namespace (Ubuntu 24.04) | `vajra-local doctor --fix` (step 4). |
| Dashboard or control socket problems, or a "too long" path | Unix socket paths are limited to about 100 bytes. Keep `XDG_STATE_HOME` short. |
| `pnpm build:all` fails in the Rust step | A missing compiler or an old Rust toolchain: `rustup update stable`, and install the C compiler from step 1. |
| A test fails only under load | Rerun that file alone. If it passes, it is a timing sensitivity; if not, it is real. |
| Unexplained failures after editing | You rebuilt while a suite was running, or tested a stale `dist/`. Build, then rerun. |
| Something else | `vajra-local bugreport` writes a privacy-redacted Markdown bundle you can attach to an issue after reading it. |

## Layout

| Folder | What |
|--------|------|
| `packages/vajra` | The `vajra` command: CLI, shell, bubblewrap view, guard, dashboard, network proxy |
| `packages/sandbox` | TypeScript policy library, platform check, change history |
| `packages/native` | Rust (napi) addon: Landlock, seccomp, command execution, path and environment handling |
| `docs` | Documentation; the index is [README.md](README.md) |
| `scripts` | Packaging, release rehearsal, install verification, workflow and supply-chain checks |
| `site` | The public website (one Astro site; see its own README) |
