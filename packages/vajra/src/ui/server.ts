import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { safe } from '../activity/sanitize.js'
import { activityRoot, assertDirCreatable, removeSessionRecord } from '../activity/log.js'
import { controlRefusal, isVerifiedVajraPid, processLive, procStartTime, restartSession, stopSession } from '../cli/session-control.js'
import { request as httpRequest } from 'node:http'
import { controlSocketPath } from '../session/control.js'
import { renderUiPage } from './page.js'
import { findUiSession, getUiSession, listUiSessions } from './data.js'
import { bytesOf } from '../panel/activity.js'
import { sessionExport, type ExportFormat } from '../activity/export.js'
import { collectSystemSnapshot } from './system.js'
import { checkSettingName, isSettingName, parseSettingValue, settingDef, SettingsError, SETTING_LAYERS, SOURCE_TEXT, type SettingName, type SettingSource, type SettingValue } from '../settings/registry.js'
import { writeProjectDefault } from '../session/settings-db.js'
import { setGlobalDefault } from '../guard/user-config-write.js'
import { PolicyFileError } from '../guard/policy-error.js'
import { DelegateError } from '../delegate/ceiling.js'
import { HELPER_ADAPTERS } from '../delegate/adapters.js'
import { isHelperMain } from '../delegate/stored.js'
import type { AgentName } from '../guard/agents.js'
import { helpersView, listModels, saveHelpers } from './helpers.js'

// Loopback only, a random token (exchanged once at login for a signed session cookie plus a derived header secret), exact Host/Origin checks and a nonce CSP: a confined session in open network mode shares the host network and can reach this port, and everything it recorded is untrusted text the page displays.
// Apart from stopping a session through the same verified stop `vajra stop` uses and removing a finished
// session's record through the same checked removal pruning uses, the only writes are the explicit control
// routes below: each is forwarded, after verifying the session's process, to that session's own control
// socket with only its known fields, and the session itself stays the authority that validates the change.

export interface UiServerOptions {
  port?: number
  record?: boolean
  /** Close on its own after this many seconds with no running session and no viewer; the command that waits on the server uses onIdleExit to stop waiting. */
  idleExitSeconds?: number
  onIdleExit?: () => void
  /** Called once the page's Stop dashboard route has answered and this server closed itself; the command waiting on the server uses it to exit. */
  onStop?: () => void
  /** How long an authenticated request counts as a viewer for the viewers route; library callers and tests may shorten it, the command line never does. */
  viewerRecentMs?: number
}

// A stable first port lets a bookmark and hand-written links keep working, while the fallback in startUiServer means a busy preferred port never stops the dashboard from starting at all.
export const DEFAULT_DASHBOARD_PORT = 7717
const PORT_FALLBACK_TRIES = 20
const VIEWER_RECENT_MS = 90_000

export function preferredDashboardPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.VAJRA_DASHBOARD_PORT
  if (raw !== undefined && /^[0-9]{1,5}$/.test(raw)) {
    const port = Number(raw)
    if (port >= 1 && port <= 65535) return port
  }
  return DEFAULT_DASHBOARD_PORT
}

export interface DashboardRecord {
  version: 1
  pid: number
  port: number
  token: string
  procStartTime: string
}

export function dashboardFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'ui.json')
}

function prepareDashboardDir(env: NodeJS.ProcessEnv): string | null {
  const dir = dirname(dashboardFilePath(env))
  try {
    assertDirCreatable(dir, 'the dashboard state directory', 'make it writable or point XDG_STATE_HOME at a writable directory, then run the command again')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return dir
  } catch {
    return null
  }
}

export function readDashboardRecord(env: NodeJS.ProcessEnv = process.env): DashboardRecord | null {
  return readDashboardRecordFile(dashboardFilePath(env))
}

function readDashboardRecordFile(path: string): DashboardRecord | null {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null
    if ((info.mode & 0o077) !== 0) return null
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return null
    const value: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { version, pid, port, token, procStartTime: started } = value as Record<string, unknown>
    if (version !== undefined && version !== 1) return null
    if (!Number.isInteger(pid) || (pid as number) <= 0) return null
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return null
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token) || token.length < 16) return null
    if (typeof started !== 'string' || !/^\d+$/.test(started)) return null
    return { version: 1, pid: pid as number, port: port as number, token, procStartTime: started }
  } catch {
    return null
  }
}

export class DashboardAlreadyRunningError extends Error {
  readonly code = 'VAJRA_DASHBOARD_ALREADY_RUNNING'
  constructor() {
    super('another dashboard is already recorded; nothing was started by this run')
  }
}

