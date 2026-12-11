import { join } from 'node:path'
import { currentActivityLog } from '../activity/session.js'
import { readEvents, type ActivityLog } from '../activity/log.js'
import { changesBetween, loadBaseline, snapshotForBaseline } from '../activity/changes.js'
import { summarize, type Summary } from '../activity/summary.js'
import type { ActivityEvent, SessionMeta } from '../activity/events.js'
import { offerableTargets } from './network.js'

/**
 * What the control page's activity section may show: the running session's
 * hosts, project changes, traced commands and notes, already summarised.
 *
 * Everything here is untrusted data. Host names came from CONNECT requests,
 * file names and command lines from inside the confined shell, so the page
 * writes each one with `textContent` and this module only ever puts them in
 * JSON strings. The server is the only reader; nothing here writes a file
 * or changes a rule — an "Allow" on the page goes through the existing
 * network endpoint, which re-checks the denial and validates the entry.
 */

/** How many hosts the page gets. A session can reach far more distinct hosts than a person can act on here. */
export const MAX_ACTIVITY_HOSTS = 100
/** Per-operation cap for changed files, so one huge tree cannot make one poll huge. */
export const MAX_ACTIVITY_CHANGES_PER_OP = 100
/** Distinct command lines shown. The full record is `vajra activity show`. */
export const MAX_ACTIVITY_COMMAND_LINES = 100
export const MAX_ACTIVITY_PROGRAMS = 50
export const MAX_ACTIVITY_NOTES = 50
/**
 * Bound on any one name or line, whatever the stored record holds. Real host
 * and file names are far shorter; a longer stored string is cut here rather
 * than trusted to be the size the writer promised.
 */
export const MAX_ACTIVITY_STRING = 1024
/**
 * How long one computed snapshot is reused. Comparing the project tree is a
 * synchronous walk that can take seconds on a large project, and the page
 * polls every few seconds: without this, the panel's poll would stall the
 * panel itself on exactly the projects that need the walk most.
 */
export const ACTIVITY_CACHE_MS = 4_000

export interface PanelActivityHost {
  host: string
  port: number
  /** `host:port`, the exact entry an Allow button may send. */
  target: string
  allowed: number
  denied: number
  failed: number
  /** The first refusal's reason in the proxy's words, bounded; null when the host was only allowed. */
  reason: string | null
  /** True only for a refused, valid DNS name on port 443 (the same test the network section uses). */
  offerable: boolean
}

export interface PanelActivityOmitted {
  hosts: number
  created: number
  modified: number
  deleted: number
  commands: number
  notes: number
}

export type PanelActivity =
  | { running: false }
  | {
      running: true
      sessionId: string
      agent: string | null
      network: SessionMeta['network']
      /** Commands are recorded for an interactive session by default (and with `--trace-exec` or `--trace`); false means "not looked", not "none ran". */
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
      /** True when any list was cut to fit a bound; `omitted` says by how much. */
      truncated: boolean
      omitted: PanelActivityOmitted
    }

export type RunningPanelActivity = Extract<PanelActivity, { running: true }>

/** The running session's overload level for `/api/status`, or null while it is fine. */
export interface PanelOverload {
  level: 'warning' | 'critical'
  why: string
  /** Milliseconds until the guard next acts, when known (critical only). */
  actsInMs?: number
}

/**
 * Bound an overload snapshot whatever its source: only the two real levels
 * pass, the reason travels as a bounded JSON string (the page writes it with
 * textContent), and a past or malformed deadline is dropped rather than shown.
 */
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

/** The running session's overload level from its activity record (`meta.overload`), the way the dashboard reads it. */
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

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Cut any activity snapshot to the page's bounds and recompute which refused
 * hosts may be offered for one-click allow. Recomputing (instead of trusting
 * a provider's `offerable`) means a name truncated or forged in the stored
 * record cannot borrow an Allow button it did not earn; the network endpoint
 * still re-checks against the running proxy's denial log before writing.
 */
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
      // Offerability is judged on the bounded name that will be shown and sent,
      // so a cut name that no longer is a valid DNS name gets no button.
      offerable: offerable.has(`${typeof host?.host === 'string' ? host.host : ''}:${port}`) && target === `${name}:${port}`,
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

  const omittedIn = activity.omitted ?? { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0 }
  const omitted: PanelActivityOmitted = {
    hosts: Math.max(count(omittedIn.hosts), hostsIn.length - hosts.length),
    created: Math.max(count(omittedIn.created), created.omitted),
    modified: Math.max(count(omittedIn.modified), modified.omitted),
    deleted: Math.max(count(omittedIn.deleted), deleted.omitted),
    commands: Math.max(count(omittedIn.commands), lines.omitted, programsIn.length - programs.length),
    notes: Math.max(count(omittedIn.notes), notesIn.omitted),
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
    truncated: activity.truncated === true || Object.values(omitted).some(value => value > 0),
    omitted,
  }
}

export interface PanelActivityInfo {
  sessionId: string
  agent: string | null
  network: SessionMeta['network']
  sources: SessionMeta['sources']
}

/** The page shape of one session's events. Commands appear only when tracing was on. */
export function toPanelActivity(summary: Summary, info: PanelActivityInfo): PanelActivity {
  const traced = info.sources.exec === true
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
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0 },
  })
}

/**
 * Keep only events shaped the way `summarize` expects. The log is private and
 * written by Vajra alone, but a torn or hand-edited line must not crash the
 * panel, so a malformed event is skipped rather than summarised.
 */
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

/**
 * The running session's activity, read from its stored record: the events so
 * far plus, while no end-of-session changes are in the log yet, the project
 * changes computed now against the stored baseline — the same live view
 * `vajra activity show` gives for a running session. With no record running
 * this is `{ running: false }`, which the page says in so many words.
 */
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
      // A live diff that cannot be made leaves the recorded events standing:
      // showing hosts and notes is worth more than failing the whole section.
    }
  }

  const value = toPanelActivity(summarize(events), {
    sessionId: log.id,
    agent: log.agent,
    network: log.network,
    sources: log.sources,
  })
  cachedKey = log.dir
  cachedAt = now
  cachedValue = value
  return value
}
