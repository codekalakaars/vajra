import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

/**
 * Where a session's project is, and where the confined command starts.
 *
 * The project is `--project` when given, else the current directory. It is
 * refused when it is the home directory itself, a parent of home, the
 * filesystem root, or a system directory: as a project the whole of it is
 * readable by the confined process, so running Vajra in `$HOME` would hand
 * the agent `~/.ssh` and every other project on the machine. A project
 * *inside* home (for example `~/code/app`) is fine and needs no flag.
 * `--allow-home-project` past that one refusal — the project is exactly
 * `$HOME` — is the only way past it, and the caller prints a warning when
 * it is used; parents of home, `/` and system directories stay refused.
 * Paths are compared after `realpath`, and by device+inode against home
 * and its ancestors, so a symlink (or a bind mount of home onto another
 * path) cannot disguise the home directory.
 */

export interface ResolvedProject {
  /** The canonical project root. */
  projectRoot: string
  /**
   * Where the confined command starts: the current directory when it is
   * inside the project, otherwise the project root.
   */
  workingDir: string
  /** True when `--allow-home-project` let a project that is `$HOME` through. */
  allowedHomeProject: boolean
}

const SYSTEM_DIRS = new Set(['/usr', '/etc', '/var', '/bin', '/sbin', '/opt', '/proc', '/sys', '/dev', '/run', '/tmp'])

/** A system directory: the named list, plus every `/lib*` spelling. Exported for the broker's root guard, which applies the same refusals. */
export function isSystemDir(path: string): boolean {
  return SYSTEM_DIRS.has(path) || /^\/lib[^/]*$/.test(path)
}

/** Same file by device+inode, so a bind mount cannot disguise a refused directory. Exported for the broker's root guard. */
export function sameFile(a: string, b: string): boolean {
  try {
    const left = statSync(a)
    const right = statSync(b)
    return left.dev === right.dev && left.ino === right.ino
  } catch {
    return false
  }
}

/** `$HOME` as the rest of Vajra sees it: the environment's spelling, canonicalised when it exists. */
export function canonicalHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HOME ?? homedir()
  const absolute = resolve(raw)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

/** Every ancestor of `path`, itself first, up to `/`. */
function ancestors(path: string): string[] {
  const out: string[] = []
  let current = path
  for (;;) {
    out.push(current)
    if (current === '/') return out
    const parent = resolve(current, '..')
    if (parent === current) return out
    current = parent
  }
}

export interface ProjectResolutionOptions {
  /** The `--project` value, when given. */
  project?: string
  /** `--allow-home-project`. */
  allowHomeProject?: boolean
  /** The current directory, for tests; defaults to the process's. */
  cwd?: string
  /** The environment `$HOME` is read from, for tests. */
  env?: NodeJS.ProcessEnv
}

export function resolveProject(options: ProjectResolutionOptions = {}): ResolvedProject {
  const env = options.env ?? process.env
  const cwdRaw = options.cwd ?? process.cwd()
  let cwd: string
  try {
    cwd = realpathSync(resolve(cwdRaw))
  } catch {
    throw new Error(`current directory does not exist: ${cwdRaw}`)
  }
  const given = options.project
  // An empty `--project ''` is not the current directory: `resolve(cwd, '')` would silently
  // make it so, running (and recording) in a project nobody named.
  if (given === '') throw new Error('--project needs a path, not an empty string')
  const candidate = given === undefined ? cwd : resolve(cwdRaw, given)
  let projectRoot: string
  try {
    projectRoot = realpathSync(candidate)
  } catch {
    throw new Error(given === undefined
      ? `project directory does not exist: ${candidate}`
      : `--project ${given}: no such directory: ${candidate}`)
  }
  let isDir = false
  try { isDir = statSync(projectRoot).isDirectory() } catch { isDir = false }
  if (!isDir) {
    throw new Error(given === undefined
      ? `project is not a directory: ${projectRoot}`
      : `--project ${given}: not a directory: ${projectRoot}`)
  }

  const home = canonicalHome(env)
  const shownHome = home
  const insideHome = `: a project inside the home directory (for example ${shownHome}/code/app) is fine and needs no flag`

  // A bind mount of home, an ancestor of home or a system directory onto
  // another path has that path's inode, so compare inodes as well as
  // canonical spellings; realpath alone cannot see through the mount.
  const isHome = projectRoot === home || (home !== '/' && sameFile(projectRoot, home))
  const homeAncestors = ancestors(home)
  const isHomeAncestor = !isHome && homeAncestors.slice(1).some(ancestor => projectRoot === ancestor || sameFile(projectRoot, ancestor))
  const isSystem = isSystemDir(projectRoot) || [...SYSTEM_DIRS].some(dir => existsSync(dir) && sameFile(projectRoot, dir)) || /^\/lib[^/]*$/.test(projectRoot)

  if (isSystem) {
    throw new Error(`refusing to use ${projectRoot} as the project: it is a system directory, and a confined process could read all of it${insideHome}`)
  }
  if (projectRoot === '/') {
    throw new Error(`refusing to use / as the project: the confined process could read the whole filesystem${insideHome}`)
  }
  if (isHome) {
    if (!options.allowHomeProject) {
      throw new Error(`refusing to use ${projectRoot} as the project: it is your home directory, and a confined process could read ~/.ssh and every other project in it. Use a project inside your home directory instead (for example ${shownHome}/code/app), or pass --allow-home-project to accept that risk`)
    }
    const workingDir = cwd === projectRoot || cwd.startsWith(`${projectRoot}/`) ? cwd : projectRoot
    return { projectRoot, workingDir, allowedHomeProject: true }
  }
  if (isHomeAncestor) {
    throw new Error(`refusing to use ${projectRoot} as the project: it is a parent of your home directory (${shownHome}), and a confined process could read every home on this machine${insideHome}`)
  }

  const workingDir = cwd === projectRoot || cwd.startsWith(`${projectRoot}/`) ? cwd : projectRoot
  return { projectRoot, workingDir, allowedHomeProject: false }
}

/** The warning printed when `--allow-home-project` is what let the run start. */
export function homeProjectWarning(projectRoot: string): string {
  return `vajra: warning: --allow-home-project: the project is your home directory (${projectRoot}), so the confined process can read everything in it that is not hidden, including ~/.ssh and other projects. A project inside the home directory (for example ${projectRoot}/code/app) does not need this flag\n`
}