// Rename aside first to claim the name: comparing the file then unlinking it by name races a newer dashboard winning the name in between, whose record the loser would delete.
function takeDashboardFile(env: NodeJS.ProcessEnv = process.env): { claimed: string; record: DashboardRecord | null } | null {
  const path = dashboardFilePath(env)
  const claimed = join(dirname(path), `.ui.json.take-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    renameSync(path, claimed)
  } catch {
    return null
  }
  return { claimed, record: readDashboardRecordFile(claimed) }
}

function restoreDashboardFile(claimed: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    linkSync(claimed, dashboardFilePath(env))
  } catch {}
  try { unlinkSync(claimed) } catch {}
}

export function removeDashboardRecord(env: NodeJS.ProcessEnv = process.env, expected?: DashboardRecord): void {
  try {
    const taken = takeDashboardFile(env)
    if (taken === null) return
    if (expected !== undefined) {
      const current = taken.record
      if (current === null || current.pid !== expected.pid || current.port !== expected.port || current.token !== expected.token) {
        restoreDashboardFile(taken.claimed, env)
        return
      }
    }
    rmSync(taken.claimed, { force: true })
  } catch {}
}

function writeDashboardRecord(record: DashboardRecord, env: NodeJS.ProcessEnv): void {
  const dir = prepareDashboardDir(env)
  if (dir === null) throw new Error(`the state directory ${dirname(dashboardFilePath(env))} cannot be made private (not ours, or a link); refusing to keep the dashboard token there`)
  const path = dashboardFilePath(env)
  // Staged under a random name at 0600 in the same directory, then renamed over `ui.json`: a reader never sees half a record, and the rename replaces a link rather than following it.
  const staging = join(dir, `.ui.json.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let fd: number | null = null
  try {
    fd = openSync(staging, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify({ ...record, version: 1 })}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    // Claim the name with a hard link (creates ui.json only for the winner): two dashboards started at the same instant both pass the running check, so the record itself must be the tie-break, or a plain rename would silently let the later writer take over while the earlier kept serving, unfindable.
    try {
      linkSync(staging, path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw new DashboardAlreadyRunningError()
      if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error
      renameSync(staging, path)
      chmodSync(path, 0o600)
      return
    }
    chmodSync(path, 0o600)
    rmSync(staging, { force: true })
  } catch (error) {
    if (fd !== null) { try { closeSync(fd) } catch {} }
    try { rmSync(staging, { force: true }) } catch {}
    throw error
  }
}

function dashboardAnswers(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 2000 }, res => {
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

export async function runningDashboard(env: NodeJS.ProcessEnv = process.env): Promise<DashboardRecord | null> {
  let record = readDashboardRecord(env)
  if (record === null) {
    const taken = takeDashboardFile(env)
    if (taken === null) return null
    if (taken.record === null) {
      rmSync(taken.claimed, { force: true })
      return null
    }
    restoreDashboardFile(taken.claimed, env)
    record = readDashboardRecord(env)
    if (record === null) return null
  }
  if (isVerifiedVajraPid(record.pid, record.procStartTime) && await dashboardAnswers(record.port)) return record
  removeDashboardRecord(env, record)
  return null
}

export function verifiedDashboard(env: NodeJS.ProcessEnv = process.env): DashboardRecord | null {
  const record = readDashboardRecord(env)
  return record !== null && isVerifiedVajraPid(record.pid, record.procStartTime) ? record : null
}

export function dashboardBrowserUrl(record: DashboardRecord): string {
  return `http://127.0.0.1:${record.port}/#${record.token}`
}

export async function stopRunningDashboard(env: NodeJS.ProcessEnv = process.env): Promise<{ stopped: boolean; record: DashboardRecord | null }> {
  const record = verifiedDashboard(env)
  if (record === null) {
    const stale = readDashboardRecord(env)
    if (stale !== null) removeDashboardRecord(env, stale)
    return { stopped: false, record: null }
  }
  try {
    process.kill(record.pid, 'SIGTERM')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      removeDashboardRecord(env, record)
      return { stopped: true, record }
    }
    return { stopped: false, record }
  }
  for (let waited = 0; waited < 10_000 && processLive(record.pid); waited += 100) await delay(100)
  if (processLive(record.pid)) return { stopped: false, record }
  removeDashboardRecord(env, record)
  return { stopped: true, record }
}

export interface UiServer {
  port: number
  /** The port the caller asked for (0 when any free port was acceptable), so a fallback to a following port can be reported instead of hidden. */
  requestedPort: number
  token: string
  browserUrl: string
  close: () => Promise<void>
}

const MAX_BODY = 8 * 1024

// The custom header a logged-in browser sends beside its cookie (see startUiServer): a browser hands a 127.0.0.1 cookie to every port, so the cookie alone can never be enough.
export const DASHBOARD_LOGIN_HEADER = 'x-vajra-dashboard-secret'

class UiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...headers,
  })
  res.end(text)
}

// Built only from the session id, cut to header- and path-safe characters: recorded text is never used here, so a hostile name cannot inject a header line, quote or path separator into Content-Disposition.
export function exportFilename(id: string, format: ExportFormat): string {
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 80)
  const base = cleaned === '' || cleaned === '.' ? 'session' : cleaned
  return `vajra-session-${base}.${format === 'json' ? 'json' : 'md'}`
}

// Larger for the one route that takes lists of models and paths: the longest ones the ceiling accepts, and the confirmation that names them again.
const MAX_HELPERS_BODY = 4 * 1024 * 1024

