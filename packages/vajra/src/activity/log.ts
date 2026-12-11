import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync, writeSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ActivityEvent, NewActivityEvent, SessionMeta } from './events.js'
import { cleanSessionName, sessionDisplayName } from './name.js'
import { defaultRetentionPolicy, planPrune, removeSessionDir, type PruneResult, type RetentionPolicy } from './retention.js'
import { processExists, processLive, procStartTime as startedAt } from '../platform/processes.js'

/**
 * Where sessions are recorded: `$XDG_STATE_HOME/vajra/activity` when that is an absolute path, else
 * `~/.local/state/vajra/activity`. It is under the developer's home, which the confined view hides, and
 * only the outer Vajra process writes to it. Directories are 0700 and files 0600.
 */
export function activityRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(env.HOME ?? homedir(), '.local', 'state')
  return join(base, 'vajra', 'activity')
}

// Two sessions started in the same millisecond must still sort in the order they were started, so the
// start time of each session in this process is strictly greater than the one before.
let lastStart = 0
function nextStart(): number {
  lastStart = Math.max(Date.now(), lastStart + 1)
  return lastStart
}

/** Enough events for a long unattended session; past it the log says so once and stops growing. */
export const MAX_EVENTS = 200_000

/** The nearest existing ancestor of `dir` (or `dir` itself when it exists), walking up to the root. */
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

/**
 * Why `dir` cannot be created, or null when it can: the nearest existing
 * ancestor is not a directory, or is not writable, so creating below it
 * would fail. This check must run before any recursive `mkdirSync` under a
 * caller-named root (XDG_STATE_HOME, HOME, XDG_CONFIG_HOME): Node's
 * recursive mkdir does not return promptly on a special filesystem such as
 * `/proc` — it retries the uncreatable level forever, so `vajra run` with
 * `XDG_STATE_HOME=/proc/...` hung instead of refusing. A symlinked ancestor
 * is judged by what it points at; the callers that refuse links check the
 * link itself separately.
 */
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

/**
 * Refuse to create `dir` when it cannot be created, with the reason and the
 * one step that fixes it, instead of letting a recursive mkdir fail (or, on
 * `/proc`-like filesystems, loop). `label` names the directory for the
 * reader ("the activity directory"); `fix` is the imperative step.
 */
