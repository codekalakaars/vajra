import { defaultDiskCapBytes } from './guardrails.js'

// The aggregate cap is never looser than either bound: the machine-relative bound for the smallest free space any live session started with, and the smallest effective per-session cap among live sessions.
// Exactly one session acts (largest growth, ties by lowest pid): every monitor reading the same snapshot computes the same ranking, so no lock is needed for one actor to emerge.
export interface DiskGrowthRecord {
  version: 1
  pid: number
  procStartTime: string
  startedAt: number
  freeAtStartBytes: number
  capBytes: number
  growthBytes: number
  baselineBytes: number
}

export interface AggregateDiskAssessment {
  totalGrowthBytes: number
  capBytes: number | null
  count: number
  actorPid: number | null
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

export function usableDiskGrowthRecords(records: readonly DiskGrowthRecord[]): DiskGrowthRecord[] {
  const byPid = new Map<number, DiskGrowthRecord>()
  for (const record of records) {
    if (record === null || typeof record !== 'object' || !isUsable(record)) continue
    const kept = byPid.get(record.pid)
    if (kept === undefined || record.startedAt > kept.startedAt || (record.startedAt === kept.startedAt && record.growthBytes > kept.growthBytes)) byPid.set(record.pid, record)
  }
  return [...byPid.values()]
}

export function selectAggregateActor(records: readonly DiskGrowthRecord[]): DiskGrowthRecord | null {
  let best: DiskGrowthRecord | null = null
  for (const record of usableDiskGrowthRecords(records)) {
    if (best === null || record.growthBytes > best.growthBytes || (record.growthBytes === best.growthBytes && record.pid < best.pid)) best = record
  }
  return best
}

export function aggregateDiskCapBytes(records: readonly DiskGrowthRecord[]): number | null {
  const live = usableDiskGrowthRecords(records)
  if (live.length === 0) return null
  const smallestFree = Math.min(...live.map(record => record.freeAtStartBytes))
  const smallestCap = Math.min(...live.map(record => record.capBytes))
  return Math.min(smallestCap, defaultDiskCapBytes(smallestFree))
}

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
