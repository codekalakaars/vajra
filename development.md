# Set up Vajra from local code

These steps build the code in this checkout and install it as the
`vajra-local` command, so it can sit beside an npm-installed `vajra` (both use
the same state and configuration folders). To only use Vajra, run
`npm install -g @codekalakaars/vajra` instead.

For tests, pull request checks and troubleshooting, see the full guide in
[docs/development.md](docs/development.md).

## 1. Check what you need

| Need | Check |
|------|-------|
| Linux (x86-64 or arm64), kernel 6.2 or later, glibc | `uname -r` |
| bubblewrap | `bwrap --version` |
| Node.js 22 or later | `node --version` |
| pnpm | `pnpm --version` |
| A stable Rust toolchain ([rustup](https://rustup.rs/)) | `cargo --version` |
| A C compiler and `make` | `cc --version` |

To install bubblewrap and the compiler:

```bash
# Debian, Ubuntu
sudo apt install bubblewrap build-essential

# Fedora
sudo dnf install bubblewrap gcc make

# Arch
sudo pacman -S bubblewrap base-devel
```

If `pnpm` is missing, run `corepack enable pnpm` or `npm install -g pnpm`.

## 2. Build and install

From the root of the checkout:

```bash
pnpm install:global
```

This one command:

1. installs the dependencies (`pnpm install --frozen-lockfile`),
2. builds the Rust addon and every TypeScript package (`pnpm build:all`),
3. removes an older `vajra` launcher it created in `~/.local/bin` (it would
   shadow an npm-installed `vajra`); a copy installed with `npm -g` or
   `pnpm -g` is never removed,
4. writes a launcher at `~/.local/bin/vajra-local` that runs this checkout.

It needs no `sudo`, and it will not replace a `vajra` or `vajra-local` command
it did not create.
If it says `~/.local/bin` is not on your `PATH`, add this line to your shell
profile and open a new shell:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

## 3. Check the machine

```bash
vajra-local doctor
```

It reports what is missing and how to fix it. On Ubuntu 24.04 and later,
AppArmor can block bubblewrap. To fix that, run:

```bash
vajra-local doctor --fix
```

It asks before running each command, some of which use `sudo`.

## 4. Use it

```bash
cd /path/to/your/project
vajra-local            # a confined shell
vajra-local claude     # or: vajra-local codex, vajra-local opencode
```

The agent must already be installed and signed in. The
[quick start](docs/quickstart.md) covers what happens next.

## After you change the code

```bash
pnpm build:all
```

The installed `vajra-local` runs the built files in this checkout, so rebuilding
updates it. There is no need to install again unless you move the checkout.

To run it without installing the launcher:

```bash
pnpm install
pnpm build:all
node packages/vajra/dist/cli/index.js doctor
```

## Uninstall

```bash
pnpm uninstall:global
```

This removes the `vajra-local` launcher (and a leftover `vajra` launcher of
this installer's, if one is still there) and nothing else: an npm-installed
`vajra` stays.
