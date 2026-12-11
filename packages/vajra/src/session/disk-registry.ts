import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { processLive } from '../platform/processes.js'
import { existingComponentsAreRealDirs } from './control.js'
import { assessAggregateDisk, type AggregateDiskAssessment, type DiskGrowthRecord } from './disk-aggregate.js'

/**
 * The disk-growth registry: one small record per live capped session, so concurrent sessions
 * can see each other's growth and apply the aggregate rule in `disk-aggregate.ts` without a
 * lock or a coordinator process.
 *
 * Each record is `<state>/vajra/guardrails/<outerPid>.json` (0600, in the 0700 state
 * directory beside the activity record the confined shell cannot see), written by staged
 * rename exactly as the dashboard's `ui.json` is written (`ui/server.ts`) and the panel
 * record is (`session/control.ts`): a reader never sees half a record, because the rename
 * replaces the file atomically. A session whose disk cap is off publishes nothing and is
 * counted by nobody.
 *
 * Removal and sweeping claim the file by renaming it aside first, for the reason `ui.json`
 * does: comparing a file and then unlinking it by name is not enough, because a newer
 * session that reused the pid can win the name between the comparison and the unlink, and
 * would have its live record deleted by the loser. Renaming aside claims whichever file is
 * there; the claimer then deletes it only when it is still the record it judged, and puts
 * it back with a hard link when it is not.
 *
 * A record left by a session that died without cleaning up (SIGKILL cannot run teardown)
 * is swept opportunistically by readers: a record that parses but whose process is not
 * live (`processLive` with its recorded start time, so a reused pid is a different
 * process) is claimed aside and removed, and never counted. A record that does not parse
 * or fails the shape checks below is skipped and left alone: nobody can judge a corrupt
 * file, and skipping it must never be fatal to the reader.
 *
 * Publishing is best effort, like the panel record: a state directory that cannot be made
 * private loses the aggregate counting for that session (the per-session cap still
 * applies), and the launch path says so on stderr rather than failing the session.
 */

export type DiskGrowthLiveness = (pid: number, procStartTime: string) => boolean

export function guardrailsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'guardrails')
}

export function diskGrowthRecordPath(pid: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(guardrailsDir(env), `${Math.trunc(pid)}.json`)
}

/** Make the registry directory private, or say so by returning null: not ours, a link, or a planted link component on the way down is refused, as `prepareControlDir` refuses them. */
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

/**
 * One registry record, shape-checked, or null when there is none worth trusting: unreadable,
 * not a plain 0600 file owned by this user, a pid that is not the file's name, or a field of
 * the wrong shape. Mirrors the dashboard and panel record checks.
 */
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

/**
 * Take a registry file out of the way by renaming it aside, so exactly one process holds
 * the name at a time (the `ui.json` take). Returns the claimed path and the record in it,
 * or null when the name was already gone.
 */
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
  } catch { /* a newer record holds the name now; the claimed one is superseded */ }
  try { unlinkSync(claimed) } catch { /* already gone */ }
}

/** Remove one registry file, but only when it still carries the record given: a newer session that reused the pid has overwritten the file, and its record is not this one's to delete. */
function removeRecordFile(path: string, expected: DiskGrowthRecord): void {
  try {
    const taken = takeRecordFile(path, expected.pid)
    if (taken === null) return
    if (taken.record === null || !sameRecord(taken.record, expected)) {
      restoreRecordFile(taken.claimed, path)
      return
    }
    rmSync(taken.claimed, { force: true })
  } catch { /* already gone */ }
}

/**
 * Sweep one dead record: claim it aside, and delete it only when the claimed file is still
 * the record judged dead and still not live. A live or newer record found under the name
 * (a session that won the pid in between) is put back untouched.
 */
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
  } catch { /* already gone */ }
}

/**
 * The live registry records: every well-shaped `<pid>.json` whose process is still the
 * recorded one. Dead records are swept as they are judged; corrupt or unreadable ones are
 * skipped and left where they are. A missing directory is an empty registry.
 */
export function readLiveDiskGrowthRecords(env: NodeJS.ProcessEnv = process.env, live: DiskGrowthLiveness = processLive): DiskGrowthRecord[] {
  let names: string[]
  try {
    names = readdirSync(guardrailsDir(env))
  } catch {
    return []
  }
  const records: DiskGrowthRecord[] = []
  for (const name of names) {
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

/** Write one record by staged rename at 0600, so a reader never sees half of it. False when the directory cannot be made private or the write fails; the caller decides what that costs. */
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
    if (fd !== null) { try { closeSync(fd) } catch { /* already closed */ } }
    try { rmSync(staging, { force: true }) } catch { /* nothing staged */ }
    return false
  }
}

/**
 * What a session's guardrails need from the registry: publish its growth each disk tick,
 * assess the live records (its own fresh publish included), and remove its record when the
 * session ends. `pid` is the outer vajra process, whose file this is; nobody else writes it.
 */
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
