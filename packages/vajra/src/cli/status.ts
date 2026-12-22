import { policyDriftOf } from '../session/drift.js'
import { Command } from 'commander'
import { activityRoot, findSession, listSessions, readEvents, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { redactArgv, redactEmbeddedSecrets } from '../activity/events.js'
import { safe } from '../activity/sanitize.js'
import { summarize } from '../activity/summary.js'
import { shortNetworkReason } from '../guard/network-policy.js'
import { briefSafe } from './display.js'
import { formatTable, printWrapped, terminalWidth, visibleLength } from './format.js'
import { processLive, stopSession } from './session-control.js'
import { runningDashboard } from '../ui/server.js'
import { readPermissions } from '../session/permissions-db.js'

// Revisions recorded for one session, or none when it predates permissions records (or the db cannot be
// read): status then falls back to the older checkout-drift signal for that session.
function recordedRevisionCount(session: StoredSession): number {
  try { return readPermissions(activityRoot(), session.meta.id).length } catch { return 0 }
}

const STATUS_USAGE = 'Usage: vajra status [--json]'
const STOP_USAGE = 'Usage: vajra stop <session|all> [--force]'

function out(line = ''): void {
  printWrapped(safe(line), process.stdout)
}

function fail(message: string): void {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
}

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
  rulesChanged: boolean | null
  overload: { level: 'warning' | 'critical'; why: string } | null
  refusedHosts: RefusedHostView[]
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

function cgroupViewOf(raw: unknown): CgroupView | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (record.mode !== 'auto' && record.mode !== 'explicit' && record.mode !== 'off') return null
  if (typeof record.active !== 'boolean') return null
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
  reason: string | null
}

function viewOf(session: StoredSession, now: number): StatusView {
  const meta = session.meta
  const command = Array.isArray(meta.command) ? redactArgv(meta.command.filter(word => typeof word === 'string')) : null
  const displayName = sessionDisplayName(meta)
  return {
    id: meta.id,
    name: displayName === null ? null : safe(displayName),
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
    // A checkout .vajra.json drifting says nothing about a session whose rules are recorded: its active
    // policy is the latest recorded revision. Only a session with no snapshot falls back to drift.
    rulesChanged: session.running && processLive(meta.pid) ? (recordedRevisionCount(session) > 0 ? false : policyDriftOf(meta)) : null,
    overload: meta.overload !== undefined && (meta.overload.level === 'warning' || meta.overload.level === 'critical') ? { level: meta.overload.level, why: safe(String(meta.overload.why ?? '')) } : null,
    refusedHosts: [],
    cgroup: cgroupViewOf(meta.cgroup),
  }
}

async function enrichLive(view: StatusView, session: StoredSession): Promise<void> {
  if (view.state !== 'running') return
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
  } catch {}
}

function currentSessions(): StoredSession[] {
  return listSessions().filter(session => session.meta.endedAt === undefined)
}

