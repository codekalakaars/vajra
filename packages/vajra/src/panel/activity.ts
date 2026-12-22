import { join } from 'node:path'
import { currentActivityLog } from '../activity/session.js'
import { listSessions, readEvents, type ActivityLog } from '../activity/log.js'
import { changesBetween, loadBaseline, snapshotForBaseline } from '../activity/changes.js'
import { deniedFileAttempts, summarize, type DeniedFileAttempt, type Summary } from '../activity/summary.js'
import type { ActivityEvent, SessionMeta } from '../activity/events.js'
import { offerableTargets } from './network.js'
import { blockedFileAllow, loadPanelPolicy } from './rights.js'
import type { ProjectPolicy } from '../guard/project-policy.js'

// Everything here is untrusted (host, file and command names from inside the confined shell): values travel only as JSON strings for textContent, and nothing here writes a file or changes a rule.

export const MAX_ACTIVITY_HOSTS = 100
export const MAX_ACTIVITY_CHANGES_PER_OP = 100
export const MAX_ACTIVITY_COMMAND_LINES = 100
export const MAX_ACTIVITY_PROGRAMS = 50
export const MAX_ACTIVITY_NOTES = 50
export const MAX_ACTIVITY_BLOCKED_FILES = 100
export const MAX_ACTIVITY_STRING = 1024
export const ACTIVITY_CACHE_MS = 4_000

