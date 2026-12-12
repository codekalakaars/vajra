import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { activityRoot, uncreatableAncestor } from '../activity/log.js'
import { processExists } from '../platform/processes.js'

const MAX_SOCKET_PATH = 100

export function controlDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'control')
}

export function controlSocketPath(pid: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const path = join(controlDir(env), `${Math.trunc(pid)}.sock`)
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH ? path : null
}

function sweepDeadSockets(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const match = /^(\d{1,10})\.sock$/.exec(name)
    if (match === null || processExists(Number(match[1]))) continue
    const path = join(dir, name)
    try {
      if (lstatSync(path).isSocket()) unlinkSync(path)
    } catch {}
  }
}

// Existing components are checked before anything is made: mkdirSync(recursive) would otherwise follow a planted link such as ~/.local and create the socket directory outside HOME, before the launch that would have refused the run.
export function prepareControlDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = controlDir(env)
  if (!existingComponentsAreRealDirs(dir, env)) return null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    sweepDeadSockets(dir)
    return dir
  } catch {
    return null
  }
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

export function stateInsideProject(projectRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const state = realPathAnywhere(dirname(activityRoot(env)))
  const project = realPathAnywhere(projectRoot)
  const rel = relative(project, state)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep) && resolve(project, rel) === state)
}

export function existingComponentsAreRealDirs(dir: string, env: NodeJS.ProcessEnv): boolean {
  const xdg = env.XDG_STATE_HOME
  const root = xdg !== undefined && isAbsolute(xdg) ? xdg : (env.HOME ?? homedir())
  if (dir !== root && !dir.startsWith(`${root}${sep}`)) return false
  if (uncreatableAncestor(dir) !== null) return false
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  let current = root
  for (const part of dir.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    let info
    try { info = lstatSync(current) } catch { continue }
    if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) return false
  }
  return true
}
