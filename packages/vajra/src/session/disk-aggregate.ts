import { defaultDiskCapBytes } from './guardrails.js'

/**
 * The aggregate disk-growth decision across concurrent sessions, as pure logic over registry
 * records: this file reads no files, clocks or processes, so the rule can be tested with fake
 * records. `disk-registry.ts` supplies the live records, and `guardrails.ts` asks here what a
 * snapshot of them means for the session asking.
 *
 * The rule: the aggregate cap is never looser than either bound below.
 *
 *  - the machine-relative bound for the smallest free space any live session started with
 *    (`defaultDiskCapBytes` of that smallest free space), so the total growth of all live
 *    sessions together can never take more than half the free space that existed when the
 *    newest-tightest session started, floored at 1 GiB as the per-session default is; and
 *  - the smallest effective per-session cap among live sessions.
 *
 * The second bound is what makes a configured cap count: when every live session runs under
 * the built-in default, its cap is the first bound for its own start, so the smallest cap is
 * the first bound for the smallest start and the two coincide. When a session runs under an
 * explicitly configured cap (a flag, or `limits.maxDisk` in either file), that cap is usually
 * far below the machine-relative bound, and the total across sessions is held to it instead:
 * two sessions each writing under their own 10 MiB cap have still written too much together
 * once they pass 10 MiB in total. An explicit cap below the 1 GiB floor lowers the aggregate
 * the same way it lowers the per-session cap; the floor only ever sizes a default.
 *
 * When the total growth of live records passes the aggregate cap, exactly one session acts:
 * the one with the largest growth, ties broken by the lowest pid. Every monitor reading the
 * same registry snapshot computes the same ranking, so no lock is needed for one actor to
 * emerge from one snapshot. Monitors poll at slightly different times, so this is a ranking
 * of a snapshot, not a kernel guarantee; see `docs/overload.md` for the overshoot bound.
 */
export interface DiskGrowthRecord {
  /** Format version of the registry record file; absent in records written before it was carried, read as this version. A different version is not counted (the file reader in `disk-registry.ts` enforces it). */
  version: 1
  /** The outer vajra process that owns the session and published this record. */
  pid: number
  /** Field 22 of `/proc/<pid>/stat` for `pid` at its start ('' when it could not be read). */
  procStartTime: string
  /** Epoch ms when the session started. */
  startedAt: number
  /** Bytes free on the session's project filesystem when it started. */
  freeAtStartBytes: number
  /** The session's effective disk-growth cap in bytes. */
  capBytes: number
  /** Bytes added under the session's writable roots at its last disk poll. */
  growthBytes: number
  /** Bytes under the writable roots measured before the confined command started. */
  baselineBytes: number
}

export interface AggregateDiskAssessment {
  /** Sum of growthBytes over the live records assessed. */
  totalGrowthBytes: number
  /** The aggregate cap the total is compared with, or null when there is nothing to assess. */
  capBytes: number | null
  /** How many live sessions contribute growth to the total. */
  count: number
  /** The session that must stop: largest growth, ties by lowest pid. Null with no records. */
  actorPid: number | null
  /** True when the total is over the aggregate cap. */
  breached: boolean
}

function isUsable(record: DiskGrowthRecord): boolean {
  return Number.isInteger(record.pid) && record.pid > 0
    && Number.isFinite(record.startedAt) && record.startedAt >= 0
    && Number.isFinite(record.freeAtStartBytes) && record.freeAtStartBytes >= 0
    && Number.isFinite(record.capBytes) && record.capBytes > 0
    && Number.isFinite(record.growthBytes) && record.growthBytes >= 0
    && Number.isFinite(record.baselineBytes) && record.baselineBytes >= 0
}

/**
 * The records worth assessing: unusable ones dropped, and one record per pid. The registry
 * holds one file per pid, so duplicates can only come from a hand-built list; keeping the
 * newest start per pid (then the largest growth) makes that list mean one thing anyway.
 */
export function usableDiskGrowthRecords(records: readonly DiskGrowthRecord[]): DiskGrowthRecord[] {
  const byPid = new Map<number, DiskGrowthRecord>()
  for (const record of records) {
    if (record === null || typeof record !== 'object' || !isUsable(record)) continue
    const kept = byPid.get(record.pid)
    if (kept === undefined || record.startedAt > kept.startedAt || (record.startedAt === kept.startedAt && record.growthBytes > kept.growthBytes)) byPid.set(record.pid, record)
  }
  return [...byPid.values()]
}

/** The session with the largest growth; ties go to the lowest pid, so every reader of one snapshot picks the same actor. */
export function selectAggregateActor(records: readonly DiskGrowthRecord[]): DiskGrowthRecord | null {
  let best: DiskGrowthRecord | null = null
  for (const record of usableDiskGrowthRecords(records)) {
    if (best === null || record.growthBytes > best.growthBytes || (record.growthBytes === best.growthBytes && record.pid < best.pid)) best = record
  }
  return best
}

/** The aggregate cap for live records, or null when none is usable; see the file comment for the two bounds. */
export function aggregateDiskCapBytes(records: readonly DiskGrowthRecord[]): number | null {
  const live = usableDiskGrowthRecords(records)
  if (live.length === 0) return null
  const smallestFree = Math.min(...live.map(record => record.freeAtStartBytes))
  const smallestCap = Math.min(...live.map(record => record.capBytes))
  return Math.min(smallestCap, defaultDiskCapBytes(smallestFree))
}

/** What one snapshot of live records means: the total, the cap over it, and the one session that must stop. */
export function assessAggregateDisk(records: readonly DiskGrowthRecord[]): AggregateDiskAssessment {
  const live = usableDiskGrowthRecords(records)
  if (live.length === 0) return { totalGrowthBytes: 0, capBytes: null, count: 0, actorPid: null, breached: false }
  const capBytes = aggregateDiskCapBytes(live)
  const totalGrowthBytes = live.reduce((sum, record) => sum + record.growthBytes, 0)
  const actor = selectAggregateActor(live)
  return {
    totalGrowthBytes,
    capBytes,
    count: live.length,
    actorPid: actor?.pid ?? null,
    breached: capBytes !== null && totalGrowthBytes > capBytes,
  }
}
