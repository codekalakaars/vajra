import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { activityRoot, uncreatableAncestor } from '../activity/log.js'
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

/** Remove panel-address records (below) left by sessions whose process is gone, for the same reason. */
function sweepDeadPanelRecords(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const match = /^(\d{1,10})\.panel\.json$/.exec(name)
    if (match === null || processExists(Number(match[1]))) continue
    const path = join(dir, name)
    try {
      if (lstatSync(path).isFile()) unlinkSync(path)
    } catch { /* gone already, or not ours to remove */ }
  }
}

/**
 * Where a running session leaves its control-page address, for `vajra status` to show on
 * demand: no token URL is printed at startup any more, so this private record is how a
 * developer in another terminal finds the page. It lives at
 * `$XDG_STATE_HOME/vajra/control/<pid>.panel.json`, beside the session's control socket: 0600 in the 0700
 * control directory, holding the token the way the dashboard's `ui.json` holds its own.
 * A record is only ever written after the page is listening, and `vajra status` trusts one
 * only for the verified session pid it names.
 */
export interface PanelRecord {
  /** Format version of the panel record file; absent in records written before it was carried, read as this version. A different version is not trusted. */
  version: 1
  pid: number
  port: number
  token: string
  procStartTime: string
}

export function panelRecordPath(pid: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(controlDir(env), `${Math.trunc(pid)}.panel.json`)
}

/** Write this process's panel record, staged and renamed so a reader never sees half of it. Best effort: false when the control directory cannot be made private, which loses only the on-demand address. */
export function writePanelRecord(record: PanelRecord, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = prepareControlDir(env)
  if (dir === null) return false
  const path = panelRecordPath(record.pid, env)
  // Staged under a random name and opened exclusively, as ui.json and the disk-growth records
  // are: a predictable name opened with 'w' would follow a planted link and write through it.
  const staging = join(dir, `.${record.pid}.panel.json.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let fd: number | null = null
  try {
    fd = openSync(staging, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify({ ...record, version: 1 })}\n`)
    closeSync(fd)
    fd = null
    renameSync(staging, path)
    return true
  } catch {
    if (fd !== null) { try { closeSync(fd) } catch { /* already closed */ } }
    try { rmSync(staging, { force: true }) } catch { /* nothing staged */ }
    return false
  }
}

/** The panel record for one pid, shape-checked, or null when there is none worth trusting: unreadable, not a plain 0600 file owned by this user, or a field of the wrong shape. Mirrors the dashboard record checks. */
export function readPanelRecord(pid: number, env: NodeJS.ProcessEnv = process.env): PanelRecord | null {
  const path = panelRecordPath(pid, env)
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null
    if ((info.mode & 0o077) !== 0) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    const value: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { version, pid: recordedPid, port, token, procStartTime: started } = value as Record<string, unknown>
    if (version !== undefined && version !== 1) return null
    if (!Number.isInteger(recordedPid) || (recordedPid as number) <= 0 || recordedPid !== pid) return null
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return null
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token) || token.length < 16) return null
    if (typeof started !== 'string' || !/^\d+$/.test(started)) return null
    return { version: 1, pid: recordedPid as number, port: port as number, token, procStartTime: started }
  } catch {
    return null
  }
}

/** Remove a panel record, but only the one carrying this token: a newer session that reused the pid has overwritten the file, and its record is not this one's to delete. */
export function removePanelRecord(pid: number, token: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const current = readPanelRecord(pid, env)
    if (current !== null && current.token !== token) return
    rmSync(panelRecordPath(pid, env), { force: true })
  } catch { /* already gone */ }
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
    sweepDeadPanelRecords(dir)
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

/** Every existing component from HOME (or an absolute XDG_STATE_HOME) down to `dir` is a real directory owned by this user. Shared with the disk-growth registry, which makes its own private directory the same way. */
export function existingComponentsAreRealDirs(dir: string, env: NodeJS.ProcessEnv): boolean {
  const xdg = env.XDG_STATE_HOME
  const root = xdg !== undefined && isAbsolute(xdg) ? xdg : (env.HOME ?? homedir())
  if (dir !== root && !dir.startsWith(`${root}${sep}`)) return false
  // A missing root under a non-writable ancestor (XDG_STATE_HOME=/proc/...) must refuse here:
  // the recursive mkdir that follows does not come back on such a filesystem.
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
