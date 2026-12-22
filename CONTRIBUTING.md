# Contributing to Vajra

Read [AGENTS.md](AGENTS.md) for the map of the code, [README.md](README.md) for what is built, and [docs/threat-model.md](docs/threat-model.md) for what the sandbox is meant to stop.

## Prerequisites

The full setup walk-through, with install commands per distribution, is [docs/development.md](docs/development.md).

- Node.js 22.13+ and pnpm
- A stable Rust toolchain ([rustup](https://rustup.rs/)): the sandbox is a Rust addon
- Linux, kernel 6.2+ (Landlock ABI 3; older kernels are refused, see [docs/support.md](docs/support.md))

The build needs no `sudo` and no `setcap`. Running the shell may need one `sudo` step on Ubuntu 24.04 and later, where AppArmor blocks unprivileged user namespaces by default; `vajra doctor --fix` explains the narrow profile. See the README.

## Build and test

```bash
pnpm install
pnpm build:all          # the Rust addon and every TypeScript package
pnpm test:all           # every package
pnpm install:global     # optional: install a vajra-local launcher for this checkout (no root)

pnpm test:rust          # cargo test for the addon
pnpm lint               # cargo clippy, warnings are errors
```

Tests import from `dist/`: build first. `pnpm build:all` regenerates `packages/native/index.js` and `index.d.ts`; both are committed, do not edit them by hand.

Run the full `vajra` package suite through `packages/vajra/scripts/run-suite.sh` (from `packages/vajra`: `./scripts/run-suite.sh`), never with a bare full `node --test`: it takes a machine-wide lock so full runs queue instead of piling up on a shared machine, and never rebuild while a suite is running. For day-to-day work use `./scripts/run-suite.sh --changed` or name the test files (see [docs/testing.md](docs/testing.md)). If you changed the command tree, regenerate the man page from `packages/vajra` with `node scripts/generate-manpage.mjs` (a test fails if `man/vajra.1` drifts), and keep `node scripts/check-docs.mjs` (from `packages/vajra`) clean when docs or `--help` text changed.

Some tests launch the real bubblewrap, Landlock and network stack. They skip when bubblewrap cannot build the view on the machine, so a green run on such a machine does not exercise confinement.

## Pull requests

- One concern per pull request.
- `pnpm build:all && pnpm test:all` must pass, with the full `vajra` suite run through `run-suite.sh` as above.
- If the change is user-visible, add a `CHANGELOG.md` entry under `[Unreleased]`, grouped by feature.
- Record a significant decision in `docs/`, with why it was made.
- For a security claim, add or update the test that demonstrates it, and update [docs/threat-model.md](docs/threat-model.md) if the claim belongs there.
- Never commit personal paths, names, email addresses or credentials; tests use a temporary `HOME`.
