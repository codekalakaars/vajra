import { forgetPermissions } from '../session/permissions-db.js'
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync, writeSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ActivityEvent, NewActivityEvent, SessionMeta } from './events.js'
import { cleanSessionName, sessionDisplayName } from './name.js'
import { defaultRetentionPolicy, planPrune, removeSessionDir, type PruneResult, type RetentionPolicy } from './retention.js'
import { processExists, processLive, procStartTime as startedAt } from '../platform/processes.js'

export function activityRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(env.HOME ?? homedir(), '.local', 'state')
  return join(base, 'vajra', 'activity')
}

let lastStart = 0
function nextStart(): number {
  lastStart = Math.max(Date.now(), lastStart + 1)
  return lastStart
}

export const MAX_EVENTS = 200_000

export function nearestExistingAncestor(dir: string): string {
  let current = dir
  for (;;) {
    try {
      lstatSync(current)
      return current
    } catch {
      const parent = dirname(current)
      if (parent === current) return current
      current = parent
    }
  }
}

// This must run before any recursive mkdirSync under a caller-named root: Node's recursive mkdir retries an uncreatable level on a special filesystem such as /proc forever, so XDG_STATE_HOME=/proc/... hung instead of refusing.
export function uncreatableAncestor(dir: string): string | null {
  const ancestor = nearestExistingAncestor(dir)
  let info
  try {
    info = lstatSync(ancestor)
  } catch {
    return ancestor
  }
  let isDir = info.isDirectory()
  if (!isDir && info.isSymbolicLink()) {
    try { isDir = statSync(ancestor).isDirectory() } catch { isDir = false }
  }
  if (!isDir) return ancestor
  try {
    accessSync(ancestor, constants.W_OK)
  } catch {
    return ancestor
  }
  return null
}

export function assertDirCreatable(dir: string, label: string, fix: string): void {
  try {
    lstatSync(dir)
    return
  } catch {}
  const ancestor = uncreatableAncestor(dir)
  if (ancestor === null) return
  let isDir = false
  try { isDir = lstatSync(ancestor).isDirectory() } catch {}
  throw new Error(isDir
    ? `cannot create ${label} ${dir}: ${ancestor} is not writable; ${fix}`
    : `cannot create ${label} ${dir}: ${ancestor} exists and is not a directory; ${fix}`)
}

