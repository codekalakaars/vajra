import { policyDriftOf } from '../session/drift.js'
import { Command } from 'commander'
import { request as httpRequest } from 'node:http'
import { findSession, listSessions, readEvents, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { redactArgv, redactEmbeddedSecrets } from '../activity/events.js'
import { safe } from '../activity/sanitize.js'
import { summarize } from '../activity/summary.js'
import { shortNetworkReason } from '../guard/network-policy.js'
import { readPanelRecord } from '../session/control.js'
import { briefSafe } from './display.js'
import { isVerifiedVajraPid, processLive, stopSession } from './session-control.js'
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
  /** The running session's control-page address, token included, when its panel record verifies; null otherwise. This is the one place the address is shown, on demand, since startup no longer prints it. */
  controlPage: string | null
  /** Hosts this running session was refused (or that failed), with counts and the first refusal's reason; empty while running clean, for ended/stale sessions, and when nothing was recorded. */
  refusedHosts: RefusedHostView[]
  /** Whether kernel (cgroup2) limits are active for this session, from its record; null in older records. */
  cgroup: CgroupView | null
}

interface CgroupView {
  mode: 'auto' | 'explicit' | 'off'
  active: boolean
  path: string | null
  parentDir: string | null
  reason: string | null
  maxProcesses: number | null
}

/** A recorded cgroup state, judged defensively like every other recorded field: anything misshapen is null, never trusted text. */
function cgroupViewOf(raw: unknown): CgroupView | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (record.mode !== 'auto' && record.mode !== 'explicit' && record.mode !== 'off') return null
  if (typeof record.active !== 'boolean') return null
  // Recorded text is untrusted and printed through the sanitizer like every other field here;
  // the reason and paths also get secret-shaped values redacted, as a recorded argv does.
  const shown = (value: unknown): string | null => typeof value === 'string' ? redactEmbeddedSecrets(safe(value)) : null
  return {
    mode: record.mode,
    active: record.active,
    path: shown(record.path),
    parentDir: shown(record.parentDir),
    reason: shown(record.reason),
    maxProcesses: typeof record.maxProcesses === 'number' && Number.isInteger(record.maxProcesses) && record.maxProcesses > 0 ? record.maxProcesses : null,
  }
}

interface RefusedHostView {
  host: string
  port: number
  denied: number
  failed: number
  /** The first refusal's reason, sanitized and bounded; null when the record carries none. */
  reason: string | null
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
    controlPage: null,
    refusedHosts: [],
    cgroup: cgroupViewOf(meta.cgroup),
  }
}

/** Whether a control page answers on this port, as the dashboard check does for its own record. */
function panelAnswers(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 1000 }, res => {
      const ok = res.statusCode === 200
      res.resume()
      res.on('end', () => resolve(ok))
      res.on('error', () => resolve(ok))
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end()
  })
}

/**
 * The live extras only a running session can have: its control-page address and the hosts
 * it was refused. The address comes from the session's own panel record (session/control.ts),
 * trusted only when the pid still verifies as that session's vajra process, the record's
 * start time is the session's, and the port answers — the same scepticism the dashboard
 * record gets above. Refused hosts are read from the record's events, so a denial a
 * full-screen agent hid from the terminal is one `vajra status` away, with its reason.
 */
async function enrichLive(view: StatusView, session: StoredSession): Promise<void> {
  if (view.state !== 'running') return
  const meta = session.meta
  if (view.headless !== true && Number.isInteger(meta.pid) && meta.pid > 0) {
    const record = readPanelRecord(meta.pid)
    if (record !== null
      && (typeof meta.procStartTime !== 'string' || meta.procStartTime === '' || record.procStartTime === meta.procStartTime)
      && isVerifiedVajraPid(record.pid, record.procStartTime)
      && await panelAnswers(record.port)) {
      view.controlPage = `http://127.0.0.1:${record.port}/#token=${record.token}`
    }
  }
  try {
    const summary = summarize(readEvents(session.dir))
    view.refusedHosts = summary.hosts
      .filter(host => host.denied > 0 || host.failed > 0)
      .map(host => ({
        host: safe(host.host),
        port: host.port,
        denied: host.denied,
        failed: host.failed,
        reason: host.reason === undefined ? null : safe(host.reason).slice(0, 300),
      }))
  } catch { /* an unreadable record loses the refused list, never the listing itself */ }
}

/** Sessions whose record has no end mark: running, or stale when the outer process is gone. Ended sessions are history, not status. */
function currentSessions(): StoredSession[] {
  return listSessions().filter(session => session.meta.endedAt === undefined)
}

async function printStatus(json: boolean): Promise<void> {
  const sessions = currentSessions()
  const views = sessions.map(session => viewOf(session, Date.now()))
  await Promise.all(views.map((view, index) => enrichLive(view, sessions[index] as StoredSession)))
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
    // The on-demand lines: each running session's control page, and any host it was
    // refused with the reason — the two things a developer in another terminal needs
    // in seconds, neither printed at the session's own startup or over its agent.
    for (const view of views) {
      const label = view.name ?? view.id
      if (view.cgroup !== null) {
        out(view.cgroup.active
          ? `kernel limits ${label}: active (${view.cgroup.mode}${view.cgroup.maxProcesses !== null ? `, pids.max ${view.cgroup.maxProcesses}` : ''})${view.cgroup.path !== null ? ` at ${view.cgroup.path}` : ''}`
          : `kernel limits ${label}: not active (${view.cgroup.mode === 'off' ? 'off (--no-cgroup)' : view.cgroup.reason ?? 'unavailable'})`)
      }
      if (view.controlPage !== null) out(`control page ${label}: ${view.controlPage}`)
      for (const refused of view.refusedHosts) {
        const bits = [refused.denied > 0 ? `denied ×${refused.denied}` : '', refused.failed > 0 ? `failed ×${refused.failed}` : ''].filter(bit => bit !== '').join(', ')
        const why = refused.reason === null ? '' : ` (${shortNetworkReason(refused.reason)})`
        out(`refused ${label}: ${refused.host}:${refused.port}${why} — ${bits}`)
      }
    }
  }
  // The project in this directory: a `.vajra.json` whose looser keys are ignored until the developer trusts it. Before the
  // dashboard line, which stays the last line of the listing.
  const { untrustedLooseKeys } = await import('./consent.js')
  const ignored = await untrustedLooseKeys()
  if (ignored !== null) out(`project: .vajra.json keys ignored until trusted: ${ignored.keys.join(', ')} (review and apply them with: vajra trust)`)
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
    const live = sessions.filter(session => processLive(session.meta.pid, session.meta.procStartTime))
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
