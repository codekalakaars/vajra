import { join } from 'node:path'
import { ActivityLog } from './log.js'
import { diffSnapshots, loadBaseline, saveBaseline, snapshotTree, type SnapshotResult } from './changes.js'
import type { NetEvent, SessionMeta } from './events.js'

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

/**
 * Start the recording, or return the running one. Recording is a convenience for the developer and must
 * never stop a session, so a failure to make the directory is one stderr line and `null`, not an error.
 */
export function getOrStartActivityLog(init: SessionInit, write: (line: string) => void = line => process.stderr.write(line)): ActivityLog | null {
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
    baseline = snapshotTree(init.project)
    try { saveBaseline(join(current.dir, 'baseline.json'), baseline) } catch { /* a live diff from another process then has no baseline */ }
    if (baseline.truncated) current.note('the project is large: the before/after comparison covers only part of it')
  }
  if (init.network === 'open') current.note('network is open, so the hosts the agent reached are not observed; use --learn-network or a restricted network to record them')
  return current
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
  return diffSnapshots(base.files, snapshotTree(project).files)
}

/** End the recording: write the project changes and the network tallies, then close the log. */
export function finishActivity(exitCode: number | null): void {
  if (current === null || finished) return
  finished = true
  for (const { event, count } of netCounts.values()) if (count > 1) current.append({ ...event, count, tally: true })
  if (baseline !== null && projectRoot !== null) {
    for (const change of changesSince(baseline, projectRoot)) current.append({ kind: 'change', op: change.op, path: change.path })
    if (baseline.truncated) current.note('the before/after comparison was partial: the project is large')
  }
  current.end(exitCode)
  current = null
}

export { loadBaseline }
