import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { PolicyFileError } from '../guard/project-policy.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import type { NetworkDenial } from '../network/session.js'
import type { ChangeReport } from '../session/change.js'
import type { RestartPreview } from '../session/preview.js'
import { renderPage } from './page.js'
import { boundPanelActivity, boundPanelOverload, loadRunningActivity, runningOverload, type PanelActivity, type PanelOverload } from './activity.js'
import { modeConfirmation, offerableTargets, saveNetworkAllow, saveNetworkMode, summariseDenials } from './network.js'
import { cleanRelative, listFolder, loadPanelPolicy, policyProblem, policyText, RightsError, saveGitMode, saveRights, type PanelPreset, type Rights } from './rights.js'

/**
 * The control page's server. It listens on loopback only, and every API call needs a random token that
 * only the person at the terminal is given (in the printed address, or the browser `--open` opens).
 * The shell shares the machine's network, so it can reach this
 * port; the token, the Host check and the Origin check are what stop it from changing its own rules.
 */

/**
 * What the network section may read from the running shell. It is a plain snapshot
 * callback on purpose: the panel never gets the proxy or the session object, so it
 * cannot close the socket, start a proxy or read anything the proxy did not report.
 */
export interface PanelNetwork {
  /** The policy the running shell was started from, or null before the first shell starts. */
  applied: NetworkPolicy | null
  /** The running proxy's bounded denial log, newest last. */
  denials: readonly NetworkDenial[]
}

export interface PanelOptions {
  projectRoot: string
  /**
   * The in-memory policy the running session uses when the project has no
   * `.vajra.json`. Omitted means `balanced`, the session default; a
   * project's own file always wins over either. The page shows and edits
   * from this policy, so a first edit keeps the rights already running.
   */
  preset?: PanelPreset
  /** The policy text the running shell was started from, to tell whether the file has changed since. */
  appliedPolicy: () => string
  /** The agent that would be resumed by a restart, or null. */
  agent: () => string | null
  /** Called when the person asks to apply the rules. */
  onApply: () => void
  /**
   * What the pending change needs from the running session: nothing, a live network addition, or a restart. Omitted
   * means any difference from the applied text needs a restart, which is what every page did before live edits.
   */
  change?: () => ChangeReport
  /**
   * Apply a live-able change to the running session now and say whether it did. Called after an Allow, so a host the
   * developer approves works on the agent's next attempt with no restart. False means nothing was applied (the change
   * needs a restart, or there is nothing running).
   */
  applyLive?: () => boolean
  /** What a restart would do, for the confirmation: the agent resumed and the other processes that would end. */
  preview?: () => RestartPreview | null
  /**
   * A Unix socket path for the same API with no token: the file's permissions are the authority. It is for the dashboard
   * (`vajra ui`) to act on this session, and it lives in the 0700 state directory the shell cannot see; the caller makes
   * that directory. A stale socket from an earlier life of the same pid is replaced; any other file there is refused.
   */
  controlSocket?: string
  /**
   * False until the shell is up. The page address is printed before the shell starts, and a policy file rewritten
   * while the view is still being laid down is not the file the view pinned, so the start refuses it. Edits wait.
   */
  ready?: () => boolean
  /** Read-only view of the running shell's network state and denials, or null when unavailable. */
  network?: () => PanelNetwork | null
  /**
   * Read-only snapshot of the running session's activity for `/api/activity`,
   * or omitted to read the session's stored activity record (the default, so
   * a real session shows its activity with no extra wiring). A snapshot
   * callback on purpose, like `network`: the panel never gets the log, so it
   * cannot write to it. Whatever a provider returns is bounded again here.
   */
  activity?: () => PanelActivity
  /**
   * Read-only snapshot of the running session's overload level for `/api/status`,
   * or omitted to read the activity record's `meta.overload` (the default, the
   * same record `vajra status` and the dashboard read). Bounded again here.
   */
  overload?: () => PanelOverload | null
}

export interface Panel {
  port: number
  token: string
  /** Where to send the browser: the token is in the fragment, which the browser never sends over HTTP. */
  browserUrl: string
  /** Start answering the page API on a private Unix socket (see `PanelOptions.controlSocket`). Safe to call once the shell is up. */
  listenControl: (socketPath: string) => Promise<void>
  close: () => Promise<void>
}

