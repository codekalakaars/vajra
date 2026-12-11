// Test-only: borrow the developer's Rust toolchain for a throwaway HOME inside the view.
//
// A rustup-proxy `cargo` needs two things the throwaway home does not have on its own: a
// writable-looking `~/.cargo/bin` on PATH (the proxy lives there) and a real `~/.rustup`
// holding the installed toolchains. Mirroring caches.test.mjs and stack-workflows.test.mjs:
// copy the rustup proxy into the throwaway home's `.cargo/bin`, link `cargo`/`rustc` to it,
// and symlink the real rustup home in read-only. The real `~/.rustup` and `~/.cargo` are
// only ever read (located, copied from, symlinked to); inside the view `CARGO_HOME` stays
// the product's per-project cache under the throwaway home, never the developer's.
//
// Discovery must not trust `process.env.HOME` alone: the suite is also run with HOME pointed
// at a fresh empty directory, where `$HOME/.rustup` does not exist and rustup would try (and
// fail, read-only in the view) to create it. So the real locations are found from the
// environment and the toolchain layout instead, and the developer's home from HOME read once
// at load, falling back to the passwd entry (os.userInfo), which HOME cannot fake.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, realpathSync, readdirSync, symlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'

// Read once at load, before any test points HOME at a throwaway directory.
const realHomeAtLoad = process.env.HOME

let cached

function toolPath(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() : null
}

function hasToolchains(rustupHome) {
  try {
    return !!rustupHome && readdirSync(join(rustupHome, 'toolchains')).length > 0
  } catch {
    return false
  }
}

function rustupShowHome(rustupExe) {
  // `rustup show home` under a fake HOME just reports (and creates) that fake home, and
  // under a real home with no rustup home it would create one, so only ask it when a
  // plausible rustup home already exists somewhere, and validate what it answers.
  const plausible = [process.env.RUSTUP_HOME, join(realHomeAtLoad ?? '', '.rustup'), join(safeUserHome(), '.rustup')]
  if (!plausible.some(path => path && existsSync(path))) return null
  const shown = spawnSync(rustupExe ?? 'rustup', ['show', 'home'], { encoding: 'utf-8', timeout: 30_000 })
  return shown.status === 0 ? shown.stdout.trim() : null
}

function safeUserHome() {
  try { return userInfo().homedir } catch { return '' }
}

/**
 * Locate the developer's toolchain without running `cargo` under the (possibly fake) HOME:
 * `cargo --version` there fails precisely because the fake home has no toolchain.
 * Returns { cargoExe, rustupExe, realRustupHome, realCargoHome } or null when there is no
 * usable rustup toolchain (a standalone cargo with no rustup beside it is returned with
 * rustupExe/realRustupHome null and needs no preparation).
 */
export function findRustToolchain() {
  if (cached !== undefined) return cached
  const cargoExe = toolPath('cargo')
  const rustupExe = toolPath('rustup')
  // The real CARGO_HOME only ever locates the rustup binary; it is never handed to the shell.
  const realCargoHome = process.env.CARGO_HOME || (cargoExe ? join(dirname(realpathSync(cargoExe)), '..', '..') : join(safeUserHome(), '.cargo'))
  const rustupProxy = cargoExe ? join(dirname(realpathSync(cargoExe)), 'rustup') : (rustupExe ? realpathSync(rustupExe) : null)
  // A standalone cargo with no rustup proxy beside it carries its own toolchain.
  if (cargoExe && !existsSync(rustupProxy)) {
    cached = { cargoExe, rustupExe: null, realRustupHome: null, realCargoHome }
    return cached
  }
  // Walked lazily so `rustup show home` is only consulted when nothing earlier answered.
  function* candidates() {
    yield process.env.RUSTUP_HOME
    // ~/.cargo/bin/cargo -> ../../.rustup, the layout caches.test.mjs relies on.
    yield cargoExe ? join(dirname(realpathSync(cargoExe)), '..', '..', '.rustup') : null
    yield rustupExe ? join(dirname(realpathSync(rustupExe)), '..', '..', '.rustup') : null
    // The real user's home, read once at load, then the passwd entry HOME cannot fake.
    yield realHomeAtLoad ? join(realHomeAtLoad, '.rustup') : null
    yield join(safeUserHome(), '.rustup')
    yield rustupShowHome(rustupExe)
  }
  let realRustupHome = null
  for (const candidate of candidates()) {
    if (candidate && existsSync(candidate) && hasToolchains(realpathSync(candidate))) { realRustupHome = realpathSync(candidate); break }
  }
  cached = realRustupHome && rustupProxy ? { cargoExe, rustupExe: rustupProxy, realRustupHome, realCargoHome } : null
  return cached
}

/**
 * Prepare `home` (a throwaway HOME) to borrow the developer's toolchain, as in
 * caches.test.mjs: a rustup proxy in `$HOME/.cargo/bin` with `cargo`/`rustc` linked to it,
 * and `$HOME/.rustup` symlinked to the real toolchain home (read-only in the view).
 * Returns the `.cargo/bin` directory to prepend to PATH — null inside the returned object
 * for a standalone cargo, which needs no preparation — or null itself when no rust
 * toolchain was found, so callers can skip with a clear reason.
 */
export function prepareRustToolchain(home) {
  const toolchain = findRustToolchain()
  if (!toolchain) return null
  if (!toolchain.rustupExe) return { ...toolchain, cargoBin: null, rustupHomeInHome: null }
  const cargoBin = join(home, '.cargo', 'bin')
  mkdirSync(cargoBin, { recursive: true })
  copyFileSync(toolchain.rustupExe, join(cargoBin, 'rustup'))
  for (const name of ['cargo', 'rustc']) {
    const link = join(cargoBin, name)
    if (!existsSync(link)) symlinkSync('rustup', link)
  }
  const rustupHomeInHome = join(home, '.rustup')
  if (!existsSync(rustupHomeInHome)) symlinkSync(toolchain.realRustupHome, rustupHomeInHome)
  return { ...toolchain, cargoBin, rustupHomeInHome }
}
