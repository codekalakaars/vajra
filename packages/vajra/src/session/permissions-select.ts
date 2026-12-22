import { listSessions, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { DEFAULT_KEEP_SESSIONS, DEFAULT_MAX_AGE_DAYS } from '../activity/retention.js'
import { forgetPermissions, listRecordedSessions, readPermissionEnd, readPermissions, type PermissionEnd, type PermissionRevision, type SessionGrants } from './permissions-db.js'

// Finding a session by id, name or "last" for the permissions command and for reusing grants. The permissions
// rows are the authority: a session whose activity recording was off is still found. A session known only from
// the activity directory (recorded before permissions existed) is found too, and reads as unknown, never guessed.

export interface KnownSession {
  id: string
  name: string | null
  project: string | null
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  hasActivity: boolean
  hasPermissions: boolean
  // 'ended' means the end is known; 'not-recorded' means nothing says how it ended (it may still be running).
  end: 'ended' | 'not-started' | 'not-recorded'
}

export function knownSessions(activityDir: string, requireActivity = false): KnownSession[] {
  const byId = new Map<string, KnownSession>()
  for (const recorded of listRecordedSessions(activityDir)) {
    byId.set(recorded.id, {
      id: recorded.id, name: recorded.name, project: recorded.project, startedAt: recorded.firstRecordedAt,
      endedAt: recorded.end?.endedAt ?? null, exitCode: recorded.end?.exitCode ?? null,
      hasActivity: false, hasPermissions: true, end: recorded.end === null ? 'not-recorded' : recorded.end.outcome,
    })
  }
  let activity: StoredSession[] = []
  try {
    activity = listSessions(activityDir)
  } catch (error) {
    // Lookup can still use the database. Pruning needs to know which activity records exist.
    if (requireActivity || byId.size === 0) throw error
  }
  for (const { meta } of activity) {
    const known = byId.get(meta.id)
    const ended = meta.endedAt !== undefined
    byId.set(meta.id, {
      id: meta.id,
      name: sessionDisplayName(meta) ?? known?.name ?? null,
      project: meta.project,
      // The activity log's own start is when the run began; a permissions row is written a moment after.
      startedAt: meta.startedAt,
      endedAt: known?.endedAt ?? meta.endedAt ?? null,
      exitCode: known?.exitCode ?? meta.exitCode ?? null,
      hasActivity: true,
      hasPermissions: known !== undefined,
      end: known?.end === 'not-started' ? 'not-started' : ended || known?.end === 'ended' ? 'ended' : 'not-recorded',
    })
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1))
}

export function selectSession(selector: string, activityDir: string): KnownSession {
  const sessions = knownSessions(activityDir)
  if (sessions.length === 0) throw new Error('no recorded sessions yet')
  if (selector === 'last') return sessions[0] as KnownSession
  const exactId = sessions.find(session => session.id === selector)
  if (exactId !== undefined) return exactId
  const describe = (session: KnownSession): string => (session.name === null ? session.id : `${session.id} (${session.name})`)
  const pick = (found: KnownSession[], what: string, hint: string): KnownSession | undefined => {
    if (found.length === 1) return found[0]
    if (found.length > 1) throw new Error(`"${selector}" matches ${found.length} sessions${what}: ${found.map(describe).join(', ')}; ${hint}`)
    return undefined
  }
  return pick(sessions.filter(session => session.name === selector), ' by name', 'give a session id instead')
    ?? pick(sessions.filter(session => session.id.startsWith(selector)), '', 'give more of the id')
    ?? pick(sessions.filter(session => session.name?.startsWith(selector) ?? false), ' by name', 'give more of the name or a session id')
    ?? (() => { throw new Error(`no recorded session matches "${selector}"`) })()
}

export interface SessionPermissionsView {
  session: KnownSession
  revisions: PermissionRevision[]
  end: PermissionEnd | null
}

export function loadSessionPermissions(selector: string, activityDir: string): SessionPermissionsView {
  const session = selectSession(selector, activityDir)
  return { session, revisions: readPermissions(activityDir, session.id), end: readPermissionEnd(activityDir, session.id) }
}

// For --permissions-from: the by-hand grants of one earlier session of this project. A session with no
// record, or one from another project, is refused with a reason the caller can print.
export function grantsOfSession(selector: string, projectRoot: string, activityDir: string): { id: string; grants: SessionGrants } {
  const session = selectSession(selector, activityDir)
  const record = readPermissions(activityDir, session.id).at(-1)?.record
  if (record === undefined) throw new Error('that session has no permissions record')
  if (record.project !== projectRoot) throw new Error(`that session ran in ${record.project}, not in this project`)
  return { id: session.id, grants: { allowWrite: [...record.overrides.allowWrite], allowDelete: [...record.overrides.allowDelete], denyRead: [...record.overrides.denyRead] } }
}

// Removes the permissions of sessions that have no activity record, which `vajra activity prune` never sees.
// Same defaults as pruning: older than the age limit, or beyond the newest `keep`. Sessions that have an
// activity record are left to that pruning, which removes their rows with them.
export function pruneAuditOnly(activityDir: string, options: { keep?: number; olderThanDays?: number; now?: number; dryRun?: boolean } = {}): string[] {
  const now = options.now ?? Date.now()
  const cutoff = now - (options.olderThanDays ?? DEFAULT_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000
  const keep = options.keep ?? DEFAULT_KEEP_SESSIONS
  const audit = knownSessions(activityDir, true).filter(session => !session.hasActivity && session.endedAt !== null)
  const doomed = audit.filter((session, index) => index >= keep || (session.endedAt ?? now) < cutoff).map(session => session.id)
  if (options.dryRun !== true) forgetPermissions(activityDir, doomed)
  return doomed
}

