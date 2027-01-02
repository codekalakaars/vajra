import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

// What each session was allowed to do, kept in vajra.db beside the activity records: the state directory is not
// in the confined view, so the agent can neither read a record nor forge one. Rows are only ever added; a
// restart or a live network addition is a new revision, so what was in force earlier is never rewritten.

export interface SessionGrants {
  allowWrite: string[]
  allowDelete: string[]
  denyRead: string[]
}

export interface PermissionRecord {
  project: string
  name: string | null
  agent: string | null
  command: string[] | null
  policySource: string
  userConfig?: string
  overrides: SessionGrants & { from: string | null; network: string | null; git: string | null }
  rules: unknown
  network: { mode: string; hosts: string[]; loopback?: string[]; published?: number[] }
  env: { mode: string; allow: string[]; deny: string[] }
  git: string
  // The command rules in force and the layer each came from. Absent in rows recorded before they existed.
  commands?: { rule: string; effect: 'block' | 'allow'; source: string }[]
  // The installed files a refusal was mounted over, and the blocked program each belongs to.
  commandMasks?: { program: string; dest: string }[]
  // Whether this session could be handed an image the developer copied. Absent in rows recorded before the setting existed.
  clipboard?: { images: boolean }
  // The ceiling for helpers this session was started with. Absent when it could ask for none.
  delegate?: { sha256: string; saved?: 'every project' | 'this project' }
  view: { writable: string[]; creatable: string[]; hidden: string[] }
  kernel: { project: unknown; readOnly: string[]; readWrite: string[]; cache: string; tmp: string }
  ignored: string[]
  // Every setting's value and the layer that decided it, at the moment this revision took effect (absent in records made before settings existed).
  settings?: Record<string, { value: string | boolean; source: string }>
  consent: { trusted: boolean; fileHash: string | null; looser: string[] }
}

export interface PermissionRevision {
  revision: number
  recordedAt: number
  record: PermissionRecord
}

export const noGrants = (): SessionGrants => ({ allowWrite: [], allowDelete: [], denyRead: [] })

export function hasGrants(grants: SessionGrants): boolean {
  return grants.allowWrite.length + grants.allowDelete.length + grants.denyRead.length > 0
}

export function dbPresent(activityDir: string): boolean {
  return present(permissionsDbPath(activityDir))
}

export function permissionsDbPath(activityDir: string): string {
  return join(dirname(activityDir), 'vajra.db')
}

// Node 22 announces node:sqlite as experimental on stderr, which would sit in the middle of every start.
export function sqlite(): typeof import('node:sqlite') {
  const emit = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('SQLite')) return
    ;(emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  } finally {
    process.emitWarning = emit
  }
}

