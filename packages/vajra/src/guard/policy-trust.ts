import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot, assertDirCreatable } from '../activity/log.js'
import type { FilePermissions, PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { loadProjectPolicy, POLICY_FILE } from './project-policy.js'
import { recordConsentForWrite } from './project-trust.js'

/**
 * A `.vajra.json` that a confined agent wrote must never be the policy of a later session.
 *
 * When a project has no `.vajra.json`, the default policy runs from memory and lets the command create new names in
 * the project root. `.vajra.json` is such a name. Every name that exists at launch is pinned read-only by the view, so
 * a session that starts with a policy file cannot change it, but a session that starts without one can write one, and
 * the next `vajra` in that project would load it: an agent could open its own network or let secrets through for the
 * session after this one. The kernel cannot refuse one name in a folder where names may be created, so this is checked
 * outside the sandbox instead:
 *
 *  - A session that starts without a policy file leaves a marker in Vajra's state directory, under the developer's
 *    home, which the shell's view hides. It is removed when the session ends normally, so a marker left behind means a
 *    session that was killed.
 *  - Every policy file Vajra writes itself (the control page, `vajra init`) has its text's hash recorded there too.
 *  - Before a session starts and after it ends, a policy file found while a marker exists, whose text Vajra did not
 *    write, is moved aside to `.vajra.json.untrusted-<time>` and the developer is told. Renaming it back is how a
 *    developer who wrote it by hand during such a session accepts it.
 *
 * A file that is not a regular file (a link, a folder) is never trusted. A file larger than the loader accepts is never
 * read: it is untrusted by its size.
 *
 * The check fails closed. If a planted file cannot be moved aside (the confined command can `chmod` the project folder
 * read-only, for one), the session's marker stays, so the next start refuses to run instead of loading it.
 */

/** The loader refuses a policy file larger than this (`readPolicyFile`), so no text Vajra wrote is larger. */
const MAX_POLICY_BYTES = 1024 * 1024

const TRUSTED_FILE = 'trusted.json'
const MAX_TRUSTED = 50

function trustRoot(env: NodeJS.ProcessEnv): string {
  return join(dirname(activityRoot(env)), 'policy-trust')
}

function projectDir(projectReal: string, env: NodeJS.ProcessEnv): string {
  return join(trustRoot(env), createHash('sha256').update(projectReal).digest('hex').slice(0, 32))
}

function ensureDir(dir: string): void {
  assertDirCreatable(dir, 'the policy-trust directory', 'make it writable or point XDG_STATE_HOME at a writable directory, then run the command again')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

function hashText(text: Buffer | string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * The file's bytes, read once from one open descriptor, or null when it is not a small regular file. The confined
 * command can swap what the name points at at any moment, so the kind and size are taken from the descriptor, a link is
 * not followed, and a named pipe cannot hold the reader (a plain `open` of one blocks until something writes to it, and
 * `readFileSync` of a file the size of a disk reads all of it). The caller hashes and uses these same bytes.
 */
export function readPolicyBytes(file: string): Buffer | null {
  let fd = -1
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > MAX_POLICY_BYTES) return null
    const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1)
    let length = 0
    for (;;) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
      // A file that grows while it is read is larger than it said.
      if (length > MAX_POLICY_BYTES) return null
    }
    return buffer.subarray(0, length)
  } catch {
    return null
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch { /* nothing to do */ } }
  }
}

/**
 * Serialize mutations of `trusted.json` across processes. Recording a hash
 * is a read-modify-write, and resetting it at a no-policy start is a write:
 * two sessions (or a session and a control page) doing either at the same
 * instant otherwise lose each other's hashes — or, for the reset written
 * with a plain truncating write, hand a concurrent reader half a file,
 * which it reads as "nothing trusted". Losing a hash fails safe (a file
 * Vajra wrote is set aside later), but it must not happen by timing.
 * The lock is an exclusively-created file; a lock left by a killed holder
 * is stolen after a grace, and waiting is bounded so a stuck holder can
 * never hang a session start — past the bound the write goes ahead unlocked,
 * which is the pre-lock behavior and still fail-safe.
 */
export function withTrustedLock(dir: string, fn: () => void): void {
  ensureDir(dir)
  const lock = join(dir, 'trusted.lock')
  const wait = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + 5_000
  let held = false
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      closeSync(fd)
      held = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        // A holder killed mid-write leaves its lock behind; steal a lock
        // nobody has touched for a while instead of waiting forever.
        if (Date.now() - statSync(lock).mtimeMs > 10_000) { unlinkSync(lock); continue }
      } catch { continue }
      if (Date.now() >= deadline) break
      Atomics.wait(wait, 0, 0, 5)
    }
  }
  try {
    fn()
  } finally {
    if (held) { try { unlinkSync(lock) } catch { /* already gone */ } }
  }
}