async function printStatus(json: boolean): Promise<void> {
  const sessions = currentSessions()
  const views = sessions.map(session => viewOf(session, Date.now()))
  await Promise.all(views.map((view, index) => enrichLive(view, sessions[index] as StoredSession)))
  const running = await runningDashboard()
  const dashboard = { running: running !== null, port: running?.port ?? null }
  if (json) {
    console.log(JSON.stringify({ sessions: views, dashboard }, null, 2))
    return
  }
  if (views.length === 0) {
    out('No confined sessions are running.')
  } else {
    const revisionCounts = sessions.map(recordedRevisionCount)
    const cellsOf = (view: StatusView): string[] => {
      const network = view.network === null ? '-' : view.allowlistSize !== null ? `${view.network} allowlist=${view.allowlistSize}` : view.network
      const at = views.indexOf(view)
      const recorded = at >= 0 && (revisionCounts[at] ?? 0) > 0
      return [
        view.id,
        view.name ?? '-',
        view.state,
        recorded ? 'recorded' : view.rulesChanged === null ? '-' : view.rulesChanged ? 'changed' : 'current',
        view.overload === null ? 'ok' : view.overload.level,
        view.pid === null ? '-' : String(view.pid),
        view.age,
        view.startedAt ?? '-',
        view.agent ?? '-',
        view.project ?? '-',
        network,
        view.headless === null ? '-' : view.headless ? 'yes' : 'no',
        view.command === null || view.command.length === 0 ? '-' : view.command.join(' '),
      ]
    }
    const headers = ['ID', 'NAME', 'STATE', 'RULES', 'LOAD', 'PID', 'AGE', 'STARTED', 'AGENT', 'PROJECT', 'NETWORK', 'HEADLESS', 'COMMAND']
    const table = formatTable(headers, views.map(cellsOf))
    const width = terminalWidth(process.stdout)
    if (width === null || table.every(line => visibleLength(line) <= width)) {
      for (const line of table) printWrapped(line, process.stdout)
    } else {
      // All 13 columns cannot fit: one labelled block per session instead of a ragged table.
      for (const view of views) {
        const cells = cellsOf(view)
        out(`${cells[0]}  ${cells[1]}  ${cells[2]}`)
        out(`  rules: ${cells[3]}`)
        out(`  load: ${cells[4]}`)
        out(`  pid: ${cells[5]} · age: ${cells[6]} · started: ${cells[7]}`)
        out(`  agent: ${cells[8]}`)
        out(`  project: ${cells[9]}`)
        out(`  network: ${cells[10]}`)
        out(`  headless: ${cells[11]}`)
        out(`  command: ${cells[12]}`)
      }
    }
    for (const [index, view] of views.entries()) {
      const label = view.name ?? view.id
      const revisions = revisionCounts[index] ?? 0
      if (revisions > 0) out(`permissions ${label}: ${revisions} recorded revision${revisions === 1 ? '' : 's'} in force history (vajra session permissions ${view.id})`)
      if (view.cgroup !== null) {
        out(view.cgroup.active
          ? `kernel limits ${label}: active (${view.cgroup.mode}${view.cgroup.maxProcesses !== null ? `, pids.max ${view.cgroup.maxProcesses}` : ''})${view.cgroup.path !== null ? ` at ${view.cgroup.path}` : ''}`
          : `kernel limits ${label}: not active (${view.cgroup.mode === 'off' ? 'off (--no-cgroup)' : view.cgroup.reason ?? 'unavailable'})`)
      }
      for (const refused of view.refusedHosts) {
        const bits = [refused.denied > 0 ? `denied ×${refused.denied}` : '', refused.failed > 0 ? `failed ×${refused.failed}` : ''].filter(bit => bit !== '').join(', ')
        const why = refused.reason === null ? '' : ` (${shortNetworkReason(refused.reason)})`
        out(`refused ${label}: ${refused.host}:${refused.port}${why} — ${bits}`)
      }
    }
  }
  const { untrustedLooseKeys } = await import('./consent.js')
  const ignored = await untrustedLooseKeys()
  if (ignored !== null) out(`project: a checkout .vajra.json here would loosen ${ignored.keys.join(', ')}; it is not read at launch and changes no running session (its trust record is legacy file management only — use --policy <path> for one run, or the dashboard)`)
  // The token stays out of status, so the address alone cannot log in: name the command that opens it signed in.
  out(running === null ? 'dashboard: not running (start it with vajra ui)' : `dashboard: http://127.0.0.1:${running.port}/ (run vajra ui --open to open it signed in)`)
}

async function stopOne(session: StoredSession, force: boolean): Promise<boolean> {
  const result = await stopSession(session, force)
  if (result.ok) out(result.message)
  else fail(`stop: ${result.message}`)
  return result.ok
}

async function runStop(selector: string, force: boolean): Promise<void> {
  if (selector.trim() === '') {
    printWrapped('vajra: stop: a session id, a session name or "all" is required', process.stderr, { indent: ' '.repeat(13) })
    process.exitCode = 125
    return
  }
  if (selector === 'all') {
    const sessions = currentSessions()
    const live = sessions.filter(session => processLive(session.meta.pid, session.meta.procStartTime))
    for (const session of sessions) {
      if (!live.includes(session)) printWrapped(`vajra: stop: session ${briefSafe(session.meta.id)} is stale; nothing to stop`, process.stderr, { indent: ' '.repeat(13) })
    }
    if (live.length === 0) {
      fail('stop: no running sessions to stop')
      process.exitCode = 1
      return
    }
    let stopped = 0
    let failed = 0
    for (const session of live) {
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