function readJson(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reject(new UiError(400, 'the request must be JSON'))
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max) {
        if (size - chunk.length <= max) reject(new UiError(400, 'the request is too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object')
        resolve(value as Record<string, unknown>)
      } catch {
        reject(new UiError(400, 'the request is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

const CONTROL_TIMEOUT_MS = 5000
// A folder listing or a bounded activity answer can be larger than the status and network answers this cap
// was first sized for, so the bound is roomy; it still stops a session (or a socket that is not one) from
// making the dashboard buffer without limit.
const CONTROL_MAX_RESPONSE = 1024 * 1024

function callControl(pid: number, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const socketPath = controlSocketPath(pid)
  if (socketPath === null) return Promise.reject(new UiError(409, 'this session has no control socket (the state directory path is too long for one)'))
  return new Promise((resolve, reject) => {
    const unavailable = (): UiError => new UiError(409, 'this session does not answer on its control socket; it may be headless, or started by an older build')
    const req = httpRequest({ socketPath, path, method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, timeout: CONTROL_TIMEOUT_MS }, res => {
      let size = 0
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > CONTROL_MAX_RESPONSE) { req.destroy(); reject(new UiError(502, 'the session answered with too much')); return }
        chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
          resolve({ status: res.statusCode ?? 502, body: parsed as Record<string, unknown> })
        } catch {
          reject(new UiError(502, 'the session answered with something that is not JSON'))
        }
      })
    })
    req.on('timeout', () => { req.destroy(); reject(new UiError(504, 'the session did not answer in time')) })
    req.on('error', () => reject(unavailable()))
    if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
}

// Forwarding is an explicit allowlist, never a pass-through: a request field is checked here (type and
// size) before anything is sent, and a session answer is rebuilt field by field, so an extra or misshapen
// field on either side cannot ride through. Displayed text goes through safe() like every other recorded
// string; the few strings a page sends back as identifiers (a file path, a host) are passed as they are,
// because escaping one would change the name it round-trips to, and the pages write them with textContent.
function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function shownText(value: unknown): string | null {
  return typeof value === 'string' ? safe(value).slice(0, 1024) : null
}

function shownList(value: unknown, max = 200): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value.slice(0, max)) if (typeof item === 'string') out.push(safe(item).slice(0, 1024))
  return out
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function pickChange(value: unknown, pending = false): Record<string, unknown> {
  const change = recordOf(value)
  if (change === null || typeof change.kind !== 'string') {
    return { kind: pending ? 'restart' : 'none', reasons: [], added: [] }
  }
  return { kind: change.kind, reasons: shownList(change.reasons), added: shownList(change.added) }
}

function pickPreview(value: unknown): Record<string, unknown> | null {
  const preview = recordOf(value)
  if (preview === null) return null
  return {
    agent: shownText(preview.agent),
    resume: shownText(preview.resume),
    dropped: shownList(preview.dropped),
    others: shownList(preview.others),
  }
}

function pickOverload(value: unknown): Record<string, unknown> | null {
  const overload = recordOf(value)
  if (overload === null || (overload.level !== 'warning' && overload.level !== 'critical')) return null
  const actsInMs = countOf(overload.actsInMs)
  return {
    level: overload.level,
    why: shownText(overload.why) ?? '',
    ...(actsInMs > 0 ? { actsInMs } : {}),
  }
}

function pickDraftRights(value: unknown): Record<string, boolean> {
  const rights = recordOf(value)
  return {
    read: rights?.read === true,
    write: rights?.write === true,
    delete: rights?.delete === true,
    create: rights?.create === true,
  }
}

// The session's staged (unsaved) file and Git changes, rebuilt field by field like every other
// answer: paths travel as they are (the page writes them with textContent, and escaping one would
// change the name it round-trips to), everything shown is bounded and sanitized, and a Git mode
// outside the two real ones is not offered at all.
function pickDraft(value: unknown): Record<string, unknown> | null {
  const draft = recordOf(value)
  if (draft === null) return null
  const rightsIn = Array.isArray(draft.rights) ? draft.rights : []
  const rights: Record<string, unknown>[] = []
  for (const item of rightsIn.slice(0, 1000)) {
    const entry = recordOf(item)
    if (entry === null || typeof entry.path !== 'string') continue
    rights.push({
      path: entry.path,
      isDir: entry.isDir === true,
      before: pickDraftRights(entry.before),
      after: pickDraftRights(entry.after),
    })
  }
  const gitRecord = recordOf(draft.git)
  const git = gitRecord !== null && (gitRecord.from === 'read-only' || gitRecord.from === 'commit') && (gitRecord.to === 'read-only' || gitRecord.to === 'commit')
    ? { from: gitRecord.from, to: gitRecord.to }
    : null
  if (rights.length === 0 && git === null) return null
  return {
    rights,
    git,
    reasons: shownList(draft.reasons, 20),
    conflict: shownText(draft.conflict),
  }
}

const DELEGATION_WHAT = new Set(['agent', 'model', 'read', 'write', 'host', 'minutes', 'runs', 'day-runs', 'day-minutes'])

// The person approves what is shown here, so nothing is cut short: a request that cannot be shown whole is not offered at all.
function pickDelegation(value: unknown): Record<string, unknown> | null {
  const pending = recordOf(value)
  const request = recordOf(pending?.request)
  if (pending === null || request === null || !Array.isArray(pending.beyond)) return null
  const texts = (list: unknown): string[] | null => (Array.isArray(list) && list.length <= 200 && list.every(item => typeof item === 'string' && item.length <= 1024) ? list.map(item => safe(item as string)) : null)
  const read = texts(request.read)
  const write = texts(request.write)
  const hosts = texts(request.hosts)
  const { id, digest, commit } = pending
  const { task, agent, model, minutes } = request
  if (read === null || write === null || hosts === null || typeof minutes !== 'number') return null
  if (typeof id !== 'string' || !/^[0-9a-f]{1,64}$/.test(id) || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(commit)) return null
  if (typeof task !== 'string' || task.length > 64 * 1024 || typeof agent !== 'string' || typeof model !== 'string' || agent.length > 200 || model.length > 200) return null
  const beyond: { what: string; value: string }[] = []
  for (const item of pending.beyond) {
    const entry = recordOf(item)
    if (entry === null || typeof entry.what !== 'string' || !DELEGATION_WHAT.has(entry.what) || typeof entry.value !== 'string' || entry.value.length > 1024) return null
    beyond.push({ what: entry.what, value: safe(entry.value) })
  }
  if (beyond.length === 0) return null
  return { id, digest, commit, beyond, task: task.replace(/[^\n\t]+/g, part => safe(part)), agent: safe(agent), model: safe(model), read, write, hosts, minutes }
}

function pickTyped(value: unknown): Record<string, unknown> {
  const typed = recordOf(value)
  return { allowWrite: shownList(typed?.allowWrite, 500), allowDelete: shownList(typed?.allowDelete, 500), denyRead: shownList(typed?.denyRead, 500) }
}

const HELPER_ID = /^[0-9a-f]{12}$/

// For watching only, so what is too long is cut and what is malformed left out.
function pickHelpers(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  const number = (one: unknown): number | null => (typeof one === 'number' && Number.isFinite(one) ? one : null)
  const words = (one: unknown, max: number): string => (typeof one === 'string' ? safe(one.slice(0, max)) : '')
  return value.slice(0, 20).flatMap(item => {
    const helper = recordOf(item)
    const startedAt = number(helper?.startedAt)
    if (helper === null || typeof helper.id !== 'string' || !HELPER_ID.test(helper.id) || startedAt === null) return []
    const outcome = recordOf(helper.outcome)
    return [{
      id: helper.id, agent: words(helper.agent, 40), model: words(helper.model, 200), task: words(helper.task, 200),
      minutes: number(helper.minutes), startedAt, endedAt: number(helper.endedAt), stopping: helper.stopping === true,
      outcome: outcome === null ? null : { ok: outcome.kind === 'ok', message: words(outcome.message, 1000) },
      log: (Array.isArray(helper.log) ? helper.log.slice(-100) : []).flatMap(entry => {
        const at = number(recordOf(entry)?.at)
        return at === null ? [] : [{ at, text: words(recordOf(entry)?.text, 400) }]
      }),
    }]
  })
}

function pickStatus(body: Record<string, unknown>): Record<string, unknown> {
  const pending = body.pending === true
  return {
    project: shownText(body.project),
    git: typeof body.git === 'string' ? body.git : 'read-only',
    pending,
    change: pickChange(body.change, pending),
    preview: pickPreview(body.preview),
    draft: pickDraft(body.draft),
    agent: shownText(body.agent),
    problem: shownText(body.problem),
    overload: pickOverload(body.overload),
    typed: pickTyped(body.typed),
    delegation: pickDelegation(body.delegation),
    helpersOn: body.helpersOn === true,
    helpers: pickHelpers(body.helpers),
  }
}

function pickNetworkPolicy(value: unknown): Record<string, unknown> | null {
  const policy = recordOf(value)
  if (policy === null || typeof policy.mode !== 'string') return null
  return {
    mode: policy.mode,
    presets: shownList(policy.presets, 500),
    allow: shownList(policy.allow, 500),
    effective: shownList(policy.effective, 1000),
  }
}

function pickDenials(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  const out: Record<string, unknown>[] = []
  for (const item of value.slice(0, 200)) {
    const denial = recordOf(item)
    if (denial === null) continue
    out.push({
      host: typeof denial.host === 'string' ? denial.host.slice(0, 1024) : '',
      port: countOf(denial.port),
      target: typeof denial.target === 'string' ? denial.target.slice(0, 1024) : '',
      kind: denial.kind === 'failed' ? 'failed' : 'denied',
      reason: shownText(denial.reason) ?? '',
      count: countOf(denial.count),
      lastSeen: countOf(denial.lastSeen),
      offerable: denial.offerable === true,
    })
  }
  return out
}

function pickNetwork(body: Record<string, unknown>): Record<string, unknown> {
  const confirm = recordOf(body.confirm)
  return {
    applied: pickNetworkPolicy(body.applied),
    learning: body.learning === true,
    pending: pickNetworkPolicy(body.pending),
    problem: shownText(body.problem),
    denials: pickDenials(body.denials),
    confirm: {
      open: confirm !== null && typeof confirm.open === 'string' ? confirm.open : '',
      restricted: confirm !== null && typeof confirm.restricted === 'string' ? confirm.restricted : '',
    },
  }
}

// The Settings answer rebuilt from the registry's own text and the session's few dynamic fields. A session never supplies a label,
// description or confirmation sentence: those come from this build's registry, so a hostile answer cannot put words in them,
// and every value and source is checked against what the registry allows.
function pickSettings(body: Record<string, unknown>): Record<string, unknown> {
  const rows = Array.isArray(body.settings) ? body.settings : []
  const scalar = (name: SettingName, value: unknown): SettingValue | null => {
    try { return parseSettingValue(name, value) } catch { return null }
  }
  const source = (value: unknown): SettingSource | null => (typeof value === 'string' && value in SOURCE_TEXT ? (value as SettingSource) : null)
  const settings: Record<string, unknown>[] = []
  for (const item of rows.slice(0, 32)) {
    const row = recordOf(item)
    if (row === null || !isSettingName(row.name)) continue
    const def = settingDef(row.name)
    const value = scalar(def.name, row.value)
    const applied = scalar(def.name, row.applied)
    const fallback = scalar(def.name, row.fallback)
    const decided = source(row.source)
    const fallbackSource = source(row.fallbackSource)
    if (value === null || applied === null || fallback === null || decided === null || fallbackSource === null) continue
    const layers: Record<string, SettingValue> = {}
    const given = recordOf(row.layers)
    for (const layer of SETTING_LAYERS) {
      const layerValue = given === null || given[layer] === undefined ? null : scalar(def.name, given[layer])
      if (layerValue !== null) layers[layer] = layerValue
    }
    settings.push({
      name: def.name,
      label: def.label,
      description: def.description,
      type: def.type,
      choices: def.values.map(choice => ({ value: choice, confirm: def.loosens(choice), notDefault: def.notDefault(choice) })),
      value,
      source: decided,
      sourceText: SOURCE_TEXT[decided],
      from: shownText(row.from),
      layers,
      overridden: row.overridden === true,
      fallback,
      fallbackSource,
      fallbackSourceText: SOURCE_TEXT[fallbackSource],
      applied,
      pendingRestart: row.pendingRestart === true,
      apply: def.apply,
      liveNote: def.liveNote ?? null,
      wired: def.wired,
      note: def.placeholderNote ?? null,
    })
  }
  return { settings, pendingRestart: body.pendingRestart === true }
}

function pickActivity(body: Record<string, unknown>): Record<string, unknown> {
  if (body.running !== true) return { running: false }
  const hostsIn = Array.isArray(body.hosts) ? body.hosts : []
  const hosts: Record<string, unknown>[] = []
  for (const item of hostsIn.slice(0, 100)) {
    const host = recordOf(item)
    if (host === null) continue
    hosts.push({
      host: typeof host.host === 'string' ? safe(host.host).slice(0, 1024) : '',
      port: countOf(host.port),
      target: typeof host.target === 'string' ? safe(host.target).slice(0, 1024) : '',
      allowed: countOf(host.allowed),
      denied: countOf(host.denied),
      failed: countOf(host.failed),
      reason: shownText(host.reason),
      offerable: host.offerable === true,
      sent: bytesOf(host.sent),
      received: bytesOf(host.received),
    })
  }
  const changes = recordOf(body.changes)
  // A blocked file's path travels as it is (the page writes it with textContent and sends it
  // back as the identifier the session matches its record against); its rule and fix are shown.
  const blockedIn = Array.isArray(body.blockedFiles) ? body.blockedFiles : []
  const blockedFiles: Record<string, unknown>[] = []
  for (const item of blockedIn.slice(0, 100)) {
    const entry = recordOf(item)
    if (entry === null) continue
    blockedFiles.push({
      path: typeof entry.path === 'string' ? entry.path.slice(0, 1024) : '',
      op: typeof entry.op === 'string' ? entry.op.slice(0, 64) : '',
      kind: typeof entry.kind === 'string' ? entry.kind.slice(0, 64) : '',
      count: countOf(entry.count),
      rule: shownText(entry.rule),
      fix: shownText(entry.fix),
      offerable: entry.offerable === true && entry.kind === 'refused',
    })
  }
  const shownPaths = (value: unknown): string[] => shownList(value, 100)
  const commands = recordOf(body.commands)
  const programsIn = commands !== null && Array.isArray(commands.programs) ? commands.programs : []
  const sources = recordOf(body.sources)
  const omitted = recordOf(body.omitted)
  const omittedCount = (name: string): number => (omitted === null ? 0 : countOf(omitted[name]))
  return {
    running: true,
    sessionId: shownText(body.sessionId) ?? '',
    agent: shownText(body.agent),
    network: body.network === 'restricted' || body.network === 'learning' ? body.network : 'open',
    traced: body.traced === true,
    sources: {
      net: sources?.net === true,
      exec: sources?.exec === true,
      files: sources?.files === true,
      changes: sources?.changes === true,
    },
    hosts,
    changes: {
      created: shownPaths(changes?.created),
      modified: shownPaths(changes?.modified),
      deleted: shownPaths(changes?.deleted),
    },
    commands: {
      total: commands === null ? 0 : countOf(commands.total),
      lines: commands === null ? [] : shownList(commands.lines, 100),
      programs: programsIn.slice(0, 50).flatMap(item => {
        const program = recordOf(item)
        return program === null ? [] : [{ name: shownText(program.name) ?? '', count: countOf(program.count) }]
      }),
    },
    notes: shownList(body.notes, 50),
    blockedFiles,
    truncated: body.truncated === true,
    omitted: {
      hosts: omittedCount('hosts'),
      created: omittedCount('created'),
      modified: omittedCount('modified'),
      deleted: omittedCount('deleted'),
      commands: omittedCount('commands'),
      notes: omittedCount('notes'),
      blockedFiles: Math.max(omittedCount('blockedFiles'), blockedIn.length - blockedFiles.length),
    },
  }
}

function pickRights(value: unknown): Record<string, unknown> {
  const rights = recordOf(value)
  return {
    read: rights?.read === true,
    write: rights?.write === true,
    delete: rights?.delete === true,
    create: rights?.create === true,
  }
}

// The explicit rules list for the Files tab summary: every path and right is rebuilt field by
// field, with any extra field or unexpected type dropped, and the path itself travels as a bounded
// plain string (written with textContent by the page).
function pickRules(body: Record<string, unknown>): Record<string, unknown> {
  const rulesIn = Array.isArray(body.rules) ? body.rules : []
  const rules: Record<string, unknown>[] = []
  for (const item of rulesIn.slice(0, 5000)) {
    const rule = recordOf(item)
    if (rule === null || typeof rule.path !== 'string' || rule.path.length > 4096) continue
    rules.push({ path: rule.path, isDir: rule.isDir === true, rights: pickRights(rule.rights) })
  }
  return { default: pickRights(body.default), rules }
}

function pickList(body: Record<string, unknown>): Record<string, unknown> {
  const entriesIn = Array.isArray(body.entries) ? body.entries : []
  const entries: Record<string, unknown>[] = []
  for (const item of entriesIn.slice(0, 5000)) {
    const entry = recordOf(item)
    if (entry === null || typeof entry.name !== 'string' || typeof entry.path !== 'string') continue
    const rights = recordOf(entry.rights)
    entries.push({
      name: entry.name,
      path: entry.path,
      isDir: entry.isDir === true,
      rights: {
        read: rights?.read === true,
        write: rights?.write === true,
        delete: rights?.delete === true,
        create: rights?.create === true,
      },
      source: typeof entry.source === 'string' ? entry.source : 'default',
      locked: shownText(entry.locked),
      createLocked: shownText(entry.createLocked),
      expandable: entry.expandable === true,
    })
  }
  return {
    entries,
    ...(typeof body.create === 'boolean' ? { create: body.create } : {}),
    ...(typeof body.read === 'boolean' ? { read: body.read } : {}),
  }
}

function pickFind(body: Record<string, unknown>): Record<string, unknown> {
  const matchesIn = Array.isArray(body.matches) ? body.matches : []
  const matches: Record<string, unknown>[] = []
  for (const item of matchesIn.slice(0, 200)) {
    const match = recordOf(item)
    if (match === null || typeof match.path !== 'string' || match.path === '' || match.path.length > 4096) continue
    matches.push({ path: match.path, isDir: match.isDir === true })
  }
  const foldersIn = recordOf(body.folders) ?? {}
  // No prototype, so a folder named __proto__ is just another key.
  const folders: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(foldersIn).slice(0, 2000)) {
    if (key === '' || key.length > 4096) continue
    folders[key] = pickList({ entries: foldersIn[key] }).entries
  }
  return { matches, folders, truncated: body.truncated === true }
}