export interface PanelActivityHost {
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

export interface PanelBlockedFile {
  path: string
  op: string
  kind: string
  count: number
  rule: string | null
  fix: string | null
  // True only when a staged rights change could allow this attempt (see blockedFileAllow in
  // rights.ts). Recomputed here from the recorded entry and the policy on disk, never trusted
  // from a caller; the control endpoint checks again before staging anything.
  offerable: boolean
}

export interface PanelActivityOmitted {
  hosts: number
  created: number
  modified: number
  deleted: number
  commands: number
  notes: number
  blockedFiles: number
}

export type PanelActivity =
  | { running: false }
  | {
      running: true
      sessionId: string
      agent: string | null
      network: SessionMeta['network']
      traced: boolean
      sources: SessionMeta['sources']
      hosts: PanelActivityHost[]
      changes: { created: string[]; modified: string[]; deleted: string[] }
      commands: {
        total: number
        lines: string[]
        programs: { name: string; count: number }[]
      }
      notes: string[]
      blockedFiles: PanelBlockedFile[]
      truncated: boolean
      omitted: PanelActivityOmitted
    }

export type RunningPanelActivity = Extract<PanelActivity, { running: true }>

export interface PanelOverload {
  level: 'warning' | 'critical'
  why: string
  actsInMs?: number
}

export function boundPanelOverload(value: { level?: unknown; why?: unknown; actsInMs?: unknown; actsAt?: unknown } | null | undefined, now = Date.now()): PanelOverload | null {
  if (value === null || value === undefined || (value.level !== 'warning' && value.level !== 'critical')) return null
  const actsInMs = typeof value.actsInMs === 'number' && Number.isFinite(value.actsInMs)
    ? value.actsInMs
    : typeof value.actsAt === 'number' && Number.isFinite(value.actsAt)
      ? value.actsAt - now
      : undefined
  return {
    level: value.level,
    why: boundedString(typeof value.why === 'string' ? value.why : '').slice(0, 300),
    ...(actsInMs !== undefined && actsInMs > 0 ? { actsInMs: Math.floor(actsInMs) } : {}),
  }
}

export function runningOverload(log: ActivityLog | null = currentActivityLog(), now = Date.now()): PanelOverload | null {
  if (log === null) return null
  return boundPanelOverload(log.overload, now)
}

function boundedString(value: string): string {
  return value.length > MAX_ACTIVITY_STRING ? value.slice(0, MAX_ACTIVITY_STRING) : value
}

function boundedList(values: readonly string[], max: number): { kept: string[]; omitted: number } {
  const kept = values.slice(0, max).map(boundedString)
  return { kept, omitted: values.length - kept.length }
}

/** Null, not zero, when a record has no byte counts: the page must not say that nothing was sent. */
export function bytesOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

// Recomputing offerable (instead of trusting a provider's) means a name truncated or forged in the stored record cannot borrow an Allow button it did not earn; the network endpoint still re-checks against the running proxy's denial log.
export function boundPanelActivity(activity: PanelActivity): PanelActivity {
  if (!activity || activity.running !== true) return { running: false }
  const hostsIn = Array.isArray(activity.hosts) ? activity.hosts : []
  const offerable = offerableTargets(
    hostsIn
      .filter(host => host !== null && typeof host === 'object' && count(host.denied) > 0)
      .map(host => ({
        host: typeof host.host === 'string' ? host.host : '',
        port: typeof host.port === 'number' ? host.port : 0,
        kind: 'denied' as const,
        reason: '',
        at: 0,
      })),
  )
  const hosts: PanelActivityHost[] = hostsIn.slice(0, MAX_ACTIVITY_HOSTS).map(host => {
    const name = boundedString(typeof host?.host === 'string' ? host.host : '')
    const port = typeof host?.port === 'number' && Number.isFinite(host.port) ? host.port : 0
    const target = boundedString(`${name}:${port}`)
    return {
      host: name,
      port,
      target,
      allowed: count(host?.allowed),
      denied: count(host?.denied),
      failed: count(host?.failed),
      reason: typeof host?.reason === 'string' && host.reason !== '' ? boundedString(host.reason) : null,
      offerable: offerable.has(`${typeof host?.host === 'string' ? host.host : ''}:${port}`) && target === `${name}:${port}`,
      sent: bytesOf(host?.sent),
      received: bytesOf(host?.received),
    }
  })

  const created = boundedList(Array.isArray(activity.changes?.created) ? activity.changes.created : [], MAX_ACTIVITY_CHANGES_PER_OP)
  const modified = boundedList(Array.isArray(activity.changes?.modified) ? activity.changes.modified : [], MAX_ACTIVITY_CHANGES_PER_OP)
  const deleted = boundedList(Array.isArray(activity.changes?.deleted) ? activity.changes.deleted : [], MAX_ACTIVITY_CHANGES_PER_OP)

  const commandsIn = activity.commands ?? { total: 0, lines: [], programs: [] }
  const lines = activity.traced ? boundedList(Array.isArray(commandsIn.lines) ? commandsIn.lines : [], MAX_ACTIVITY_COMMAND_LINES) : { kept: [] as string[], omitted: 0 }
  const programsIn = activity.traced && Array.isArray(commandsIn.programs) ? commandsIn.programs : []
  const programs = programsIn.slice(0, MAX_ACTIVITY_PROGRAMS).map(program => ({
    name: boundedString(typeof program?.name === 'string' ? program.name : ''),
    count: count(program?.count),
  }))
  const notesIn = boundedList(Array.isArray(activity.notes) ? activity.notes : [], MAX_ACTIVITY_NOTES)

  // A path longer than the bound cannot round-trip to the control endpoint exactly, so it is
  // still shown (cut) but never offered: the endpoint matches the recorded path it is sent.
  const blockedIn = Array.isArray(activity.blockedFiles) ? activity.blockedFiles : []
  const blockedFiles: PanelBlockedFile[] = blockedIn.slice(0, MAX_ACTIVITY_BLOCKED_FILES).map(entry => {
    const rawPath = typeof entry?.path === 'string' ? entry.path : ''
    const kind = boundedString(typeof entry?.kind === 'string' ? entry.kind : '')
    return {
      path: boundedString(rawPath),
      op: boundedString(typeof entry?.op === 'string' ? entry.op : ''),
      kind,
      count: count(entry?.count),
      rule: typeof entry?.rule === 'string' && entry.rule !== '' ? boundedString(entry.rule) : null,
      fix: typeof entry?.fix === 'string' && entry.fix !== '' ? boundedString(entry.fix) : null,
      offerable: entry?.offerable === true && kind === 'refused' && rawPath.length <= MAX_ACTIVITY_STRING,
    }
  })

  const omittedIn = activity.omitted ?? { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0, blockedFiles: 0 }
  const omitted: PanelActivityOmitted = {
    hosts: Math.max(count(omittedIn.hosts), hostsIn.length - hosts.length),
    created: Math.max(count(omittedIn.created), created.omitted),
    modified: Math.max(count(omittedIn.modified), modified.omitted),
    deleted: Math.max(count(omittedIn.deleted), deleted.omitted),
    commands: Math.max(count(omittedIn.commands), lines.omitted, programsIn.length - programs.length),
    notes: Math.max(count(omittedIn.notes), notesIn.omitted),
    blockedFiles: Math.max(count(omittedIn.blockedFiles), blockedIn.length - blockedFiles.length),
  }

  return {
    running: true,
    sessionId: boundedString(typeof activity.sessionId === 'string' ? activity.sessionId : ''),
    agent: typeof activity.agent === 'string' ? boundedString(activity.agent) : null,
    network: activity.network === 'restricted' || activity.network === 'learning' ? activity.network : 'open',
    traced: activity.traced === true,
    sources: {
      net: activity.sources?.net === true,
      exec: activity.sources?.exec === true,
      files: activity.sources?.files === true,
      changes: activity.sources?.changes === true,
    },
    hosts,
    changes: { created: created.kept, modified: modified.kept, deleted: deleted.kept },
    commands: { total: activity.traced ? count(commandsIn.total) : 0, lines: lines.kept, programs },
    notes: notesIn.kept,
    blockedFiles,
    truncated: activity.truncated === true || Object.values(omitted).some(value => value > 0),
    omitted,
  }
}

export interface PanelActivityInfo {
  sessionId: string
  agent: string | null
  network: SessionMeta['network']
  sources: SessionMeta['sources']
  // The project the session ran in, when known: with it, a blocked file attempt can be judged
  // offerable (a staged rights change could allow it) against the policy on disk. Without it
  // (a caller summarizing events in memory) nothing is offered.
  project?: string
}

export function toPanelActivity(summary: Summary, info: PanelActivityInfo): PanelActivity {
  const traced = info.sources.exec === true
  let allowPolicy: ProjectPolicy | undefined
  if (info.project !== undefined && info.sources.files === true) {
    try { allowPolicy = loadPanelPolicy(info.project) } catch { allowPolicy = undefined }
  }
  const blockedFiles: PanelBlockedFile[] = info.sources.files === true
    ? deniedFileAttempts(summary).map(entry => ({
        path: entry.path,
        op: entry.op,
        kind: entry.kind,
        count: entry.count,
        rule: entry.rule,
        fix: entry.fix,
        offerable: allowPolicy !== undefined && blockedFileAllow(info.project as string, entry.path, entry.op, entry.kind, allowPolicy) !== null,
      }))
    : []
  return boundPanelActivity({
    running: true,
    sessionId: info.sessionId,
    agent: info.agent,
    network: info.network,
    traced,
    sources: { ...info.sources },
    hosts: summary.hosts.map(host => ({
      host: host.host,
      port: host.port,
      target: `${host.host}:${host.port}`,
      allowed: host.allowed,
      denied: host.denied,
      failed: host.failed,
      reason: host.reason ?? null,
      sent: host.sent ?? null,
      received: host.received ?? null,
      offerable: false,
    })),
    changes: {
      created: [...summary.changes.created],
      modified: [...summary.changes.modified],
      deleted: [...summary.changes.deleted],
    },
    commands: traced
      ? { total: summary.commands.total, lines: [...summary.commands.lines], programs: summary.commands.programs.map(program => ({ ...program })) }
      : { total: 0, lines: [], programs: [] },
    notes: [...summary.notes],
    blockedFiles,
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0, blockedFiles: 0 },
  })
}

