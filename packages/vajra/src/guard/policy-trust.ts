import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'
import { POLICY_FILE } from './project-policy.js'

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
 * A file that is not a regular file (a link, a folder) is never trusted.
 */

const TRUSTED_FILE = 'trusted.json'
const MAX_TRUSTED = 50

function trustRoot(env: NodeJS.ProcessEnv): string {
  return join(dirname(activityRoot(env)), 'policy-trust')
}

function projectDir(projectReal: string, env: NodeJS.ProcessEnv): string {
  return join(trustRoot(env), createHash('sha256').update(projectReal).digest('hex').slice(0, 32))
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

function hashText(text: Buffer | string): string {
  return createHash('sha256').update(text).digest('hex')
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
  ensureDir(dir)
  const hashes = [hashText(text), ...readTrusted(dir).filter(hash => hash !== hashText(text))].slice(0, MAX_TRUSTED)
  const temp = join(dir, `${TRUSTED_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`)
  writeFileSync(temp, JSON.stringify(hashes), { mode: 0o600 })
  renameSync(temp, join(dir, TRUSTED_FILE))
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

function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // Field 22, counted after the command name, which may itself hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

export interface NoPolicySession {
  /** Remove this session's marker. Call it after the final check. */
  end(): void
}

/** Leave this process's marker: a session is starting here with no policy file. Idempotent per process. */
export function beginNoPolicySession(projectReal: string, env: NodeJS.ProcessEnv = process.env): NoPolicySession {
  const dir = projectDir(projectReal, env)
  const name = `session-${process.pid}-${processStart(process.pid) ?? '0'}`
  // Best effort, like the activity record: a state directory that cannot be written must not stop the session.
  // The end check in this process still runs without the marker; only a killed session's file goes unchecked.
  try {
    ensureDir(dir)
    writeFileSync(join(dir, name), `${projectReal}\n`, { mode: 0o600 })
  } catch (error) {
    process.stderr.write(`vajra: warning: could not record this session in ${dir} (${error instanceof Error ? error.message : String(error)}); a policy file written by a session that is killed will not be caught\n`)
  }
  return { end: () => { try { rmSync(join(dir, name), { force: true }) } catch { /* the state directory is gone */ } } }
}

function stamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Move aside a policy file that appeared while a session ran without one, unless Vajra wrote its text. Returns the
 * message to print, or null when there was nothing to do. Markers of sessions that are gone are cleared once the
 * project is in a known state (no policy file, or a trusted one, or the untrusted one moved aside).
 *
 * `ownSession` is true when the caller is itself running a session that started without a policy file, so its own
 * marker counts even before it is written.
 */
export function rejectPlantedPolicy(projectReal: string, options: { ownSession?: boolean; env?: NodeJS.ProcessEnv; now?: Date } = {}): string | null {
  const env = options.env ?? process.env
  const dir = projectDir(projectReal, env)
  const found = markers(dir)
  const clearDead = (): void => {
    for (const name of found) if (!markerAlive(name)) { try { rmSync(join(dir, name), { force: true }) } catch { /* gone */ } }
  }
  const file = join(projectReal, POLICY_FILE)
  let kind: 'file' | 'other' | 'none'
  try { kind = lstatSync(file).isFile() ? 'file' : 'other' } catch { kind = 'none' }
  if (kind === 'none') { clearDead(); return null }
  if (found.length === 0 && options.ownSession !== true) return null
  if (kind === 'file' && readTrusted(dir).includes(hashText(readFileSync(file)))) { clearDead(); return null }

  let target = `${file}.untrusted-${stamp(options.now ?? new Date())}`
  for (let n = 2; existsSync(target); n++) target = `${file}.untrusted-${stamp(options.now ?? new Date())}-${n}`
  try {
    renameSync(file, target)
  } catch (error) {
    throw new Error(`${POLICY_FILE} appeared while a session ran without one, so the confined command may have written it, and it could not be moved aside (${error instanceof Error ? error.message : String(error)}). Vajra will not load it: review it, then remove or rename it`)
  }
  clearDead()
  return `vajra: ${POLICY_FILE} appeared while a session ran here without one, so the confined command may have written it. It was moved to ${target.slice(projectReal.length + 1)} and is not used. If you wrote it yourself, review it and rename it back to ${POLICY_FILE}\n`
}
