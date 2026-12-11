import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { safe } from '../activity/sanitize.js'
import { activityRoot, assertDirCreatable } from '../activity/log.js'
import { controlRefusal, isVerifiedVajraPid, processLive, procStartTime, restartSession, stopSession } from '../cli/session-control.js'
import { request as httpRequest } from 'node:http'
import { controlSocketPath } from '../session/control.js'
import { renderUiPage } from './page.js'
import { findUiSession, getUiSession, listUiSessions } from './data.js'
import { sessionExport, type ExportFormat } from '../activity/export.js'

/**
 * The dashboard server: one loopback page over every recorded session.
 * It copies the control page's protections (`panel/server.ts`,
 * `docs/control-page.md`) because the same threat reaches it: a confined
 * session in open network mode shares the host network and can reach
 * this port, and everything it recorded is untrusted text the page
 * displays. Loopback only, a random token in the URL fragment sent as a
 * Bearer token on every API call, exact Host and Origin checks, a CSP
 * that allows only this page's nonce'd script, `no-store`/`nosniff`,
 * and JSON bodies of at most 8 KiB.
 *
 * Read-only apart from stopping a session, which goes through the same
 * verified stop `vajra stop` uses. The dashboard never changes policy.
 */

export interface UiServerOptions {
  /** Port to listen on; 0 (the default) chooses a free one. */
  port?: number
  /** Record this run in `ui.json` so a second `vajra ui` finds it instead of starting another (the default). `--new` turns this off. */
  record?: boolean
}

/** What a running dashboard leaves in `$XDG_STATE_HOME/vajra/ui.json` so the next `vajra ui` (and `vajra status`) can find it. The token lives here, so the file is 0600 in the private state directory. */
export interface DashboardRecord {
  /** Format version of `ui.json`; absent in records written before it was carried, read as this version. A different version is not trusted (see docs/support.md, "State files and upgrades"). */
  version: 1
  pid: number
  port: number
  token: string
  procStartTime: string
}

export function dashboardFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(activityRoot(env)), 'ui.json')
}

/** Make the state directory holding `ui.json` private, as `prepareControlDir` does for the control sockets: not ours, not a directory, or a link is refused. */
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

/**
 * The `ui.json` record, shape-checked, or null when there is none worth
 * trusting: unreadable, not a plain 0600 file, or a field of the wrong
 * shape. Who the pid is gets checked separately (`isVerifiedVajraPid`).
 */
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
    // A record from a newer format is not guessed at: it is simply not this dashboard's.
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

/** A dashboard that lost the race to record itself: another dashboard's record was already in place. */
export class DashboardAlreadyRunningError extends Error {
  readonly code = 'VAJRA_DASHBOARD_ALREADY_RUNNING'
  constructor() {
    super('another dashboard is already recorded; nothing was started by this run')
  }
}

/**
 * Take `ui.json` out of the way by renaming it aside, so exactly one process
 * holds the name at a time. Comparing the file and then unlinking it by name
 * is not enough: a newer dashboard can win the name between the comparison
 * and the unlink, and would have its record deleted by the loser. Renaming
 * aside first claims whichever file is there; the caller then deletes the
 * claimed file (it is the one it judged) or puts it back with a hard link.
 */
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
  } catch { /* a newer record holds the name now; the claimed one is superseded */ }
  try { unlinkSync(claimed) } catch { /* already gone */ }
}

