import { policyDriftOf } from '../session/drift.js'
import { statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { findSession, listSessions, type StoredSession } from '../activity/log.js'
import { loadForExport } from '../activity/export.js'
import { deniedFileAttempts as deniedFileAttemptEntries } from '../activity/summary.js'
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
  bytesOf,
} from '../panel/activity.js'
import { offerableTargets } from '../panel/network.js'
import { blockedFileAllow, loadPanelPolicy } from '../panel/rights.js'

// Everything recorded is untrusted (file names, hosts and command lines chosen inside the confined shell, or a hand-edited record): strings are bounded and terminal-safe, travel only as JSON strings for textContent, and command lines are redacted again on the way out.

export const MAX_UI_SESSIONS = 100
export const MAX_UI_TIMELINE_ROWS = 300
export const MAX_UI_PROGRAM_LINES = 20
const MAX_UI_PROGRAM_PARENTS = 10
const MAX_FILE_OP_PATHS = MAX_ACTIVITY_CHANGES_PER_OP
const MAX_FILE_ZONES = 20

export type UiSessionState = 'running' | 'stale' | 'ended'

export interface UiSessionSummary {
  id: string
  state: UiSessionState
  agent: string | null
  // The recorded command, redacted and bounded as the detail view treats it, so the list can name a one-off run without fetching each detail; null for a plain shell, which ran no command.
  command: string[] | null
  project: string | null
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
  rulesChanged: boolean | null
  overload: { level: 'warning' | 'critical'; why: string } | null
  helperWaiting: boolean
  cgroup: {
    mode: 'auto' | 'explicit' | 'off'
    active: boolean
    path: string | null
    parentDir: string | null
    reason: string | null
    maxProcesses: number | null
  } | null
  deniedFileAttempts: number | null
}

export interface UiHost {
  host: string
  port: number
  target: string
  allowed: number
  denied: number
  failed: number
  reason: string | null
  offerable: boolean
  sent: number | null
  received: number | null
}

export interface UiFileAttempt {
  zone: string
  byOp: Partial<Record<string, string[]>>
  notInView: string[]
  denied: { path: string; op: string; kind: string; rule: string; fix: string; count: number; offerable: boolean; allowPath: string | null }[]
  omitted: number
}

export type UiTimelineKind = 'cmd' | 'net' | 'file' | 'note'

export interface UiTimelineEntry {
  kind: UiTimelineKind
  t: number | null
  ago: string
  text: string
}

export interface UiProgram {
  name: string
  count: number
  lastSeenAt: string | null
  lastSeenAgo: string | null
  lines: string[]
  omittedLines: number
  parents: string[] | null
  omittedParents: number
}

export interface UiSessionDetail {
  session: UiSessionSummary & {
    policy: string | null
    sources: { net: boolean; exec: boolean; files: boolean; changes: boolean }
    liveChanges: boolean
  }
  hosts: UiHost[]
  changes: { created: string[]; modified: string[]; deleted: string[] }
  commands: { total: number; lines: string[]; programs: UiProgram[] } | null
  fileOperations: UiFileAttempt[] | null
  notes: string[]
  timeline: UiTimelineEntry[]
  timelineTruncated: boolean
  truncated: boolean
  omitted: { hosts: number; created: number; modified: number; deleted: number; commands: number; fileOperations: number; notes: number; timeline: number }
}

function boundedString(value: string): string {
  const cut = value.length > MAX_ACTIVITY_STRING ? value.slice(0, MAX_ACTIVITY_STRING) : value
  return safe(redactEmbeddedSecrets(cut))
}

// Cut again afterwards: making a string terminal-safe can expand it (one raw escape becomes four visible characters), so the promised bound is applied last.
function boundedText(value: string): string {
  return boundedString(value).slice(0, MAX_ACTIVITY_STRING)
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

function agoText(ms: number): string {
  return `${ago(ms)} ago`
}

function eventTime(t: unknown, fallback: number): number {
  return typeof t === 'number' && Number.isFinite(t) ? t : fallback
}

function stateOf(session: StoredSession): UiSessionState {
  if (session.meta.endedAt !== undefined) return 'ended'
  return session.running && processLive(session.meta.pid) ? 'running' : 'stale'
}

function cgroupOf(session: StoredSession): UiSessionSummary['cgroup'] {
  const raw: unknown = session.meta.cgroup
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (record.mode !== 'auto' && record.mode !== 'explicit' && record.mode !== 'off') return null
  if (typeof record.active !== 'boolean') return null
  const shown = (value: unknown): string | null => typeof value === 'string' && value !== '' ? boundedString(value) : null
  return {
    mode: record.mode,
    active: record.active,
    path: shown(record.path),
    parentDir: shown(record.parentDir),
    reason: shown(record.reason),
    maxProcesses: typeof record.maxProcesses === 'number' && Number.isInteger(record.maxProcesses) && record.maxProcesses > 0 ? record.maxProcesses : null,
  }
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
    // Re-redacted here, not trusted from the record: a hand-edited meta.json could carry a secret the recording path would have stripped.
    command: Array.isArray(meta.command)
      ? redactArgv(meta.command.filter(word => typeof word === 'string')).map(word => boundedString(word))
      : null,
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
    overload: stateOf(session) === 'running' && meta.overload !== undefined && (meta.overload.level === 'warning' || meta.overload.level === 'critical') ? { level: meta.overload.level, why: boundedString(String(meta.overload.why ?? '')) } : null,
    helperWaiting: stateOf(session) === 'running' && meta.helperWaiting === true,
    cgroup: cgroupOf(session),
    deniedFileAttempts: null,
  }
}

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

