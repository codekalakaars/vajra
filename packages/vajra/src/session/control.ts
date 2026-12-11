import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'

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

/** Make the control directory private, or say why that cannot be done. A directory that is not ours, not a directory, or a link is refused. */
export function prepareControlDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = controlDir(env)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return dir
  } catch {
    return null
  }
}
