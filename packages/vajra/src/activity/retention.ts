import { lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { SessionMeta } from './events.js'
import type { StoredSession } from './log.js'
import { parseSize } from '../session/guardrails.js'

export const DEFAULT_KEEP_SESSIONS = 200
export const DEFAULT_MAX_AGE_DAYS = 30
export const DEFAULT_MAX_SIZE_BYTES = 500 * 1024 * 1024

const DAY_MS = 24 * 60 * 60 * 1000

export interface RetentionPolicy {
  keep?: number
  olderThanDays?: number
  maxSizeBytes?: number
  now?: number
  dryRun?: boolean
}

export interface PruneCandidate {
  id: string
  dir: string
  sizeBytes: number
  startedAt: number
  reasons: string[]
}

export interface PruneFailure {
  id: string
  dir: string
  message: string
}

export interface PruneResult {
  removed: PruneCandidate[]
  failures: PruneFailure[]
  kept: number
  totalBytesBefore: number
  totalBytesAfter: number
  dryRun: boolean
  policy: RetentionPolicy
}

export function defaultRetentionPolicy(overrides: RetentionPolicy = {}): Required<Pick<RetentionPolicy, 'keep' | 'olderThanDays' | 'maxSizeBytes'>> {
  return {
    keep: overrides.keep ?? DEFAULT_KEEP_SESSIONS,
    olderThanDays: overrides.olderThanDays ?? DEFAULT_MAX_AGE_DAYS,
    maxSizeBytes: overrides.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES,
  }
}

function checkPolicy(policy: RetentionPolicy): void {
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

export function planPrune(sessions: readonly StoredSession[], policy: RetentionPolicy = {}): PruneResult {
  checkPolicy(policy)
  const now = policy.now ?? Date.now()
  const dryRun = policy.dryRun ?? false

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

export function removeSessionDir(dir: string): boolean {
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
  // lstat at every step: a symlink is unlinked as a link, never descended into, so nothing outside this directory is reached through one.
  const info = lstatSync(path)
  if (info.isDirectory() && !info.isSymbolicLink()) {
    for (const name of readdirSync(path)) removeEntry(join(path, name))
    rmdirSync(path)
  } else {
    unlinkSync(path)
  }
}

export function parseKeepCount(text: string): number {
  if (!/^\d+$/.test(text.trim())) throw new Error(`"${text}" is not a session count; use a whole number of sessions (for example 50)`)
  return Number(text.trim())
}

export function parseAgeDays(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*d?$/i.exec(text.trim())
  if (match === null) throw new Error(`"${text}" is not an age; use a number of days with a trailing d (for example 30d)`)
  const days = Number(match[1])
  if (!Number.isFinite(days) || days < 0) throw new Error(`"${text}" is not an age; use a number of days with a trailing d (for example 30d)`)
  return days
}

export function parseRetentionSize(text: string): number {
  if (/^0\s*b?$/i.test(text.trim())) return 0
  return parseSize(text)
}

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