function sessionError(status: number, body: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
  const text = typeof body.error === 'string' && body.error !== '' ? body.error : 'the session could not answer that request'
  return { status, body: { error: safe(text) } }
}

function pickPostAnswer(answer: { status: number; body: Record<string, unknown> }): { status: number; body: Record<string, unknown> } {
  if (typeof answer.body.error === 'string') return sessionError(answer.status, answer.body)
  if (answer.status < 200 || answer.status >= 300) return sessionError(answer.status, answer.body)
  const out: Record<string, unknown> = { ok: answer.body.ok === true }
  if ('live' in answer.body) out.live = answer.body.live === true
  if ('restarted' in answer.body) out.restarted = answer.body.restarted === true
  if ('saved' in answer.body) out.saved = answer.body.saved === true
  const network = pickNetworkPolicy(answer.body.network)
  if (network !== null) out.network = network
  return { status: answer.status, body: out }
}

function requiredString(body: Record<string, unknown>, name: string, max: number): string {
  const value = body[name]
  if (typeof value !== 'string') throw new UiError(400, `"${name}" must be a string`)
  if (value.length > max) throw new UiError(400, `"${name}" is too long`)
  return value
}

function requiredBool(body: Record<string, unknown>, name: string): boolean {
  const value = body[name]
  if (typeof value !== 'boolean') throw new UiError(400, `"${name}" must be true or false`)
  return value
}

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServer> {
  const wantedPort = options.port ?? 0
  if (!Number.isInteger(wantedPort) || wantedPort < 0 || wantedPort > 65535) {
    throw new Error(`the dashboard port must be a whole number from 0 to 65535, not ${String(wantedPort)}`)
  }
  if (options.idleExitSeconds !== undefined && (!Number.isInteger(options.idleExitSeconds) || options.idleExitSeconds < 1)) {
    throw new Error('the dashboard idle exit must be a positive whole number of seconds')
  }
  const viewerRecentMs = options.viewerRecentMs ?? VIEWER_RECENT_MS
  if (!Number.isFinite(viewerRecentMs) || viewerRecentMs <= 0) {
    throw new Error('the dashboard viewer window must be a positive number of milliseconds')
  }
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  // The browser login's signing key is made with the run and dies with it: it is never written anywhere, and close() below wipes this buffer. Both login values are derived from it (never stored), so every login to this run hands out the same pair and a second tab cannot log the first out, while the previous run's pair is worthless to the next.
  const signingKey = randomBytes(32)
  const deriveLoginValue = (purpose: string, valuePort: number): string =>
    createHmac('sha256', signingKey).update(`vajra-dashboard-${purpose}-v1:${valuePort}`).digest('base64url')
  const loginHeaderValue = (valuePort: number): string => deriveLoginValue('header', valuePort)
  const loginCookieValue = (valuePort: number): string => `1.${deriveLoginValue('cookie', valuePort)}`
  const loginCookieName = (valuePort: number): string => `vajra-ui-${valuePort}`
  let port = wantedPort
  // The last authenticated request that was not the viewers route itself: a tab asks that route precisely to learn whether anyone is viewing, so counting it would make every such question its own answer.
  let lastApiAt: number | null = null
  // When a session was last seen running, or a viewer last arrived, whichever is later: the idle exit counts from there, so a session that ends after the last viewer still gets its full quiet period afterwards.
  let lastBusyAt = Date.now()
  const viewerRecent = (): boolean => lastApiAt !== null && Date.now() - lastApiAt < viewerRecentMs

  const sameOrigin = (req: IncomingMessage): boolean => {
    if (req.headers.host !== `127.0.0.1:${port}`) return false
    const origin = req.headers.origin
    return origin === undefined || origin === `http://127.0.0.1:${port}`
  }
  const secretEqual = (given: string, wanted: string): boolean => {
    const givenBuffer = Buffer.from(given)
    const wantedBuffer = Buffer.from(wanted)
    return givenBuffer.length === wantedBuffer.length && timingSafeEqual(givenBuffer, wantedBuffer)
  }
  // The CLI's own calls (the viewers route, tests and scripts) keep using the bearer token.
  const hasToken = (req: IncomingMessage): boolean => secretEqual(req.headers.authorization ?? '', expected.toString())
  const cookieValueOf = (req: IncomingMessage): string => {
    const header = req.headers.cookie
    const text = Array.isArray(header) ? header.join('; ') : header ?? ''
    const name = `${loginCookieName(port)}=`
    for (const part of text.split(';')) {
      const trimmed = part.trim()
      if (trimmed.startsWith(name)) return trimmed.slice(name.length)
    }
    return ''
  }
  // A browser request needs both halves: the signed cookie (which any other loopback server the person visits also receives, because cookies are not port-scoped) and the derived secret only this dashboard's page holds, in a custom header a cross-origin request cannot silently add. Both are compared before either is trusted.
  const hasBrowserLogin = (req: IncomingMessage): boolean => {
    const cookieOk = secretEqual(cookieValueOf(req), loginCookieValue(port))
    const givenHeader = req.headers[DASHBOARD_LOGIN_HEADER]
    const headerOk = secretEqual(Array.isArray(givenHeader) ? givenHeader[0] ?? '' : givenHeader ?? '', loginHeaderValue(port))
    return cookieOk && headerOk
  }
  const authorized = (req: IncomingMessage): boolean => hasToken(req) || hasBrowserLogin(req)

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!sameOrigin(req)) return send(res, 403, { error: 'wrong host or origin' })
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)

    if (req.method === 'GET' && url.pathname === '/') {
      const nonce = randomBytes(16).toString('base64')
      return send(res, 200, renderUiPage(nonce), {
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' })
    // The one exchange: the fragment token arrives as a bearer token, is checked like every other credential, and is then forgotten by the page — afterwards the browser carries the signed cookie plus the derived secret below instead. The body is bounded exactly as every other JSON route's is.
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (!hasToken(req)) return send(res, 401, { error: 'missing or wrong token' })
      try {
        await readJson(req)
      } catch (error) {
        if (error instanceof UiError) return send(res, error.status, { error: safe(error.message) })
        return send(res, 500, { error: 'internal error' })
      }
      lastApiAt = Date.now()
      lastBusyAt = lastApiAt
      const cookie = `${loginCookieName(port)}=${loginCookieValue(port)}; HttpOnly; Secure; SameSite=Strict; Path=/api`
      return send(res, 200, { ok: true, secret: loginHeaderValue(port) }, { 'Set-Cookie': cookie })
    }
    if (!authorized(req)) return send(res, 401, { error: 'missing or wrong token' })
    const viewersRoute = req.method === 'GET' && url.pathname === '/api/viewers'
    if (!viewersRoute) {
      lastApiAt = Date.now()
      lastBusyAt = lastApiAt
    }

    try {
      const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(url.pathname)
      const removeMatch = /^\/api\/sessions\/([^/]+)\/remove$/.exec(url.pathname)
      const restartMatch = /^\/api\/sessions\/([^/]+)\/restart$/.exec(url.pathname)
      const controlMatch = /^\/api\/sessions\/([^/]+)\/control(?:\/(.*))?$/.exec(url.pathname)
      const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(url.pathname)
      const detailMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname)
      const defaultsMatch = /^\/api\/sessions\/([^/]+)\/defaults$/.exec(url.pathname)

      if (viewersRoute) {
        return send(res, 200, { recent: viewerRecent() })
      }
      // Stopping the dashboard is the page's own version of `vajra ui --stop`: behind the same
      // authentication and Host/Origin checks as every other state-changing route, it answers the
      // caller, then closes this server and removes its record so watchDashboard leaves it stopped.
      if (req.method === 'POST' && url.pathname === '/api/dashboard/stop') {
        await readJson(req)
        send(res, 200, { ok: true })
        res.once('finish', () => {
          setImmediate(() => {
            void close().then(() => {
              try { options.onStop?.() } catch {}
            })
          })
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return send(res, 200, listUiSessions())
      }
      // Helpers for sessions yet to start. The project is the one a listed session ran in, never a path the page types, as for the other defaults.
      if (url.pathname === '/api/helpers' || url.pathname === '/api/helpers/models') {
        const projectOf = (id: unknown): string | null => {
          if (id === null || id === undefined || id === '') return null
          if (typeof id !== 'string') throw new UiError(400, '"session" must be a session id')
          let project: unknown
          try { project = findUiSession(id).meta.project } catch { throw new UiError(404, 'no session has that id') }
          if (typeof project !== 'string' || project === '') throw new UiError(409, 'this session has no recorded project')
          return project
        }
        try {
          if (req.method === 'GET' && url.pathname === '/api/helpers') return send(res, 200, helpersView(projectOf(url.searchParams.get('session'))))
          if (req.method === 'GET') {
            const agent = url.searchParams.get('agent') ?? ''
            if (!Object.hasOwn(HELPER_ADAPTERS, agent)) throw new UiError(400, 'that agent cannot be a helper')
            return send(res, 200, { models: await listModels(agent as AgentName) })
          }
          if (req.method === 'POST' && url.pathname === '/api/helpers') {
            const body = await readJson(req, MAX_HELPERS_BODY)
            if (!isHelperMain(body.main)) throw new UiError(400, '"main" must be claude, opencode or codex')
            if (body.value === undefined) throw new UiError(400, '"value" must be the choices, or null to clear them')
            const confirm = saveHelpers({ main: body.main, project: projectOf(body.session), value: body.value, confirm: body.confirm })
            return send(res, 200, confirm === null ? { ok: true } : { ok: false, confirm: safe(confirm) })
          }
        } catch (error) {
          if (error instanceof DelegateError || error instanceof PolicyFileError || error instanceof SettingsError) throw new UiError(400, error.message)
          throw error
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/system') {
        return send(res, 200, await collectSystemSnapshot())
      }
      if (req.method === 'GET' && exportMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(exportMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        const formatParam = url.searchParams.get('format') ?? 'md'
        if (formatParam !== 'md' && formatParam !== 'json') {
          return send(res, 400, { error: '"format" must be "md" or "json"' })
        }
        const format: ExportFormat = formatParam
        let session
        try {
          session = findUiSession(id)
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) {
            return send(res, 404, { error: safe(error.message) })
          }
          throw error
        }
        const content = sessionExport(session.meta.id, format)
        res.writeHead(200, {
          'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${exportFilename(session.meta.id, format)}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': `default-src 'none'`,
        })
        res.end(content)
        return
      }
      if (req.method === 'GET' && detailMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(detailMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        try {
          return send(res, 200, getUiSession(id))
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) {
            return send(res, 404, { error: safe(error.message) })
          }
          throw error
        }
      }
      if (req.method === 'POST' && stopMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(stopMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        const body = await readJson(req)
        const force = body.force === undefined ? false : body.force
        if (typeof force !== 'boolean') throw new UiError(400, '"force" must be true or false')
        let session
        try {
          session = findUiSession(id)
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) {
            return send(res, 404, { error: safe(error.message) })
          }
          throw error
        }
        const result = await stopSession(session, force)
        if (!result.ok) return send(res, 409, { error: safe(result.message) })
        return send(res, 200, { ok: true, message: safe(result.message) })
      }
      if (req.method === 'POST' && removeMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(removeMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        await readJson(req)
        // Only the exact id shape is accepted, so the id can never be a traversal or a prefix naming another record.
        if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id)) return send(res, 400, { error: 'bad session id' })
        // Removal re-checks liveness here, at removal time: what the page claims about a session is not evidence it has finished.
        const result = removeSessionRecord(id)
        if (!result.ok) {
          if (result.reason === 'not-found') return send(res, 404, { error: safe(result.message) })
          if (result.reason === 'bad-id') return send(res, 400, { error: safe(result.message) })
          return send(res, 409, { error: safe(result.message) })
        }
        return send(res, 200, { ok: true, message: safe(result.message) })
      }
      if (controlMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(controlMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        let session
        try {
          session = findUiSession(id)
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) {
            return send(res, 404, { error: safe(error.message) })
          }
          throw error
        }
        const refused = controlRefusal(session)
        if (refused !== null) return send(res, 409, { error: safe(refused) })
        const action = controlMatch[2] ?? ''
        const pid = session.meta.pid
        // The combined answer first offered is kept: it is what an older page asks for, and its fields are
        // rebuilt by the same pickers as the separate routes below.
        if (req.method === 'GET' && action === '') {
          const [status, network] = await Promise.all([callControl(pid, 'GET', '/api/status'), callControl(pid, 'GET', '/api/network')])
          if (status.status !== 200) { const failed = sessionError(status.status, status.body); return send(res, failed.status, failed.body) }
          if (network.status !== 200) { const failed = sessionError(network.status, network.body); return send(res, failed.status, failed.body) }
          const pickedStatus = pickStatus(status.body)
          const pickedNetwork = pickNetwork(network.body)
          return send(res, 200, {
            available: true,
            change: pickedStatus.change,
            preview: pickedStatus.preview,
            draft: pickedStatus.draft,
            problem: pickedStatus.problem,
            denials: pickedNetwork.denials,
            applied: pickedNetwork.applied,
          })
        }
        if (req.method === 'GET' && action === 'status') {
          const answer = await callControl(pid, 'GET', '/api/status')
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickStatus(answer.body))
        }
        if (req.method === 'GET' && action === 'activity') {
          const answer = await callControl(pid, 'GET', '/api/activity')
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickActivity(answer.body))
        }
        if (req.method === 'GET' && action === 'network') {
          const answer = await callControl(pid, 'GET', '/api/network')
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickNetwork(answer.body))
        }
        if (req.method === 'GET' && action === 'list') {
          // Only the path is taken from the query, re-encoded on the way out: any other parameter a caller
          // adds is dropped here, and the session still judges the path itself.
          const rel = url.searchParams.get('path') ?? ''
          if (rel.length > 4096) throw new UiError(400, '"path" is too long')
          const answer = await callControl(pid, 'GET', `/api/list?path=${encodeURIComponent(rel)}`)
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickList(answer.body))
        }
        if (req.method === 'GET' && action === 'find') {
          // Only the search text is taken from the query, re-encoded on the way out, and the answer is
          // rebuilt field by field like a list answer; the session judges the text itself.
          const q = url.searchParams.get('q') ?? ''
          if (q.length > 200) throw new UiError(400, '"q" is too long')
          const answer = await callControl(pid, 'GET', `/api/find?q=${encodeURIComponent(q)}`)
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickFind(answer.body))
        }
        if (req.method === 'GET' && action === 'rules') {
          // Read-only summary of the session's explicit rules: the same forwarded allowlist as list,
          // and the session itself judges what is in its pending policy.
          const answer = await callControl(pid, 'GET', '/api/rules')
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickRules(answer.body))
        }
        if (req.method === 'POST' && action === 'rights') {
          const body = await readJson(req)
          const forwarded = {
            path: requiredString(body, 'path', 4096),
            isDir: requiredBool(body, 'isDir'),
            read: requiredBool(body, 'read'),
            write: requiredBool(body, 'write'),
            delete: requiredBool(body, 'delete'),
            create: body.create === undefined ? false : requiredBool(body, 'create'),
          }
          const answer = await callControl(pid, 'POST', '/api/rights', forwarded)
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'git') {
          const body = await readJson(req)
          const git = requiredString(body, 'git', 32)
          if (git !== 'read-only' && git !== 'commit') throw new UiError(400, '"git" must be "read-only" or "commit"')
          const answer = await callControl(pid, 'POST', '/api/git', { git })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        // Staging a file or Git change writes nothing: the session holds it until the reviewed
        // batch is saved. The fields are checked here exactly as the saving routes' are.
        if (req.method === 'POST' && action === 'draft/rights') {
          const body = await readJson(req)
          const forwarded = {
            path: requiredString(body, 'path', 4096),
            isDir: requiredBool(body, 'isDir'),
            read: requiredBool(body, 'read'),
            write: requiredBool(body, 'write'),
            delete: requiredBool(body, 'delete'),
            create: body.create === undefined ? false : requiredBool(body, 'create'),
          }
          const answer = await callControl(pid, 'POST', '/api/draft/rights', forwarded)
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'draft/allow-denied') {
          // Only the recorded path and operation travel: whether that attempt was really denied
          // to this shell, and what staging it would mean, are judged by the session itself.
          const body = await readJson(req)
          const forwarded = {
            path: requiredString(body, 'path', 4096),
            op: requiredString(body, 'op', 64),
          }
          const answer = await callControl(pid, 'POST', '/api/draft/allow-denied', forwarded)
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'draft/git') {
          const body = await readJson(req)
          const git = requiredString(body, 'git', 32)
          if (git !== 'read-only' && git !== 'commit') throw new UiError(400, '"git" must be "read-only" or "commit"')
          const answer = await callControl(pid, 'POST', '/api/draft/git', { git })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'draft/discard') {
          await readJson(req)
          const answer = await callControl(pid, 'POST', '/api/draft/discard', {})
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'draft/save') {
          await readJson(req)
          const answer = await callControl(pid, 'POST', '/api/draft/save', {})
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && (action === 'allow' || action === 'network/allow-denied')) {
          const body = await readJson(req)
          const host = requiredString(body, 'host', 512)
          const answer = await callControl(pid, 'POST', '/api/network/allow-denied', { host })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'network/allow') {
          const body = await readJson(req)
          const host = requiredString(body, 'host', 512)
          const answer = await callControl(pid, 'POST', '/api/network/allow', { host })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'network/remove') {
          const body = await readJson(req)
          const host = requiredString(body, 'host', 512)
          const answer = await callControl(pid, 'POST', '/api/network/remove', { host })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'delegation') {
          const body = await readJson(req)
          const forwarded = { id: requiredString(body, 'id', 64), digest: requiredString(body, 'digest', 64), allow: requiredBool(body, 'allow') }
          const answer = await callControl(pid, 'POST', '/api/delegation', forwarded)
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'helper-stop') {
          const id = requiredString(await readJson(req), 'id', 64)
          const picked = pickPostAnswer(await callControl(pid, 'POST', '/api/helper-stop', { id }))
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'helpers-off') {
          await readJson(req)
          const picked = pickPostAnswer(await callControl(pid, 'POST', '/api/helpers-off', {}))
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'POST' && action === 'network/mode') {
          const body = await readJson(req)
          const mode = requiredString(body, 'mode', 32)
          if (mode !== 'open' && mode !== 'restricted') throw new UiError(400, '"mode" must be "open" or "restricted"')
          const confirm = requiredString(body, 'confirm', 4096)
          const answer = await callControl(pid, 'POST', '/api/network/mode', { mode, confirm })
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        if (req.method === 'GET' && action === 'settings') {
          const answer = await callControl(pid, 'GET', '/api/settings')
          if (answer.status !== 200) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, pickSettings(answer.body))
        }
        if (req.method === 'POST' && action === 'settings') {
          // Only a registered name and a value the registry accepts (or null, to clear this session's own choice) travel; the session checks them again and judges the confirmation.
          const body = await readJson(req)
          const name = checkSettingName(requiredString(body, 'name', 64))
          const forwarded: Record<string, unknown> = { name }
          if (body.value === null) forwarded.value = null
          else {
            forwarded.value = parseSettingValue(name, body.value)
            if (body.confirm !== undefined) forwarded.confirm = requiredString(body, 'confirm', 1024)
          }
          const answer = await callControl(pid, 'POST', '/api/settings', forwarded)
          if (answer.status < 200 || answer.status >= 300) { const failed = sessionError(answer.status, answer.body); return send(res, failed.status, failed.body) }
          return send(res, 200, { ok: true, live: answer.body.live === true, ...pickSettings(answer.body) })
        }
        if (req.method === 'POST' && action === 'apply') {
          await readJson(req)
          const answer = await callControl(pid, 'POST', '/api/apply', {})
          const picked = pickPostAnswer(answer)
          return send(res, picked.status, picked.body)
        }
        return send(res, 404, { error: 'not found' })
      }
      // Defaults for new sessions, written by this process (which runs as the developer, outside any session): the project's own, in the state directory, or the global ones in the user configuration. The project is the one the named session ran in, never a path the page types, so a request cannot reach another project's defaults by guessing a name.
      if (req.method === 'POST' && defaultsMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(defaultsMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        const body = await readJson(req)
        const scope = requiredString(body, 'scope', 16)
        if (scope !== 'project' && scope !== 'global') throw new UiError(400, '"scope" must be "project" or "global"')
        const name = checkSettingName(requiredString(body, 'name', 64))
        const value = body.value === null ? null : parseSettingValue(name, body.value)
        // A default that loosens something needs the same confirmation as choosing it for one session, since it will apply to sessions nobody is watching.
        const sentence = value === null ? null : settingDef(name).loosens(value)
        if (sentence !== null && body.confirm !== sentence) throw new UiError(400, `this choice was not confirmed. The confirmation text is: ${sentence}`)
        let session
        try {
          session = findUiSession(id)
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) return send(res, 404, { error: safe(error.message) })
          throw error
        }
        try {
          if (scope === 'project') {
            if (typeof session.meta.project !== 'string' || session.meta.project === '') throw new UiError(409, 'this session has no recorded project, so a project default cannot be set from it')
            writeProjectDefault(activityRoot(), session.meta.project, name, value)
          } else {
            setGlobalDefault(name, value)
          }
        } catch (error) {
          if (error instanceof UiError) throw error
          if (error instanceof SettingsError || error instanceof PolicyFileError) throw new UiError(400, error.message)
          throw error
        }
        return send(res, 200, { ok: true, scope, name })
      }
      if (req.method === 'POST' && restartMatch !== null) {
        let id: string
        try {
          id = decodeURIComponent(restartMatch[1] as string)
        } catch {
          return send(res, 400, { error: 'bad session id' })
        }
        await readJson(req)
        let session
        try {
          session = findUiSession(id)
        } catch (error) {
          if (error instanceof Error && /no session matches|no recorded sessions/.test(error.message)) {
            return send(res, 404, { error: safe(error.message) })
          }
          throw error
        }
        const result = restartSession(session)
        if (!result.ok) return send(res, 409, { error: safe(result.message) })
        return send(res, 200, { ok: true, message: safe(result.message) })
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof UiError) return send(res, error.status, { error: safe(error.message) })
      if (error instanceof SettingsError) return send(res, 400, { error: safe(error.message) })
      return send(res, 500, { error: 'internal error' })
    }
  }

  // A wanted port that is taken (or not ours to use) should not stop the dashboard: try the following ports, then any free port. Any other failure still throws, so a real fault is reported rather than papered over with a different port.
  const candidates: number[] = []
  if (wantedPort === 0) {
    candidates.push(0)
  } else {
    for (let offset = 0; offset < PORT_FALLBACK_TRIES; offset += 1) {
      const candidate = wantedPort + offset
      if (candidate > 65535) break
      candidates.push(candidate)
    }
    candidates.push(0)
  }
  let listening: Server | null = null
  for (const candidate of candidates) {
    const attempt: Server = createServer((req, res) => {
      void handle(req, res).catch(() => {
        if (!res.headersSent) send(res, 500, { error: 'internal error' })
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        attempt.once('error', reject)
        attempt.listen(candidate, '127.0.0.1', resolve)
      })
      listening = attempt
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (candidate !== 0 && (code === 'EADDRINUSE' || code === 'EACCES')) continue
      throw error
    }
  }
  if (listening === null) throw new Error('the dashboard could not be started on any port')
  const server: Server = listening
  port = (server.address() as { port: number }).port
  let record: DashboardRecord | null = null
  if (options.record !== false) {
    const started = procStartTime(process.pid)
    if (started === null) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      throw new Error('cannot read this process start time from /proc; refusing to record the dashboard without it')
    }
    record = { version: 1, pid: process.pid, port, token, procStartTime: started }
    try {
      writeDashboardRecord(record, process.env)
    } catch (error) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      throw error
    }
  }
  const written = record
  let closed = false
  let idleTimer: NodeJS.Timeout | null = null
  const close = (): Promise<void> => new Promise<void>(resolve => {
    if (closed) { resolve(); return }
    closed = true
    if (idleTimer !== null) { clearInterval(idleTimer); idleTimer = null }
    // The signing key dies with this run: wiping it here is what makes a previous run's cookie and header secret refused by the next, rather than a promise in a comment.
    signingKey.fill(0)
    if (written !== null) removeDashboardRecord(process.env, written)
    server.closeAllConnections()
    server.close(() => resolve())
  })
  if (options.idleExitSeconds !== undefined) {
    const idleMs = options.idleExitSeconds * 1000
    const intervalMs = Math.min(1000, Math.max(50, Math.floor(idleMs / 10)))
    idleTimer = setInterval(() => {
      let running: boolean
      try {
        running = listUiSessions().sessions.some(session => session.state === 'running')
      } catch {
        // A record that cannot be read now is not evidence that nothing is running, so the quiet period starts over rather than closing on a guess.
        lastBusyAt = Date.now()
        return
      }
      const now = Date.now()
      if (running) { lastBusyAt = now; return }
      if (now - lastBusyAt >= idleMs) {
        if (idleTimer !== null) { clearInterval(idleTimer); idleTimer = null }
        void close().then(() => {
          try { options.onIdleExit?.() } catch {}
        })
      }
    }, intervalMs)
    idleTimer.unref()
  }
  return {
    port,
    requestedPort: wantedPort,
    token,
    browserUrl: `http://127.0.0.1:${port}/#${token}`,
    close,
  }
}
