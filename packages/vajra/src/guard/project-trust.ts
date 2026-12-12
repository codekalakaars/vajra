import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { readPolicyBytes, withTrustedLock } from './policy-trust.js'

// Consent is bound to the file's exact bytes (any change revokes), recorded only by the outer process in a state directory the view does not contain and no grant may name.
// The record is read only as a plain object owned by this user, closed to group/other, opened without following a link; anything else counts as no consent.

const MAX_RECORD_BYTES = 64 * 1024
const MAX_HASHES = 20

export interface TrustedText {
  sha256: string
  at: string
}

export interface ProjectTrustRecord {
  project: string
  trusted: TrustedText[]
}

export function projectTrustRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'project-trust')
}

export function canonicalProject(projectRoot: string): string {
  try { return realpathSync(projectRoot) } catch { return projectRoot }
}

function recordPath(project: string, env: NodeJS.ProcessEnv): string {
  return join(projectTrustRoot(env), `${createHash('sha256').update(project).digest('hex').slice(0, 32)}.json`)
}

export function hashPolicyBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function hashPolicyFile(projectRoot: string): string | null {
  const bytes = readPolicyBytes(join(projectRoot, '.vajra.json'))
  return bytes === null ? null : hashPolicyBytes(bytes)
}

function ownedAndPrivate(info: { uid: number; mode: number }): boolean {
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false
  return (info.mode & 0o077) === 0
}

function readRecordFile(path: string, project: string | null): ProjectTrustRecord | null {
  let fd = -1
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > MAX_RECORD_BYTES || !ownedAndPrivate(info)) return null
    const buffer = Buffer.alloc(info.size)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
    }
    const parsed = JSON.parse(buffer.subarray(0, length).toString('utf-8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const value = parsed as Record<string, unknown>
    if (value.version !== 1 || typeof value.project !== 'string' || !Array.isArray(value.trusted)) return null
    if (project !== null && value.project !== project) return null
    const trusted: TrustedText[] = []
    for (const entry of value.trusted) {
      if (typeof entry !== 'object' || entry === null) return null
      const { sha256, at } = entry as Record<string, unknown>
      if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof at !== 'string') return null
      trusted.push({ sha256, at })
    }
    return { project: value.project, trusted }
  } catch {
    return null
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch {   } }
  }
}

function rootIsSafe(root: string): boolean {
  try {
    const info = lstatSync(root)
    return info.isDirectory() && !info.isSymbolicLink() && ownedAndPrivate(info)
  } catch {
    return false
  }
}

export function readProjectTrust(project: string, env: NodeJS.ProcessEnv = process.env): ProjectTrustRecord | null {
  if (!rootIsSafe(projectTrustRoot(env))) return null
  return readRecordFile(recordPath(project, env), project)
}

export function isPolicyTrusted(project: string, sha256: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (sha256 === null) return false
  return readProjectTrust(project, env)?.trusted.some(entry => entry.sha256 === sha256) === true
}

function ensureRoot(env: NodeJS.ProcessEnv): string {
  const root = projectTrustRoot(env)
  let info = null as ReturnType<typeof lstatSync> | null
  try { info = lstatSync(root) } catch { info = null }
  if (info === null) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    info = lstatSync(root)
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${root} is not a plain directory; refusing to record trust there`)
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error(`${root} is owned by another user; refusing to record trust there`)
  if ((info.mode & 0o077) !== 0) chmodSync(root, 0o700)
  return root
}

function writeRecord(root: string, path: string, record: ProjectTrustRecord): void {
  // Staged under a random name, opened exclusively and renamed into place, so a planted link at a staging name is never written through and a reader never sees half a record.
  const staging = join(root, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
  try {
    writeFileSync(staging, `${JSON.stringify({ version: 1, project: record.project, trusted: record.trusted }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(staging, path)
  } catch (error) {
    try { rmSync(staging, { force: true }) } catch {   }
    throw error
  }
}

export function recordProjectTrust(project: string, sha256: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): void {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not a SHA-256 hash')
  const root = ensureRoot(env)
  withTrustedLock(root, () => {
    const path = recordPath(project, env)
    const previous = readRecordFile(path, project)?.trusted ?? []
    const trusted = [{ sha256, at: now.toISOString() }, ...previous.filter(entry => entry.sha256 !== sha256)].slice(0, MAX_HASHES)
    writeRecord(root, path, { project, trusted })
  })
}

export function revokeProjectTrust(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const root = projectTrustRoot(env)
  if (!rootIsSafe(root)) return false
  let removed = false
  withTrustedLock(root, () => {
    const path = recordPath(project, env)
    if (readRecordFile(path, project) === null) {
      try { lstatSync(path) } catch { return }
    }
    try { rmSync(path); removed = true } catch {   }
  })
  return removed
}

export function listProjectTrust(env: NodeJS.ProcessEnv = process.env): ProjectTrustRecord[] {
  const root = projectTrustRoot(env)
  if (!rootIsSafe(root)) return []
  let names: string[]
  try { names = readdirSync(root) } catch { return [] }
  const records: ProjectTrustRecord[] = []
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue
    const record = readRecordFile(join(root, name), null)
    if (record !== null && record.trusted.length > 0 && recordPath(record.project, env) === join(root, name)) records.push(record)
  }
  return records.sort((a, b) => (b.trusted[0]?.at ?? '').localeCompare(a.trusted[0]?.at ?? ''))
}

const knownClean = new Set<string>()

export function noteCleanText(project: string, sha256: string): void {
  if (knownClean.size > 200) knownClean.clear()
  knownClean.add(`${project}\0${sha256}`)
}

// A developer's own edit inherits trust only if the replaced text was trusted, asked for nothing looser than the floor, or absent; otherwise it would launder unconsented looser keys into a trusted file.
export function recordConsentForWrite(projectRoot: string, previous: Buffer | 'none' | 'unusable', newText: string, mode: 'carry' | 'fresh', env: NodeJS.ProcessEnv = process.env): void {
  const project = canonicalProject(projectRoot)
  try {
    if (mode === 'carry') {
      if (previous === 'unusable') return
      if (previous !== 'none') {
        const hash = hashPolicyBytes(previous)
        if (!isPolicyTrusted(project, hash, env) && !knownClean.has(`${project}\0${hash}`)) return
      }
    }
    recordProjectTrust(project, hashPolicyBytes(newText), env)
  } catch {   }
}
