import { accessSync, chmodSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { enableCompileCache, getCompileCacheDir } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Node's compile cache for the outer process, enabled before the rest of
 * the command tree loads (`cli/index.ts` imports this module second, after
 * the platform guard). Reusing compiled JavaScript saved a paired median
 * of about 18 ms on the session module graph and about 29 ms on the whole
 * command tree in the warm measurements recorded in docs/performance.md;
 * populating the cache on the first sessions costs roughly that much
 * once, spread over those starts.
 *
 * The cache is only ever enabled in a directory Vajra can establish as
 * its own: `$XDG_STATE_HOME/vajra/compile-cache` when the variable is
 * absolute, else the same path under `~/.local/state` — an absolute HOME
 * is required, and the password-entry home is never substituted, so a
 * pure-print command without HOME writes nothing. Every existing
 * component from that root down must be a real directory owned by this
 * user (a link or another owner's directory is refused, never followed),
 * the directory is kept 0700, and the state directory must not lie inside
 * the project (the current directory, or `--project` when given), where
 * the confined shell could reach it. Any failure — including a Node
 * without `enableCompileCache`, or one where the caller already enabled
 * a cache themselves — is a quiet `false`: the cache is an optimization,
 * never a reason to refuse or warn.
 *
 * Creating the directory is deliberately not done at startup: a command
 * that refuses (a usage error, an unenforceable kernel, a symlinked
 * state parent) creates nothing, and a cache directory created before
 * those checks would break that. Startup therefore only *uses* a cache
 * directory that already exists and validates; `activity/session.ts`
 * creates it (with `createDir`) once a session's startup checks have
 * passed and its own state directory is being made anyway. The first
 * session thus populates the cache for the modules it loads after that
 * point, the second for the session graph itself, and every run after
 * that reuses it from the first import.
 *
 * `VAJRA_NO_COMPILE_CACHE=1` turns it off. The inner guard process does
 * not import this module: the state directory is deliberately outside
 * its bubblewrap view, and a cache inside the view would be cold on
 * every session.
 */

/**
 * The directory the compile cache would live in, validated, or `null` when
 * it must not be used. With `create` false (the startup default) an absent
 * directory is `null` and nothing is created; with `create` true the
 * directory is made 0700 first, for the one caller that runs after a
 * session's startup checks have passed and may create state anyway.
 */
export function compileCacheDir(env: NodeJS.ProcessEnv = process.env, create = false): string | null {
  if (env.VAJRA_NO_COMPILE_CACHE === '1') return null
  const xdg = env.XDG_STATE_HOME
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : null
  if (base === null) return null
  const dir = xdg !== undefined && isAbsolute(xdg) ? join(base, 'vajra', 'compile-cache') : join(base, '.local', 'state', 'vajra', 'compile-cache')
  if (stateInsideProjectDir(dir)) return null
  try {
    // Components are judged from HOME down whenever the directory is under
    // HOME (the usual XDG-under-home case included), so a symlinked `.local`
    // on the way is refused exactly as the session's own state machinery
    // refuses it, and nothing is created through it. An XDG root outside
    // HOME is judged from its own root down, as the control directory is.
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

/** Enable Node's compile cache in the validated directory. True when it was enabled. Never throws. */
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

// Runs on import: this module is imported before everything it can cache.
enableVajraCompileCache()

/**
 * Whether every existing component from `root` down to `dir` is a real
 * directory owned by this user, and the nearest existing ancestor is a
 * writable directory below which creation cannot loop (a special
 * filesystem such as `/proc`): the same reasons `session/control.ts`
 * refuses a control directory, minus the socket-specific parts.
 */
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
  // The nearest existing ancestor (the root itself when nothing below it
  // exists yet) must be a writable directory before anything is created
  // under it; a recursive mkdir on a special filesystem does not return.
  let ancestor = nearest ?? root
  for (;;) {
    try {
      const info = lstatSync(ancestor)
      if (info.isDirectory()) break
      if (!info.isSymbolicLink()) return false
    } catch { /* judged below as not creatable */ }
    const parent = dirname(ancestor)
    if (parent === ancestor) return false
    ancestor = parent
  }
  try { accessSync(ancestor, constants.W_OK) } catch { return false }
  return true
}

/** The real path of a path that may not exist yet: its nearest existing ancestor, resolved, with the rest put back. */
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

/**
 * Whether `dir` (a state directory) lies inside a candidate project: the
 * current directory, or the `--project` value when one is given before
 * `--`. A cache the confined shell could read or write would let it
 * poison the outer process's compiled code, so it is never used there.
 */
function stateInsideProjectDir(dir: string): boolean {
  const candidates: string[] = []
  try { candidates.push(process.cwd()) } catch { /* no current directory: judge the flag alone */ }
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
