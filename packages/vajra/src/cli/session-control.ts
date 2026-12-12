import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { StoredSession } from '../activity/log.js'
import { processExists, processLive, procStartTime } from '../platform/processes.js'
import { setTimeout as delay } from 'node:timers/promises'

const STOP_WAIT_MS = 10_000
const FORCE_WAIT_MS = 5_000

export { processLive, procStartTime }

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

function procUid(pid: number): number | null {
  try {
    for (const line of readFileSync(`/proc/${pid}/status`, 'utf-8').split('\n')) {
      if (!line.startsWith('Uid:')) continue
      const uid = Number(line.split(/\s+/)[1])
      return Number.isInteger(uid) && uid >= 0 ? uid : null
    }
  } catch {   }
  return null
}

function isVajraCmdline(args: readonly string[]): boolean {
  return args.some(arg => {
    const name = basename(arg)
    return name === 'vajra' || name === 'vajra.js' || arg.endsWith('/cli/index.js')
  })
}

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

export function controlRefusal(session: StoredSession): string | null {
  const meta = session.meta
  if (meta.endedAt !== undefined) return `session ${meta.id} has already ended`
  if (!processLive(meta.pid)) return `session ${meta.id} is stale: process ${meta.pid} is already gone`
  return refusal(session)
}