function readTrusted(dir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, TRUSTED_FILE), 'utf-8')) as unknown
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

/** Record that Vajra itself wrote this policy text for this project. */
export function recordTrustedPolicy(projectReal: string, text: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = projectDir(projectReal, env)
  // Best effort: without the record the write still happens, and the only cost is that a file written during a
  // session that began without one is moved aside at its end, with a message, which is the safe side.
  try { writeTrusted(dir, text) } catch { /* the state directory cannot be written */ }
}

function writeTrusted(dir: string, text: string): void {
  withTrustedLock(dir, () => {
    const hash = hashText(text)
    const hashes = [hash, ...readTrusted(dir).filter(entry => entry !== hash)].slice(0, MAX_TRUSTED)
    const temp = join(dir, `${TRUSTED_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`)
    writeFileSync(temp, JSON.stringify(hashes), { mode: 0o600 })
    renameSync(temp, join(dir, TRUSTED_FILE))
  })
}

function markers(dir: string): string[] {
  try { return readdirSync(dir).filter(name => name.startsWith('session-')) } catch { return [] }
}

/** Whether the process that left a marker is still the same running process. */
function markerAlive(name: string): boolean {
  const match = /^session-(\d+)-(\d+)$/.exec(name)
  if (!match) return false
  return processStart(Number(match[1])) === match[2]
}

/** Whether a session that began without a policy file is running here now (its marker's process is still the same live process). */
export function liveMarkerExists(projectReal: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return markers(projectDir(projectReal, env)).some(markerAlive)
}

function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // Field 22, counted after the command name, which may itself hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

/** Projects this process is itself running a session without a policy file for, so its own writes count even with no marker. */
const ownSessions = new Set<string>()

export interface NoPolicySession {
  /** Remove this session's marker. Call it after the final check. */
  end(): void
}

/** Leave this process's marker: a session is starting here with no policy file. Idempotent per process. */
export function beginNoPolicySession(projectReal: string, env: NodeJS.ProcessEnv = process.env): NoPolicySession {
  const dir = projectDir(projectReal, env)
  const name = `session-${process.pid}-${processStart(process.pid) ?? '0'}`
  ownSessions.add(projectReal)
  // Best effort, like the activity record: a state directory that cannot be written must not stop the session.
  // The end check in this process still runs without the marker; only a killed session's file goes unchecked.
  try {
    ensureDir(dir)
    // Only text Vajra writes from here on is trusted. A text it wrote in an earlier life of this project (a policy since
    // tightened or deleted, still in the repository's history where the command can read it) must not be accepted
    // again just because it once was.
    // The reset goes through the same lock and the same staged rename as
    // every other trusted.json write: a truncating write here would race a
    // control page recording its own hash, losing it (or showing a reader
    // half a file), depending on which Vajra process wrote when.
    withTrustedLock(dir, () => {
      const temp = join(dir, `${TRUSTED_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`)
      writeFileSync(temp, '[]', { mode: 0o600 })
      renameSync(temp, join(dir, TRUSTED_FILE))
    })
    writeFileSync(join(dir, name), `${projectReal}\n`, { mode: 0o600 })
  } catch (error) {
    process.stderr.write(`vajra: warning: could not record this session in ${dir} (${error instanceof Error ? error.message : String(error)}); a policy file written by a session that is killed will not be caught\n`)
  }
  return { end: () => { ownSessions.delete(projectReal); try { rmSync(join(dir, name), { force: true }) } catch { /* the state directory is gone */ } } }
}

function stamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

export interface PolicyVerdict {
  /** `none`: no file. `kept`: the file stays (Vajra's own text, or no session without a policy file is involved). `moved`: set aside. */
  state: 'none' | 'kept' | 'moved'
  /** The file's text as it was read for the verdict, when it is a small regular file and was kept: what a caller must use, not read again. */
  text: string | null
  /** The message to print when the file was moved aside. */
  message: string | null
}

