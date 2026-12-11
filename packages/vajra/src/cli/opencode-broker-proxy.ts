import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalHome, isSystemDir, sameFile } from './project-root.js'
import { displaySafe } from './display.js'
import { loopbackEndpointText, type LoopbackEndpoint } from '../network/forward.js'
import { BWRAP_ENV, bwrapRefusalMessage, resolveBubblewrap } from '../view/bwrap-resolution.js'

/**
 * The broker core: a loopback HTTP proxy in front of one confined
 * `opencode serve` child per directory (docs/t3-opencode-per-thread.md).
 * It uses only Node built-ins because the broker is a routing layer, not a
 * place to grow a dependency; every security-relevant decision (auth, the
 * root guard, routing) is spelled out here so it can be read in one pass.
 *
 * Routing, in short: an explicit directory (query `location[directory]` or
 * `directory`, header `x-opencode-directory`, or the JSON body's
 * `location.directory` on session create) picks that directory's child; a
 * session id picks the child that owns the session (learned from
 * create/get/list responses, recovered from the shared database on a miss);
 * `/api/event` is merged from every child; `/api/session/active` is merged
 * from every live child; anything else goes to a neutral child. Every
 * client-named directory is validated against `--root` before a child is
 * started for it.
 */

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization',
])
const PTY_CONNECT_PATH = /^\/api\/pty\/[^/]+\/connect$/
const SESSION_PATH = /^\/(?:api\/session|api\/experimental\/session)\/([^/]+)(?:\/|$)/
const MAX_BODY_BYTES = 16 * 1024 * 1024
const LEARN_CAP_BYTES = 8 * 1024 * 1024
const START_TIMEOUT_MS = 30_000
const CHILD_STOP_GRACE_MS = 3_000
/**
 * Most directory children the broker will keep alive at once, not counting
 * the neutral child. A caller that can name directories (or flood ticketed
 * PTY connects) must not be able to turn the broker into an unbounded
 * process spawner; past the cap the longest-idle child is reaped to make
 * room, and when every child is busy the request is refused instead.
 */
export const MAX_BROKER_CHILDREN = 32

export class BrokerRefusal extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** A loopback listen host, spelled exactly: 127.0.0.1, ::1 or localhost. */
export function isLoopbackListenHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/** Parse `--listen <host:port>`; anything but loopback is refused here, before anything binds. */
export function parseBrokerListen(value: string): { host: string; port: number } {
  const trimmed = value.trim()
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(trimmed)
  const plain = /^([^:]+):(\d+)$/.exec(trimmed)
  const match = bracketed ?? plain
  if (!match) throw new BrokerRefusal(125, `--listen ${value}: expected <host:port>`)
  const host = match[1]
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new BrokerRefusal(125, `--listen ${value}: port out of range`)
  }
  if (!isLoopbackListenHost(host)) {
    throw new BrokerRefusal(125, `--listen ${value}: refusing to listen on a non-loopback address; the broker holds confined children behind a password, not a network boundary`)
  }
  return { host: host === 'localhost' ? '127.0.0.1' : host, port }
}

/**
 * Constant-time credential check. Both sides are hashed first so the
 * comparison itself never leaks length, and timingSafeEqual does the rest.
 * The user name must be exactly `opencode`, the only name OpenCode 2
 * accepts (and the one T3 sends).
 */
export function basicAuthOk(header: string | undefined, password: string): boolean {
  if (!header || !password) return false
  const match = /^Basic\s+(.+)$/i.exec(header)
  if (!match) return false
  let decoded: string
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf-8')
  } catch {
    return false
  }
  const cut = decoded.indexOf(':')
  if (cut < 0) return false
  const userOk = timingSafeEqual(createHash('sha256').update(decoded.slice(0, cut)).digest(), createHash('sha256').update('opencode').digest())
  const passOk = timingSafeEqual(createHash('sha256').update(decoded.slice(cut + 1)).digest(), createHash('sha256').update(password).digest())
  return userOk && passOk
}

