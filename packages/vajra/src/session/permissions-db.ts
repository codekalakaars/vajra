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
  overrides: SessionGrants & { from: string | null; network: string | null; git: string | null }
  rules: unknown
  network: { mode: string; hosts: string[] }
  env: { mode: string; allow: string[]; deny: string[] }
  git: string
  view: { writable: string[]; creatable: string[]; hidden: string[] }
  kernel: { project: unknown; readOnly: string[]; readWrite: string[]; cache: string; tmp: string }
  ignored: string[]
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

export function permissionsDbPath(activityDir: string): string {
  return join(dirname(activityDir), 'vajra.db')
}

// Node 22 announces node:sqlite as experimental on stderr, which would sit in the middle of every start.
function sqlite(): typeof import('node:sqlite') {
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

function withDb<T>(activityDir: string, fn: (db: DatabaseSync) => T): T {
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
      )`)
    return fn(db)
  } finally {
    db.close()
  }
}

export function recordPermissions(activityDir: string, sessionId: string, record: PermissionRecord, now = Date.now()): void {
  withDb(activityDir, db => {
    // One statement, so two writers can never pick the same revision number.
    db.prepare(`INSERT INTO session_permissions (session_id, revision, recorded_at, record)
      SELECT ?, COALESCE(MAX(revision), 0) + 1, ?, ? FROM session_permissions WHERE session_id = ?`)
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
    for (const id of sessionIds) remove.run(id)
  })
}
