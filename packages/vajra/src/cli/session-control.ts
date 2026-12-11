import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { StoredSession } from '../activity/log.js'
import { processExists } from '../platform/processes.js'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * The one verified way to end a recorded session, shared by `vajra stop`
 * and the dashboard's stop button. Both signal only the recorded outer
 * vajra pid, and only after /proc shows it is still that session's own
 * vajra process, still owned by this user, and started at the recorded
 * time — a reused pid is never signalled. Messages are returned, not
 * printed, so each caller phrases them its own way; the wording is the
 * same `vajra stop` has always used.
 */

/** SIGTERM gets this long to end a session before stop reports (or forces) the outcome. */
const STOP_WAIT_MS = 10_000
/** After SIGKILL a process cannot refuse, so a shorter wait to confirm it is gone is enough. */
const FORCE_WAIT_MS = 5_000

/** Field 22 of /proc/<pid>/stat: the process start time in clock ticks since boot. */
export function procStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // Field 22, counted after the command name, which may itself hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

/**
 * Whether a pid is a live process, not merely an unreaped one: signal 0 also
 * answers for a zombie, whose parent has not waited for it yet, so the state
 * letter in /proc/<pid>/stat decides ('Z' is gone for every purpose here).
 */
export function processLive(pid: number): boolean {
  if (!processExists(pid)) return false
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
    return state !== 'Z'
  } catch {
    return true // signal 0 said it exists and /proc cannot say more
  }
}

async function waitProcessGone(pid: number, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 100) {
    if (!processLive(pid)) return true
    await delay(100)
  }
  return !processLive(pid)
}

function procCmdline(pid: number): string[] | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean)
  } catch {
    return null
  }
}

/** The real uid from /proc/<pid>/status, or null when it cannot be read. */
function procUid(pid: number): number | null {
  try {
    for (const line of readFileSync(`/proc/${pid}/status`, 'utf-8').split('\n')) {
      if (!line.startsWith('Uid:')) continue
      const uid = Number(line.split(/\s+/)[1])
      return Number.isInteger(uid) && uid >= 0 ? uid : null
    }
  } catch { /* unreadable */ }
  return null
}

/**
 * Whether a command line is a vajra process: its entry point, under whatever
 * name it was launched (the installed `vajra` launcher, or node running this
 * package's cli/index.js, which is what the launcher execs).
 */
function isVajraCmdline(args: readonly string[]): boolean {
  return args.some(arg => {
    const name = basename(arg)
    return name === 'vajra' || name === 'vajra.js' || arg.endsWith('/cli/index.js')
  })
}

/**
 * Why the recorded pid must not be signalled, or null when it is still the
 * session's own vajra process owned by this user. A reused pid (same number,
 * different process) fails the start-time check; a record with no start time
 * was written before stop could verify, so it is refused rather than guessed.
 */
function refusal(session: StoredSession): string | null {
  const meta = session.meta
  const pid = meta.pid
  if (!Number.isInteger(pid) || pid <= 0) return `session ${meta.id} has no usable process id; refusing to signal anything`
  if (pid === process.pid) return `session ${meta.id} names this vajra process itself; refusing`
  if (typeof process.getuid === 'function') {
    const uid = procUid(pid)
    if (uid === null) return `cannot read the owner of process ${pid} from /proc; refusing to signal it`
    if (uid !== process.getuid()) return `process ${pid} is owned by another user; refusing to signal it`
  }
  const args = procCmdline(pid)
  if (args === null) return `cannot read /proc/${pid}/cmdline; refusing to signal process ${pid}`
  if (!isVajraCmdline(args)) return `process ${pid} is not a vajra process (/proc/${pid}/cmdline); refusing to signal it`
  if (typeof meta.procStartTime !== 'string' || meta.procStartTime === '') {
    return `session ${meta.id} was recorded before process start times were kept, so its pid cannot be verified against /proc; refusing to signal it`
  }
  const started = procStartTime(pid)
  if (started === null) return `cannot read /proc/${pid}/stat; refusing to signal process ${pid}`
  if (started !== meta.procStartTime) return `process ${pid} started at a different time than session ${meta.id} did, so the pid has been reused; refusing to signal it`
  return null
}

export interface StopResult {
  ok: boolean
  message: string
}