function basicHeader(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, 'utf-8').toString('base64')}`
}

/**
 * Host/Origin gate for a loopback broker a browser could be pointed at.
 * The password alone is not a boundary against a web page the developer
 * visits: a DNS-rebinding page lands on this port with its own name in the
 * Host header, and a cross-origin page announces itself in Origin, while
 * the real client (T3 Code, a native program) sends neither a foreign
 * Host nor any Origin. So the Host must be a loopback spelling and an
 * Origin, when present, must be a loopback origin. Any port is accepted
 * because the broker's own port is the one the client configured.
 */
function brokerHostOriginOk(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (typeof host !== 'string' || !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host)) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
  } catch {
    return false
  }
}

/**
 * Whether a proxied response may teach the session map. Only session- and
 * pty-shaped responses carry trustworthy id-to-directory evidence; learning
 * from every JSON body would let any object a child returns (a file listing
 * naming a directory, say) poison the routing of a real session id.
 */
function learnableResponse(method: string, pathname: string): boolean {
  if (pathname === '/api/session' || pathname === '/api/pty') return method === 'GET' || method === 'POST'
  if (pathname === '/session') return method === 'GET' || method === 'POST'
  if (pathname === '/api/experimental/session/import') return method === 'POST'
  if (/^\/(?:api\/session|session)\/[^/]+$/.test(pathname)) return method === 'GET'
  if (/^\/(?:api\/session|session)\/[^/]+\/(?:fork|import)$/.test(pathname)) return method === 'POST'
  return false
}

export interface BrokerValidateEnv {
  home?: string
}

/**
 * Validate a client-named directory and return its canonical path. The
 * directory must exist, resolve (realpath, so a symlink cannot escape)
 * inside one of the roots, and must not be $HOME, a parent of $HOME, `/`
 * or a system directory — the same refusals `--project` applies
 * (project-root.ts), because a child built for a directory can read all
 * of it. The inode comparisons are kept for the home checks so a bind
 * mount of home onto another path cannot disguise it.
 */
export function validateBrokerDirectory(
  dir: string,
  roots: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  let canonical: string
  try {
    canonical = realpathSync(resolve(dir))
  } catch {
    throw new BrokerRefusal(403, `directory does not exist: ${dir}`)
  }
  let isDir = false
  try { isDir = statSync(canonical).isDirectory() } catch { isDir = false }
  if (!isDir) throw new BrokerRefusal(403, `not a directory: ${dir}`)

  const home = canonicalHome(env)
  const ancestorsOf = (path: string): string[] => {
    const out: string[] = []
    let current = path
    for (;;) {
      out.push(current)
      if (current === '/') return out
      const parent = resolve(current, '..')
      if (parent === current) return out
      current = parent
    }
  }
  const isHome = canonical === home || (home !== '/' && sameFile(canonical, home))
  const isHomeAncestor = !isHome && ancestorsOf(home).slice(1).some(a => canonical === a || sameFile(canonical, a))
  const isSystem = isSystemDir(canonical)
  if (canonical === '/' || isSystem || isHome || isHomeAncestor) {
    throw new BrokerRefusal(403, `refusing directory ${canonical}: it is the home directory, a parent of it, /, or a system directory`)
  }
  const inside = roots.some(root => canonical === root || canonical.startsWith(`${root}${sep}`))
  if (!inside) {
    throw new BrokerRefusal(403, `directory ${canonical} is outside the broker's --root directories`)
  }
  return canonical
}

/** The directory a request names in its query string, or undefined. */
export function directoryFromQuery(url: URL): string | undefined {
  return url.searchParams.get('location[directory]') ?? url.searchParams.get('directory') ?? undefined
}