// The recorded denials of the running session, raw (unbounded paths included): the control
// endpoint matches a request against this list before staging anything, so a path that was
// never denied to this shell cannot borrow an Allow it did not earn.
export function runningBlockedFiles(log: ActivityLog | null = currentActivityLog()): DeniedFileAttempt[] {
  // The running session's log is normally the current one; fall back to this process's own
  // record (matched by pid, still open) for a log started without the session registry.
  const dir = log?.dir ?? listSessions().find(session => session.meta.pid === process.pid && session.meta.endedAt === undefined)?.dir
  if (dir === undefined) return []
  return deniedFileAttempts(summarize(usableEvents(readEvents(dir))))
}

function usableEvents(events: readonly ActivityEvent[]): ActivityEvent[] {
  const out: ActivityEvent[] = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.kind === 'exec' && Array.isArray(event.argv) && event.argv.every(arg => typeof arg === 'string')) out.push(event)
    else if (event.kind === 'net' && typeof event.host === 'string' && typeof event.port === 'number') out.push(event)
    else if (event.kind === 'change' && typeof event.path === 'string' && (event.op === 'created' || event.op === 'modified' || event.op === 'deleted')) out.push(event)
    else if (event.kind === 'note' && typeof event.text === 'string') out.push(event)
    else if (event.kind === 'file' && typeof event.path === 'string') out.push(event)
  }
  return out
}

let cachedKey = ''
let cachedAt = 0
let cachedValue: PanelActivity = { running: false }

export function loadRunningActivity(projectRoot: string, log: ActivityLog | null = currentActivityLog()): PanelActivity {
  if (log === null) return { running: false }
  const now = Date.now()
  if (cachedKey === log.dir && now - cachedAt < ACTIVITY_CACHE_MS) return cachedValue

  const events = usableEvents(readEvents(log.dir))
  if (log.sources.changes && !events.some(event => event.kind === 'change')) {
    try {
      const baseline = loadBaseline(join(log.dir, 'baseline.json'))
      if (baseline !== null) {
        const current = snapshotForBaseline(projectRoot, baseline)
        for (const change of changesBetween(baseline, current)) {
          events.push({ kind: 'change', t: now, op: change.op, path: change.path })
        }
        if (baseline.truncated || current.truncated) {
          events.push({ kind: 'note', t: now, text: 'the project is large: the before/after comparison covers only part of it' })
        }
      }
    } catch {
    }
  }

  const value = toPanelActivity(summarize(events), {
    sessionId: log.id,
    agent: log.agent,
    network: log.network,
    sources: log.sources,
    project: projectRoot,
  })
  cachedKey = log.dir
  cachedAt = now
  cachedValue = value
  return value
}
