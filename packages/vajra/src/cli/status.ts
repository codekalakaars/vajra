import { readFileSync } from 'node:fs'
import { Command } from 'commander'
import { basename } from 'node:path'
import { findSession, listSessions, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { redactArgv } from '../activity/events.js'
import { safe } from '../activity/sanitize.js'
import { processExists } from '../platform/processes.js'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * `vajra status` and `vajra stop`: see and end the confined sessions running
 * now. Both read the activity record (the only list of sessions there is)
 * and cross-check it against /proc, because the record alone cannot say
 * whether the outer vajra process is still there: a session whose process
 * is gone but whose record never got an end mark is stale, not running.
 *
 * Every recorded string is untrusted (the confined agent chose most of it),
 * so it is printed through sanitize.ts and its argv is re-redacted here too.
 * `stop` signals only the recorded outer pid, the same path a parent's
 * SIGTERM takes, after verifying from /proc that the pid is still that
 * session's own vajra process and still owned by this user.
 */

const STATUS_USAGE = 'Usage: vajra status [--json]'
const STOP_USAGE = 'Usage: vajra stop <session|all> [--force]'

/** SIGTERM gets this long to end a session before stop reports (or forces) the outcome. */
const STOP_WAIT_MS = 10_000
/** After SIGKILL a process cannot refuse, so a shorter wait to confirm it is gone is enough. */
const FORCE_WAIT_MS = 5_000

function out(line = ''): void {
  console.log(safe(line))
}

function fail(message: string): void {
  process.stderr.write(`vajra: ${safe(message)}\n`)
}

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
function processLive(pid: number): boolean {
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

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

type SessionState = 'running' | 'stale'

/** One session as status shows it: live fields from the record, missing older fields as null. */
interface StatusView {
  id: string
  name: string | null
  state: SessionState
  project: string | null
  agent: string | null
  command: string[] | null
  startedAt: string | null
  ageMs: number
  age: string
  network: string | null
  allowlistSize: number | null
  pid: number | null
  headless: boolean | null
}

function viewOf(session: StoredSession, now: number): StatusView {
  const meta = session.meta
  // Re-redact at print time as well as at write time: a record written by
  // hand or by an older build must not be able to put a secret on the screen.
  const command = Array.isArray(meta.command) ? redactArgv(meta.command.filter(word => typeof word === 'string')) : null
  const displayName = sessionDisplayName(meta)
  return {
    id: meta.id,
    name: displayName === null ? null : safe(displayName),
    // StoredSession.running already cross-checks the pid with the kernel;
    // a record with no end mark whose process is gone (or only a zombie is
    // left) is stale.
    state: session.running && processLive(meta.pid) ? 'running' : 'stale',
    project: typeof meta.project === 'string' ? safe(meta.project) : null,
    agent: typeof meta.agent === 'string' ? safe(meta.agent) : null,
    command: command === null ? null : command.map(word => safe(word)),
    startedAt: Number.isFinite(meta.startedAt) ? new Date(meta.startedAt).toISOString() : null,
    ageMs: Math.max(0, now - meta.startedAt),
    age: ago(now - meta.startedAt),
    network: typeof meta.network === 'string' ? safe(meta.network) : null,
    allowlistSize: typeof meta.allowlistSize === 'number' && Number.isInteger(meta.allowlistSize) && meta.allowlistSize >= 0 ? meta.allowlistSize : null,
    pid: Number.isInteger(meta.pid) && meta.pid > 0 ? meta.pid : null,
    headless: typeof meta.headless === 'boolean' ? meta.headless : null,
  }
}

/** Sessions whose record has no end mark: running, or stale when the outer process is gone. Ended sessions are history, not status. */
function currentSessions(): StoredSession[] {
  return listSessions().filter(session => session.meta.endedAt === undefined)
}

function printStatus(json: boolean): void {
  const views = currentSessions().map(session => viewOf(session, Date.now()))
  if (json) {
    console.log(JSON.stringify({ sessions: views }, null, 2))
    return
  }
  if (views.length === 0) {
    out('No confined sessions are running.')
    return
  }
  out('ID                        NAME                  STATE   PID     AGE   STARTED               AGENT   PROJECT  NETWORK              HEADLESS  COMMAND')
  for (const view of views) {
    const network = view.network === null ? '-' : view.allowlistSize !== null ? `${view.network} allowlist=${view.allowlistSize}` : view.network
    out([
      view.id,
      view.name ?? '-',
      view.state,
      view.pid === null ? '-' : String(view.pid),
      view.age,
      view.startedAt ?? '-',
      view.agent ?? '-',
      view.project ?? '-',
      network,
      view.headless === null ? '-' : view.headless ? 'yes' : 'no',
      view.command === null || view.command.length === 0 ? '-' : view.command.join(' '),
    ].join('  '))
  }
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

/** Signal one verified session and report whether it stopped. Refusals and stale sessions are reported, never signalled. */
async function stopOne(session: StoredSession, force: boolean): Promise<boolean> {
  const meta = session.meta
  if (meta.endedAt !== undefined) {
    fail(`stop: session ${meta.id} has already ended; nothing to stop`)
    return false
  }
  if (!processLive(meta.pid)) {
    fail(`stop: session ${meta.id} is stale: process ${meta.pid} is already gone`)
    return false
  }
  const refused = refusal(session)
  if (refused !== null) {
    fail(`stop: ${refused}`)
    return false
  }
  const pid = meta.pid
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    fail(`stop: could not signal session ${meta.id} (process ${pid}): ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (await waitProcessGone(pid, STOP_WAIT_MS)) {
    out(`Stopped session ${meta.id} (process ${pid}).`)
    return true
  }
  if (!force) {
    fail(`stop: session ${meta.id} (process ${pid}) is still running after ${STOP_WAIT_MS / 1000}s; use --force to send SIGKILL`)
    return false
  }
  // Re-verify before the kill: the pid has been alive the whole wait, but
  // checking again costs one read and closes the gap if it exited and the
  // number was reused inside it.
  const refusedAgain = refusal(session)
  if (refusedAgain !== null) {
    fail(`stop: ${refusedAgain}`)
    return false
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    fail(`stop: could not send SIGKILL to session ${meta.id} (process ${pid}): ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (await waitProcessGone(pid, FORCE_WAIT_MS)) {
    out(`Stopped session ${meta.id} (process ${pid}) with SIGKILL.`)
    return true
  }
  fail(`stop: session ${meta.id} (process ${pid}) is still running even after SIGKILL`)
  return false
}

async function runStop(selector: string, force: boolean): Promise<void> {
  if (selector === 'all') {
    const sessions = currentSessions()
    if (sessions.length === 0) {
      fail('stop: no running sessions to stop')
      process.exitCode = 1
      return
    }
    let stopped = 0
    let failed = 0
    for (const session of sessions) {
      // Sequential on purpose: each wait is bounded, and stopping several at
      // once would spend the waits in parallel for no clearer report.
      if (await stopOne(session, force)) stopped++
      else failed++
    }
    if (failed > 0 || stopped === 0) process.exitCode = 1
    return
  }
  let session: StoredSession
  try {
    session = findSession(selector)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }
  if (!(await stopOne(session, force))) process.exitCode = 1
}

export function statusCommand(): Command {
  return new Command('status')
    .description('List the confined sessions running now, cross-checked against /proc')
    .allowExcessArguments(false)
    .option('--json', 'Print the running sessions as JSON')
    .addHelpText('after', `\n${STATUS_USAGE}\n\nA session whose outer vajra process is gone is shown as stale, not running.\n`)
    .action((options: { json?: boolean }) => { printStatus(options.json === true) })
}

export function stopCommand(): Command {
  return new Command('stop')
    .description('Stop a confined session by signalling its outer vajra process')
    .allowExcessArguments(false)
    .argument('<session>', 'a session id or its name (either may be a unique prefix), or "all"')
    .option('--force', 'After SIGTERM and the wait, send SIGKILL to a session that is still running')
    .addHelpText('after', `\n${STOP_USAGE}\n\nExit codes: 0 stopped, 1 unknown/stale/refused or still running, 125 usage error.\n`)
    .action(async (session: string, options: { force?: boolean }) => { await runStop(session, options.force === true) })
}