export function assertDirCreatable(dir: string, label: string, fix: string): void {
  try {
    lstatSync(dir)
    return // already there: the caller's own checks judge it (mode, owner, link), and no creation can loop
  } catch { /* missing: judged below */ }
  const ancestor = uncreatableAncestor(dir)
  if (ancestor === null) return
  let isDir = false
  try { isDir = lstatSync(ancestor).isDirectory() } catch { /* the ancestor is named either way */ }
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

/** `YYYYMMDD-HHMMSS-xxxx`: sorts by start time, and the suffix keeps two sessions in one second apart. */
export function newSessionId(now = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

/** Append-only recorder for one session. Synchronous writes: an event must be on disk before a crash. */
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

  /** Start recording a session. Throws when the directory cannot be made private; the caller decides whether that is fatal. */
  static start(meta: Omit<SessionMeta, 'version' | 'id' | 'pid' | 'startedAt'>, root = activityRoot()): ActivityLog {
    privateDir(root)
    // Bound the record before adding to it, so it cannot grow without limit
    // just because nobody runs `vajra activity prune`. This is a directory
    // listing plus file sizes only, and a failure here must never stop the
    // session being recorded (let alone the session itself), so it is
    // swallowed whole: the next start tries again.
    try { pruneActivity(root) } catch { /* retention is housekeeping, not recording */ }
    // The id's suffix is only 16 bits, so several sessions started in the
    // same second can collide. Retrying with a fresh id costs nothing, and
    // the alternative — the EEXIST failing the recording (`getOrStartActivityLog`
    // swallows it) — is a session that runs unrecorded and invisible to
    // `vajra status`.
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
    // The start time is taken here, where pid is set, so every recorder path stamps it the same way.
    const procStartTime = startedAt(process.pid)
    // The name is stored in its cleaned form (or not at all): `--name` already
    // validated it, and a name arriving any other way must not put controls
    // into the record the listings print from.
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

  // The session-end summary reuses the meta the log was started with, instead
  // of re-reading meta.json from disk after the log has been closed.
  get agent(): string | null {
    return this.meta.agent
  }

  get name(): string | undefined {
    return this.meta.name
  }

  get network(): SessionMeta['network'] {
    return this.meta.network
  }

  /** Record one event. Never throws: observing a session must not be able to stop it. */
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
      // A full disk or a removed directory ends the recording, never the session.
      this.close()
    }
  }

  /** Mark the session finished. Safe to call more than once. */
  end(exitCode: number | null): void {
    if (this.fd === null) return
    this.close()
    try {
      writeAtomic(join(this.dir, 'meta.json'), JSON.stringify({ ...this.meta, endedAt: Date.now(), ...(exitCode === null ? {} : { exitCode }) }))
    } catch {
      // The events are already on disk; a missing end time only makes the session look interrupted.
    }
  }

  /** The overload level now, for `vajra status`, the dashboard and the control page; `ok` clears it. */
  get overload(): SessionMeta['overload'] {
    return this.meta.overload === undefined ? undefined : { ...this.meta.overload }
  }

  /** Whether kernel cgroup limits are active for this session, for `vajra status`; moved by each (re)start. */
  setCgroup(info: NonNullable<SessionMeta['cgroup']>): void {
    if (this.fd === null) return
    this.meta.cgroup = info
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch { /* see end() */ }
  }

  setOverload(level: 'ok' | 'warning' | 'critical', why: string, actsAt?: number | null): void {
    if (this.fd === null) return
    if (level === 'ok') { if (this.meta.overload === undefined) return; delete this.meta.overload }
    else this.meta.overload = { level, why: why.slice(0, 300), ...(actsAt !== undefined && actsAt !== null && Number.isFinite(actsAt) ? { actsAt } : {}) }
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch { /* see end() */ }
  }

  /** The hash of the policy the session is running now: after a restart, or a live network edit. */
  setPolicyHash(hash: string): void {
    if (this.fd === null || this.meta.policyHash === hash) return
    this.meta.policyHash = hash
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch { /* see end() */ }
  }

  /**
   * Correct which sources were recording, after the record was started with a
   * plan: a source is claimed only when it really recorded, so a tracer that
   * could not start takes the claim back (and the end mark rewrites it too).
   */
  setSources(sources: Partial<SessionMeta['sources']>): void {
    Object.assign(this.meta.sources, sources)
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch { /* see end() */ }
  }

  /** Update the policy line after a restart changed it. */
  setPolicy(policy: string, network: SessionMeta['network']): void {
    this.meta.policy = policy
    this.meta.network = network
    try { writeAtomic(join(this.dir, 'meta.json'), JSON.stringify(this.meta)) } catch { /* see end() */ }
  }

  private close(): void {
    if (this.fd === null) return
    try { closeSync(this.fd) } catch { /* already closed */ }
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
  /** True while the owning Vajra process still exists and has not recorded an end. */
  running: boolean
  /** Bytes of regular files in the session directory, by lstat: symlinks count as nothing and are never followed. */
  sizeBytes: number
}

/**
 * The size of one session directory, from lstat alone. Only regular files
 * count, and symlinked entries are neither followed nor counted (their
 * target's size is not this session's, and following them is exactly what
 * the listing refuses elsewhere).
 */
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
  // Asking the kernel with signal 0 works where there is no `/proc` to look
  // in, and a process owned by someone else still counts as running. The
  // start time the record kept decides whether the process is this session.
  return processLive(meta.pid, meta.procStartTime)
}

