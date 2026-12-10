import { lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { SessionMeta } from './events.js'
import type { StoredSession } from './log.js'
import { parseSize } from '../session/guardrails.js'

/**
 * Retention for the session activity record.
 *
 * A `--trace` session can be large and sessions accumulate forever, so the
 * record needs a bound that does not depend on the developer remembering to
 * tidy it: when a new session starts, `ActivityLog.start` prunes to the
 * defaults below, and `vajra activity prune` applies the same rules on
 * demand (with the developer's own limits where they gave any).
 *
 * Only size and listing information is used: pruning a thousand sessions is
 * a directory walk, never a read of the event logs inside them. A session
 * that is still running (its owning process is alive and it has no end
 * mark) is never a candidate, however old or large it is: deleting the
 * directory it is writing to would corrupt a live record for no benefit.
 * Foreign or symlinked entries are left alone for the same reason the
 * listing refuses them — the activity directory is private, and anything
 * in it that is not recognisably a session is not Vajra's to delete.
 */

/** Keep at most this many sessions, counting any that are still running. */
export const DEFAULT_KEEP_SESSIONS = 200
/** Drop sessions whose end (or start, if they never ended) is older than this. */
export const DEFAULT_MAX_AGE_DAYS = 30
/** Keep the whole record under this many bytes: 500 MiB. */
export const DEFAULT_MAX_SIZE_BYTES = 500 * 1024 * 1024

const DAY_MS = 24 * 60 * 60 * 1000

/** The retention limits. A limit left undefined is not applied by this call. */
export interface RetentionPolicy {
  /** Keep at most this many sessions in total (running ones included in the count, never removed). */
  keep?: number
  /** Drop non-running sessions older than this many days. */
  olderThanDays?: number
  /** Keep the total size of all sessions at or below this many bytes. */
  maxSizeBytes?: number
  /** The clock to judge ages against; defaults to now. Injectable so tests are exact. */
  now?: number
  /** Plan only: report what would go, delete nothing. */
  dryRun?: boolean
}

/** One session the plan would remove, and why. */
export interface PruneCandidate {
  id: string
  dir: string
  sizeBytes: number
  startedAt: number
  /** Every rule that selected this session, in the order the rules are applied. */
  reasons: string[]
}

export interface PruneFailure {
  id: string
  dir: string
  message: string
}

export interface PruneResult {
  /** Sessions removed (or, with `dryRun`, that would be). Oldest first. */
  removed: PruneCandidate[]
  /** Sessions deletion was attempted on but failed; pruning continues past these. */
  failures: PruneFailure[]
  /** Sessions left afterwards (running ones included), planned or actual. */
  kept: number
  totalBytesBefore: number
  /** Total after removal (planned), counting only sessions that were removed successfully. */
  totalBytesAfter: number
  dryRun: boolean
  /** The limits that were applied, exactly as given to the planner. */
  policy: RetentionPolicy
}

/** The limits with every default filled in: what automatic retention and a bare `prune` apply. */
export function defaultRetentionPolicy(overrides: RetentionPolicy = {}): Required<Pick<RetentionPolicy, 'keep' | 'olderThanDays' | 'maxSizeBytes'>> {
  return {
    keep: overrides.keep ?? DEFAULT_KEEP_SESSIONS,
    olderThanDays: overrides.olderThanDays ?? DEFAULT_MAX_AGE_DAYS,
    maxSizeBytes: overrides.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES,
  }
}

function checkPolicy(policy: RetentionPolicy): void {
  // A negative or fractional limit would silently mean something nobody
  // asked for (keep -1 keeps nothing like keep 0 does not), so a
  // programmatic caller gets a refusal instead of a surprising prune.
  if (policy.keep !== undefined && (!Number.isInteger(policy.keep) || policy.keep < 0)) {
    throw new Error(`the keep limit must be a whole number of sessions, at least 0; got ${policy.keep}`)
  }
  if (policy.olderThanDays !== undefined && (!Number.isFinite(policy.olderThanDays) || policy.olderThanDays < 0)) {
    throw new Error(`the age limit must be at least 0 days; got ${policy.olderThanDays}`)
  }
  if (policy.maxSizeBytes !== undefined && (!Number.isFinite(policy.maxSizeBytes) || policy.maxSizeBytes < 0)) {
    throw new Error(`the size limit must be at least 0 bytes; got ${policy.maxSizeBytes}`)
  }
}

/**
 * Decide what a prune would remove, oldest first, without touching disk.
 *
 * The age rule is judged from when a session ended (falling back to when it
 * started for one that never recorded an end): a long session that ended
 * yesterday is a recent record, however long ago it began. The count and
 * size rules delete the oldest deletable sessions first, counting running
 * sessions toward both limits but never removing them — so if running
 * sessions alone already exceed a limit, pruning stops there rather than
 * chasing a target it is not allowed to reach.
 */
export function planPrune(sessions: readonly StoredSession[], policy: RetentionPolicy = {}): PruneResult {
  checkPolicy(policy)
  const now = policy.now ?? Date.now()
  const dryRun = policy.dryRun ?? false

  // Oldest first is simply the listing reversed: sessions sort newest first
  // by start, and a session that started earlier is the older record even
  // when it also ended earlier.
  const oldestFirst = [...sessions].sort((a, b) => a.meta.startedAt - b.meta.startedAt)
  const totalBytesBefore = oldestFirst.reduce((sum, session) => sum + session.sizeBytes, 0)
  const selected = new Map<string, PruneCandidate>()
  const select = (session: StoredSession, reason: string): void => {
    const existing = selected.get(session.meta.id)
    if (existing !== undefined) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason)
      return
    }
    selected.set(session.meta.id, { id: session.meta.id, dir: session.dir, sizeBytes: session.sizeBytes, startedAt: session.meta.startedAt, reasons: [reason] })
  }
  const remaining = (): StoredSession[] => oldestFirst.filter(session => !selected.has(session.meta.id))
  const oldestDeletable = (): StoredSession | undefined => oldestFirst.find(session => !session.running && !selected.has(session.meta.id))

  // A rule applies only when its limit is present: this planner is the
  // exact-rules core, and the caller that wants the defaults (automatic
  // retention, a bare `vajra activity prune`) fills them in first via
  // defaultRetentionPolicy / pruneActivity, so one limit can be tested
  // and applied without the others quietly coming along.
  if (policy.olderThanDays !== undefined) {
    const cutoff = now - policy.olderThanDays * DAY_MS
    for (const session of oldestFirst) {
      if (session.running) continue
      const at = session.meta.endedAt ?? session.meta.startedAt
      if (at < cutoff) select(session, `older than ${policy.olderThanDays}d`)
    }
  }
  if (policy.keep !== undefined) {
    while (remaining().length > policy.keep) {
      const victim = oldestDeletable()
      if (victim === undefined) break
      select(victim, `keeping only the newest ${policy.keep} sessions`)
    }
  }
  if (policy.maxSizeBytes !== undefined) {
    let total = remaining().reduce((sum, session) => sum + session.sizeBytes, 0)
    while (total > policy.maxSizeBytes) {
      const victim = oldestDeletable()
      if (victim === undefined) break
      select(victim, `keeping the total under ${formatSize(policy.maxSizeBytes)}`)
      total -= victim.sizeBytes
    }
  }

  const removed = oldestFirst.flatMap(session => {
    const candidate = selected.get(session.meta.id)
    return candidate === undefined ? [] : [candidate]
  })
  return {
    removed,
    failures: [],
    kept: sessions.length - removed.length,
    totalBytesBefore,
    totalBytesAfter: totalBytesBefore - removed.reduce((sum, candidate) => sum + candidate.sizeBytes, 0),
    dryRun,
    policy,
  }
}

