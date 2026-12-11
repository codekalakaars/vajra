import { policyDriftOf } from '../session/drift.js'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { findSession, listSessions, type StoredSession } from '../activity/log.js'
import { loadForExport } from '../activity/export.js'
import { redactArgv, redactEmbeddedSecrets } from '../activity/events.js'
import { safe } from '../activity/sanitize.js'
import { processLive } from '../cli/session-control.js'
import {
  ACTIVITY_CACHE_MS,
  MAX_ACTIVITY_CHANGES_PER_OP,
  MAX_ACTIVITY_COMMAND_LINES,
  MAX_ACTIVITY_HOSTS,
  MAX_ACTIVITY_NOTES,
  MAX_ACTIVITY_PROGRAMS,
  MAX_ACTIVITY_STRING,
} from '../panel/activity.js'
import { offerableTargets } from '../panel/network.js'

/**
 * What the dashboard may show about every recorded session: the same
 * activity record `vajra activity` and `vajra status` read, bounded the
 * way the control page bounds one session, because the page polls it.
 *
 * Everything recorded is untrusted — file names, hosts and command lines
 * were chosen inside the confined shell, and a hand-edited record could
 * hold anything — so every string is cut at the panel's bound and made
 * terminal-safe here, travels only as a JSON string, and reaches the
 * page only through `textContent`. Command lines are redacted again on
 * the way out, as `vajra activity export` does. Nothing here writes:
 * the only write the dashboard can cause is the verified stop, in
 * `cli/session-control.ts`.
 */

/** Sessions in one listing: running first, then the most recent ended ones. */
export const MAX_UI_SESSIONS = 100
/** File-operation paths kept per operation per zone, the panel's per-list bound. */
const MAX_FILE_OP_PATHS = MAX_ACTIVITY_CHANGES_PER_OP
const MAX_FILE_ZONES = 20

export type UiSessionState = 'running' | 'stale' | 'ended'

export interface UiSessionSummary {
  id: string
  state: UiSessionState
  agent: string | null
  project: string | null
  /** A session name only when the record carries one; older records have none. */
  name: string | null
  startedAt: string | null
  endedAt: string | null
  ageMs: number
  age: string
  durationMs: number
  exitCode: number | null
  network: string | null
  allowlistSize: number | null
  pid: number | null
  headless: boolean | null
  /** True when the rules on disk differ from the ones this running session started with; null when it cannot be said or the session is not running. */
  rulesChanged: boolean | null
}

export interface UiHost {
  host: string
  port: number
  target: string
  allowed: number
  denied: number
  failed: number
  /** True only for a refused, valid DNS name on port 443 the policy could accept. */
  offerable: boolean
}

export interface UiFileAttempt {
  zone: string
  byOp: Partial<Record<string, string[]>>
  notInView: string[]
  omitted: number
}

export interface UiSessionDetail {
  session: UiSessionSummary & {
    command: string[] | null
    policy: string | null
    sources: { net: boolean; exec: boolean; files: boolean; changes: boolean }
    liveChanges: boolean
  }
  hosts: UiHost[]
  changes: { created: string[]; modified: string[]; deleted: string[] }
  /** Null when the session was not traced: not looked, not "none ran". */
  commands: { total: number; lines: string[]; programs: { name: string; count: number }[] } | null
  fileOperations: UiFileAttempt[] | null
  notes: string[]
  truncated: boolean
  omitted: { hosts: number; created: number; modified: number; deleted: number; commands: number; fileOperations: number; notes: number }
}

function boundedString(value: string): string {
  const cut = value.length > MAX_ACTIVITY_STRING ? value.slice(0, MAX_ACTIVITY_STRING) : value
  // A secret-looking assignment embedded in a name or note is redacted too:
  // the dashboard is a screen a person may show someone else, like an export.
  return safe(redactEmbeddedSecrets(cut))
}

