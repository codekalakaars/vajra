import { policyHash } from '../session/drift.js'
import { join } from 'node:path'
import { ActivityLog } from './log.js'
import { enableVajraCompileCache } from '../compile-cache.js'
import { activityWalkLimits, changesBetween, loadBaseline, saveBaseline, scopeCoversPath, snapshotForBaseline, snapshotTree, type SnapshotLimits, type SnapshotResult, type SnapshotScope } from './changes.js'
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
 * Merge a restarted session's wider scope into the stored baseline: paths
 * the new scope covers that the old one did not are stamped as they are at
 * the restart, and the baseline's scope becomes the union of the two.
 * Returns true when the union is wider than the old scope (so the stored
 * baseline and the record note should follow).
 */
function rescopeBaseline(baseline: SnapshotResult, scope: SnapshotScope, limits: SnapshotLimits, root: string): boolean {
  const oldScope = baseline.scope as SnapshotScope
  const roots = [...new Set([...oldScope.roots, ...scope.roots])]
  const createFolders = [...new Set([...oldScope.createFolders, ...scope.createFolders])]
  if (roots.length === oldScope.roots.length && createFolders.length === oldScope.createFolders.length) return false
  const now = snapshotTree(root, limits, scope)
  for (const [path, stamp] of Object.entries(now.files)) {
    if (scopeCoversPath(scope, path) && !scopeCoversPath(oldScope, path)) baseline.files[path] = stamp
  }
  baseline.scope = {
    roots,
    createFolders,
    createDirs: [...new Set([...(oldScope.createDirs ?? []), ...(now.scope?.createDirs ?? [])])],
  }
  if (now.truncated) baseline.truncated = true
  return true
}

/**
 * Start the recording, or return the running one. Recording is a convenience for the developer and must
 * never stop a session, so a failure to make the directory is one stderr line and `null`, not an error.
 */
export function getOrStartActivityLog(init: SessionInit, write: (line: string) => void = line => process.stderr.write(line), walk?: ActivityWalkOptions): ActivityLog | null {
  if (current !== null) {
    // A restart re-enters here with the new policy's scope. If it widened
    // what the session could write, the newly writable parts are stamped
    // now — before the restarted command runs, and after the previous one
    // ended, so no session write is on either side of the stamp — and
    // merged into the baseline under the union scope. A narrower policy
    // keeps the wider scope: recording more than the new policy allows
    // can only add host-side changes the record already counted, never
    // lose a session change. A whole-tree baseline needs neither.
    if (baseline !== null && baseline.scope !== undefined && walk?.scope !== undefined && projectRoot !== null) {
      const widened = rescopeBaseline(baseline, walk.scope, walk.limits ?? activityWalkLimits(), projectRoot)
      if (widened) {
        try { saveBaseline(join(current.dir, 'baseline.json'), baseline) } catch { /* the in-memory baseline still diffs correctly at the end */ }
        current.note('the session restarted with wider write rights: the before/after comparison now also covers the newly writable parts, from the restart')
      }
    }
    return current
  }
  if (finished) return null
  try {
    current = ActivityLog.start(init)
    // The one place the compile-cache directory is created: a session that
    // reached recording has passed every startup refusal that must create
    // nothing, and its state directory is being made anyway. Enabling the
    // cache here caches what this process loads next (the control page)
    // and leaves a validated directory the next process enables at startup
    // (see compile-cache.ts).
    enableVajraCompileCache(process.env, { createDir: true })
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

/** Whether kernel cgroup limits are active for this session, for `vajra status`; recorded at each (re)start. */
export function recordCgroup(info: NonNullable<SessionMeta['cgroup']>): void {
  current?.setCgroup(info)
}

let cgroupLimitNote: string | null = null

/**
 * The kernel process limit refused a fork inside the session (the session cgroup's `pids.events`
 * `max` counter rose): record it once, as a note in the activity record, and carry it into the
 * session-end summary built by `finishActivity`. Returns whether this call was the recording one,
 * so the caller can also print it where printing is safe. A restart that hits the same limit again
 * is the same fact about this session, so it is recorded once per process.
 */
export function recordCgroupLimitHit(text: string): boolean {
  if (cgroupLimitNote !== null) return false
  cgroupLimitNote = text
  current?.note(text)
  return true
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
  // The kernel-limit hit was already noted in the log when it happened; the summary is rebuilt
  // from in-memory events only, so it rides along here or the summary could not name it.
  if (cgroupLimitNote !== null) events.push({ kind: 'note', t: 0, text: cgroupLimitNote })
  return { summary: summarize(events), agent, name, network, exitCode }
}

export { loadBaseline }
