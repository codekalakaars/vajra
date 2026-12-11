import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { readPolicyBytes, withTrustedLock } from './policy-trust.js'

/**
 * The developer's consent to one exact `.vajra.json` for one project.
 *
 * A cloned repository ships its `.vajra.json`, and the keys in it that are looser than Vajra's protections (an open
 * network, passthrough environment, commit mode, raised limits; see `project-floor.ts`) must not take effect just
 * because the file is there. They apply only when the developer trusted this exact file for this exact project, and
 * that trust is recorded here: `<state>/vajra/project-trust/<hash of the project's real path>.json`, holding the project
 * path and the SHA-256 of each file text the developer agreed to.
 *
 * Why it cannot be forged from inside a session:
 *  - The directory is in Vajra's state directory, under the developer's home, which the view does not contain and no
 *    grant may name; a session refuses to start when the state directory is inside the project (`stateInsideProject`).
 *  - Only the outer `vajra` process writes it: after a yes at a terminal, `vajra trust`, `vajra init`, or a control-page
 *    or `vajra undo` write of the developer's own. A file the confined command writes is not recorded by anything.
 *  - It is bound to the file's bytes, not its name or time: any change to `.vajra.json` makes its hash unknown, which is
 *    the revocation. A link, a non-regular file or a file over 1 MiB has no hash and is never trusted.
 *  - The record and its directory are read only if they are plain objects owned by this user and closed to group and
 *    other (0700 and 0600), opened without following a link; anything else counts as "no consent".
 *
 * This is separate from the planted-policy record in `policy-trust.ts`, which asks a different question (did the
 * confined command write this file during a session that began without one?) and is cleared at the start of such a
 * session. It shares that file's lock, its one-descriptor reader and its safety rules; the two checks both run.
 */

const MAX_RECORD_BYTES = 64 * 1024
/** How many file texts one project may have recorded as trusted: the newest are kept, so toggling between a few approved texts (an undo) keeps working. */
const MAX_HASHES = 20

export interface TrustedText {
  sha256: string
  /** ISO time the developer agreed to it. */
  at: string
}

export interface ProjectTrustRecord {
  project: string
  trusted: TrustedText[]
}

export function projectTrustRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'project-trust')
}

/** The project's real path: the key trust is stored under. A path that does not exist stays as given (nothing can be trusted there). */
export function canonicalProject(projectRoot: string): string {
  try { return realpathSync(projectRoot) } catch { return projectRoot }
}

function recordPath(project: string, env: NodeJS.ProcessEnv): string {
  return join(projectTrustRoot(env), `${createHash('sha256').update(project).digest('hex').slice(0, 32)}.json`)
}

export function hashPolicyBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The SHA-256 of the project's `.vajra.json` bytes, read the way the loader's check reads them, or null when it is not a small regular file. */
export function hashPolicyFile(projectRoot: string): string | null {
  const bytes = readPolicyBytes(join(projectRoot, '.vajra.json'))
  return bytes === null ? null : hashPolicyBytes(bytes)
}

function ownedAndPrivate(info: { uid: number; mode: number }): boolean {
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false
  return (info.mode & 0o077) === 0
}

/** Read one small record without following a link, or null for anything that is not a plain private file of ours with the expected shape. */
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
    // Bound to the path as well as to the file name, so a record copied under another project's name says nothing there.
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
    if (fd >= 0) { try { closeSync(fd) } catch { /* nothing to do */ } }
  }
}

/** The directory is a real directory of ours, closed to others. A missing directory is fine for reading (nothing trusted); a wrong one is refused. */
function rootIsSafe(root: string): boolean {
  try {
    const info = lstatSync(root)
    return info.isDirectory() && !info.isSymbolicLink() && ownedAndPrivate(info)
  } catch {
    return false
  }
}

/** The record for a project, or null when none is readable and safe. */
export function readProjectTrust(project: string, env: NodeJS.ProcessEnv = process.env): ProjectTrustRecord | null {
  if (!rootIsSafe(projectTrustRoot(env))) return null
  return readRecordFile(recordPath(project, env), project)
}

/** Whether the developer trusted exactly this text (by hash) for this project. A null hash (no usable file) is never trusted. */
export function isPolicyTrusted(project: string, sha256: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  if (sha256 === null) return false
  return readProjectTrust(project, env)?.trusted.some(entry => entry.sha256 === sha256) === true
}

/** The private directory, made if missing; throws when it exists and is a link, a foreign directory or open to others. */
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
    try { rmSync(staging, { force: true }) } catch { /* nothing staged */ }
    throw error
  }
}

/**
 * Record that the developer trusted this file text for this project. Throws when the state directory cannot be written:
 * a caller that must not go on without the record (`vajra trust`) says so, one that only saves the developer a question
 * (a control-page edit) may carry on and be asked again.
 */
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

/** Remove the project's trust record. True when one was there. */
export function revokeProjectTrust(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const root = projectTrustRoot(env)
  if (!rootIsSafe(root)) return false
  let removed = false
  withTrustedLock(root, () => {
    const path = recordPath(project, env)
    if (readRecordFile(path, project) === null) {
      // Not one of ours to read (or not there): a plain file at the name is still removed, a link is removed itself and never followed.
      try { lstatSync(path) } catch { return }
    }
    try { rmSync(path); removed = true } catch { /* already gone */ }
  })
  return removed
}

/** Every project with a trust record that is readable and safe, newest first. */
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

/**
 * Texts of `.vajra.json` that this process judged and found no looser than the floor, so nothing in them needed consent.
 * An edit the developer makes on the control page builds on such a text, and the result is the developer's own: it is
 * recorded as trusted (below) even though no consent was ever asked for the text it replaced. Kept in this process's
 * memory only; the confined shell cannot reach it.
 */
const knownClean = new Set<string>()

/** Remember that this exact text, for this project, asked for nothing looser than the floor. */
export function noteCleanText(project: string, sha256: string): void {
  if (knownClean.size > 200) knownClean.clear()
  knownClean.add(`${project}\0${sha256}`)
}

/**
 * Carry the developer's consent over a write of their own. A page edit, `vajra undo` or a learned write builds the new
 * text on the file that was there, so the new text is trusted only if the text it replaced was trusted, or asked for nothing looser than the floor, or there was none: an
 * edit on a cloned file whose looser keys the developer never agreed to must not launder those keys into a trusted
 * file. `vajra init` writes a fresh proposal and records it without asking (`mode: 'fresh'`). Best effort, like the
 * planted-policy record: failing to record costs only a question at the next start, never an edit.
 */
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
  } catch { /* the state directory cannot be written: the developer is asked at the next start */ }
}
