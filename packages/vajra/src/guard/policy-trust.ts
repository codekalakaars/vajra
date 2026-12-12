import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot, assertDirCreatable } from '../activity/log.js'
import type { FilePermissions, PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { loadProjectPolicy, POLICY_FILE } from './project-policy.js'
import { recordConsentForWrite } from './project-trust.js'

// A .vajra.json a confined agent wrote must never become a later session's policy: a session that starts without one may create names in the project root, and the kernel cannot refuse that one name.
// So a policy file found while a no-policy marker exists, whose text Vajra did not write, is moved aside; a non-regular or oversized file is never trusted.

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
      if (length > MAX_POLICY_BYTES) return null
    }
    return buffer.subarray(0, length)
  } catch {
    return null
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch {   } }
  }
}

// trusted.json mutations are serialized across processes: concurrent read-modify-writes would lose hashes, and a truncating write could hand a reader half a file (= nothing trusted).
// Waiting is bounded, so a stuck lock holder can never hang a session start.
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
        if (Date.now() - statSync(lock).mtimeMs > 10_000) { unlinkSync(lock); continue }
      } catch { continue }
      if (Date.now() >= deadline) break
      Atomics.wait(wait, 0, 0, 5)
    }
  }
  try {
    fn()
  } finally {
    if (held) { try { unlinkSync(lock) } catch {   } }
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

export function recordTrustedPolicy(projectReal: string, text: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = projectDir(projectReal, env)
  try { writeTrusted(dir, text) } catch {   }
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

function markerAlive(name: string): boolean {
  const match = /^session-(\d+)-(\d+)$/.exec(name)
  if (!match) return false
  return processStart(Number(match[1])) === match[2]
}

export function liveMarkerExists(projectReal: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return markers(projectDir(projectReal, env)).some(markerAlive)
}

function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

const ownSessions = new Set<string>()

export interface NoPolicySession {
  end(): void
}

export function beginNoPolicySession(projectReal: string, env: NodeJS.ProcessEnv = process.env): NoPolicySession {
  const dir = projectDir(projectReal, env)
  const name = `session-${process.pid}-${processStart(process.pid) ?? '0'}`
  ownSessions.add(projectReal)
  try {
    ensureDir(dir)
    withTrustedLock(dir, () => {
      const temp = join(dir, `${TRUSTED_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`)
      writeFileSync(temp, '[]', { mode: 0o600 })
      renameSync(temp, join(dir, TRUSTED_FILE))
    })
    writeFileSync(join(dir, name), `${projectReal}\n`, { mode: 0o600 })
  } catch (error) {
    process.stderr.write(`vajra: warning: could not record this session in ${dir} (${error instanceof Error ? error.message : String(error)}); a policy file written by a session that is killed will not be caught\n`)
  }
  return { end: () => { ownSessions.delete(projectReal); try { rmSync(join(dir, name), { force: true }) } catch {   } } }
}

function stamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

export interface PolicyVerdict {
  state: 'none' | 'kept' | 'moved'
  text: string | null
  message: string | null
}

// The verdict is made on bytes read once from one descriptor and carries them: callers must use those bytes, not re-read by name a moment later.
export function checkPolicyFile(projectReal: string, options: { ownSession?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): PolicyVerdict {
  const env = options.env ?? process.env
  const dir = projectDir(projectReal, env)
  const found = markers(dir)
  const clearDead = (): void => {
    for (const name of found) if (!markerAlive(name)) { try { rmSync(join(dir, name), { force: true }) } catch {   } }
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

  // Claim the target name with linkSync first: picking a free-looking name then renaming races a second session's check — the loser either fails for no reason or silently replaces the winner's saved copy.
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

export function rejectPlantedPolicy(projectReal: string, options: { ownSession?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): string | null {
  return checkPolicyFile(projectReal, options).message
}

// Stage the write where the confined command cannot plant or open it: a project temp name could be a pre-made link this unconfined process would write through, or a file it keeps open and rewrites after the rename.
// `trusted` records the text as Vajra's own before it lands; a restore of prior text is not recorded.
export function replacePolicyFile(projectRoot: string, text: string, options: { trusted: boolean; env?: NodeJS.ProcessEnv; consent?: 'carry' | 'fresh' } = { trusted: true }): void {
  const env = options.env ?? process.env
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch {   }
  if (options.trusted) {
    recordTrustedPolicy(real, text, env)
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
    if (temp !== null) { try { unlinkSync(temp) } catch {   } }
    temp = null
  }
  if (temp === null) {
    temp = `${file}.tmp-${unique}`
    writeFileSync(temp, text, { flag: 'wx' })
  }
  try {
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch {   }
    throw error
  }
}

export function plantedPolicyAwaitsCheck(projectReal: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = projectDir(projectReal, env)
  if (markers(dir).length === 0) return false
  const file = join(projectReal, POLICY_FILE)
  try { lstatSync(file) } catch { return false }
  const bytes = readPolicyBytes(file)
  return bytes === null || !readTrusted(dir).includes(hashText(bytes))
}

export function enclosingPolicyWarnings(projectReal: string, home: string): string[] {
  if (!existsSync(join(projectReal, POLICY_FILE))) return []
  const warnings: string[] = []
  let above = dirname(projectReal)
  while (above !== '/' && above !== home && projectReal.startsWith(`${above}/`)) {
    const file = join(above, POLICY_FILE)
    let isFile = false
    try { isFile = lstatSync(file).isFile() } catch {   }
    if (isFile) {
      const rel = projectReal.slice(above.length + 1)
      let reach: 'write' | 'create' | null = null
      try {
        const policy = loadProjectPolicy(above)
        if (policy.create.includes(`${rel}/`)) reach = 'create'
        else if (rightsFor(policy.config, `${rel}/${POLICY_FILE}`).write) reach = 'write'
      } catch {   }
      if (reach !== null) {
        warnings.push(`vajra: warning: ${POLICY_FILE} here may have been written by a confined command: the enclosing project ${above} lets its sessions ${reach === 'write' ? 'write' : 'create new names in'} ${rel}/. Review this ${POLICY_FILE}, or start vajra in ${above}\n`)
      }
    }
    above = dirname(above)
  }
  return warnings
}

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
