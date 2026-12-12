import { accessSync, chmodSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { enableCompileCache, getCompileCacheDir } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Never create the directory at startup (a refusing command must create nothing); only an already-validated existing directory is used, and activity/session.ts creates it once a session's startup checks have passed.
// Every component must be a real user-owned directory (links refused, never followed), the directory stays 0700, and it must never lie inside the project where the confined shell could reach it; any failure is a quiet false — an optimization, never a refusal.

export function compileCacheDir(env: NodeJS.ProcessEnv = process.env, create = false): string | null {
  if (env.VAJRA_NO_COMPILE_CACHE === '1') return null
  const xdg = env.XDG_STATE_HOME
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : null
  if (base === null) return null
  const dir = xdg !== undefined && isAbsolute(xdg) ? join(base, 'vajra', 'compile-cache') : join(base, '.local', 'state', 'vajra', 'compile-cache')
  if (stateInsideProjectDir(dir)) return null
  try {
    // Components are judged from HOME down whenever the directory is under HOME, so a symlinked .local on the way is refused exactly as the session's own state machinery refuses it, and nothing is created through it.
    const home = env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : null
    const checkBase = home !== null && (dir === home || dir.startsWith(`${home}${sep}`)) ? home : base
    if (!existingComponentsAreSafe(checkBase, dir)) return null
    let info
    try { info = lstatSync(dir) } catch { info = null }
    if (info === null) {
      if (!create) return null
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      info = lstatSync(dir)
    }
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    if ((info.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700)
      const after = lstatSync(dir)
      if ((after.mode & 0o077) !== 0) return null
    }
    return dir
  } catch {
    return null
  }
}

export function enableVajraCompileCache(env: NodeJS.ProcessEnv = process.env, options: { createDir?: boolean } = {}): boolean {
  try {
    if (typeof enableCompileCache !== 'function') return false
    if (typeof getCompileCacheDir === 'function' && getCompileCacheDir() !== undefined) return false
    const dir = compileCacheDir(env, options.createDir === true)
    if (dir === null) return false
    enableCompileCache(dir)
    return true
  } catch {
    return false
  }
}

enableVajraCompileCache()

function existingComponentsAreSafe(root: string, dir: string): boolean {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  let current = root
  let nearest: string | null = null
  for (const part of dir.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    let info
    try { info = lstatSync(current) } catch { continue }
    nearest = current
    if (info.isSymbolicLink() || !info.isDirectory()) return false
    if (uid !== undefined && info.uid !== uid) return false
  }
  // The nearest existing ancestor must be a writable directory before anything is created under it; a recursive mkdir on a special filesystem such as /proc does not return.
  let ancestor = nearest ?? root
  for (;;) {
    try {
      const info = lstatSync(ancestor)
      if (info.isDirectory()) break
      if (!info.isSymbolicLink()) return false
    } catch {   }
    const parent = dirname(ancestor)
    if (parent === ancestor) return false
    ancestor = parent
  }
  try { accessSync(ancestor, constants.W_OK) } catch { return false }
  return true
}

function realPathAnywhere(path: string): string {
  let existing = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest.reverse())
    } catch {
      const parent = dirname(existing)
      if (parent === existing) return resolve(path)
      rest.push(existing.slice(parent.length + 1))
      existing = parent
    }
  }
}

// A cache the confined shell could read or write would let it poison the outer process's compiled code, so it is never used inside a project.
function stateInsideProjectDir(dir: string): boolean {
  const candidates: string[] = []
  try { candidates.push(process.cwd()) } catch {   }
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string
    if (token === '--') break
    if (token === '--project' && i + 1 < argv.length) candidates.push(argv[i + 1] as string)
    else if (token.startsWith('--project=')) candidates.push(token.slice('--project='.length))
  }
  const state = realPathAnywhere(dir)
  return candidates.some(candidate => {
    const project = realPathAnywhere(candidate)
    const rel = relative(project, state)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep))
  })
}
