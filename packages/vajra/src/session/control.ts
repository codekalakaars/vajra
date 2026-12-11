import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { processExists } from '../platform/processes.js'

/**
 * Where a running session's control socket lives, for the dashboard to find it.
 *
 * `$XDG_STATE_HOME/vajra/control/<pid>.sock` (else under `~/.local/state`), in a directory made 0700 and owned by the
 * user, beside the activity record the shell cannot see. The pid is the session's outer vajra process, which the record
 * already names, so a dashboard that has verified the pid (owner, command line, start time) knows the socket is that
 * session's. A socket path is limited to about 108 bytes, so a very long state directory has no control socket and the
 * session simply is not controllable from the dashboard; it still works.
 */

const MAX_SOCKET_PATH = 100

export function controlDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'control')
}

export function controlSocketPath(pid: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const path = join(controlDir(env), `${Math.trunc(pid)}.sock`)
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH ? path : null
}

/**
 * Remove the sockets that sessions which no longer exist left behind (a SIGKILLed session cannot unlink its own).
 * Only a real socket named `<pid>.sock` whose pid is gone is removed, with a link never followed.
 */
function sweepDeadSockets(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const match = /^(\d{1,10})\.sock$/.exec(name)
    if (match === null || processExists(Number(match[1]))) continue
    const path = join(dir, name)
    try {
      if (lstatSync(path).isSocket()) unlinkSync(path)
    } catch { /* gone already, or not ours to remove */ }
  }
}

/**
 * Make the control directory private, or say why that cannot be done. A directory that is not ours, not a directory, or a link is refused.
 *
 * Existing components below HOME (or below an absolute XDG_STATE_HOME) are checked before
 * anything is made: `mkdirSync(recursive)` would otherwise follow a planted link such as
 * `~/.local` and create the socket directory outside HOME, before the launch that would
 * have refused the run. A refusal here only loses the dashboard socket; the session works.
 */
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
 * Whether Vajra's state directory (the activity record, the policy-trust markers, the control sockets) lies inside the
 * project. The shell is hidden from that state only because it is outside what the view shows; inside the project it is
 * visible, and the shell could read the record, add its own hash to the trusted list, or talk to a session's control
 * socket to allow a host it was just refused. A link that leads into the project counts as inside it.
 */
export function stateInsideProject(projectRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const state = realPathAnywhere(dirname(activityRoot(env)))
  const project = realPathAnywhere(projectRoot)
  const rel = relative(project, state)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep) && resolve(project, rel) === state)
}

/** Every existing component from HOME (or an absolute XDG_STATE_HOME) down to `dir` is a real directory owned by this user. */
function existingComponentsAreRealDirs(dir: string, env: NodeJS.ProcessEnv): boolean {
  const xdg = env.XDG_STATE_HOME
  const root = xdg !== undefined && isAbsolute(xdg) ? xdg : (env.HOME ?? homedir())
  if (dir !== root && !dir.startsWith(`${root}${sep}`)) return false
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