/**
 * Judge the policy file: move it aside if it appeared while a session ran without one and Vajra did not write its
 * text. Markers of sessions that are gone are cleared once the project is in a known state (no policy file, or a trusted
 * one, or the untrusted one moved aside).
 *
 * `ownSession` is true when the caller is itself running a session that started without a policy file, so its own
 * marker counts even before it is written.
 *
 * The verdict is made on the bytes read once from one descriptor, and the verdict carries them, so a caller that goes on
 * to edit the file builds on the text that was judged and not on whatever the name points at a moment later.
 */
export function checkPolicyFile(projectReal: string, options: { ownSession?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): PolicyVerdict {
  const env = options.env ?? process.env
  const dir = projectDir(projectReal, env)
  const found = markers(dir)
  const clearDead = (): void => {
    for (const name of found) if (!markerAlive(name)) { try { rmSync(join(dir, name), { force: true }) } catch { /* gone */ } }
  }
  const file = join(projectReal, POLICY_FILE)
  let kind: 'file' | 'other' | 'none'
  try { kind = lstatSync(file).isFile() ? 'file' : 'other' } catch { kind = 'none' }
  if (kind === 'none') { clearDead(); return { state: 'none', text: null, message: null } }
  const involved = found.length > 0 || options.ownSession === true || ownSessions.has(projectReal)
  const bytes = kind === 'file' ? readPolicyBytes(file) : null
  const text = bytes === null ? null : bytes.toString('utf-8')
  if (!involved) return { state: 'kept', text, message: null }
  if (bytes !== null && readTrusted(dir).includes(hashText(bytes))) { clearDead(); return { state: 'kept', text, message: null } }

  // Move the file aside by claiming the target name first. Two sessions
  // can run this check at the same instant (one ending, one starting):
  // picking a free-looking name and then renaming onto it races — the loser
  // either fails with ENOENT ("could not be moved aside", and a start
  // refused for no reason) or silently replaces the winner's saved copy.
  // A hard link creates the target only if it does not exist, so the loser
  // retries with the next name, and the winner unlinks the original.
  // A directory cannot be hard-linked; for it (and filesystems without
  // hard links) the rename keeps its old behavior, name checked just before.
  const moveAside = (): string => {
    for (let n = 1; n <= 100; n++) {
      const suffix = n === 1 ? '' : `-${n}`
      const candidate = `${file}.untrusted-${stamp(options.now ?? new Date())}${suffix}`
      try {
        linkSync(file, candidate)
        unlinkSync(file)
        return candidate
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') continue
        if (code === 'ENOENT') {
          // The file is gone: another check moved it aside first (and
          // already told the developer). Nothing is left to judge.
          try { lstatSync(file) } catch { return '' }
          continue
        }
        if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EISDIR') {
          if (existsSync(candidate)) continue
          renameSync(file, candidate)
          return candidate
        }
        throw error
      }
    }
    throw new Error('no free name to move it aside to')
  }
  let target: string
  try {
    target = moveAside()
  } catch (error) {
    throw new Error(`${POLICY_FILE} appeared while a session ran without one, so the confined command may have written it, and it could not be moved aside (${error instanceof Error ? error.message : String(error)}). Vajra will not load it, and will not start here until it is gone: check that the project folder can be written, then review the file and remove or rename it`)
  }
  clearDead()
  if (target === '') return { state: 'none', text: null, message: null }
  return { state: 'moved', text: null, message: `vajra: ${POLICY_FILE} appeared while a session ran here without one, so the confined command may have written it. It was moved to ${target.slice(projectReal.length + 1)} and is not used. If you wrote it yourself, review it and rename it back to ${POLICY_FILE}\n` }
}

