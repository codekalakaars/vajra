import { policyDriftOf } from '../session/drift.js'
import { Command } from 'commander'
import { findSession, listSessions, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { redactArgv } from '../activity/events.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
import { procStartTime, processLive, stopSession } from './session-control.js'
import { runningDashboard } from '../ui/server.js'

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

function out(line = ''): void {
  console.log(safe(line))
}

function fail(message: string): void {
  process.stderr.write(`vajra: ${briefSafe(message)}\n`)
}

// The verified-stop helpers live in session-control.ts, shared with the dashboard.
export { procStartTime } from './session-control.js'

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
  /** True when the rules on disk differ from the ones the session started with; null when it cannot be said. Only meaningful while running. */
  rulesChanged: boolean | null
  /** The session's worst overload level and why, or null while it is fine. */
  overload: { level: 'warning' | 'critical'; why: string } | null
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
    rulesChanged: session.running && processLive(meta.pid) ? policyDriftOf(meta) : null,
    overload: meta.overload !== undefined && (meta.overload.level === 'warning' || meta.overload.level === 'critical') ? { level: meta.overload.level, why: safe(String(meta.overload.why ?? '')) } : null,
  }
}

/** Sessions whose record has no end mark: running, or stale when the outer process is gone. Ended sessions are history, not status. */
function currentSessions(): StoredSession[] {
  return listSessions().filter(session => session.meta.endedAt === undefined)
}

async function printStatus(json: boolean): Promise<void> {
  const views = currentSessions().map(session => viewOf(session, Date.now()))
  // The dashboard record is verified the same way `vajra ui` verifies it
  // (pid still that vajra process, port still answering), and only its
  // port is shown: the token in that record is the dashboard's credential
  // and never belongs in a listing.
  const running = await runningDashboard()
  const dashboard = { running: running !== null, port: running?.port ?? null }
  if (json) {
    console.log(JSON.stringify({ sessions: views, dashboard }, null, 2))
    return
  }
  if (views.length === 0) {
    out('No confined sessions are running.')
  } else {
    out('ID                        NAME                  STATE   RULES    LOAD      PID     AGE   STARTED               AGENT   PROJECT  NETWORK              HEADLESS  COMMAND')
    for (const view of views) {
      const network = view.network === null ? '-' : view.allowlistSize !== null ? `${view.network} allowlist=${view.allowlistSize}` : view.network
      out([
        view.id,
        view.name ?? '-',
        view.state,
        view.rulesChanged === null ? '-' : view.rulesChanged ? 'changed' : 'current',
      view.overload === null ? 'ok' : view.overload.level,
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
  out(running === null ? 'dashboard: not running (start it with vajra ui)' : `dashboard: http://127.0.0.1:${running.port}/ (vajra ui)`)
}

async function stopOne(session: StoredSession, force: boolean): Promise<boolean> {
  const result = await stopSession(session, force)
  if (result.ok) out(result.message)
  else fail(`stop: ${result.message}`)
  return result.ok
}

async function runStop(selector: string, force: boolean): Promise<void> {
  if (selector.trim() === '') {
    process.stderr.write('vajra: stop: a session id, a session name or "all" is required\n')
    process.exitCode = 125
    return
  }
  if (selector === 'all') {
    const sessions = currentSessions()
    // Only sessions that are actually there are stopped, and only those can
    // fail the command. A stale record (its process is gone, or the pid now
    // belongs to a different process) is reported and skipped: `stop all`
    // has done its job when every running session stopped, as it must also
    // work while other sessions are starting or ending around it.
    const live = sessions.filter(session => {
      const meta = session.meta
      if (!processLive(meta.pid)) return false
      return typeof meta.procStartTime !== 'string' || meta.procStartTime === '' || procStartTime(meta.pid) === meta.procStartTime
    })
    for (const session of sessions) {
      if (!live.includes(session)) process.stderr.write(`vajra: stop: session ${session.meta.id} is stale; nothing to stop\n`)
    }
    if (live.length === 0) {
      fail('stop: no running sessions to stop')
      process.exitCode = 1
      return
    }
    let stopped = 0
    let failed = 0
    for (const session of live) {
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
    .action(async (options: { json?: boolean }) => { await printStatus(options.json === true) })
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
