import { policyHash } from '../session/drift.js'
import { join } from 'node:path'
import { ActivityLog, readEvents } from './log.js'
import { enableVajraCompileCache } from '../compile-cache.js'
import { activityWalkLimits, changesBetween, loadBaseline, saveBaseline, scopeCoversPath, snapshotForBaseline, snapshotTree, type SnapshotLimits, type SnapshotResult, type SnapshotScope } from './changes.js'
import type { ActivityEvent, NetEvent, SessionMeta } from './events.js'
import { summarize, type Summary } from './summary.js'

export type SessionInit = Omit<SessionMeta, 'version' | 'id' | 'pid' | 'startedAt'>

let current: ActivityLog | null = null
let baseline: SnapshotResult | null = null
let projectRoot: string | null = null
const netCounts = new Map<string, { event: Omit<NetEvent, 't'>; count: number }>()
let finished = false

export function currentActivityLog(): ActivityLog | null {
  return current
}

export interface ActivityWalkOptions {
  scope?: SnapshotScope
  limits?: SnapshotLimits
}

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

export function getOrStartActivityLog(init: SessionInit, write: (line: string) => void = line => process.stderr.write(line), walk?: ActivityWalkOptions): ActivityLog | null {
  if (current !== null) {
    if (baseline !== null && baseline.scope !== undefined && walk?.scope !== undefined && projectRoot !== null) {
      const widened = rescopeBaseline(baseline, walk.scope, walk.limits ?? activityWalkLimits(), projectRoot)
      if (widened) {
        try { saveBaseline(join(current.dir, 'baseline.json'), baseline) } catch {}
        current.note('the session restarted with wider write rights: the before/after comparison now also covers the newly writable parts, from the restart')
      }
    }
    return current
  }
  if (finished) return null
  try {
    current = ActivityLog.start(init)
    enableVajraCompileCache(process.env, { createDir: true })
  } catch (error) {
    write(`vajra: activity recording is off: ${error instanceof Error ? error.message : String(error)}\n`)
    return null
  }
  projectRoot = init.project
  if (init.sources.changes) {
    baseline = snapshotTree(init.project, walk?.limits ?? activityWalkLimits(), walk?.scope)
    try { saveBaseline(join(current.dir, 'baseline.json'), baseline) } catch {}
    if (baseline.truncated) current.note('the project is large: the before/after comparison covers only part of it')
    else if (walk?.scope !== undefined) current.note('the before/after comparison covers only the parts of the project this session could write, so a very large project stays fast to compare')
  }
  if (init.network === 'open') current.note('network is open, so the hosts the agent reached are not observed; use --learn-network or a restricted network to record them')
  return current
}

export function recordOverload(level: 'ok' | 'warning' | 'critical', why: string, actsAt?: number | null): void {
  current?.setOverload(level, why, actsAt)
}

export function recordCgroup(info: NonNullable<SessionMeta['cgroup']>): void {
  current?.setCgroup(info)
}

let cgroupLimitNote: string | null = null

export function recordCgroupLimitHit(text: string): boolean {
  if (cgroupLimitNote !== null) return false
  cgroupLimitNote = text
  current?.note(text)
  return true
}

export function recordPolicyApplied(text: string): void {
  current?.setPolicyHash(policyHash(text))
}

export function recordNet(decision: { host: string; port: number; outcome: 'allowed' | 'denied' | 'failed'; reason?: string }): void {
  if (current === null || decision.host === '') return
  const key = `${decision.outcome}:${decision.host}:${decision.port}`
  const seen = netCounts.get(key)
  if (seen !== undefined) { seen.count++; return }
  const event = { kind: 'net' as const, host: decision.host, port: decision.port, outcome: decision.outcome, ...(decision.reason !== undefined ? { reason: decision.reason } : {}) }
  netCounts.set(key, { event, count: 1 })
  current.append(event)
}

export function changesSince(base: SnapshotResult, project: string): { op: 'created' | 'modified' | 'deleted'; path: string }[] {
  return changesBetween(base, snapshotForBaseline(project, base))
}

export interface FinishedActivity {
  summary: Summary
  agent: string | null
  name?: string | null
  network: SessionMeta['network']
  exitCode?: number | null
  // The project the session ran in, so the end summary can show a denied path inside it in the
  // same short form as a changed file instead of a long absolute path cut to fit.
  project?: string | null
}

export function finishActivity(exitCode: number | null): FinishedActivity | null {
  if (current === null || finished) return null
  finished = true
  const agent = current.agent
  const name = current.name ?? null
  const network = current.network
  for (const { event, count } of netCounts.values()) if (count > 1) current.append({ ...event, count, tally: true })
  let changes: { op: 'created' | 'modified' | 'deleted'; path: string }[] = []
  if (baseline !== null && projectRoot !== null) {
    const after = snapshotForBaseline(projectRoot, baseline)
    changes = changesBetween(baseline, after)
    for (const change of changes) current.append({ kind: 'change', op: change.op, path: change.path })
    if (baseline.truncated || after.truncated) current.note('the before/after comparison was partial: the project is large')
  }
  const dir = current.dir
  const tracedFiles = current.sources.files === true
  current.end(exitCode)
  current = null
  // Traced file attempts (and their policy denials) exist only in the record, so they are read
  // back from it. Hosts and changes still come from memory: the record stops at a size limit, and
  // what is appended last would be the first thing a long traced session loses.
  const events: ActivityEvent[] = tracedFiles ? readEvents(dir).filter(event => event.kind === 'file') : []
  for (const { event, count } of netCounts.values()) events.push(count > 1 ? { ...event, t: 0, count, tally: true } : { ...event, t: 0 })
  for (const change of changes) events.push({ kind: 'change', t: 0, op: change.op, path: change.path })
  if (cgroupLimitNote !== null) events.push({ kind: 'note', t: 0, text: cgroupLimitNote })
  return { summary: summarize(events), agent, name, network, exitCode, project: projectRoot }
}

export { loadBaseline }
