import { policyHash } from '../session/drift.js'
import { join } from 'node:path'
import { ActivityLog } from './log.js'
import { activityWalkLimits, changesBetween, loadBaseline, saveBaseline, snapshotForBaseline, snapshotTree, type SnapshotLimits, type SnapshotResult, type SnapshotScope } from './changes.js'
import type { ActivityEvent, NetEvent, SessionMeta } from './events.js'
import { summarize, type Summary } from './summary.js'

/**
 * The one recording of this Vajra process. A session is the whole run, across restarts for new rules:
 * the log, the project baseline and the network tallies live for as long as the process does.
 */

export type SessionInit = Omit<SessionMeta, 'version' | 'id' | 'pid' | 'startedAt'>

let current: ActivityLog | null = null
let baseline: SnapshotResult | null = null
let projectRoot: string | null = null
const netCounts = new Map<string, { event: Omit<NetEvent, 't'>; count: number }>()
let finished = false

/** The recording of this process, when one is running. */
export function currentActivityLog(): ActivityLog | null {
  return current
}

/** How the baseline walk is bounded and scoped when a session starts its recording. */
export interface ActivityWalkOptions {
  /** Walk only what the session could write (see `activity/scope.ts`); absent, the whole tree, as before. */
  scope?: SnapshotScope
  /** Entry and time budget for the walk; absent, `VAJRA_ACTIVITY_WALK_MS` or the default. */
  limits?: SnapshotLimits
}

/**
 * Start the recording, or return the running one. Recording is a convenience for the developer and must
 * never stop a session, so a failure to make the directory is one stderr line and `null`, not an error.
 */
export function getOrStartActivityLog(init: SessionInit, write: (line: string) => void = line => process.stderr.write(line), walk?: ActivityWalkOptions): ActivityLog | null {
  if (current !== null) return current
  if (finished) return null
  try {
    current = ActivityLog.start(init)
  } catch (error) {
    write(`vajra: activity recording is off: ${error instanceof Error ? error.message : String(error)}\n`)
    return null
  }
  projectRoot = init.project
  if (init.sources.changes) {
    baseline = snapshotTree(init.project, walk?.limits ?? activityWalkLimits(), walk?.scope)
    try { saveBaseline(join(current.dir, 'baseline.json'), baseline) } catch { /* a live diff from another process then has no baseline */ }
    if (baseline.truncated) current.note('the project is large: the before/after comparison covers only part of it')
    else if (walk?.scope !== undefined) current.note('the before/after comparison covers only the parts of the project this session could write, so a very large project stays fast to compare')
  }
  if (init.network === 'open') current.note('network is open, so the hosts the agent reached are not observed; use --learn-network or a restricted network to record them')
  return current
}

/** The overload level of the running session, for status, the dashboard and the control page. */
export function recordOverload(level: 'ok' | 'warning' | 'critical', why: string, actsAt?: number | null): void {
  current?.setOverload(level, why, actsAt)
}

/** The policy text the session is running now, so a later comparison with the file on disk can tell whether it has drifted. */
export function recordPolicyApplied(text: string): void {
  current?.setPolicyHash(policyHash(text))
}

/**
 * Record one proxy decision. The first sight of each host, port and outcome is written as it happens; the
 * repeats are only counted, and `finishActivity` writes one tally for each repeated target.
 */
export function recordNet(decision: { host: string; port: number; outcome: 'allowed' | 'denied' | 'failed'; reason?: string }): void {
  if (current === null || decision.host === '') return
  const key = `${decision.outcome}:${decision.host}:${decision.port}`
  const seen = netCounts.get(key)
  if (seen !== undefined) { seen.count++; return }
  const event = { kind: 'net' as const, host: decision.host, port: decision.port, outcome: decision.outcome, ...(decision.reason !== undefined ? { reason: decision.reason } : {}) }
  netCounts.set(key, { event, count: 1 })
  current.append(event)
}

/** The project's changes since the session started, from the stored baseline. Works from another process too. */
export function changesSince(base: SnapshotResult, project: string): { op: 'created' | 'modified' | 'deleted'; path: string }[] {
  return changesBetween(base, snapshotForBaseline(project, base))
}

/** What finishing already computed, handed to the session-end summary so it does not walk the project or re-read the log. */
export interface FinishedActivity {
  summary: Summary
  agent: string | null
  /** The session's stored name, for the session-end summary; absent when the record has none. */
  name?: string | null
  network: SessionMeta['network']
  /** The command's exit code, when there was one; the summary suggests opening a host only after a failure. */
  exitCode?: number | null
}

/** End the recording: write the project changes and the network tallies, then close the log. */
export function finishActivity(exitCode: number | null): FinishedActivity | null {
  if (current === null || finished) return null
  finished = true
  // Capture the meta before end() and nulling: the summary needs the agent and
  // network mode suggest() was given by `vajra activity`, and re-reading the
  // finished meta.json just to get them would be a second source of truth.
  const agent = current.agent
  const name = current.name ?? null
  const network = current.network
  for (const { event, count } of netCounts.values()) if (count > 1) current.append({ ...event, count, tally: true })
  let changes: { op: 'created' | 'modified' | 'deleted'; path: string }[] = []
  if (baseline !== null && projectRoot !== null) {
    // This is the one project walk of the session end. Keep its result: the
    // summary below is built from it rather than walking the tree again.
    const after = snapshotForBaseline(projectRoot, baseline)
    changes = changesBetween(baseline, after)
    for (const change of changes) current.append({ kind: 'change', op: change.op, path: change.path })
    if (baseline.truncated || after.truncated) current.note('the before/after comparison was partial: the project is large')
  }
  current.end(exitCode)
  current = null
  // Rebuild only the events this process already holds in memory (the network
  // tallies and the changes just computed) and run them through the same
  // summarize() `vajra activity show` uses, so the two cannot drift apart.
  const events: ActivityEvent[] = []
  for (const { event, count } of netCounts.values()) events.push(count > 1 ? { ...event, t: 0, count, tally: true } : { ...event, t: 0 })
  for (const change of changes) events.push({ kind: 'change', t: 0, op: change.op, path: change.path })
  return { summary: summarize(events), agent, name, network, exitCode }
}

export { loadBaseline }
