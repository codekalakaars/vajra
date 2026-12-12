import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { processLive } from '../platform/processes.js'
import { existingComponentsAreRealDirs } from './control.js'
import { assessAggregateDisk, type AggregateDiskAssessment, type DiskGrowthRecord } from './disk-aggregate.js'

// Removal and sweeping claim a record by renaming it aside first: comparing then unlinking by name races a newer session that reused the pid, which would lose its live record.
// A record whose process is not live by pid+start-time (a reused pid is a different process) is swept and never counted; an unparseable record is skipped and left alone, never fatal.

export type DiskGrowthLiveness = (pid: number, procStartTime: string) => boolean

export function guardrailsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'guardrails')
}

export function diskGrowthRecordPath(pid: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(guardrailsDir(env), `${Math.trunc(pid)}.json`)
}

function prepareGuardrailsDir(env: NodeJS.ProcessEnv): string | null {
  const dir = guardrailsDir(env)
  if (!existingComponentsAreRealDirs(dir, env)) return null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return dir
  } catch {
    return null
  }
}

export function readDiskGrowthRecordFile(path: string, expectedPid: number): DiskGrowthRecord | null {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null
    if ((info.mode & 0o077) !== 0) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    const value: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { version, pid, procStartTime, startedAt, freeAtStartBytes, capBytes, growthBytes, baselineBytes } = value as Record<string, unknown>
    if (version !== undefined && version !== 1) return null
    if (!Number.isInteger(pid) || (pid as number) <= 0 || pid !== expectedPid) return null
    if (typeof procStartTime !== 'string' || !(procStartTime === '' || /^\d+$/.test(procStartTime))) return null
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt < 0) return null
    if (typeof freeAtStartBytes !== 'number' || !Number.isFinite(freeAtStartBytes) || freeAtStartBytes < 0) return null
    if (typeof capBytes !== 'number' || !Number.isFinite(capBytes) || capBytes <= 0) return null
    if (typeof growthBytes !== 'number' || !Number.isFinite(growthBytes) || growthBytes < 0) return null
    if (typeof baselineBytes !== 'number' || !Number.isFinite(baselineBytes) || baselineBytes < 0) return null
    return {
      version: 1,
      pid: pid as number,
      procStartTime,
      startedAt,
      freeAtStartBytes,
      capBytes,
      growthBytes,
      baselineBytes,
    }
  } catch {
    return null
  }
}

function sameRecord(a: DiskGrowthRecord, b: DiskGrowthRecord): boolean {
  return a.pid === b.pid && a.procStartTime === b.procStartTime && a.startedAt === b.startedAt
}

function takeRecordFile(path: string, expectedPid: number): { claimed: string; record: DiskGrowthRecord | null } | null {
  const claimed = join(dirname(path), `.${expectedPid}.json.take-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    renameSync(path, claimed)
  } catch {
    return null
  }
  return { claimed, record: readDiskGrowthRecordFile(claimed, expectedPid) }
}

function restoreRecordFile(claimed: string, path: string): void {
  try {
    linkSync(claimed, path)
  } catch {}
  try { unlinkSync(claimed) } catch {}
}

function removeRecordFile(path: string, expected: DiskGrowthRecord): void {
  try {
    const taken = takeRecordFile(path, expected.pid)
    if (taken === null) return
    if (taken.record === null || !sameRecord(taken.record, expected)) {
      restoreRecordFile(taken.claimed, path)
      return
    }
    rmSync(taken.claimed, { force: true })
  } catch {}
}

function sweepDeadRecord(path: string, judged: DiskGrowthRecord, live: DiskGrowthLiveness): void {
  try {
    const taken = takeRecordFile(path, judged.pid)
    if (taken === null) return
    const current = taken.record
    if (current === null || !sameRecord(current, judged) || live(current.pid, current.procStartTime)) {
      restoreRecordFile(taken.claimed, path)
      return
    }
    rmSync(taken.claimed, { force: true })
  } catch {}
}

const STAGING_NAME = /^\.\d{1,10}\.json\.tmp-(\d{1,10})-[0-9a-f]+$/
const STAGING_MAX_AGE_MS = 10 * 60 * 1000

function writerGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function sweepOrphanStaging(dir: string, name: string, writerPid: number): void {
  try {
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (!stat.isFile()) return
    if (writerGone(writerPid) || Date.now() - stat.mtimeMs > STAGING_MAX_AGE_MS) rmSync(path, { force: true })
  } catch {}
}

export function readLiveDiskGrowthRecords(env: NodeJS.ProcessEnv = process.env, live: DiskGrowthLiveness = processLive): DiskGrowthRecord[] {
  let names: string[]
  try {
    names = readdirSync(guardrailsDir(env))
  } catch {
    return []
  }
  const records: DiskGrowthRecord[] = []
  for (const name of names) {
    const staging = STAGING_NAME.exec(name)
    if (staging !== null) {
      sweepOrphanStaging(guardrailsDir(env), name, Number(staging[1]))
      continue
    }
    const match = /^(\d{1,10})\.json$/.exec(name)
    if (match === null) continue
    const path = join(guardrailsDir(env), name)
    const record = readDiskGrowthRecordFile(path, Number(match[1]))
    if (record === null) continue
    if (live(record.pid, record.procStartTime)) records.push(record)
    else sweepDeadRecord(path, record, live)
  }
  return records
}

function writeDiskGrowthRecord(record: DiskGrowthRecord, env: NodeJS.ProcessEnv): boolean {
  const dir = prepareGuardrailsDir(env)
  if (dir === null) return false
  const path = diskGrowthRecordPath(record.pid, env)
  const staging = join(dir, `.${record.pid}.json.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let fd: number | null = null
  try {
    fd = openSync(staging, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify({ ...record, version: 1 })}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(staging, path)
    chmodSync(path, 0o600)
    return true
  } catch {
    if (fd !== null) { try { closeSync(fd) } catch {} }
    try { rmSync(staging, { force: true }) } catch {}
    return false
  }
}

export interface DiskGrowthPublisher {
  readonly pid: number
  publish(growthBytes: number): boolean
  assess(): AggregateDiskAssessment
  remove(): void
}

export function createDiskGrowthPublisher(
  base: Omit<DiskGrowthRecord, 'growthBytes'>,
  env: NodeJS.ProcessEnv = process.env,
  live: DiskGrowthLiveness = processLive,
): DiskGrowthPublisher {
  let current: DiskGrowthRecord = { ...base, growthBytes: 0 }
  return {
    pid: base.pid,
    publish(growthBytes: number): boolean {
      current = { ...current, growthBytes: Math.max(0, growthBytes) }
      return writeDiskGrowthRecord(current, env)
    },
    assess(): AggregateDiskAssessment {
      return assessAggregateDisk(readLiveDiskGrowthRecords(env, live))
    },
    remove(): void {
      removeRecordFile(diskGrowthRecordPath(base.pid, env), current)
    },
  }
}