const MAX_BODY = 8 * 1024

/** Without a classifier every difference needs the restart, as before live edits. */
function fallbackChange(pending: boolean): ChangeReport {
  return pending ? { kind: 'restart', reasons: ['the rules changed'], added: [] } : { kind: 'none', reasons: [], added: [] }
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

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reject(new RightsError('the request must be JSON'))
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        // Keep reading and throw the rest away, so the reply can still be sent instead of the connection dropping.
        if (size - chunk.length <= MAX_BODY) reject(new RightsError('the request is too large'))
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
        reject(new RightsError('the request is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function flag(body: Record<string, unknown>, name: string): boolean {
  if (typeof body[name] !== 'boolean') throw new RightsError(`"${name}" must be true or false`)
  return body[name] as boolean
}

export async function startPanel(options: PanelOptions): Promise<Panel> {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)
  let port = 0

  const sameOrigin = (req: IncomingMessage): boolean => {
    if (req.headers.host !== `127.0.0.1:${port}`) return false
    const origin = req.headers.origin
    return origin === undefined || origin === `http://127.0.0.1:${port}`
  }
  const hasToken = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? '')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  // `trusted` is a request that came in on the control socket: the socket's permissions already decided who may talk to it.
  const handle = async (req: IncomingMessage, res: ServerResponse, trusted = false): Promise<void> => {
    if (!trusted && !sameOrigin(req)) return send(res, 403, { error: 'wrong host or origin' })
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)

    if (req.method === 'GET' && url.pathname === '/') {
      const nonce = randomBytes(16).toString('base64')
      return send(res, 200, renderPage(nonce), {
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' })
    if (!trusted && !hasToken(req)) return send(res, 401, { error: 'missing or wrong token' })

    try {
      if (req.method === 'POST' && options.ready?.() === false) {
        return send(res, 409, { error: 'the shell is still starting; try again in a moment' })
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const problem = policyProblem(options.projectRoot, options.preset)
        let git: 'read-only' | 'commit' = 'read-only'
        try { git = loadPanelPolicy(options.projectRoot, options.preset).git } catch { /* problem carries the policy error */ }
        const change = options.change?.() ?? fallbackChange(policyText(options.projectRoot) !== options.appliedPolicy())
        const overload = boundPanelOverload(options.overload !== undefined ? options.overload() : runningOverload())
        return send(res, 200, { project: options.projectRoot, git, pending: change.kind !== 'none', change, preview: change.kind === 'restart' ? options.preview?.() ?? null : null, agent: options.agent(), problem, overload })
      }
      if (req.method === 'GET' && url.pathname === '/api/list') {
        const rel = cleanRelative(url.searchParams.get('path') ?? '')
        const loaded = loadPanelPolicy(options.projectRoot, options.preset)
        return send(res, 200, { entries: listFolder(options.projectRoot, rel, loaded.config, new Set(loaded.create)), create: rel === '' ? loaded.create.includes('') : undefined, read: rel === '' ? loaded.config.default.read : undefined })
      }
      if (req.method === 'POST' && url.pathname === '/api/rights') {
        const body = await readJson(req)
        const rights: Rights = { read: flag(body, 'read'), write: flag(body, 'write'), delete: flag(body, 'delete'), create: body.create === undefined ? false : flag(body, 'create') }
        saveRights(options.projectRoot, body.path, flag(body, 'isDir'), rights, options.preset)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/api/git') {
        const body = await readJson(req)
        saveGitMode(options.projectRoot, body.git, options.preset)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'GET' && url.pathname === '/api/network') {
        // Read once: the callback is a snapshot, and calling it twice could mix two moments.
        const state = options.network?.() ?? null
        let pending: NetworkPolicy | null = null
        let problem: string | null = null
        try {
          pending = loadPanelPolicy(options.projectRoot, options.preset).network
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error)
        }
        return send(res, 200, {
          applied: state?.applied ?? null,
          pending,
          problem,
          denials: summariseDenials(state?.denials ?? []),
          confirm: { open: modeConfirmation('open'), restricted: modeConfirmation('restricted') },
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/activity') {
        // Read-only by construction: this route runs no save and writes no file,
        // so polling it cannot change rules. The names in it are untrusted, so
        // they travel only as JSON strings, are bounded whatever the record
        // holds, and the page puts them on screen with textContent.
        const activity = options.activity ? options.activity() : loadRunningActivity(options.projectRoot)
        return send(res, 200, boundPanelActivity(activity))
      }
      if (req.method === 'POST' && url.pathname === '/api/network/allow') {
        // The typed "add a host" box. The parser is the only authority; the shell start check follows the write.
        const body = await readJson(req)
        const network = saveNetworkAllow(options.projectRoot, body.host, options.preset)
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/allow-denied') {
        // One-click allow: the entry must be in the running proxy's denial log as a policy
        // denial (a host whose only records are upstream failures is already allowed) and be
        // a valid DNS name on port 443. Re-checked here, not trusted from the page.
        const body = await readJson(req)
        const entry = body.host
        const denials = options.network?.()?.denials ?? []
        if (typeof entry !== 'string' || !offerableTargets(denials).has(entry)) {
          throw new RightsError(`this host was not denied to the running shell, so it cannot be allowed from the denial list: ${typeof entry === 'string' ? JSON.stringify(entry) : 'no host'}. Use "add a host" for a host that was not denied`)
        }
        const network = saveNetworkAllow(options.projectRoot, entry, options.preset)
        return send(res, 200, { ok: true, network, live: options.applyLive?.() ?? false })
      }
      if (req.method === 'POST' && url.pathname === '/api/network/mode') {
        const body = await readJson(req)
        const network = saveNetworkMode(options.projectRoot, body.mode, body.confirm, options.preset)
        return send(res, 200, { ok: true, network })
      }
      if (req.method === 'POST' && url.pathname === '/api/apply') {
        await readJson(req)
        const problem = policyProblem(options.projectRoot, options.preset)
        if (problem !== null) return send(res, 409, { error: `the rules cannot be used, so the shell was not restarted: ${problem}` })
        const change = options.change?.() ?? fallbackChange(true)
        // Nothing to do, or only an allowlist that grew: say so and leave the shell running.
        if (change.kind === 'none') return send(res, 200, { ok: true, restarted: false })
        if (change.kind === 'live' && options.applyLive?.() === true) return send(res, 200, { ok: true, restarted: false, live: true })
        send(res, 202, { ok: true, restarted: true })
        options.onApply()
        return
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      if (error instanceof RightsError || error instanceof PolicyFileError) return send(res, 400, { error: error.message })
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
    server.listen(0, '127.0.0.1', resolve)
  })
  port = (server.address() as { port: number }).port

  let control: Server | null = null
  let socketPath: string | undefined
  const listenControl = async (path: string): Promise<void> => {
    if (control !== null) return
    try {
      try {
        const existing = lstatSync(path)
        if (!existing.isSocket()) throw new Error(`refusing to use ${path} as the control socket: it exists and is not a socket`)
        unlinkSync(path)
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('refusing')) throw error
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const listener = createServer((req, res) => {
        void handle(req, res, true).catch(() => {
          if (!res.headersSent) send(res, 500, { error: 'internal error' })
        })
      })
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(path, resolve)
      })
      chmodSync(path, 0o600)
      control = listener
      socketPath = path
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('refusing')) throw error
      // No control socket is a lost convenience, not a lost session: the page itself still works.
      process.stderr.write(`vajra: warning: the dashboard cannot control this session (${error instanceof Error ? error.message : String(error)})\n`)
    }
  }
  if (options.controlSocket !== undefined) {
    try {
      await listenControl(options.controlSocket)
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()))
      throw error
    }
  }
  return {
    port,
    token,
    browserUrl: `http://127.0.0.1:${port}/#token=${token}`,
    listenControl,
    close: async () => {
      if (control !== null && socketPath !== undefined) {
        control.closeAllConnections()
        await new Promise<void>(resolve => control!.close(() => resolve()))
        try { unlinkSync(socketPath) } catch { /* already gone */ }
      }
      await new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
}