/** Every recorded session, newest first. Unreadable or foreign entries are skipped, never fatal. */
export function listSessions(root = activityRoot()): StoredSession[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    // A missing record is an empty record (a fresh machine). Anything else — the activity
    // directory is a file, or may not be read — is a broken record being reported as an
    // empty one, which would send `status` and `activity` confidently wrong.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw new Error(`the activity directory ${root} cannot be read (${error instanceof Error ? error.message : String(error)}); check XDG_STATE_HOME and the directory's permissions`)
  }
  const sessions: StoredSession[] = []
  for (const name of names) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(name)) continue
    const dir = join(root, name)
    try {
      // A symlink planted under the activity directory would otherwise let
      // a foreign meta.json (and, through it, a foreign project path) be
      // listed and acted on; only real directories and files are read.
      const dirInfo = lstatSync(dir)
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue
      const metaFile = join(dir, 'meta.json')
      const metaInfo = lstatSync(metaFile)
      if (metaInfo.isSymbolicLink() || !metaInfo.isFile()) continue
      const meta = JSON.parse(readFileSync(metaFile, 'utf-8')) as SessionMeta
      if (meta.version !== 1 || meta.id !== name) continue
      sessions.push({ meta, dir, running: isRunning(meta), sizeBytes: sessionSizeBytes(dir) })
    } catch {
      // A half-written or hand-edited entry is not worth stopping the listing for.
    }
  }
  return sessions.sort((a, b) => b.meta.startedAt - a.meta.startedAt)
}

/**
 * Find one session by full id, unique id prefix, exact or unique-prefix name,
 * or `last`. An exact name wins over a prefix of anything, and an ambiguous
 * selector (id or name) is an error listing the candidate sessions, so a
 * mistyped prefix can never silently pick one of several.
 */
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

/**
 * Prune the record under `root` to the retention limits: the defaults with
 * any limit in `policy` overriding its default. Running sessions are never
 * removed, and anything that is not a recognisable session directory is
 * left exactly as it was. With `dryRun` nothing is deleted. A session that
 * cannot be removed is reported in `failures` and pruning continues with
 * the rest — one stuck directory must not protect all the others.
 */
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
      // Re-check liveness at deletion time, not only at plan time: the plan
      // was made against an earlier listing, and a session whose process is
      // (again) there must never be removed under it. removeSessionDir
      // re-validates the entry's shape at deletion time, so a plan cannot
      // delete something planted in its place since.
      let liveAgain = false
      try {
        const meta = JSON.parse(readFileSync(join(candidate.dir, 'meta.json'), 'utf-8')) as SessionMeta
        liveAgain = meta.endedAt === undefined && Number.isInteger(meta.pid) && isRunning(meta)
      } catch { /* unreadable: removeSessionDir judges it below */ }
      if (liveAgain) failures.push({ id: candidate.id, dir: candidate.dir, message: 'its process is running again; left alone' })
      else if (removeSessionDir(candidate.dir)) removed.push(candidate)
      else failures.push({ id: candidate.id, dir: candidate.dir, message: 'not a recognisable session directory any more; left alone' })
    } catch (error) {
      failures.push({ id: candidate.id, dir: candidate.dir, message: error instanceof Error ? error.message : String(error) })
    }
  }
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

/** Most of an events log the reader will consume; past it, later lines are simply not reached. */
const MAX_EVENT_BYTES = 64 * 1024 * 1024
const MAX_EVENT_LINE = 4 * 1024 * 1024

/**
 * Read a session's events, streamed under a byte cap. A torn last line (a
 * crash mid-write) is skipped, a symlinked events file is never followed,
 * and an oversized log stops at the cap instead of being read whole into
 * memory: the writer already caps the count at MAX_EVENTS, so anything
 * vastly larger was not written by Vajra.
 */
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
  // A multi-byte character split across chunks decodes whole, not as replacement characters.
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
          // skip a torn line
        }
      }
    }
  } catch { /* a read failure returns what was parsed so far */ } finally {
    try { closeSync(fd) } catch { /* already closed */ }
  }
  return events
}
