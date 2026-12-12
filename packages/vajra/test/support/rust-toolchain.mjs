// Discovery must not trust process.env.HOME alone (the suite may also run with HOME pointed elsewhere): fall back to the passwd entry (os.userInfo), which HOME cannot fake.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, realpathSync, readdirSync, symlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'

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
  const plausible = [process.env.RUSTUP_HOME, join(realHomeAtLoad ?? '', '.rustup'), join(safeUserHome(), '.rustup')]
  if (!plausible.some(path => path && existsSync(path))) return null
  const shown = spawnSync(rustupExe ?? 'rustup', ['show', 'home'], { encoding: 'utf-8', timeout: 30_000 })
  return shown.status === 0 ? shown.stdout.trim() : null
}

function safeUserHome() {
  try { return userInfo().homedir } catch { return '' }
}

export function findRustToolchain() {
  if (cached !== undefined) return cached
  const cargoExe = toolPath('cargo')
  const rustupExe = toolPath('rustup')
  const realCargoHome = process.env.CARGO_HOME || (cargoExe ? join(dirname(realpathSync(cargoExe)), '..', '..') : join(safeUserHome(), '.cargo'))
  const rustupProxy = cargoExe ? join(dirname(realpathSync(cargoExe)), 'rustup') : (rustupExe ? realpathSync(rustupExe) : null)
  if (cargoExe && !existsSync(rustupProxy)) {
    cached = { cargoExe, rustupExe: null, realRustupHome: null, realCargoHome }
    return cached
  }
  function* candidates() {
    yield process.env.RUSTUP_HOME
    yield cargoExe ? join(dirname(realpathSync(cargoExe)), '..', '..', '.rustup') : null
    yield rustupExe ? join(dirname(realpathSync(rustupExe)), '..', '..', '.rustup') : null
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
