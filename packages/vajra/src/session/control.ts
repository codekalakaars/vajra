import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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
    } catch {   }
  }
}

function sweepDeadPanelRecords(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const match = /^(\d{1,10})\.panel\.json$/.exec(name)
    if (match === null || processExists(Number(match[1]))) continue
    const path = join(dir, name)
    try {
      if (lstatSync(path).isFile()) unlinkSync(path)
    } catch {   }
  }
}

export interface PanelRecord {
  version: 1
  pid: number
  port: number
  token: string
  procStartTime: string
}

export function panelRecordPath(pid: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(controlDir(env), `${Math.trunc(pid)}.panel.json`)
}

export function writePanelRecord(record: PanelRecord, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = prepareControlDir(env)
  if (dir === null) return false
  const path = panelRecordPath(record.pid, env)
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
    if (fd !== null) { try { closeSync(fd) } catch {   } }
    try { rmSync(staging, { force: true }) } catch {   }
    return false
  }
}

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
  } catch {   }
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
    sweepDeadPanelRecords(dir)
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