/** Remove `ui.json`, but only the record given (when one is given): a newer dashboard's file is never another run's to delete. */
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
  } catch { /* already gone */ }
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
    // Claim the name, do not replace whoever holds it. Two dashboards
    // started at the same instant both pass the "is one running?" check
    // (it ran before either wrote a record), so the record itself must be
    // the tie-break: a hard link creates `ui.json` only for the winner,
    // and the loser is told another dashboard already won. A plain rename
    // would let the later writer silently take over the record while the
    // earlier dashboard kept serving, unfindable.
    try {
      linkSync(staging, path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') throw new DashboardAlreadyRunningError()
      if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw error
      // This filesystem has no hard links: fall back to the rename, whose
      // loser-takes-over window the link exists to close.
      renameSync(staging, path)
      chmodSync(path, 0o600)
      return
    }
    chmodSync(path, 0o600)
    rmSync(staging, { force: true })
  } catch (error) {
    if (fd !== null) { try { closeSync(fd) } catch { /* already closed */ } }
    try { rmSync(staging, { force: true }) } catch { /* nothing staged */ }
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

/**
 * The recorded dashboard when it is really still running: its pid is
 * still the same vajra process (owner, command line and start time,
 * as `vajra stop` verifies) and the port answers `GET /` with a 200.
 * A record that fails either check is stale and removed, so the next
 * `vajra ui` starts cleanly instead of trusting a dead or reused pid.
 */
export async function runningDashboard(env: NodeJS.ProcessEnv = process.env): Promise<DashboardRecord | null> {
  let record = readDashboardRecord(env)
  if (record === null) {
    // A file that is not even a well-shaped record is stale too — but take
    // it aside first, so a dashboard that won the name between our read and
    // the removal does not have its fresh record deleted under it.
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

/** The recorded dashboard whose pid still verifies, without asking the port: what `vajra ui --stop` needs before it signals anything. */
export function verifiedDashboard(env: NodeJS.ProcessEnv = process.env): DashboardRecord | null {
  const record = readDashboardRecord(env)
  return record !== null && isVerifiedVajraPid(record.pid, record.procStartTime) ? record : null
}

export function dashboardBrowserUrl(record: DashboardRecord): string {
  return `http://127.0.0.1:${record.port}/#${record.token}`
}

/** SIGTERM the recorded dashboard after the pid check, and wait for it to go. A record that does not verify names nothing to stop. */
export async function stopRunningDashboard(env: NodeJS.ProcessEnv = process.env): Promise<{ stopped: boolean; record: DashboardRecord | null }> {
  const record = verifiedDashboard(env)
  if (record === null) {
    // A record that does not verify is stale; clear it so the next start is clean.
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
  token: string
  /** Where to send the browser: the token is in the fragment, which the browser never sends over HTTP. */
  browserUrl: string
  close: () => Promise<void>
}

const MAX_BODY = 8 * 1024

/** An error that maps to a client status, with the message safe to show (recorded text passes through `safe`). */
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

/**
 * The download name for an export: built only from the session id, cut to
 * header- and path-safe characters. Recorded text (a session name, a
 * project path) is never used here, so a hostile name cannot inject a
 * header line, a quote, or a path separator into `Content-Disposition`;
 * anything outside `[A-Za-z0-9._-]` becomes `-`, runs of dots collapse (no
 * `..` component), and the result is truncated. An id with nothing safe
 * left falls back to `session`.
 */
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

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reject(new UiError(400, 'the request must be JSON'))
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        // Keep reading and throw the rest away, so the reply can still be sent instead of the connection dropping.
        if (size - chunk.length <= MAX_BODY) reject(new UiError(400, 'the request is too large'))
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

/** A session's panel answered on its control socket, or why it did not. Bounded in time and size. */
const CONTROL_TIMEOUT_MS = 5000
const CONTROL_MAX_RESPONSE = 64 * 1024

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

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServer> {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  const wantedPort = options.port ?? 0
  let port = wantedPort

  const sameOrigin = (req: IncomingMessage): boolean => {
    if (req.headers.host !== `127.0.0.1:${port}`) return false
    const origin = req.headers.origin
    return origin === undefined || origin === `http://127.0.0.1:${port}`
  }
  const hasToken = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? '')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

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
    if (!hasToken(req)) return send(res, 401, { error: 'missing or wrong token' })

    try {
      const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(url.pathname)
      const restartMatch = /^\/api\/sessions\/([^/]+)\/restart$/.exec(url.pathname)
      const controlMatch = /^\/api\/sessions\/([^/]+)\/control(?:\/(allow|apply))?$/.exec(url.pathname)
      const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(url.pathname)
      const detailMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname)

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return send(res, 200, listUiSessions())
      }
      if (req.method === 'GET' && exportMatch !== null) {
        // The per-session download the page's export buttons use: exactly
        // what `vajra activity export` renders (src/activity/export.ts does
        // the sanitising and redaction; nothing is re-implemented here),
        // behind the same Host, Origin and token checks as every other
        // /api/ route above. The filename comes from exportFilename, which
        // never uses recorded text.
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
      if (controlMatch !== null) {
        // Act on a running session through its own control socket, after verifying the pid is that session's vajra
        // process. Only a short list is forwarded, and the panel behind it checks every value again.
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
        const action = controlMatch[2]
        if (req.method === 'GET' && action === undefined) {
          const [status, network] = await Promise.all([callControl(session.meta.pid, 'GET', '/api/status'), callControl(session.meta.pid, 'GET', '/api/network')])
          return send(res, 200, {
            available: true,
            change: status.body.change ?? null,
            preview: status.body.preview ?? null,
            problem: status.body.problem ?? null,
            denials: network.body.denials ?? [],
            applied: network.body.applied ?? null,
          })
        }
        if (req.method === 'POST' && action === 'allow') {
          const body = await readJson(req)
          if (typeof body.host !== 'string') throw new UiError(400, '"host" must be a string')
          const answer = await callControl(session.meta.pid, 'POST', '/api/network/allow-denied', { host: body.host })
          return send(res, answer.status, typeof answer.body.error === 'string' ? { error: safe(answer.body.error) } : { ok: answer.body.ok === true, live: answer.body.live === true })
        }
        if (req.method === 'POST' && action === 'apply') {
          await readJson(req)
          const answer = await callControl(session.meta.pid, 'POST', '/api/apply', {})
          return send(res, answer.status, typeof answer.body.error === 'string' ? { error: safe(answer.body.error) } : { ok: answer.body.ok === true, restarted: answer.body.restarted === true, live: answer.body.live === true })
        }
        return send(res, 404, { error: 'not found' })
      }
      if (req.method === 'POST' && restartMatch !== null) {
        // Asks the session to restart, as `vajra restart` does: the same verified signal, and nothing else.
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
      return send(res, 500, { error: 'internal error' })
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal error' })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(wantedPort, '127.0.0.1', resolve)
  })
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
  return {
    port,
    token,
    browserUrl: `http://127.0.0.1:${port}/#${token}`,
    close: () => new Promise<void>(resolve => {
      if (closed) { resolve(); return }
      closed = true
      // Only our own record goes: a `--new` run wrote none, and a record
      // since replaced by a newer dashboard names that one, not this.
      if (written !== null) removeDashboardRecord(process.env, written)
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
