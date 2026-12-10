import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ActivityEvent, NewActivityEvent, SessionMeta } from './events.js'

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

/** Enough events for a long unattended session; past it the log says so once and stops growing. */
export const MAX_EVENTS = 200_000

function privateDir(path: string): void {
  let info
  try { info = lstatSync(path) } catch { info = null }
  if (info?.isSymbolicLink()) throw new Error(`the activity directory ${path} is a symbolic link; refusing to write through it`)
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
    const id = newSessionId()
    const dir = join(root, id)
    mkdirSync(dir, { mode: 0o700 })
    chmodSync(dir, 0o700)
    const full: SessionMeta = { version: 1, id, pid: process.pid, startedAt: Date.now(), ...meta }
    writeAtomic(join(dir, 'meta.json'), JSON.stringify(full))
    const fd = openSync(join(dir, 'events.jsonl'), 'a', 0o600)
    return new ActivityLog(dir, full, fd)
  }

  get sources(): SessionMeta['sources'] {
    return this.meta.sources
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
}

function isRunning(meta: SessionMeta): boolean {
  if (meta.endedAt !== undefined) return false
  return existsSync(`/proc/${meta.pid}`)
}

/** Every recorded session, newest first. Unreadable or foreign entries are skipped, never fatal. */
export function listSessions(root = activityRoot()): StoredSession[] {
  let names: string[]
  try { names = readdirSync(root) } catch { return [] }
  const sessions: StoredSession[] = []
  for (const name of names) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(name)) continue
    const dir = join(root, name)
    try {
      const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8')) as SessionMeta
      if (meta.version !== 1 || meta.id !== name) continue
      sessions.push({ meta, dir, running: isRunning(meta) })
    } catch {
      // A half-written or hand-edited entry is not worth stopping the listing for.
    }
  }
  return sessions.sort((a, b) => b.meta.startedAt - a.meta.startedAt)
}

/** Find one session by full id, unique prefix, or `last`. */
export function findSession(selector: string, root = activityRoot()): StoredSession {
  const sessions = listSessions(root)
  if (sessions.length === 0) throw new Error('no recorded sessions yet')
  if (selector === 'last') return sessions[0] as StoredSession
  const matches = sessions.filter(session => session.meta.id.startsWith(selector))
  if (matches.length === 1) return matches[0] as StoredSession
  if (matches.length === 0) throw new Error(`no session matches "${selector}"; run vajra activity to list them`)
  throw new Error(`"${selector}" matches ${matches.length} sessions; give more of the id`)
}

/** Read a session's events. A torn last line (a crash mid-write) is skipped. */
export function readEvents(dir: string): ActivityEvent[] {
  let text: string
  try { text = readFileSync(join(dir, 'events.jsonl'), 'utf-8') } catch { return [] }
  const events: ActivityEvent[] = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      const event = JSON.parse(line) as ActivityEvent
      if (typeof event === 'object' && event !== null && typeof event.kind === 'string') events.push(event)
    } catch {
      // skip a torn line
    }
  }
  return events
}