const detailCache = new Map<string, { at: number; value: UiSessionDetail }>()

function eventsMtime(dir: string): number {
  try {
    return statSync(join(dir, 'events.jsonl')).mtimeMs
  } catch {
    return 0
  }
}

export function getUiSession(selector: string): UiSessionDetail {
  const probe = findSession(selector)
  const key = `${probe.dir}:${eventsMtime(probe.dir)}:${probe.meta.endedAt ?? ''}`
  const cached = detailCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < ACTIVITY_CACHE_MS) return cached.value

  const loaded = loadForExport(probe.meta.id)
  const { session, summary, live, events } = loaded
  const meta = session.meta
  const now = Date.now()
  const fallbackT = Number.isFinite(meta.startedAt) ? meta.startedAt : now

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
      reason: typeof host.reason === 'string' && host.reason !== '' ? boundedString(host.reason) : null,
      offerable: offerable.has(`${typeof host.host === 'string' ? host.host : ''}:${port}`) && target === `${name}:${port}`,
      sent: bytesOf(host.sent),
      received: bytesOf(host.received),
    }
  })

  const created = boundedList(summary.changes.created.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)
  const modified = boundedList(summary.changes.modified.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)
  const deleted = boundedList(summary.changes.deleted.map(path => String(path)), MAX_ACTIVITY_CHANGES_PER_OP)

  let commands: UiSessionDetail['commands'] = null
  let commandsOmitted = 0
  if (meta.sources.exec === true) {
    const lines = boundedList(summary.commands.lines.map(line => String(line)), MAX_ACTIVITY_COMMAND_LINES)
    const pidProgram = new Map<number, string>()
    for (const event of events) {
      if (event.kind === 'exec' && Number.isInteger(event.pid) && event.pid > 0 && !pidProgram.has(event.pid)) {
        pidProgram.set(event.pid, basename(event.argv[0] ?? '?'))
      }
    }
    interface ProgramGroup {
      name: string
      count: number
      lastT: number | null
      lines: string[]
      seenLines: Set<string>
      distinctLines: number
      parents: string[]
      seenParents: Set<string>
      hasPpid: boolean
    }
    const groups = new Map<string, ProgramGroup>()
    for (const event of events) {
      if (event.kind !== 'exec') continue
      const name = basename(event.argv[0] ?? '?')
      let group = groups.get(name)
      if (group === undefined) {
        group = { name, count: 0, lastT: null, lines: [], seenLines: new Set(), distinctLines: 0, parents: [], seenParents: new Set(), hasPpid: false }
        groups.set(name, group)
      }
      group.count += 1
      const t = eventTime(event.t, fallbackT)
      group.lastT = group.lastT === null ? t : Math.max(group.lastT, t)
      const line = event.argv.join(' ')
      if (!group.seenLines.has(line)) {
        group.seenLines.add(line)
        group.distinctLines += 1
        if (group.lines.length < MAX_UI_PROGRAM_LINES) group.lines.push(boundedText(line))
      }
      if (Number.isInteger(event.ppid)) {
        group.hasPpid = true
        const label = pidProgram.get(event.ppid as number) ?? `pid ${event.ppid}`
        if (!group.seenParents.has(label)) {
          group.seenParents.add(label)
          if (group.parents.length < MAX_UI_PROGRAM_PARENTS) group.parents.push(boundedString(label))
        }
      }
    }
    const ordered = [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    const keptGroups = ordered.slice(0, MAX_ACTIVITY_PROGRAMS)
    const programs: UiProgram[] = keptGroups.map(group => {
      const omittedParents = Math.max(0, group.seenParents.size - group.parents.length)
      return {
        name: boundedString(group.name),
        count: group.count,
        lastSeenAt: group.lastT === null ? null : new Date(group.lastT).toISOString(),
        lastSeenAgo: group.lastT === null ? null : agoText(now - group.lastT),
        lines: group.lines,
        omittedLines: Math.max(0, group.distinctLines - group.lines.length),
        parents: group.hasPpid ? group.parents : null,
        omittedParents,
      }
    })
    commandsOmitted = Math.max(lines.omitted, ordered.length - programs.length)
      + programs.reduce((sum, program) => sum + program.omittedLines + program.omittedParents, 0)
    commands = { total: count(summary.commands.total), lines: lines.kept, programs }
  }

  let fileOperations: UiSessionDetail['fileOperations'] = null
  let fileOperationsOmitted = 0
  // Whether a denied attempt could be allowed by a staged rights change, judged once against
  // the policy on disk now (the session re-judges it against its own preset before staging).
  // A path too long to send back exactly is shown but never offered. Loaded lazily, on the
  // first denied entry, so a session with none never pays for (or triggers) a policy read.
  let allowPolicy: ReturnType<typeof loadPanelPolicy> | undefined
  let allowPolicyTried = false
  const deniedAllowPolicy = (): ReturnType<typeof loadPanelPolicy> | undefined => {
    if (!allowPolicyTried) {
      allowPolicyTried = true
      try { allowPolicy = loadPanelPolicy(probe.meta.project, meta.policy === 'review' ? 'review' : undefined) } catch { allowPolicy = undefined }
    }
    return allowPolicy
  }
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
      const deniedEntries = Array.isArray(attempt.denied) ? attempt.denied : []
      const denied = deniedEntries.slice(0, MAX_FILE_OP_PATHS).map(entry => {
        const rawPath = String(entry.path ?? '')
        // allowPath is the identifier the page sends back, as recorded (bounded, never
        // escaped): escaping it would change the name it must match in the session's record.
        const policy = deniedAllowPolicy()
        const offerable = policy !== undefined && rawPath.length <= MAX_ACTIVITY_STRING
          && blockedFileAllow(probe.meta.project, rawPath, entry.op, entry.kind, policy) !== null
        return {
          path: boundedString(rawPath),
          op: boundedString(String(entry.op ?? '')),
          kind: boundedString(String(entry.kind ?? '')),
          rule: boundedString(String(entry.rule ?? '')),
          fix: boundedString(String(entry.fix ?? '')),
          count: count(entry.count),
          offerable,
          allowPath: offerable ? rawPath : null,
        }
      })
      omitted += Math.max(0, deniedEntries.length - denied.length)
      fileOperationsOmitted += omitted
      fileOperations.push({ zone: boundedString(String(attempt.zone ?? '')), byOp, notInView: notInView.kept, denied, omitted })
    }
    fileOperationsOmitted += Math.max(0, summary.attempts.length - fileOperations.length)
  }

  const notes = boundedList(summary.notes.map(note => String(note)), MAX_ACTIVITY_NOTES)

  const fileEntries: UiTimelineEntry[] = []
  const seenFiles = new Set<string>()
  for (const op of ['created', 'modified', 'deleted'] as const) {
    for (const path of summary.changes[op]) {
      const key = `${op}\n${path}`
      if (seenFiles.has(key)) continue
      seenFiles.add(key)
      fileEntries.push({ kind: 'file', t: null, ago: 'so far', text: boundedText(`${op} ${String(path)}`) })
    }
  }
  const timed: (UiTimelineEntry & { seq: number })[] = []
  const lastOutcome = new Map<string, string>()
  let seq = 0
  const chronological = [...events].sort((a, b) => eventTime(a.t, fallbackT) - eventTime(b.t, fallbackT))
  for (const event of chronological) {
    if (event.kind === 'exec') {
      if (meta.sources.exec !== true) continue
      const t = eventTime(event.t, fallbackT)
      timed.push({ kind: 'cmd', t, ago: agoText(now - t), text: boundedText(event.argv.join(' ')), seq: seq++ })
    } else if (event.kind === 'net') {
      if (event.tally === true) continue
      const key = `${typeof event.host === 'string' ? event.host : ''}:${event.port}`
      if (lastOutcome.get(key) === event.outcome) continue
      lastOutcome.set(key, event.outcome)
      const t = eventTime(event.t, fallbackT)
      const word = event.outcome === 'allowed' ? 'allowed' : event.outcome === 'denied' ? 'refused' : 'failed'
      timed.push({ kind: 'net', t, ago: agoText(now - t), text: boundedText(`${key} ${word}`), seq: seq++ })
    } else if (event.kind === 'note') {
      const t = eventTime(event.t, fallbackT)
      timed.push({ kind: 'note', t, ago: agoText(now - t), text: boundedText(event.text), seq: seq++ })
    }
  }
  timed.sort((a, b) => (b.t ?? 0) - (a.t ?? 0) || b.seq - a.seq)
  const allTimeline = [...fileEntries, ...timed.map(({ seq: _seq, ...entry }) => entry)]
  const timeline = allTimeline.slice(0, MAX_UI_TIMELINE_ROWS)
  const timelineOmitted = Math.max(0, allTimeline.length - timeline.length)

  const omitted = {
    hosts: Math.max(0, summary.hosts.length - hosts.length),
    created: created.omitted,
    modified: modified.omitted,
    deleted: deleted.omitted,
    commands: commandsOmitted,
    fileOperations: fileOperationsOmitted,
    notes: notes.omitted,
    timeline: timelineOmitted,
  }

  const deniedFileAttempts = meta.sources.files === true
    ? deniedFileAttemptEntries(summary).reduce((sum, entry) => sum + count(entry.count), 0)
    : null

  const value: UiSessionDetail = {
    session: {
      // The summary already carries the command, redacted and bounded the same way, so the detail view shows exactly what the list named.
      ...summaryOf(session, Date.now()),
      deniedFileAttempts,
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
    timeline,
    timelineTruncated: timelineOmitted > 0,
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

export function findUiSession(selector: string): StoredSession {
  return findSession(selector)
}