/** Signal one verified session and report whether it stopped. Refusals and stale sessions are reported, never signalled. */
export async function stopSession(session: StoredSession, force: boolean): Promise<StopResult> {
  const meta = session.meta
  if (meta.endedAt !== undefined) {
    return { ok: false, message: `session ${meta.id} has already ended; nothing to stop` }
  }
  if (!processLive(meta.pid)) {
    return { ok: false, message: `session ${meta.id} is stale: process ${meta.pid} is already gone` }
  }
  const refused = refusal(session)
  if (refused !== null) return { ok: false, message: refused }
  const pid = meta.pid
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    return { ok: false, message: `could not signal session ${meta.id} (process ${pid}): ${error instanceof Error ? error.message : String(error)}` }
  }
  if (await waitProcessGone(pid, STOP_WAIT_MS)) {
    return { ok: true, message: `Stopped session ${meta.id} (process ${pid}).` }
  }
  if (!force) {
    return { ok: false, message: `session ${meta.id} (process ${pid}) is still running after ${STOP_WAIT_MS / 1000}s; use --force to send SIGKILL` }
  }
  // Re-verify before the kill: the pid has been alive the whole wait, but
  // checking again costs one read and closes the gap if it exited and the
  // number was reused inside it.
  const refusedAgain = refusal(session)
  if (refusedAgain !== null) return { ok: false, message: refusedAgain }
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    return { ok: false, message: `could not send SIGKILL to session ${meta.id} (process ${pid}): ${error instanceof Error ? error.message : String(error)}` }
  }
  if (await waitProcessGone(pid, FORCE_WAIT_MS)) {
    return { ok: true, message: `Stopped session ${meta.id} (process ${pid}) with SIGKILL.` }
  }
  return { ok: false, message: `session ${meta.id} (process ${pid}) is still running even after SIGKILL` }
}

/**
 * Ask one verified session to restart: the same checks as `stopSession`, then SIGUSR2, which the session handles like
 * the control page's "Apply and restart shell" (SIGUSR1 is Node's own debugger signal, so it is not used). The restart
 * reads the policy file again, resumes the agent, and keeps the session's own vajra process. A headless session has no
 * restart loop, so it is refused rather than signalled.
 */
export function restartSession(session: StoredSession): StopResult {
  const meta = session.meta
  if (meta.endedAt !== undefined) return { ok: false, message: `session ${meta.id} has already ended; nothing to restart` }
  if (!processLive(meta.pid)) return { ok: false, message: `session ${meta.id} is stale: process ${meta.pid} is already gone` }
  if (meta.headless === true) return { ok: false, message: `session ${meta.id} is headless, which runs its command once and has no restart; stop it and start it again` }
  const refused = refusal(session)
  if (refused !== null) return { ok: false, message: refused }
  try {
    process.kill(meta.pid, 'SIGUSR2')
  } catch (error) {
    return { ok: false, message: `could not signal session ${meta.id} (process ${meta.pid}): ${error instanceof Error ? error.message : String(error)}` }
  }
  return { ok: true, message: `Restart requested for session ${meta.id} (process ${meta.pid}).` }
}

/**
 * Whether a pid is still the same vajra process it was recorded as: owned by this user, a vajra command line, and
 * started at the recorded time. The dashboard's own record (`ui.json`) is verified the same way before it is trusted
 * or signalled, so this is the session check without a session record around it.
 */
export function isVerifiedVajraPid(pid: number, recordedStartTime: unknown): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  if (!processLive(pid)) return false
  if (typeof process.getuid === 'function') {
    const uid = procUid(pid)
    if (uid === null || uid !== process.getuid()) return false
  }
  const args = procCmdline(pid)
  if (args === null || !isVajraCmdline(args)) return false
  if (typeof recordedStartTime !== 'string' || recordedStartTime === '') return false
  return procStartTime(pid) === recordedStartTime
}

/**
 * Why a recorded session may not be talked to, or null when it is a live session whose pid is still its own vajra
 * process (owner, command line and start time all match). The dashboard calls this before it opens a session's control
 * socket, so a socket left by a dead process, or a reused pid, is never trusted.
 */
export function controlRefusal(session: StoredSession): string | null {
  const meta = session.meta
  if (meta.endedAt !== undefined) return `session ${meta.id} has already ended`
  if (!processLive(meta.pid)) return `session ${meta.id} is stale: process ${meta.pid} is already gone`
  return refusal(session)
}