function privateDir(path: string): void {
  let info
  try { info = lstatSync(path) } catch { info = null }
  if (info?.isSymbolicLink()) throw new Error(`the activity directory ${path} is a symbolic link; refusing to write through it`)
  assertDirCreatable(path, 'the activity directory', 'make it writable or point XDG_STATE_HOME at a writable directory, then run the command again')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

export function newSessionId(now = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

export class ActivityLog {
  readonly id: string
  readonly dir: string
  private fd: number | null
  private count = 0
  private full = false
  private readonly meta: SessionMeta

  private constructor(dir: string, meta: SessionMeta, fd: number) {
    this.id = meta.id
    this.dir = dir
    this.meta = meta
    this.fd = fd
  }

  static start(meta: Omit<SessionMeta, 'version' | 'id' | 'pid' | 'startedAt'>, root = activityRoot()): ActivityLog {
    privateDir(root)
    try { pruneActivity(root) } catch {}
    let dir: string | null = null
    for (let attempt = 0; attempt < 20 && dir === null; attempt++) {
      const candidate = join(root, newSessionId())
      try {
        mkdirSync(candidate, { mode: 0o700 })
        dir = candidate
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if (dir === null) throw new Error('could not make a new session directory after several attempts (session id collisions)')
    const id = basename(dir)
    chmodSync(dir, 0o700)
    const procStartTime = startedAt(process.pid)
    const cleanedName = cleanSessionName(meta.name)
    const full: SessionMeta = { version: 1, id, pid: process.pid, startedAt: nextStart(), ...meta, ...(cleanedName === undefined ? {} : { name: cleanedName }), ...(procStartTime !== null ? { procStartTime } : {}) }
    if (cleanedName === undefined) delete full.name
    writeAtomic(join(dir, 'meta.json'), JSON.stringify(full))
    const fd = openSync(join(dir, 'events.jsonl'), 'a', 0o600)
    return new ActivityLog(dir, full, fd)
  }

  get sources(): SessionMeta['sources'] {
    return this.meta.sources
  }

  get agent(): string | null {
    return this.meta.agent
  }

  get name(): string | undefined {
    return this.meta.name
  }

  get network(): SessionMeta['network'] {
    return this.meta.network
  }

  append(event: NewActivityEvent): void {
    if (this.fd === null) return
    if (this.count >= MAX_EVENTS) {
      if (!this.full) {
        this.full = true
        this.write({ kind: 'note', t: Date.now(), text: `the log reached ${MAX_EVENTS} events; later events were not recorded` })
      }
      return
    }
    this.write({ ...event, t: event.t ?? Date.now() } as ActivityEvent)
  }

  note(text: string): void {
    this.append({ kind: 'note', text })
  }

  private write(event: ActivityEvent): void {
    try {
      writeSync(this.fd as number, `${JSON.stringify(event)}\n`)
      this.count++
    } catch {
      this.close()
    }
  }

  end(exitCode: number | null): void {
    if (this.fd === null) return
    this.close()
    try {
      writeAtomic(join(this.dir, 'meta.json'), JSON.stringify({ ...this.meta, endedAt: Date.now(), ...(exitCode === null ? {} : { exitCode }) }))
    } catch {
    }
  }

  get overload(): SessionMeta['overload'] {
    return this.meta.overload === undefined ? undefined : { ...this.meta.overload }
  }

  setCgroup(info: NonNullable<SessionMeta['cgroup']>): void {
    if (this.fd === null) return
    this.meta.cgroup = info
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  setOverload(level: 'ok' | 'warning' | 'critical', why: string, actsAt?: number | null): void {
    if (this.fd === null) return
    if (level === 'ok') { if (this.meta.overload === undefined) return; delete this.meta.overload }
    else this.meta.overload = { level, why: why.slice(0, 300), ...(actsAt !== undefined && actsAt !== null && Number.isFinite(actsAt) ? { actsAt } : {}) }
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  setHelperWaiting(waiting: boolean): void {
    if (this.fd === null || (this.meta.helperWaiting === true) === waiting) return
    if (waiting) this.meta.helperWaiting = true
    else delete this.meta.helperWaiting
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  setPolicyHash(hash: string): void {
    if (this.fd === null || this.meta.policyHash === hash) return
    this.meta.policyHash = hash
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  setSources(sources: Partial<SessionMeta['sources']>): void {
    Object.assign(this.meta.sources, sources)
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  setPolicy(policy: string, network: SessionMeta['network']): void {
    this.meta.policy = policy
    this.meta.network = network
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch {}
  }

  private close(): void {
    if (this.fd === null) return
    try { closeSync(this.fd) } catch {}
    this.fd = null
  }
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, path)
}

export interface StoredSession {
  meta: SessionMeta
  dir: string
  running: boolean
  sizeBytes: number
}

export function sessionSizeBytes(dir: string): number {
  let total = 0
  const walk = (path: string): void => {
    let info
    try { info = lstatSync(path) } catch { return }
    if (info.isDirectory()) {
      let names: string[]
      try { names = readdirSync(path) } catch { return }
      for (const name of names) walk(join(path, name))
    } else if (info.isFile()) {
      total += info.size
    }
  }
  walk(dir)
  return total
}

function isRunning(meta: SessionMeta): boolean {
  if (meta.endedAt !== undefined) return false
  return processLive(meta.pid, meta.procStartTime)
}

export function listSessions(root = activityRoot()): StoredSession[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    if (code === 'ENOTDIR') {
      // A disabled activity leaf has no logs. A broken state ancestor is still a configuration error.
      try { if (lstatSync(root).isFile()) return [] } catch {}
    }
    throw new Error(`the activity directory ${root} cannot be read (${error instanceof Error ? error.message : String(error)}); check XDG_STATE_HOME and the directory's permissions`)
  }
  const sessions: StoredSession[] = []
  for (const name of names) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(name)) continue
    const dir = join(root, name)
    try {
      // A symlink planted under the activity directory would otherwise let a foreign meta.json be listed and acted on; only real directories and files are read.
      const dirInfo = lstatSync(dir)
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue
      const metaFile = join(dir, 'meta.json')
      const metaInfo = lstatSync(metaFile)
      if (metaInfo.isSymbolicLink() || !metaInfo.isFile()) continue
      const meta = JSON.parse(readFileSync(metaFile, 'utf-8')) as SessionMeta
      if (meta.version !== 1 || meta.id !== name) continue
      sessions.push({ meta, dir, running: isRunning(meta), sizeBytes: sessionSizeBytes(dir) })
    } catch {
    }
  }
  return sessions.sort((a, b) => b.meta.startedAt - a.meta.startedAt)
}

export function findSession(selector: string, root = activityRoot()): StoredSession {
  const sessions = listSessions(root)
  if (sessions.length === 0) throw new Error('no recorded sessions yet')
  if (selector === 'last') return sessions[0] as StoredSession
  const describe = (session: StoredSession): string => {
    const name = sessionDisplayName(session.meta)
    return name === null ? session.meta.id : `${session.meta.id} (${name})`
  }
  const exactNames = sessions.filter(session => sessionDisplayName(session.meta) === selector)
  if (exactNames.length === 1) return exactNames[0] as StoredSession
  if (exactNames.length > 1) throw new Error(`"${selector}" matches ${exactNames.length} sessions by name: ${exactNames.map(describe).join(', ')}; give a session id instead`)
  const idMatches = sessions.filter(session => session.meta.id.startsWith(selector))
  if (idMatches.length === 1) return idMatches[0] as StoredSession
  if (idMatches.length > 1) throw new Error(`"${selector}" matches ${idMatches.length} sessions: ${idMatches.map(describe).join(', ')}; give more of the id`)
  const nameMatches = sessions.filter(session => sessionDisplayName(session.meta)?.startsWith(selector) ?? false)
  if (nameMatches.length === 1) return nameMatches[0] as StoredSession
  if (nameMatches.length > 1) throw new Error(`"${selector}" matches ${nameMatches.length} sessions by name: ${nameMatches.map(describe).join(', ')}; give more of the name or a session id`)
  throw new Error(`no session matches "${selector}"; run vajra activity to list them`)
}

export function pruneActivity(root = activityRoot(), policy: RetentionPolicy = {}): PruneResult {
  const limits = defaultRetentionPolicy(policy)
  const planned = planPrune(listSessions(root), { ...limits, ...(policy.now !== undefined ? { now: policy.now } : {}), ...(policy.dryRun !== undefined ? { dryRun: policy.dryRun } : {}) })
  if (planned.dryRun) {
    planned.policy = { ...limits, dryRun: true }
    return planned
  }
  const failures: PruneResult['failures'] = []
  const removed: PruneResult['removed'] = []
  for (const candidate of planned.removed) {
    try {
      // Re-check liveness at deletion time, not only at plan time: a session that started (again) since the plan must never be removed under it.
      let liveAgain = false
      try {
        const meta = JSON.parse(readFileSync(join(candidate.dir, 'meta.json'), 'utf-8')) as SessionMeta
        liveAgain = meta.endedAt === undefined && Number.isInteger(meta.pid) && isRunning(meta)
      } catch {}
      if (liveAgain) failures.push({ id: candidate.id, dir: candidate.dir, message: 'its process is running again; left alone' })
      else if (removeSessionDir(candidate.dir)) removed.push(candidate)
      else failures.push({ id: candidate.id, dir: candidate.dir, message: 'not a recognisable session directory any more; left alone' })
    } catch (error) {
      failures.push({ id: candidate.id, dir: candidate.dir, message: error instanceof Error ? error.message : String(error) })
    }
  }
  try { forgetPermissions(root, removed.map(candidate => candidate.id)) } catch {}
  const removedBytes = removed.reduce((sum, candidate) => sum + candidate.sizeBytes, 0)
  return {
    removed,
    failures,
    kept: planned.kept + failures.length,
    totalBytesBefore: planned.totalBytesBefore,
    totalBytesAfter: planned.totalBytesBefore - removedBytes,
    dryRun: false,
    policy: { ...limits },
  }
}

export type RemoveSessionResult =
  | { ok: true; message: string }
  | { ok: false; reason: 'bad-id' | 'not-found' | 'running' | 'not-removable'; message: string }

// Remove one named session's whole record directory, companion files included, through the same checked
// removal pruning uses. The id must be exactly the shape newSessionId makes, so a traversal or prefix
// spelling can never name a directory outside this session's own record.
export function removeSessionRecord(id: string, root = activityRoot()): RemoveSessionResult {
  if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id)) {
    return { ok: false, reason: 'bad-id', message: 'bad session id' }
  }
  const dir = join(root, id)
  let meta: SessionMeta
  try {
    const dirInfo = lstatSync(dir)
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { ok: false, reason: 'not-found', message: `no session matches "${id}"` }
    }
    const metaInfo = lstatSync(join(dir, 'meta.json'))
    if (metaInfo.isSymbolicLink() || !metaInfo.isFile()) {
      return { ok: false, reason: 'not-found', message: `no session matches "${id}"` }
    }
    meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8')) as SessionMeta
  } catch {
    return { ok: false, reason: 'not-found', message: `no session matches "${id}"` }
  }
  if (meta.version !== 1 || meta.id !== id) {
    return { ok: false, reason: 'not-removable', message: `session ${id} is not a recognisable session record; left alone` }
  }
  // Re-check liveness at removal time, as pruning does: what a caller saw earlier may be stale by now.
  if (meta.endedAt === undefined && Number.isInteger(meta.pid) && isRunning(meta)) {
    return { ok: false, reason: 'running', message: `session ${id} is still running; its record cannot be removed` }
  }
  if (!removeSessionDir(dir)) {
    return { ok: false, reason: 'not-removable', message: `session ${id} could not be removed; left alone` }
  }
  try { forgetPermissions(root, [id]) } catch {}
  return { ok: true, message: `Removed session ${id}.` }
}

const MAX_EVENT_BYTES = 64 * 1024 * 1024
const MAX_EVENT_LINE = 4 * 1024 * 1024

// A symlinked events file is never followed, and reading stops at the byte cap instead of loading an oversized log whole.
export function readEvents(dir: string): ActivityEvent[] {
  const file = join(dir, 'events.jsonl')
  let fd: number
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile()) return []
    fd = openSync(file, 'r')
  } catch { return [] }
  const events: ActivityEvent[] = []
  let pending = ''
  let total = 0
  const buffer = Buffer.alloc(1024 * 1024)
  const decoder = new StringDecoder('utf-8')
  try {
    while (total < MAX_EVENT_BYTES) {
      const wanted = Math.min(buffer.length, MAX_EVENT_BYTES - total)
      const read = readSync(fd, buffer, 0, wanted, total)
      if (read === 0) break
      total += read
      pending += decoder.write(buffer.subarray(0, read))
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      if (pending.length > MAX_EVENT_LINE) pending = ''
      for (const line of lines) {
        if (line === '' || line.length > MAX_EVENT_LINE) continue
        try {
          const event = JSON.parse(line) as ActivityEvent
          if (typeof event === 'object' && event !== null && typeof event.kind === 'string') events.push(event)
        } catch {
        }
      }
    }
  } catch {} finally {
    try { closeSync(fd) } catch {}
  }
  return events
}
