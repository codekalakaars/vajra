import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface ResolvedProject {
  projectRoot: string
  workingDir: string
  allowedHomeProject: boolean
  // Set only when projectRoot was found by walking up from the current directory (see discoverEnclosing): the current directory that was walked up from.
  discoveredFrom?: string
}

const SYSTEM_DIRS = new Set(['/usr', '/etc', '/var', '/bin', '/sbin', '/opt', '/proc', '/sys', '/dev', '/run', '/tmp'])

export function isSystemDir(path: string): boolean {
  return SYSTEM_DIRS.has(path) || /^\/lib[^/]*$/.test(path)
}

export function sameFile(a: string, b: string): boolean {
  try {
    const left = statSync(a)
    const right = statSync(b)
    return left.dev === right.dev && left.ino === right.ino
  } catch {
    return false
  }
}

export function canonicalHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HOME ?? homedir()
  const absolute = resolve(raw)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

// The same file name the guard loads as POLICY_FILE (guard/project-policy.ts); this module sits below that layer, so the name is spelled out here and the two must move together.
const POLICY_FILENAME = '.vajra.json'

function policyMarker(dir: string): 'file' | 'other' | 'none' {
  try {
    return lstatSync(join(dir, POLICY_FILENAME)).isFile() ? 'file' : 'other'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'none' : 'other'
  }
}

// The nearest folder above cwd (never cwd itself) that carries a regular .vajra.json, or undefined when there is none. The walk stops at the first marker of any kind, regular or not: a folder whose .vajra.json cannot be read as a plain file is that tree's boundary, and a farther policy must not silently govern it. It also stops at the home directory and at a system directory, never ascending past either, so discovery can neither widen a run to the whole home without the home-project refusal in resolveProject nor treat a system folder as a project.
export function findEnclosingProject(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = canonicalHome(env)
  if (cwd === home) return undefined
  if (policyMarker(cwd) !== 'none') return undefined
  let dir = dirname(cwd)
  for (;;) {
    if (isSystemDir(dir)) return undefined
    const marker = policyMarker(dir)
    if (marker === 'file') return dir
    if (marker === 'other') return undefined
    if (dir === home) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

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
  project?: string
  allowHomeProject?: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  // Only when no project was named: walk up from the current directory to the nearest enclosing .vajra.json and use that folder as the project, keeping the current directory as workingDir. An explicit project is a boundary the caller named, so it is never walked past; scripts pin --project . for this folder alone.
  discoverEnclosing?: boolean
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
  if (given === '') throw new Error('--project needs a path, not an empty string')
  let discoveredFrom: string | undefined
  let candidate = given === undefined ? cwd : resolve(cwdRaw, given)
  if (given === undefined && options.discoverEnclosing === true) {
    const enclosing = findEnclosingProject(cwd, env)
    if (enclosing !== undefined && enclosing !== cwd) {
      candidate = enclosing
      discoveredFrom = cwd
    }
  }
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
    return { projectRoot, workingDir, allowedHomeProject: true, ...(discoveredFrom !== undefined ? { discoveredFrom } : {}) }
  }
  if (isHomeAncestor) {
    throw new Error(`refusing to use ${projectRoot} as the project: it is a parent of your home directory (${shownHome}), and a confined process could read every home on this machine${insideHome}`)
  }

  const workingDir = cwd === projectRoot || cwd.startsWith(`${projectRoot}/`) ? cwd : projectRoot
  return { projectRoot, workingDir, allowedHomeProject: false, ...(discoveredFrom !== undefined ? { discoveredFrom } : {}) }
}

export function homeProjectWarning(projectRoot: string): string {
  return `vajra: warning: --allow-home-project: the project is your home directory (${projectRoot}), so the confined process can read everything in it that is not hidden, including ~/.ssh and other projects. A project inside the home directory (for example ${projectRoot}/code/app) does not need this flag\n`
}