function present(path: string): boolean {
  let info
  try { info = lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (!info.isFile()) throw new Error(`${path} is not a regular file; refusing to use it`)
  return true
}

// Shared with the project defaults (settings-db.ts): one file, one set of permissions, one place that refuses a link or a non-file.
export function withDb<T>(activityDir: string, fn: (db: DatabaseSync) => T): T {
  const path = permissionsDbPath(activityDir)
  if (!present(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // Made here so it is 0600 from the first byte; SQLite gives its journal the same mode.
    try { closeSync(openSync(path, 'wx', 0o600)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    present(path)
  }
  const db = new (sqlite().DatabaseSync)(path)
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS session_permissions (
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (session_id, revision)
      );
      -- One row per session saying how it ended. A separate table, so a vajra.db made before it existed still opens.
      CREATE TABLE IF NOT EXISTS session_permission_ends (
        session_id TEXT PRIMARY KEY,
        ended_at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        exit_code INTEGER
      );
      -- Defaults stored for a project (see settings-db.ts). Rows are only added: a cleared default is a row with no value.
      CREATE TABLE IF NOT EXISTS project_settings (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS project_settings_by_project ON project_settings (project, name, seq)`)
    return fn(db)
  } finally {
    db.close()
  }
}

export function recordPermissions(activityDir: string, sessionId: string, record: PermissionRecord, now = Date.now()): void {
  withDb(activityDir, db => {
    // One statement, so two writers can never pick the same revision number.
    // recorded_at never goes back past an earlier revision of the same session (a clock step), so revisions read in time order.
    db.prepare(`INSERT INTO session_permissions (session_id, revision, recorded_at, record)
      SELECT ?, COALESCE(MAX(revision), 0) + 1, MAX(?, COALESCE(MAX(recorded_at), 0)), ? FROM session_permissions WHERE session_id = ?`)
      .run(sessionId, now, JSON.stringify(record), sessionId)
  })
}

export function readPermissions(activityDir: string, sessionId: string): PermissionRevision[] {
  if (!present(permissionsDbPath(activityDir))) return []
  return withDb(activityDir, db => db.prepare('SELECT revision, recorded_at, record FROM session_permissions WHERE session_id = ? ORDER BY revision')
    .all(sessionId)
    .map(row => ({ revision: Number(row.revision), recordedAt: Number(row.recorded_at), record: JSON.parse(String(row.record)) as PermissionRecord })))
}

export function forgetPermissions(activityDir: string, sessionIds: readonly string[]): void {
  if (sessionIds.length === 0 || !present(permissionsDbPath(activityDir))) return
  withDb(activityDir, db => {
    const remove = db.prepare('DELETE FROM session_permissions WHERE session_id = ?')
    const removeEnd = db.prepare('DELETE FROM session_permission_ends WHERE session_id = ?')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of sessionIds) {
        remove.run(id)
        removeEnd.run(id)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

// How a session ended. 'not-started' means the rights were recorded but the command never ran (the sandbox
// refused or setup failed), so they were never in force and must not be shown as if they had been.
export interface PermissionEnd {
  endedAt: number
  outcome: 'ended' | 'not-started'
  exitCode: number | null
}

// The activity log cannot supply an end for an audit-only session. Use at least the last revision's
// timestamp in case the clock moved backwards while the run was active.
export function finishPermissions(activityDir: string, sessionId: string, end: { outcome?: PermissionEnd['outcome']; exitCode?: number | null }, now = Date.now()): void {
  withDb(activityDir, db => {
    db.prepare(`INSERT OR REPLACE INTO session_permission_ends (session_id, ended_at, outcome, exit_code)
      SELECT ?, MAX(?, MAX(recorded_at)), ?, ? FROM session_permissions WHERE session_id = ? HAVING COUNT(*) > 0`)
      .run(sessionId, now, end.outcome ?? 'ended', end.exitCode ?? null, sessionId)
  })
}

export function readPermissionEnd(activityDir: string, sessionId: string): PermissionEnd | null {
  if (!present(permissionsDbPath(activityDir))) return null
  return withDb(activityDir, db => {
    const row = db.prepare('SELECT ended_at, outcome, exit_code FROM session_permission_ends WHERE session_id = ?').get(sessionId)
    if (row === undefined) return null
    return { endedAt: Number(row.ended_at), outcome: row.outcome === 'not-started' ? 'not-started' : 'ended', exitCode: row.exit_code === null ? null : Number(row.exit_code) }
  })
}

export interface RecordedSession {
  id: string
  firstRecordedAt: number
  lastRecordedAt: number
  revisions: number
  // The latest revision's own fields, so a session can be found without its activity record.
  name: string | null
  project: string | null
  agent: string | null
  end: PermissionEnd | null
}

export function listRecordedSessions(activityDir: string): RecordedSession[] {
  if (!present(permissionsDbPath(activityDir))) return []
  return withDb(activityDir, db => {
    const ends = new Map<string, PermissionEnd>()
    for (const row of db.prepare('SELECT session_id, ended_at, outcome, exit_code FROM session_permission_ends').all()) {
      ends.set(String(row.session_id), { endedAt: Number(row.ended_at), outcome: row.outcome === 'not-started' ? 'not-started' : 'ended', exitCode: row.exit_code === null ? null : Number(row.exit_code) })
    }
    const sessions: RecordedSession[] = []
    for (const row of db.prepare(`SELECT session_id, MIN(recorded_at) AS first_at, MAX(recorded_at) AS last_at, COUNT(*) AS n, MAX(revision) AS latest
      FROM session_permissions GROUP BY session_id`).all()) {
      const id = String(row.session_id)
      let latest: Partial<PermissionRecord> = {}
      try {
        const value = db.prepare('SELECT record FROM session_permissions WHERE session_id = ? AND revision = ?').get(id, Number(row.latest))
        if (value !== undefined) {
          const parsed: unknown = JSON.parse(String(value.record))
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) latest = parsed as Partial<PermissionRecord>
        }
      } catch {}
      const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
      sessions.push({ id, firstRecordedAt: Number(row.first_at), lastRecordedAt: Number(row.last_at), revisions: Number(row.n), name: text(latest.name), project: text(latest.project), agent: text(latest.agent), end: ends.get(id) ?? null })
    }
    return sessions
  })
}