/** The `x-opencode-directory` header, URL-decoded the way the server decodes it. */
export function directoryFromHeader(headers: IncomingMessage['headers']): string | undefined {
  const raw = headers['x-opencode-directory']
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** A real session id from a session-scoped path; `global`/`current` are aliases, not sessions. */
export function sessionIdFromPath(pathname: string): string | undefined {
  const match = SESSION_PATH.exec(pathname)
  if (!match) return undefined
  const id = match[1]
  if (id === 'global' || id === 'current' || id === 'active') return undefined
  try {
    return decodeURIComponent(id)
  } catch {
    return id
  }
}

interface BrokerChild {
  directory: string
  port: number
  password: string
  proc: ChildProcess
  neutral: boolean
  stopping: boolean
  inFlight: number
  lastUsed: number
  upstreamEvents: IncomingMessage | null
  eventsPath: string
  idleTimer: ReturnType<typeof setTimeout> | null
  exited: Promise<void>
}

export interface OpencodeBrokerOptions {
  /** Canonical root directories a client-named directory must lie inside. */
  roots: readonly string[]
  /** The downstream password every request must present (Basic `opencode:<password>`). */
  password: string
  /** Name of the env var the password came from, scrubbed out of child environments. */
  passwordEnvName: string
  /** Reap a directory child this long after its last request; 0 disables reaping. */
  idleTimeoutMs: number
  /** Where the vajra entry point is; children are this same build run as `run`. */
  vajraEntry?: string
  /** Exact host loopback endpoints every child may reach (`vajra run --allow-loopback`), e.g. T3 Code's own port. */
  allowLoopbackPorts?: readonly LoopbackEndpoint[]
  /** Log sink for broker lines (never receives a credential). */
  log?: (line: string) => void
}

export class OpencodeBroker {
  readonly roots: readonly string[]
  private readonly password: string
  private readonly passwordEnvName: string
  private readonly idleTimeoutMs: number
  private readonly allowLoopbackPorts: readonly LoopbackEndpoint[]
  private readonly vajraEntry: string
  private readonly logLine: (line: string) => void
  private readonly children = new Map<string, BrokerChild>()
  private readonly sessions = new Map<string, string>()
  private readonly ptys = new Map<string, string>()
  private readonly eventSubscribers = new Set<ServerResponse>()
  private readonly sockets = new Set<Duplex>()
  private server: Server | null = null
  private startChain: Promise<unknown> = Promise.resolve()
  private closing = false
  private neutralDirectory: string
  private neutralCanonical: string
  private readonly ownNeutral: boolean

  constructor(options: OpencodeBrokerOptions) {
    this.roots = options.roots
    this.password = options.password
    this.passwordEnvName = options.passwordEnvName
    this.idleTimeoutMs = options.idleTimeoutMs
    this.allowLoopbackPorts = options.allowLoopbackPorts ?? []
    this.vajraEntry = options.vajraEntry ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js')
    // Every broker line is made terminal-safe: a directory name or a child
    // process's stderr can legally contain escapes and must not act on the
    // developer's terminal or forge a line that looks like the broker's.
    const sink = options.log ?? ((line: string) => { process.stderr.write(line + '\n') })
    this.logLine = (line: string) => sink(displaySafe(line))
    // The neutral child needs a project of its own that no client can name:
    // an empty private directory the broker creates and removes itself.
    this.neutralDirectory = mkdtempSync(join(tmpdir(), 'vajra-opencode-broker-neutral-'))
    this.ownNeutral = true
    this.neutralCanonical = realpathSync(this.neutralDirectory)
  }

  /** Live children, for tests and status reporting. */
  childDirectories(): string[] {
    return [...new Set(this.children.values())].filter(c => this.isLive(c)).map(c => c.directory)
  }

  async listen(host: string, port: number): Promise<{ host: string; port: number }> {
    if (!isLoopbackListenHost(host)) {
      throw new BrokerRefusal(125, `refusing to listen on non-loopback host ${host}`)
    }
    const server = createServer((req, res) => { void this.handle(req, res) })
    server.on('upgrade', (req, socket, head) => { void this.handleUpgrade(req, socket, head) })
    server.on('connection', (socket: Duplex) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    this.server = server
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, host, () => resolveListen())
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('broker did not bind')
    // The neutral child starts eagerly in the background: the event stream
    // and every global endpoint need one, and its heartbeat is what keeps a
    // merged downstream stream from ever going silent.
    void this.ensureChild(this.neutralCanonical, true).catch((e: unknown) => {
      this.logLine(`vajra: opencode-broker: neutral child failed to start: ${e instanceof Error ? e.message : String(e)}`)
    })
    return { host, port: address.port }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    for (const res of this.eventSubscribers) res.destroy()
    this.eventSubscribers.clear()
    if (this.server) {
      const server = this.server
      this.server = null
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
        for (const socket of this.sockets) socket.destroy()
      })
    }
    await Promise.all([...this.children.values()].map(child => this.stopChild(child)))
    this.children.clear()
    if (this.ownNeutral) rmSync(this.neutralDirectory, { recursive: true, force: true })
  }

  // -- children -----------------------------------------------------------

  private isLive(child: BrokerChild): boolean {
    return !child.stopping && child.proc.exitCode === null && child.proc.signalCode === null
  }

  private touch(child: BrokerChild): void {
    child.lastUsed = Date.now()
    if (child.idleTimer) clearTimeout(child.idleTimer)
    if (this.idleTimeoutMs > 0 && !child.neutral && !this.closing) {
      child.idleTimer = setTimeout(() => { void this.reapIfIdle(child) }, this.idleTimeoutMs)
      child.idleTimer.unref?.()
    }
  }

  private async reapIfIdle(child: BrokerChild): Promise<void> {
    if (this.closing || child.stopping || !this.isLive(child)) return
    if (child.inFlight > 0 || Date.now() - child.lastUsed < this.idleTimeoutMs) {
      this.touch(child)
      return
    }
    this.logLine(`vajra: opencode-broker: reaping idle child for ${child.directory}`)
    await this.stopChild(child)
  }

  /**
   * One live child per directory. Starts are serialised through a chain:
   * two `opencode serve` processes first-started against one fresh state
   * tree race their SQLite migrations (measured — docs/t3-opencode-
   * per-thread.md), so the broker starts one child at a time and waits for
   * readiness before starting the next.
   */
  private ensureChild(directory: string, neutral = false): Promise<BrokerChild> {
    const existing = this.children.get(directory)
    if (existing && this.isLive(existing)) {
      this.touch(existing)
      return Promise.resolve(existing)
    }
    const start = async (): Promise<BrokerChild> => {
      if (this.closing) throw new BrokerRefusal(502, 'broker is shutting down')
      const again = this.children.get(directory)
      if (again && this.isLive(again)) {
        this.touch(again)
        return again
      }
      if (again) this.children.delete(directory)
      // Revalidated here, at spawn time, not only when the request arrived:
      // starts are serialised through a chain that can queue for seconds,
      // and a directory swapped for a symlink to outside the roots in that
      // window must be refused rather than handed to a child. The neutral
      // directory is the broker's own and is exempt by construction.
      const effective = neutral ? directory : validateBrokerDirectory(directory, this.roots)
      if (!neutral) await this.enforceChildCap()
      // A child that dies during startup is restarted exactly once: the
      // migration race above is the known cause, and a second death is a
      // real failure the caller should see rather than a loop.
      let lastError: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const child = await this.startChild(effective, neutral)
          this.children.set(directory, child)
          if (effective !== directory) this.children.set(effective, child)
          this.logLine(`vajra: opencode-broker: child for ${child.directory} on 127.0.0.1:${child.port}`)
          this.attachEvents(child)
          this.touch(child)
          return child
        } catch (e) {
          lastError = e
        }
      }
      throw new BrokerRefusal(502, `could not start a confined opencode child for ${effective}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
    }
    const run = this.startChain.then(start, start)
    this.startChain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Keep live directory children within MAX_BROKER_CHILDREN: reap the
   * longest-idle child to make room, or refuse when every child is busy.
   * Runs inside the serialised start chain, so two starts cannot both
   * pass the check and overshoot together.
   */
  private async enforceChildCap(): Promise<void> {
    for (;;) {
      const live = [...new Set(this.children.values())].filter(c => this.isLive(c) && !c.neutral)
      if (live.length < MAX_BROKER_CHILDREN) return
      const idle = live.filter(c => c.inFlight === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (idle === undefined) {
        throw new BrokerRefusal(503, 'the broker already has the maximum number of confined children and none is idle; try again when one finishes')
      }
      this.logLine(`vajra: opencode-broker: child limit reached; reaping idle child for ${idle.directory}`)
      await this.stopChild(idle)
    }
  }

  private async startChild(directory: string, neutral: boolean): Promise<BrokerChild> {
    const port = await freePort()
    const password = randomBytes(32).toString('base64url')
    // The downstream password must never reach a sandbox: scrub the env var
    // it came from, then give the child only its own generated one. Display
    // variables are dropped so no child can open a window.
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue
      if (key === this.passwordEnvName) continue
      if (key === 'DISPLAY' || key === 'WAYLAND_DISPLAY' || key === 'XAUTHORITY') continue
      env[key] = value
    }
    env.OPENCODE_PASSWORD = password
    // Pin the bubblewrap resolved safely against this child's project: the
    // child `vajra run` below must exec that absolute path, never re-resolve
    // through the broker's PATH (where this directory's own candidates would
    // be judged against the broker's cwd, not against the child project).
    const bwrap = resolveBubblewrap({ env: process.env, projectRoot: directory })
    if (bwrap.path === null) throw new Error(bwrapRefusalMessage(bwrap))
    env[BWRAP_ENV] = bwrap.path
    const proc = spawn(process.execPath, [
      // The broker reaches a child over host loopback, and a restricted child has a private loopback: so the
      // child publishes its serve port to the host (`--publish`) and keeps the restricted network, reaching only
      // OpenCode's own hosts and the project's registries like any other OpenCode session.
      // `--stop-with-parent`: a child must not outlive the broker, even when the broker is killed and cannot stop it.
      this.vajraEntry, 'run', '--headless', '--no-notice', '--stop-with-parent', '--publish', String(port),
      ...this.allowLoopbackPorts.flatMap(allowed => ['--allow-loopback', loopbackEndpointText(allowed)]),
      '--agent', 'opencode',
      '--project', directory, '--', 'opencode', 'serve', '--hostname', '127.0.0.1', '--port', String(port),
    ], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    proc.stdout?.on('data', (chunk: Buffer) => { tail = (tail + chunk.toString('utf-8')).slice(-4096) })
    proc.stderr?.on('data', (chunk: Buffer) => {
      // Vajra's own status/warning lines are safe to pass through; they
      // never contain a variable value, and the child's password is not one
      // of the variables Vajra prints.
      for (const line of chunk.toString('utf-8').split('\n')) {
        if (line !== '') this.logLine(line)
      }
    })
    let exited = false
    const exitPromise = new Promise<void>(resolveExit => {
      proc.once('exit', () => { exited = true; resolveExit() })
    })
    const child: BrokerChild = {
      directory, port, password, proc, neutral, stopping: false,
      inFlight: 0, lastUsed: Date.now(), upstreamEvents: null, eventsPath: '/api/event', idleTimer: null, exited: exitPromise,
    }
    proc.once('exit', () => {
      if (child.idleTimer) clearTimeout(child.idleTimer)
      child.upstreamEvents?.destroy()
      child.upstreamEvents = null
      if (this.children.get(directory) === child) this.children.delete(directory)
    })
    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error(`exited during startup${tail.trim() ? `: ${tail.trim().split('\n').pop()}` : ''}`)
      }
      try {
        const info = await this.childJson(child, 'GET', '/api/info', 2000)
        if (info.status === 200) return child
      } catch { /* not listening yet */ }
      await new Promise(r => setTimeout(r, 100))
    }
    await this.killChild(proc)
    throw new Error(`did not answer /api/info within ${START_TIMEOUT_MS / 1000}s`)
  }

  private async killChild(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    proc.kill('SIGTERM')
    const done = await Promise.race([
      new Promise<boolean>(r => proc.once('exit', () => r(true))),
      new Promise<boolean>(r => setTimeout(() => r(false), CHILD_STOP_GRACE_MS)),
    ])
    if (!done) proc.kill('SIGKILL')
  }

  private async stopChild(child: BrokerChild): Promise<void> {
    child.stopping = true
    if (child.idleTimer) clearTimeout(child.idleTimer)
    child.upstreamEvents?.destroy()
    child.upstreamEvents = null
    await this.killChild(child.proc)
    await child.exited
    // A child can be keyed under both the requested and the revalidated
    // directory; neither alias may outlive it.
    for (const [key, value] of this.children) if (value === child) this.children.delete(key)
  }

  /** A small authenticated JSON call to a child, for readiness/probe/merging. */
  private childJson(child: BrokerChild, method: string, path: string, timeoutMs = 5000): Promise<{ status: number; body: string }> {
    return new Promise((resolveCall, rejectCall) => {
      const req = httpRequest({
        host: '127.0.0.1', port: child.port, method, path,
        headers: { authorization: basicHeader(child.password), accept: 'application/json' },
        timeout: timeoutMs,
      }, res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolveCall({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }))
      })
      req.on('error', rejectCall)
      req.on('timeout', () => req.destroy(new Error('child request timed out')))
      req.end()
    })
  }

  /**
   * Subscribe to a child's event stream the moment it is ready and fan the
   * raw chunks to every downstream subscriber, unbuffered. Subscribing at
   * start (before the request that triggered the start is forwarded) is
   * what keeps a location-scan event from being missed: the scan runs when
   * that first request lands, after the subscription exists.
   */
  private attachEvents(child: BrokerChild): void {
    if (child.upstreamEvents || child.stopping) return
    const req = httpRequest({
      host: '127.0.0.1', port: child.port, method: 'GET', path: child.eventsPath,
      headers: { authorization: basicHeader(child.password), accept: 'text/event-stream' },
    }, res => {
      // A v1 server has no /api/event and falls back to its web page; the
      // content type is how the two generations are told apart, and a v1
      // child's stream lives at /event instead.
      if (!(res.headers['content-type'] ?? '').includes('text/event-stream')) {
        res.resume()
        if (child.eventsPath === '/api/event') {
          child.eventsPath = '/event'
          this.reattachEvents(child)
        }
        return
      }
      child.upstreamEvents = res
      res.on('data', (chunk: Buffer) => this.broadcast(chunk))
      res.on('end', () => { child.upstreamEvents = null; this.reattachEvents(child) })
      res.on('error', () => { child.upstreamEvents = null; this.reattachEvents(child) })
    })
    req.on('error', () => { child.upstreamEvents = null; this.reattachEvents(child) })
    req.end()
  }

  private reattachEvents(child: BrokerChild): void {
    if (this.closing || child.stopping || !this.isLive(child)) return
    setTimeout(() => this.attachEvents(child), 250).unref?.()
  }

  private broadcast(chunk: Buffer): void {
    for (const res of [...this.eventSubscribers]) {
      if (res.writableEnded || res.destroyed) {
        this.eventSubscribers.delete(res)
        continue
      }
      // A slow consumer must not grow broker memory without bound; drop it
      // the way the server drops slow event consumers, and let it resubscribe.
      if (res.writableLength > 4 * 1024 * 1024) {
        this.eventSubscribers.delete(res)
        res.destroy()
        continue
      }
      res.write(chunk)
    }
  }

  // -- routing helpers ------------------------------------------------------

  private learnFromJson(text: string): void {
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { return }
    const visit = (node: unknown, inheritedDir: string | undefined, depth: number): void => {
      if (depth > 12 || node === null || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) visit(item, inheritedDir, depth + 1)
        return
      }
      const obj = node as Record<string, unknown>
      const ownLocation = obj.location as { directory?: unknown } | undefined
      const here = typeof ownLocation?.directory === 'string' ? ownLocation.directory : inheritedDir
      const id = obj.id
      if (typeof id === 'string' && here !== undefined) {
        const target = id.startsWith('ses_') ? this.sessions : id.startsWith('pty_') ? this.ptys : undefined
        if (target) {
          const canonical = this.canonicalLearned(here)
          if (canonical) target.set(id, canonical)
        }
      }
      for (const value of Object.values(obj)) visit(value, here, depth + 1)
    }
    visit(parsed, undefined, 0)
  }

  private canonicalLearned(dir: string): string | null {
    // A learned directory is evidence, not a request: anything that does
    // not validate is simply not learned, never an error to the caller who
    // already received the response that carried it.
    try {
      const canonical = realpathSync(resolve(dir))
      if (canonical === this.neutralCanonical) return canonical
      return validateBrokerDirectory(dir, this.roots)
    } catch {
      try {
        if (realpathSync(resolve(dir)) === this.neutralCanonical) return this.neutralCanonical
      } catch { /* not there */ }
      return null
    }
  }

  private async probeSessionDirectory(sessionId: string): Promise<string | undefined> {
    // The children share one database, so the neutral child can answer for
    // any session and name its directory; that is the recovery path after a
    // broker restart empties the map. A session whose directory is outside
    // the roots is refused rather than routed to a child built for it.
    const neutral = await this.ensureChild(this.neutralCanonical, true)
    const found = await this.childJson(neutral, 'GET', `/api/session/${encodeURIComponent(sessionId)}`)
    if (found.status !== 200) return undefined
    let parsed: { data?: { location?: { directory?: unknown } } }
    try { parsed = JSON.parse(found.body) as typeof parsed } catch { return undefined }
    const dir = parsed.data?.location?.directory
    if (typeof dir !== 'string') return undefined
    const canonical = dir === this.neutralDirectory || dir === this.neutralCanonical
      ? this.neutralCanonical
      : validateBrokerDirectory(dir, this.roots)
    this.sessions.set(sessionId, canonical)
    return canonical
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    if (res.headersSent || res.writableEnded) return
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...extraHeaders })
    res.end(text)
  }

  private async collectBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = chunk as Buffer
      total += buf.length
      if (total > MAX_BODY_BYTES) throw new BrokerRefusal(413, 'request body too large for the broker to route')
      chunks.push(buf)
    }
    return Buffer.concat(chunks)
  }

  private bodyDirectoryHints(pathname: string, method: string, body: Buffer | undefined): { location?: string; plain?: string } {
    if (!body || body.length === 0) return {}
    // Only the routes whose directory lives in the body are read here:
    // create/import carry `location.directory`; move carries the
    // destination as a plain `directory`. Reading other bodies for hints
    // would mean buffering every prompt for nothing.
    const isCreate = method === 'POST' && (pathname === '/api/session' || pathname === '/api/experimental/session/import')
    const isMove = method === 'POST' && /^\/api\/session\/[^/]+\/move$/.test(pathname)
    const isV1Create = method === 'POST' && pathname === '/session'
    if (!isCreate && !isMove && !isV1Create) return {}
    try {
      const parsed = JSON.parse(body.toString('utf-8')) as { location?: { directory?: unknown }; directory?: unknown }
      const location = typeof parsed.location?.directory === 'string' ? parsed.location.directory : undefined
      const plain = typeof parsed.directory === 'string' ? parsed.directory : undefined
      return { location, plain }
    } catch {
      return {}
    }
  }

  // -- HTTP handling --------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.route(req, res)
    } catch (e) {
      if (e instanceof BrokerRefusal) {
        this.sendJson(res, e.status === 125 ? 500 : e.status, { _tag: 'ForbiddenError', message: e.message })
        return
      }
      this.logLine(`vajra: opencode-broker: ${e instanceof Error ? e.message : String(e)}`)
      this.sendJson(res, 502, { _tag: 'ServiceUnavailableError', message: 'the broker could not reach a confined opencode child' })
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (!brokerHostOriginOk(req)) {
      req.resume()
      this.sendJson(res, 403, { _tag: 'ForbiddenError', message: 'wrong host or origin' })
      return
    }
    const brokerAuthed = basicAuthOk(req.headers.authorization, this.password)
    const ptyTicket = req.method === 'GET' && PTY_CONNECT_PATH.test(pathname) && url.searchParams.has('ticket')
    if (!ptyTicket && !brokerAuthed) {
      req.resume()
      this.sendJson(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' }, { 'www-authenticate': 'Basic realm="vajra-opencode-broker"' })
      return
    }

    if (req.method === 'GET' && (pathname === '/api/event' || pathname === '/event')) {
      await this.serveEvents(req, res)
      return
    }
    if (req.method === 'GET' && pathname === '/api/session/active') {
      await this.serveActive(req, res)
      return
    }

    const method = req.method ?? 'GET'
    const wantsBody = (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      (pathname === '/api/session' || pathname === '/api/experimental/session/import' ||
        pathname === '/session' || /^\/api\/session\/[^/]+\/move$/.test(pathname) || /^\/session\/[^/]+\/move$/.test(pathname))
    const body = wantsBody ? await this.collectBody(req) : undefined
    const bodyHints = this.bodyDirectoryHints(pathname, method, body)

    // Validate every directory the caller named, whichever field it rode
    // in, before any child is started for it.
    const queryDir = directoryFromQuery(url)
    const headerDir = directoryFromHeader(req.headers)
    const named: string[] = []
    for (const candidate of [queryDir, headerDir, bodyHints.location, bodyHints.plain]) {
      if (candidate !== undefined) named.push(candidate)
    }
    const validated = new Map<string, string>()
    for (const candidate of named) {
      if (!validated.has(candidate)) validated.set(candidate, validateBrokerDirectory(candidate, this.roots))
    }

    const sessionId = sessionIdFromPath(pathname) ?? (() => {
      const fromQuery = url.searchParams.get('sessionID')
      return fromQuery && fromQuery !== 'global' && fromQuery !== 'current' ? fromQuery : undefined
    })()
    const ptyId = /^\/api\/pty\/([^/]+)/.exec(pathname)?.[1]

    let directory: string
    if (sessionId) {
      // The server resolves a session's location itself; the broker routes
      // to the owning child so execution happens under that directory's
      // view, never under the neutral child's.
      directory = this.sessions.get(sessionId) ?? await this.probeSessionDirectory(sessionId) ?? this.neutralCanonical
    } else if (ptyId && this.ptys.has(ptyId) && !queryDir && !headerDir) {
      directory = this.ptys.get(ptyId) as string
    } else {
      directory = (queryDir ? validated.get(queryDir) : undefined)
        ?? (bodyHints.location ? validated.get(bodyHints.location) : undefined)
        ?? (headerDir ? validated.get(headerDir) : undefined)
        ?? (bodyHints.plain ? validated.get(bodyHints.plain) : undefined)
        ?? this.neutralCanonical
    }

    const child = await this.ensureChild(directory, directory === this.neutralCanonical)
    await this.proxy(req, res, url, child, body, {
      // A ticket-only caller gets no injected child credential: the child
      // must validate the single-use ticket itself, or the broker's own
      // basic auth would wave any ticket value through.
      injectAuth: brokerAuthed,
      sessionId,
      moveDestination: bodyHints.plain !== undefined && sessionId ? validated.get(bodyHints.plain) : undefined,
      isSessionDelete: method === 'DELETE' && sessionId !== undefined && pathname === `/api/session/${sessionId}`,
    })
  }

  private async serveEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.ensureChild(this.neutralCanonical, true)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders()
    // A real server sends one `server.connected` per subscription; the
    // merged stream owes each downstream subscriber the same frame (the
    // children's own connected frames were broadcast before it arrived).
    res.write(`data: ${JSON.stringify({ id: `evt_${randomBytes(12).toString('hex')}`, type: 'server.connected', data: {} })}\n\n`)
    this.eventSubscribers.add(res)
    req.on('close', () => this.eventSubscribers.delete(res))
    res.on('close', () => this.eventSubscribers.delete(res))
  }

  private async serveActive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume()
    let children = [...this.children.values()].filter(c => this.isLive(c))
    if (children.length === 0) {
      children = [await this.ensureChild(this.neutralCanonical, true)]
    }
    const merged: Record<string, unknown> = {}
    await Promise.all(children.map(async child => {
      try {
        const found = await this.childJson(child, 'GET', '/api/session/active')
        if (found.status !== 200) return
        const parsed = JSON.parse(found.body) as { data?: Record<string, unknown> }
        if (parsed.data && typeof parsed.data === 'object') Object.assign(merged, parsed.data)
      } catch { /* a dead child owns no active sessions */ }
    }))
    this.sendJson(res, 200, { data: merged })
  }

  private proxy(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    child: BrokerChild,
    body: Buffer | undefined,
    context: { injectAuth: boolean; sessionId?: string; moveDestination?: string; isSessionDelete: boolean },
  ): Promise<void> {
    return new Promise((resolveProxy, rejectProxy) => {
      let retried = false
      const attempt = (current: BrokerChild): void => {
        current.inFlight++
        this.touch(current)
        const headers: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue
          if (HOP_BY_HOP.has(name) || name === 'authorization' || name === 'host') continue
          if (body && name === 'content-length') continue
          headers[name] = value
        }
        if (context.injectAuth) headers.authorization = basicHeader(current.password)
        headers.host = `127.0.0.1:${current.port}`
        if (body) headers['content-length'] = String(body.length)
        const upstream = httpRequest({
          host: '127.0.0.1', port: current.port, method: req.method ?? 'GET', path: url.pathname + url.search, headers,
        }, upstreamRes => {
          const status = upstreamRes.statusCode ?? 502
          const responseHeaders: Record<string, string | string[]> = {}
          for (const [name, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined || HOP_BY_HOP.has(name)) continue
            responseHeaders[name] = value
          }
          res.writeHead(status, responseHeaders)
          const learned: Buffer[] = []
          let learnedBytes = 0
          upstreamRes.on('data', (chunk: Buffer) => {
            if (learnedBytes <= LEARN_CAP_BYTES) {
              learned.push(chunk)
              learnedBytes += chunk.length
            }
            res.write(chunk)
          })
          upstreamRes.on('end', () => {
            current.inFlight--
            this.touch(current)
            const contentType = String(upstreamRes.headers['content-type'] ?? '')
            if (contentType.includes('json') && learnedBytes <= LEARN_CAP_BYTES && learnableResponse(req.method ?? 'GET', url.pathname)) {
              this.learnFromJson(Buffer.concat(learned).toString('utf-8'))
            }
            if (context.moveDestination && status >= 200 && status < 300 && context.sessionId) {
              this.sessions.set(context.sessionId, context.moveDestination)
            }
            if (context.isSessionDelete && status >= 200 && status < 300 && context.sessionId) {
              this.sessions.delete(context.sessionId)
            }
            res.end()
            resolveProxy()
          })
          upstreamRes.on('error', err => {
            current.inFlight--
            rejectProxy(err)
          })
        })
        upstream.on('error', err => {
          current.inFlight--
          // A child that died mid-request is restarted once and the request
          // retried only when nothing was sent back yet and re-sending is
          // safe (a GET/HEAD). Anything else surfaces as an error, never a
          // silent duplicate prompt.
          const safeToRetry = !res.headersSent && (req.method === 'GET' || req.method === 'HEAD')
          if (safeToRetry && !retried && !this.closing) {
            retried = true
            void this.stopChild(current)
              .then(() => this.ensureChild(current.directory, current.neutral))
              .then(next => attempt(next))
              .catch(rejectProxy)
            return
          }
          rejectProxy(err)
        })
        if (body) {
          upstream.end(body)
        } else if (retried || req.readableEnded) {
          // A retried GET has no body to re-send; its stream is already spent.
          upstream.end()
        } else {
          req.pipe(upstream)
        }
      }
      attempt(child)
    })
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: number, message: string): void => {
      socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`)
      socket.end()
      void message
    }
    try {
      if (!brokerHostOriginOk(req)) {
        refuse(403, 'wrong host or origin')
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const brokerAuthed = basicAuthOk(req.headers.authorization, this.password)
      const ptyTicket = url.searchParams.has('ticket')
      if (!ptyTicket && !brokerAuthed) {
        refuse(401, 'Authentication required')
        return
      }
      const queryDir = directoryFromQuery(url)
      let directory = this.neutralCanonical
      if (queryDir) {
        directory = validateBrokerDirectory(queryDir, this.roots)
      } else {
        const ptyId = /^\/api\/pty\/([^/]+)/.exec(url.pathname)?.[1]
        if (ptyId && this.ptys.has(ptyId)) directory = this.ptys.get(ptyId) as string
      }
      const child = await this.ensureChild(directory, directory === this.neutralCanonical)
      child.inFlight++
      const upstream = netConnect(child.port, '127.0.0.1', () => {
        const lines: string[] = [`${req.method ?? 'GET'} ${url.pathname + url.search} HTTP/${req.httpVersion}`]
        const raw = req.rawHeaders
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const name = raw[i]
          const lower = name.toLowerCase()
          if (lower === 'authorization' || lower === 'host') continue
          lines.push(`${name}: ${raw[i + 1]}`)
        }
        lines.push(`Host: 127.0.0.1:${child.port}`)
        // Ticket-only upgrades reach the child with the ticket and no
        // injected credential, so the child itself decides if it is valid.
        if (brokerAuthed) lines.push(`Authorization: ${basicHeader(child.password)}`)
        upstream.write(lines.join('\r\n') + '\r\n\r\n')
        if (head.length > 0) upstream.write(head)
      })
      const done = (): void => { child.inFlight--; this.touch(child) }
      upstream.on('close', done)
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
      upstream.pipe(socket)
      socket.pipe(upstream)
    } catch (e) {
      if (e instanceof BrokerRefusal) refuse(e.status, e.message)
      else refuse(502, 'broker could not reach a child')
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer()
    probe.once('error', rejectPort)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => {
        if (address === null || typeof address === 'string') rejectPort(new Error('no free port'))
        else resolvePort(address.port)
      })
    })
  })
}