/**
 * Remove one session directory, refusing anything that is not a real
 * session directory holding a real meta file for its own name. The walk
 * unlinks symlinks instead of following them, so a symlinked events file
 * loses the link and leaves the file it pointed at untouched.
 * Returns false (and deletes nothing) when the entry does not pass.
 */
export function removeSessionDir(dir: string): boolean {
  // Only a name in the session pattern, directly considered, can be a
  // session: this is the same test the listing applies, repeated here so
  // the deleter does not trust a plan made against an earlier walk.
  if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(basename(dir))) return false
  let info
  try { info = lstatSync(dir) } catch { return false }
  if (info.isSymbolicLink() || !info.isDirectory()) return false
  const metaFile = join(dir, 'meta.json')
  let metaInfo
  try { metaInfo = lstatSync(metaFile) } catch { return false }
  if (metaInfo.isSymbolicLink() || !metaInfo.isFile()) return false
  let meta: SessionMeta
  try { meta = JSON.parse(readFileSync(metaFile, 'utf-8')) as SessionMeta } catch { return false }
  if (meta.version !== 1 || meta.id !== basename(dir)) return false
  removeEntry(dir)
  return true
}

function removeEntry(path: string): void {
  // lstat at every step: a symlink is unlinked as a link, never descended
  // into, so nothing outside this directory is reached through one.
  const info = lstatSync(path)
  if (info.isDirectory() && !info.isSymbolicLink()) {
    for (const name of readdirSync(path)) removeEntry(join(path, name))
    rmdirSync(path)
  } else {
    unlinkSync(path)
  }
}

/** `--keep <n>`: a whole number of sessions, 0 allowed (remove every session that is not running). */
export function parseKeepCount(text: string): number {
  if (!/^\d+$/.test(text.trim())) throw new Error(`"${text}" is not a session count; use a whole number of sessions (for example 50)`)
  return Number(text.trim())
}

/** `--older-than <days>d`: a number of days with the trailing `d` optional (`30d`, `7`, `1.5d`). */
export function parseAgeDays(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*d?$/i.exec(text.trim())
  if (match === null) throw new Error(`"${text}" is not an age; use a number of days with a trailing d (for example 30d)`)
  const days = Number(match[1])
  if (!Number.isFinite(days) || days < 0) throw new Error(`"${text}" is not an age; use a number of days with a trailing d (for example 30d)`)
  return days
}

/** `--max-size <size>`: the same sizes `--max-disk` takes (`500M`, `2G`, a byte count), plus an explicit 0. */
export function parseRetentionSize(text: string): number {
  if (/^0\s*b?$/i.test(text.trim())) return 0
  return parseSize(text)
}

/** A byte count made readable (`12976384` → `12.4 MiB`); used for totals the developer scans, not parses. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} B`
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  if (unit === 0) return `${Math.round(value)} B`
  const rounded = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')
  return `${rounded} ${units[unit]}`
}