function boundedList(values: readonly string[], max: number): { kept: string[]; omitted: number } {
  const kept = values.slice(0, max).map(value => boundedString(typeof value === 'string' ? value : ''))
  return { kept, omitted: Math.max(0, values.length - kept.length) }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

function stateOf(session: StoredSession): UiSessionState {
  if (session.meta.endedAt !== undefined) return 'ended'
  // StoredSession.running already cross-checks the pid with the kernel;
  // a record with no end mark whose process is gone (or only a zombie is
  // left) is stale, exactly as `vajra status` shows it.
  return session.running && processLive(session.meta.pid) ? 'running' : 'stale'
}

function nameOf(session: StoredSession): string | null {
  const extra = (session.meta as unknown as { name?: unknown }).name
  return typeof extra === 'string' && extra !== '' ? boundedString(extra) : null
}

function summaryOf(session: StoredSession, now: number): UiSessionSummary {
  const meta = session.meta
  const startedAt = Number.isFinite(meta.startedAt) ? meta.startedAt : now
  const end = Number.isFinite(meta.endedAt) ? (meta.endedAt as number) : now
  return {
    id: boundedString(typeof meta.id === 'string' ? meta.id : ''),
    state: stateOf(session),
    agent: typeof meta.agent === 'string' ? boundedString(meta.agent) : null,
    project: typeof meta.project === 'string' ? boundedString(meta.project) : null,
    name: nameOf(session),
    startedAt: Number.isFinite(meta.startedAt) ? new Date(meta.startedAt).toISOString() : null,
    endedAt: Number.isFinite(meta.endedAt) ? new Date(meta.endedAt as number).toISOString() : null,
    ageMs: Math.max(0, now - startedAt),
    age: ago(now - startedAt),
    durationMs: Math.max(0, Math.round(end - startedAt)),
    exitCode: typeof meta.exitCode === 'number' && Number.isFinite(meta.exitCode) ? meta.exitCode : null,
    network: typeof meta.network === 'string' ? boundedString(meta.network) : null,
    allowlistSize: typeof meta.allowlistSize === 'number' && Number.isInteger(meta.allowlistSize) && meta.allowlistSize >= 0 ? meta.allowlistSize : null,
    pid: Number.isInteger(meta.pid) && meta.pid > 0 ? meta.pid : null,
    headless: typeof meta.headless === 'boolean' ? meta.headless : null,
    rulesChanged: stateOf(session) === 'running' ? policyDriftOf(meta) : null,
  }
}

/**
 * Every session, running and stale ones first (newest first within each
 * group, as the record lists them), then recent ended ones, capped at
 * {@link MAX_UI_SESSIONS}; `truncated` says the record held more.
 */
export function listUiSessions(now = Date.now()): { sessions: UiSessionSummary[]; truncated: boolean } {
  const all = listSessions()
  const current = all.filter(session => session.meta.endedAt === undefined)
  const ended = all.filter(session => session.meta.endedAt !== undefined)
  const ordered = [...current, ...ended]
  return {
    sessions: ordered.slice(0, MAX_UI_SESSIONS).map(session => summaryOf(session, now)),
    truncated: ordered.length > MAX_UI_SESSIONS,
  }
}

// A detail poll recomputes a running session's project diff, a synchronous
// walk that can take seconds on a large project — the same reason the
// control page caches its activity snapshot. The cache key also carries
// the events file's mtime, so a session that records something new is
// re-read at once; the TTL only bounds the project-tree walk.
const detailCache = new Map<string, { at: number; value: UiSessionDetail }>()

function eventsMtime(dir: string): number {
  try {
    return statSync(join(dir, 'events.jsonl')).mtimeMs
  } catch {
    return 0
  }
}

/**
 * One session in full: its header, the files changed so far (computed
 * now against the stored baseline for a running session, exactly as
 * `vajra activity show` does), hosts reached and refused with counts,
 * and — only when the session was traced — commands and file
 * operations. Every list is bounded as the control page bounds them.
 * Throws the errors `findSession` throws for an unknown selector.
 */
export function getUiSession(selector: string): UiSessionDetail {
  const probe = findSession(selector)
  const key = `${probe.dir}:${eventsMtime(probe.dir)}:${probe.meta.endedAt ?? ''}`
  const cached = detailCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < ACTIVITY_CACHE_MS) return cached.value

  const loaded = loadForExport(probe.meta.id)
  const { session, summary, live } = loaded
  const meta = session.meta

  const offerable = offerableTargets(
    summary.hosts
      .filter(host => count(host.denied) > 0)
      .map(host => ({ host: host.host, port: host.port, kind: 'denied' as const, reason: '', at: 0 })),
  )
  const hosts: UiHost[] = summary.hosts.slice(0, MAX_ACTIVITY_HOSTS).map(host => {
    const name = boundedString(typeof host.host === 'string' ? host.host : '')
    const port = typeof host.port === 'number' && Number.isFinite(host.port) ? host.port : 0
    const target = boundedString(`${name}:${port}`)
    return {
      host: name,
      port,
      target,
      allowed: count(host.allowed),
      denied: count(host.denied),
      failed: count(host.failed),
      offerable: offerable.has(`${typeof host.host === 'string' ? host.host : ''}:${port}`) && target === `${name}:${port}`,
    }
  })

  const created = boundedList(summary.changes.created.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)
  const modified = boundedList(summary.changes.modified.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)
  const deleted = boundedList(summary.changes.deleted.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)

  let commands: UiSessionDetail['commands'] = null
  let commandsOmitted = 0
  if (meta.sources.exec === true) {
    const lines = boundedList(summary.commands.lines.map(line => String(line)), MAX_ACTIVITY_COMMAND_LINES)
    const programs = summary.commands.programs.slice(0, MAX_ACTIVITY_PROGRAMS).map(program => ({
      name: boundedString(typeof program?.name === 'string' ? program.name : ''),
      count: count(program?.count),
    }))
    commandsOmitted = Math.max(lines.omitted, summary.commands.programs.length - programs.length)
    commands = { total: count(summary.commands.total), lines: lines.kept, programs }
  }

  let fileOperations: UiSessionDetail['fileOperations'] = null
  let fileOperationsOmitted = 0
  if (meta.sources.files === true) {
    fileOperations = []
    for (const attempt of summary.attempts.slice(0, MAX_FILE_ZONES)) {
      const byOp: Partial<Record<string, string[]>> = {}
      let omitted = 0
      for (const [op, paths] of Object.entries(attempt.byOp ?? {})) {
        const bounded = boundedList((paths ?? []).map(path => String(path)), MAX_FILE_OP_PATHS)
        byOp[boundedString(op)] = bounded.kept
        omitted += bounded.omitted
      }
      const notInView = boundedList(attempt.notInView.map(path => String(path)), MAX_FILE_OP_PATHS)
      omitted += notInView.omitted
      fileOperationsOmitted += omitted
      fileOperations.push({ zone: boundedString(String(attempt.zone ?? '')), byOp, notInView: notInView.kept, omitted })
    }
    fileOperationsOmitted += Math.max(0, summary.attempts.length - fileOperations.length)
  }

  const notes = boundedList(summary.notes.map(note => String(note)), MAX_ACTIVITY_NOTES)

  const command = Array.isArray(meta.command)
    ? redactArgv(meta.command.filter(word => typeof word === 'string')).map(word => boundedString(word))
    : null

  const omitted = {
    hosts: Math.max(0, summary.hosts.length - hosts.length),
    created: created.omitted,
    modified: modified.omitted,
    deleted: deleted.omitted,
    commands: commandsOmitted,
    fileOperations: fileOperationsOmitted,
    notes: notes.omitted,
  }

  const value: UiSessionDetail = {
    session: {
      ...summaryOf(session, Date.now()),
      command,
      policy: typeof meta.policy === 'string' ? boundedString(meta.policy) : null,
      sources: {
        net: meta.sources?.net === true,
        exec: meta.sources?.exec === true,
        files: meta.sources?.files === true,
        changes: meta.sources?.changes === true,
      },
      liveChanges: live,
    },
    hosts,
    changes: { created: created.kept, modified: modified.kept, deleted: deleted.kept },
    commands,
    fileOperations,
    notes: notes.kept,
    truncated: Object.values(omitted).some(value => value > 0),
    omitted,
  }
  detailCache.set(key, { at: Date.now(), value })
  if (detailCache.size > 64) {
    const oldest = detailCache.keys().next().value
    if (oldest !== undefined) detailCache.delete(oldest)
  }
  return value
}

/** Find one stored session for stopping, with `findSession`'s selector rules. */
export function findUiSession(selector: string): StoredSession {
  return findSession(selector)
}