/** `checkPolicyFile`, for a caller that wants only the message to print. */
export function rejectPlantedPolicy(projectReal: string, options: { ownSession?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): string | null {
  return checkPolicyFile(projectReal, options).message
}

/**
 * Put `text` in place as the project's policy file, for the control page and `vajra init`. The temporary file must not
 * be one the confined command can plant or open. A name in the project is both: a fixed name lets it pre-make a link
 * that this process, which is not confined, would write through to any file the developer owns, or a file it keeps open
 * and rewrites after the rename. So the file is staged in Vajra's own state directory when that is on the same
 * filesystem (the shell's view hides it), and otherwise under a random name made exclusively in the project; there the
 * name appears only for the moment between the write and the rename.
 *
 * `trusted` records the text as Vajra's own, before it lands (see the top of this file). A restore of what was there
 * before is not recorded: that text is not new, and it may be the very file the check would move aside.
 */
export function replacePolicyFile(projectRoot: string, text: string, options: { trusted: boolean; env?: NodeJS.ProcessEnv; consent?: 'carry' | 'fresh' } = { trusted: true }): void {
  const env = options.env ?? process.env
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { /* the write below reports the real problem */ }
  if (options.trusted) {
    recordTrustedPolicy(real, text, env)
    // The developer's own write also counts as consent to this text (guard/project-trust.ts), but only as far as the text
    // it replaces was theirs to begin with: see recordConsentForWrite. Read before the rename, from one descriptor.
    const file = join(projectRoot, POLICY_FILE)
    let previous: Buffer | 'none' | 'unusable'
    try { lstatSync(file); previous = readPolicyBytes(file) ?? 'unusable' } catch { previous = 'none' }
    recordConsentForWrite(real, previous, text, options.consent ?? 'carry', env)
  }
  const file = join(projectRoot, POLICY_FILE)
  const unique = `${process.pid}-${randomBytes(8).toString('hex')}`
  let temp: string | null = null
  try {
    const dir = projectDir(real, env)
    ensureDir(dir)
    if (statSync(dir).dev === statSync(projectRoot).dev) {
      temp = join(dir, `policy.${unique}`)
      writeFileSync(temp, text, { flag: 'wx' })
    }
  } catch {
    if (temp !== null) { try { unlinkSync(temp) } catch { /* not made */ } }
    temp = null
  }
  if (temp === null) {
    temp = `${file}.tmp-${unique}`
    writeFileSync(temp, text, { flag: 'wx' })
  }
  try {
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}

/**
 * Whether a policy file is waiting to be moved aside: one exists, a session that began without a policy file left a
 * marker, and Vajra did not write the file's text. It moves nothing. `vajra why` uses it to say that its answer comes
 * from a file the next start here will not use, since a read-only command must not move the developer's files.
 */
export function plantedPolicyAwaitsCheck(projectReal: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = projectDir(projectReal, env)
  if (markers(dir).length === 0) return false
  const file = join(projectReal, POLICY_FILE)
  try { lstatSync(file) } catch { return false }
  const bytes = readPolicyBytes(file)
  return bytes === null || !readTrusted(dir).includes(hashText(bytes))
}

/**
 * Warnings for a policy file that a session in an enclosing project could have written.
 *
 * The project is the folder `vajra` starts in, so `vajra` started in `app/src` loads `app/src/.vajra.json`. If the
 * enclosing project's own policy (`app/.vajra.json`) lets a confined command write that file, or create names in
 * that folder, an agent confined to `app` could have chosen the policy for this session. Nothing is moved: the file
 * may well be the developer's, and the folders are theirs to arrange. It is named so they can look.
 *
 * Only enclosing folders that have their own policy file are checked, up to (not including) the home directory and
 * `/`, which are never projects. An enclosing project that runs on the in-memory default is not checked; see the
 * residual risks in docs/threat-model.md.
 */
export function enclosingPolicyWarnings(projectReal: string, home: string): string[] {
  if (!existsSync(join(projectReal, POLICY_FILE))) return []
  const warnings: string[] = []
  let above = dirname(projectReal)
  while (above !== '/' && above !== home && projectReal.startsWith(`${above}/`)) {
    const file = join(above, POLICY_FILE)
    let isFile = false
    try { isFile = lstatSync(file).isFile() } catch { /* none here */ }
    if (isFile) {
      const rel = projectReal.slice(above.length + 1)
      let reach: 'write' | 'create' | null = null
      try {
        const policy = loadProjectPolicy(above)
        if (policy.create.includes(`${rel}/`)) reach = 'create'
        else if (rightsFor(policy.config, `${rel}/${POLICY_FILE}`).write) reach = 'write'
      } catch { /* an enclosing policy that does not load cannot run a session either */ }
      if (reach !== null) {
        warnings.push(`vajra: warning: ${POLICY_FILE} here may have been written by a confined command: the enclosing project ${above} lets its sessions ${reach === 'write' ? 'write' : 'create new names in'} ${rel}/. Review this ${POLICY_FILE}, or start vajra in ${above}\n`)
      }
    }
    above = dirname(above)
  }
  return warnings
}

/** The rights of one path under a resolved policy: its own rule, else the nearest folder rule above it, else default. */
function rightsFor(config: PermissionsConfig, rel: string): FilePermissions {
  const own = config.files[rel]
  if (own !== undefined) return own
  let best: string | null = null
  for (const key of Object.keys(config.files)) {
    if (!key.endsWith('/') || !rel.startsWith(key)) continue
    if (best === null || key.length > best.length) best = key
  }
  return best === null ? config.default : config.files[best] as FilePermissions
}
