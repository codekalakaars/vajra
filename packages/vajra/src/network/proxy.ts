import { chmodSync, lstatSync, statSync, unlinkSync } from 'node:fs'
import { createServer, connect, isIP, type Server, type Socket } from 'node:net'
import { lookup } from 'node:dns/promises'
import { dirname } from 'node:path'
import { blockedAddress, isValidDnsName, looksLikeIpLiteral } from './address.js'
import { ClientHelloReader } from './client-hello.js'
import type { LoopbackEndpoint } from './forward.js'

export type { LoopbackEndpoint }

// It resolves the name itself, refuses every private or special-use answer, and pins one checked address; it never opens a TCP listener, and only port 443 is permitted in this version.

export const ALLOWED_PORTS: readonly number[] = [443]

export function isValidLiveAllowEntry(entry: unknown): entry is string {
  if (typeof entry !== 'string') return false
  const match = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*):(0|[1-9][0-9]{0,4})$/.exec(entry)
  if (match === null) return false
  if (looksLikeIpLiteral(match[1] as string) || !isValidDnsName(match[1] as string)) return false
  return ALLOWED_PORTS.includes(Number(match[2]))
}

export interface ResolvedAddress {
  address: string
  family: number
}

export type Resolver = (host: string) => Promise<readonly ResolvedAddress[]>

export interface ConnectorOptions {
  address: string
  port: number
  family: number
}

export type Connector = (options: ConnectorOptions) => Socket

export interface ProxyDecision {
  host: string
  port: number
  allowed: boolean
  kind: 'allowed' | 'denied' | 'failed'
  reason: string
}

/** Bytes passed on since the last report for one connection, TLS overhead included. */
export interface ProxyTraffic {
  host: string
  port: number
  sent: number
  received: number
}

export interface ProxyLimits {
  maxHeaderBytes: number
  maxHeaderCount: number
  headerTimeoutMs: number
  dnsTimeoutMs: number
  connectTimeoutMs: number
  helloTimeoutMs: number
  connectStaggerMs: number
  idleTimeoutMs: number
  refusalLingerMs: number
  trafficReportMs: number
  maxConnections: number
}

export interface ProxyStats {
  connections: number
  allowed: number
  denied: number
  failed: number
  active: number
}

export interface EgressProxy {
  readonly socketPath: string
  readonly stats: ProxyStats
  addAllow(entries: readonly string[]): void
  removeAllow(entries: readonly string[]): void
  close(): Promise<void>
}

export interface EgressProxyOptions {
  socketPath: string
  allow: readonly string[]
  // Learning mode lets any hostname through on an allowed port, but every other check stays: port 443 only, no IP literals, and private/special-use answers still refused.
  learn?: boolean
  // Exact (family, port) loopback pairs only, nothing ever resolved through DNS; every other loopback or private target stays refused.
  loopbackPorts?: readonly (number | LoopbackEndpoint)[]
  resolver?: Resolver
  connector?: Connector
  onDecision?: (decision: ProxyDecision) => void
  onTraffic?: (traffic: ProxyTraffic) => void
  onUnexpectedClose?: () => void
  limits?: Partial<ProxyLimits>
}

const DEFAULT_LIMITS: ProxyLimits = {
  maxHeaderBytes: 8192,
  maxHeaderCount: 64,
  headerTimeoutMs: 5000,
  dnsTimeoutMs: 5000,
  connectTimeoutMs: 10000,
  helloTimeoutMs: 10000,
  connectStaggerMs: 250,
  idleTimeoutMs: 120000,
  refusalLingerMs: 1000,
  trafficReportMs: 5000,
  maxConnections: 64,
}

const defaultResolver: Resolver = async host => {
  const rows = await lookup(host, { all: true, verbatim: true })
  return rows.map(row => ({ address: row.address, family: row.family }))
}

// Alternates IPv6 and IPv4, keeping the resolver's order within each and its first choice first: a family that does not work here then costs one step, not one for each of its addresses.
function alternateFamilies(records: readonly ResolvedAddress[]): ResolvedAddress[] {
  const first = records.filter(record => record.family === records[0]?.family)
  const second = records.filter(record => record.family !== records[0]?.family)
  const out: ResolvedAddress[] = []
  for (let index = 0; index < Math.max(first.length, second.length); index++) {
    for (const list of [first, second]) if (list[index] !== undefined) out.push(list[index] as ResolvedAddress)
  }
  return out
}

// Half-open like the client's side: a server that has said all it will may still be receiving.
const defaultConnector: Connector = ({ address, port, family }) => connect({ host: address, port, family, allowHalfOpen: true })

type HeaderInspection =
  | { kind: 'complete'; end: number }
  | { kind: 'error'; status: number; message: string }
  | { kind: 'wait' }

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

function requirePrivateDirectory(socketPath: string): void {
  const directory = dirname(socketPath)
  let info
  try {
    info = statSync(directory)
  } catch {
    throw new Error(`refusing to start the egress proxy: ${directory} does not exist; create it with mode 0700`)
  }
  if (!info.isDirectory()) throw new Error(`refusing to start the egress proxy: ${directory} is not a directory`)
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`refusing to start the egress proxy: ${directory} is accessible to group or others; use mode 0700`)
  }
  const uid = process.getuid?.()
  if (uid !== undefined && info.uid !== uid) {
    throw new Error(`refusing to start the egress proxy: ${directory} is owned by uid ${info.uid}, not ${uid}`)
  }
}

// A fatal unrecognized_name alert, so a TLS client reports a refused name instead of a dropped connection.
const NAME_ALERT = Buffer.from([21, 3, 1, 0, 2, 2, 112])

interface Route {
  client: Socket
  upstreams: Set<Socket>
  open: boolean
  revoked: boolean
  onRevoke: () => void
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function inspectHeader(data: Buffer, maxHeaderBytes: number): HeaderInspection {
  const end = data.indexOf('\r\n\r\n')
  // Bytes after the blank line are tunnel payload, not headers: a TLS ClientHello is binary and may arrive in the same read as CONNECT.
  const limit = end >= 0 ? end + 4 : data.length
  for (let index = 0; index < limit; index++) {
    const byte = data[index] as number
    if (byte === 0x0a) {
      if (index === 0 || data[index - 1] !== 0x0d) {
        return { kind: 'error', status: 400, message: 'Malformed CONNECT header: bare LF is not accepted.\n' }
      }
    } else if (byte === 0x0d) {
      if (index + 1 < limit && data[index + 1] !== 0x0a) {
        return { kind: 'error', status: 400, message: 'Malformed CONNECT header: bare CR is not accepted.\n' }
      }
    } else if (byte === 0x00) {
      return { kind: 'error', status: 400, message: 'Malformed CONNECT header: NUL bytes are not accepted.\n' }
    } else if (byte < 0x20 && byte !== 0x09) {
      return { kind: 'error', status: 400, message: 'Malformed CONNECT header: control characters are not accepted.\n' }
    } else if (byte > 0x7e) {
      return { kind: 'error', status: 400, message: 'Malformed CONNECT header: only ASCII is accepted.\n' }
    }
  }
  if (end < 0) {
    if (data.length > maxHeaderBytes) {
      return { kind: 'error', status: 431, message: `CONNECT headers exceed ${maxHeaderBytes} bytes.\n` }
    }
    return { kind: 'wait' }
  }
  if (end + 4 > maxHeaderBytes) {
    return { kind: 'error', status: 431, message: `CONNECT headers exceed ${maxHeaderBytes} bytes.\n` }
  }
  return { kind: 'complete', end }
}

type Target =
  | { kind: 'ok'; host: string; port: number }
  | { kind: 'ip'; display: string }
  | { kind: 'bad'; message: string }

function parsePort(text: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,4})$/.test(text)) return null
  const port = Number(text)
  return port >= 1 && port <= 65535 ? port : null
}

function parseTarget(target: string): Target {
  if (target === '') return { kind: 'bad', message: 'CONNECT target is empty.\n' }
  if (target.includes('@')) return { kind: 'bad', message: 'CONNECT targets must not contain userinfo.\n' }
  if (target.includes('://')) return { kind: 'bad', message: 'CONNECT target must be host:port, not an absolute URL.\n' }
  if (target.startsWith('/')) return { kind: 'bad', message: 'CONNECT target must be host:port, not an origin-form path.\n' }
  if (target.includes('[') || target.includes(']')) return { kind: 'ip', display: target }

  const colons = target.split(':').length - 1
  if (colons === 0) return { kind: 'bad', message: 'CONNECT target is missing its port.\n' }
  if (colons > 1) {
    if (isIP(target) !== 0 || /^[0-9a-f:.]+$/i.test(target)) return { kind: 'ip', display: target }
    return { kind: 'bad', message: 'CONNECT target has more than one colon; write host:port.\n' }
  }

  const colon = target.indexOf(':')
  const rawHost = target.slice(0, colon)
  const rawPort = target.slice(colon + 1)
  if (rawHost === '') return { kind: 'bad', message: 'CONNECT target has an empty host name.\n' }
  if (rawPort === '') return { kind: 'bad', message: 'CONNECT target is missing its port.\n' }
  const port = parsePort(rawPort)
  if (port === null) return { kind: 'bad', message: `CONNECT port must be a number from 1 to 65535, not "${rawPort}".\n` }

  let host = rawHost
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (host.endsWith('.')) return { kind: 'bad', message: 'CONNECT host name has more than one trailing dot.\n' }
  host = host.toLowerCase()
  if (looksLikeIpLiteral(host)) return { kind: 'ip', display: `${host}:${port}` }
  if (!isValidDnsName(host)) return { kind: 'bad', message: `CONNECT host "${host}" is not a valid DNS name.\n` }
  return { kind: 'ok', host, port }
}

function parseConnect(data: Buffer, end: number, maxHeaderCount: number): Target {
  const lines = data.subarray(0, end).toString('latin1').split('\r\n')
  const request = lines[0] ?? ''
  const match = /^CONNECT ([^ \t]+) HTTP\/1\.[01]$/.exec(request)
  if (!match) {
    const method = /^([A-Za-z]+) /.exec(request)?.[1]
    return {
      kind: 'bad',
      message: method && method.toUpperCase() !== 'CONNECT'
        ? `Only CONNECT is accepted, not ${method}.\n`
        : 'Expected exactly "CONNECT host:port HTTP/1.1" or HTTP/1.0.\n',
    }
  }
  if (lines.length - 1 > maxHeaderCount) {
    return { kind: 'bad', message: `CONNECT header count exceeds ${maxHeaderCount}.\n` }
  }

  const seen = new Set<string>()
  for (const line of lines.slice(1)) {
    if (line === '') return { kind: 'bad', message: 'Malformed CONNECT header: unexpected blank line.\n' }
    if (line.startsWith(' ') || line.startsWith('\t')) {
      return { kind: 'bad', message: 'Malformed CONNECT header: folded lines are not accepted.\n' }
    }
    const colon = line.indexOf(':')
    if (colon <= 0) return { kind: 'bad', message: 'Malformed CONNECT header: expected "Name: value".\n' }
    const name = line.slice(0, colon)
    if (!TOKEN.test(name)) return { kind: 'bad', message: `Malformed CONNECT header name "${name}".\n` }
    const value = line.slice(colon + 1)
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) {
      return { kind: 'bad', message: 'Malformed CONNECT header value: control characters are not accepted.\n' }
    }
    const lower = name.toLowerCase()
    if (lower === 'content-length' || lower === 'transfer-encoding') {
      return { kind: 'bad', message: 'CONNECT requests with a body are not accepted.\n' }
    }
    if (seen.has(lower)) return { kind: 'bad', message: `Duplicate CONNECT header "${name}".\n` }
    seen.add(lower)
  }
  return parseTarget(match[1] as string)
}

function loopbackAllowlist(ports: readonly (number | LoopbackEndpoint)[] | undefined): ReadonlySet<string> {
  const allowed = new Set<string>()
  for (const entry of ports ?? []) {
    const endpoint: LoopbackEndpoint | null = typeof entry === 'number'
      ? { port: entry, family: 4 }
      : entry !== null && typeof entry === 'object' && (entry.family === 4 || entry.family === 6)
        ? { port: entry.port, family: entry.family }
        : null
    if (endpoint !== null && Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65535) {
      allowed.add(`${endpoint.family}:${endpoint.port}`)
    }
  }
  return allowed
}

// Each family is dialled on its own address, so an IPv6-only service is never reached through an unrelated IPv4 listener on the same port; every other loopback spelling (127.1, [::ffff:127.0.0.1], 0x7f.0.0.1, …) does not match.
function loopbackTarget(
  target: Target,
  allowed: ReadonlySet<string>,
): { address: string; family: LoopbackEndpoint['family']; port: number } | null {
  if (allowed.size === 0) return null
  if (target.kind === 'ip') {
    const ipv4 = /^127\.0\.0\.1:([0-9]{1,5})$/.exec(target.display)
    if (ipv4 !== null && allowed.has(`4:${Number(ipv4[1])}`)) return { address: '127.0.0.1', family: 4, port: Number(ipv4[1]) }
    const ipv6 = /^\[::1\]:([0-9]{1,5})$/.exec(target.display)
    if (ipv6 !== null && allowed.has(`6:${Number(ipv6[1])}`)) return { address: '::1', family: 6, port: Number(ipv6[1]) }
    return null
  }
  if (target.kind === 'ok' && target.host === 'localhost') {
    if (allowed.has(`4:${target.port}`)) return { address: '127.0.0.1', family: 4, port: target.port }
    if (allowed.has(`6:${target.port}`)) return { address: '::1', family: 6, port: target.port }
  }
  return null
}

function reply(socket: Socket, status: number, message: string, lingerMs: number): void {
  if (socket.destroyed) return
  socket.end(
    `HTTP/1.1 ${status} ${statusText(status)}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(message)}\r\n` +
    '\r\n' +
    message,
  )
  // The sockets are half-open, so ending ours does not close the connection: a refused client that never closes its side would keep its slot for good.
  const timer = setTimeout(() => socket.destroy(), lingerMs)
  timer.unref?.()
  socket.once('close', () => clearTimeout(timer))
}

function statusText(status: number): string {
  switch (status) {
    case 200: return 'Connection Established'
    case 400: return 'Bad Request'
    case 403: return 'Forbidden'
    case 408: return 'Request Timeout'
    case 431: return 'Request Header Fields Too Large'
    case 502: return 'Bad Gateway'
    case 503: return 'Service Unavailable'
    case 504: return 'Gateway Timeout'
    default: return 'Error'
  }
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  if (typeof options.socketPath !== 'string' || options.socketPath === '') {
    throw new Error('the egress proxy needs a unix socket path')
  }
  if (!Array.isArray(options.allow)) throw new Error('the egress proxy needs an allow list')
  requirePrivateDirectory(options.socketPath)

  const limits: ProxyLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const allow = new Set(options.allow)
  const loopbackAllowed = loopbackAllowlist(options.loopbackPorts)
  const resolver = options.resolver ?? defaultResolver
  const connector = options.connector ?? defaultConnector
  const onDecision = options.onDecision ?? (() => {})
  const onUnexpectedClose = options.onUnexpectedClose ?? (() => {})
  const stats: ProxyStats = { connections: 0, allowed: 0, denied: 0, failed: 0, active: 0 }
  const sockets = new Set<Socket>()
  const meters = new Set<() => void>()
  // The requests under way and the open tunnels for each named host, so removing the host can end them.
  const routes = new Map<string, Set<Route>>()
  let closing = false

  const track = (socket: Socket): Socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    return socket
  }

  const decide = (host: string, port: number, allowed: boolean, kind: ProxyDecision['kind'], reason: string): void => {
    if (allowed) stats.allowed++
    else if (kind === 'failed') stats.failed++
    else stats.denied++
    try {
      onDecision({ host, port, allowed, kind, reason })
    } catch {
      // A logging callback must never take the proxy down.
    }
  }

  // Follows one request from the allowlist check until its client is gone. Revoking is remembered on the request, so removing a host and adding it back does not let through one that was under way.
  const follow = (target: string, client: Socket): Route => {
    const route: Route = { client, upstreams: new Set(), open: false, revoked: false, onRevoke: () => {} }
    const held = routes.get(target) ?? new Set<Route>()
    routes.set(target, held)
    held.add(route)
    client.once('close', () => {
      held.delete(route)
      if (held.size === 0 && routes.get(target) === held) routes.delete(target)
    })
    return route
  }

  // An open tunnel is cut. A request still being connected loses its attempts and is then answered with a refusal.
  const revoke = (route: Route): void => {
    route.revoked = true
    route.onRevoke()
    for (const upstream of route.upstreams) upstream.destroy(new Error('the host was removed from the allowlist'))
    if (route.open) route.client.destroy()
  }

  const connectOne = (address: string, family: number, port: number, onSocket?: (socket: Socket) => void): Promise<Socket> => new Promise((resolve, reject) => {
    let socket: Socket
    try {
      socket = track(connector({ address, port, family }))
      onSocket?.(socket)
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      cleanup()
      socket.destroy()
      reject(new Error(`connection to ${address}:${port} timed out`))
    }, limits.connectTimeoutMs)
    timer.unref?.()
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.removeListener('connect', connected)
      socket.removeListener('error', failed)
      socket.removeListener('close', closed)
    }
    const connected = (): void => {
      if (done) return
      done = true
      cleanup()
      resolve(socket)
    }
    const failed = (error: Error): void => {
      if (done) return
      done = true
      cleanup()
      socket.destroy()
      reject(error)
    }
    const closed = (): void => failed(new Error(`connection to ${address}:${port} was closed`))
    socket.once('connect', connected)
    socket.once('close', closed)
    socket.once('error', failed)
    if (socket.readyState === 'open' && (socket.remoteAddress !== undefined || socket.remotePort !== undefined)) connected()
  })

  // Tries the checked addresses in turn without waiting out a dead one: the next starts when one fails or after a short delay, the first to answer is kept, and the rest are dropped. Closing the proxy or removing the host ends it.
  const connectFirst = (records: readonly ResolvedAddress[], port: number, route: Route): Promise<Socket> => new Promise((resolve, reject) => {
    const queue = alternateFamilies(records)
    const stopped = (): boolean => closing || route.revoked
    let pending = 0
    let settled = false
    let stagger: NodeJS.Timeout | undefined
    const next = (): void => {
      clearTimeout(stagger)
      const record = queue.shift()
      if (record === undefined) return
      if (stopped()) {
        if (pending === 0) reject(new Error('the connection was given up'))
        return
      }
      if (queue.length > 0) {
        stagger = setTimeout(next, limits.connectStaggerMs)
        stagger.unref?.()
      }
      pending++
      connectOne(record.address, record.family, port, socket => route.upstreams.add(socket)).then(socket => {
        if (settled) {
          socket.destroy()
          return
        }
        settled = true
        clearTimeout(stagger)
        for (const other of route.upstreams) if (other !== socket) other.destroy()
        resolve(socket)
      }, error => {
        pending--
        if (settled) return
        if (queue.length > 0 && !stopped()) next()
        else if (pending === 0) reject(error)
      })
    }
    next()
  })

  // Reported while a connection is open as well as when it closes, so a long upload shows before it ends.
  const meter = (upstream: Socket, host: string, port: number): void => {
    const onTraffic = options.onTraffic
    if (onTraffic === undefined) return
    let sent = 0
    let received = 0
    const report = (): void => {
      const delta = { host, port, sent: upstream.bytesWritten - sent, received: upstream.bytesRead - received }
      if (delta.sent <= 0 && delta.received <= 0) return
      sent += delta.sent
      received += delta.received
      try { onTraffic(delta) } catch {}
    }
    const timer = setInterval(report, limits.trafficReportMs)
    timer.unref?.()
    meters.add(report)
    upstream.once('close', () => {
      clearInterval(timer)
      meters.delete(report)
      report()
    })
  }

  const tunnel = (client: Socket, upstream: Socket, host: string, port: number): void => {
    meter(upstream, host, port)
    let closed = false
    const kill = (): void => {
      if (closed) return
      closed = true
      client.destroy()
      upstream.destroy()
    }
    client.setTimeout(limits.idleTimeoutMs, kill)
    upstream.setTimeout(limits.idleTimeoutMs, kill)
    client.on('timeout', kill)
    upstream.on('timeout', kill)
    client.on('error', kill)
    upstream.on('error', kill)
    client.on('close', () => {
      if (!upstream.destroyed) upstream.destroy()
    })
    upstream.on('close', () => {
      if (!client.writableEnded && !client.destroyed) client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
  }

  // The CONNECT name only picks the address. Many hosts share one address, and the server there goes by the name in the TLS handshake, so that name has to be the allowed one before any byte is passed on.
  const checkHello = (client: Socket, upstream: Socket, host: string, port: number, first: Buffer, route: Route): void => {
    const reader = new ClientHelloReader()
    const held: Buffer[] = []
    let settled = false
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      client.pause()
      client.removeListener('data', onData)
      client.removeListener('end', onGone)
      client.removeListener('close', onGone)
      upstream.removeListener('close', onUpstreamGone)
      return true
    }
    // Recorded as 'failed', not 'denied': the dashboard offers to allow a denied host, and this one already is.
    const refuse = (reason: string, tls: boolean): void => {
      if (!settle()) return
      // A handshake cut short because the proxy closed or the host was removed says nothing about the host.
      if (!closing && !route.revoked) decide(host, port, false, 'failed', `Refused a connection through ${host}:${port}: ${reason}.`)
      upstream.destroy()
      if (client.destroyed) return
      if (tls) client.end(NAME_ALERT)
      else client.end()
      // Whatever else it sends is dropped, and reading on is how its close is noticed.
      client.resume()
      const linger = setTimeout(() => client.destroy(), limits.refusalLingerMs)
      linger.unref?.()
      client.once('close', () => clearTimeout(linger))
    }
    const take = (chunk: Buffer): void => {
      if (settled || chunk.length === 0) return
      held.push(chunk)
      const result = reader.push(chunk)
      if (result.kind === 'wait') return
      if (result.kind === 'refused') {
        refuse(result.reason, result.tls)
        return
      }
      if (result.name !== host) {
        refuse(`its TLS handshake names ${result.name}`, true)
        return
      }
      if (!settle()) return
      upstream.write(Buffer.concat(held))
      tunnel(client, upstream, host, port)
    }
    const onData = (chunk: Buffer): void => take(chunk)
    const onGone = (): void => {
      if (held.length > 0) {
        refuse('it ended inside its TLS handshake', true)
        return
      }
      // Nothing was sent: a port check, not a refusal.
      if (!settle()) return
      client.destroy()
      upstream.destroy()
    }
    const onUpstreamGone = (): void => {
      if (settle()) client.destroy()
    }
    const timer = setTimeout(() => refuse('it sent no complete TLS handshake in time', false), limits.helloTimeoutMs)
    timer.unref?.()
    upstream.on('error', () => upstream.destroy())
    upstream.once('close', onUpstreamGone)
    client.on('error', () => client.destroy())
    client.once('end', onGone)
    client.once('close', onGone)
    client.on('data', onData)
    take(first)
    if (!settled) client.resume()
  }

  const handle = (client: Socket): void => {
    stats.connections++
    stats.active++
    track(client)
    let buffer = Buffer.alloc(0)
    let handling = false
    let finished = false
    let headerEnd = -1
    let headerTimer: NodeJS.Timeout | null = setTimeout(() => {
      finish(408, 'CONNECT header timed out.\n', '', 0)
    }, limits.headerTimeoutMs)
    headerTimer.unref?.()

    const detachHeader = (): void => {
      if (headerTimer) {
        clearTimeout(headerTimer)
        headerTimer = null
      }
      client.removeListener('data', onData)
      client.removeListener('end', onEnd)
    }
    const finish = (status: number, message: string, host: string, port: number, kind: 'denied' | 'failed' = 'denied'): void => {
      if (finished) return
      finished = true
      detachHeader()
      // Closing the proxy destroys its attempts, which must not be recorded as a host that did not answer.
      if (!closing) decide(host, port, false, kind, message.trim())
      reply(client, status, message, limits.refusalLingerMs)
    }
    const onData = (chunk: Buffer): void => {
      if (handling || finished) return
      buffer = Buffer.concat([buffer, chunk])
      const inspection = inspectHeader(buffer, limits.maxHeaderBytes)
      if (inspection.kind === 'error') {
        finish(inspection.status, inspection.message, '', 0)
        return
      }
      if (inspection.kind !== 'complete') return
      headerEnd = inspection.end
      handling = true
      detachHeader()
      client.pause()
      void handleRequest(buffer, headerEnd)
    }
    const onEnd = (): void => {
      if (handling || finished) return
      handling = true
      detachHeader()
      // No request can follow, and a half-open socket does not close by itself: without this, each port check would keep one of the proxy's slots for the rest of the session.
      client.destroy()
    }
    const onEarlyError = (): void => {
      if (handling || finished) return
      handling = true
      detachHeader()
      client.destroy()
    }
    client.on('data', onData)
    client.on('end', onEnd)
    client.on('error', onEarlyError)
    client.once('close', () => {
      stats.active--
      detachHeader()
    })

    const handleRequest = async (data: Buffer, end: number): Promise<void> => {
      const target = parseConnect(data, end, limits.maxHeaderCount)
      if (target.kind === 'bad') {
        finish(400, target.message, '', 0)
        return
      }
      const loopback = loopbackTarget(target, loopbackAllowed)
      if (loopback !== null) {
        let upstream: Socket
        try {
          upstream = await connectOne(loopback.address, loopback.family, loopback.port)
        } catch (error) {
          finish(502, `Could not connect to the host loopback port ${loopback.address}:${loopback.port}: ${error instanceof Error ? error.message : String(error)}.\n`, loopback.address, loopback.port, 'failed')
          return
        }
        if (client.destroyed) { upstream.destroy(); return }
        client.setTimeout(0)
        const remainder = data.subarray(end + 4)
        try {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (remainder.length > 0) upstream.write(remainder)
        } catch {
          client.destroy()
          upstream.destroy()
          return
        }
        finished = true
        decide(loopback.address, loopback.port, true, 'allowed', 'allowed')
        tunnel(client, upstream, loopback.address, loopback.port)
        return
      }
      if (target.kind === 'ip') {
        finish(403, `IP-literal CONNECT targets are denied: ${target.display}\n`, '', 0)
        return
      }
      const { host, port } = target
      if (!ALLOWED_PORTS.includes(port)) {
        finish(403, `Denied port ${port}; only TCP ${ALLOWED_PORTS.join(', ')} is permitted.\n`, host, port)
        return
      }
      const refuse = (): void => {
        finish(403, `Denied ${host}:${port}; add it to this session's network allowlist in the dashboard (vajra ui).\n`, host, port)
      }
      if (options.learn !== true && !allow.has(`${host}:${port}`)) {
        refuse()
        return
      }
      const route = follow(`${host}:${port}`, client)

      let records: readonly ResolvedAddress[]
      try {
        records = await Promise.race([
          withTimeout(
            Promise.resolve().then(() => resolver(host)),
            limits.dnsTimeoutMs,
            `DNS lookup for ${host} timed out`,
          ),
          // A lookup cannot be cancelled, but the answer to the client need not wait for it.
          new Promise<never>((_, reject) => { route.onRevoke = () => reject(new Error('the host was removed from the allowlist')) }),
        ])
      } catch (error) {
        if (route.revoked) {
          refuse()
          return
        }
        const timedOut = error instanceof Error && /timed out/.test(error.message)
        finish(
          timedOut ? 504 : 502,
          `Could not resolve allowed host ${host}${timedOut ? ': DNS lookup timed out' : ''}.\n`,
          host,
          port,
          'failed',
        )
        return
      }
      if (route.revoked) {
        refuse()
        return
      }
      if (!Array.isArray(records) || records.length === 0) {
        finish(502, `Could not resolve allowed host ${host}.\n`, host, port, 'failed')
        return
      }
      const checked: ResolvedAddress[] = []
      for (const record of records) {
        if (!record || typeof record.address !== 'string') {
          finish(403, `Denied ${host}:${port}; DNS returned an address Vajra cannot check.\n`, host, port)
          return
        }
        if (blockedAddress(record.address) !== null) {
          finish(403, `Denied ${host}:${port}; DNS resolved to a loopback, private, link-local or special-use address.\n`, host, port)
          return
        }
        checked.push({ address: record.address, family: record.family })
      }

      let upstream: Socket
      try {
        upstream = await connectFirst(checked, port, route)
      } catch (error) {
        if (route.revoked) {
          refuse()
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        finish(/timed out/.test(message) ? 504 : 502, `Could not connect to ${host}:${port}: ${message}.\n`, host, port, 'failed')
        return
      }
      if (route.revoked) {
        upstream.destroy()
        refuse()
        return
      }
      if (client.destroyed) {
        upstream.destroy()
        return
      }

      route.open = true
      client.setTimeout(0)
      finished = true
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      decide(host, port, true, 'allowed', 'allowed')
      checkHello(client, upstream, host, port, data.subarray(end + 4), route)
    }
  }

  const server: Server = createServer({ allowHalfOpen: true }, client => {
    if (stats.active >= limits.maxConnections) {
      track(client)
      client.on('error', () => client.destroy())
      stats.connections++
      decide('', 0, false, 'denied', 'The egress proxy is at its connection limit; try again later.')
      reply(client, 503, 'The egress proxy is at its connection limit; try again later.\n', limits.refusalLingerMs)
      return
    }
    handle(client)
  })
  server.on('error', () => {
  })
  server.on('close', () => {
    // The listener disappearing means the route is gone; the caller keeps the namespace and must not fall back to an open network.
    if (!closing) {
      try { onUnexpectedClose() } catch {}
    }
  })

  // A Unix socket path has a 108-byte limit (107 plus the terminating NUL); Node 22 does not refuse a longer one — it binds the truncated path, a different file, and the chmod below then fails while the listener stays open.
  // Refuse it here on every version, before anything is created.
  if (Buffer.byteLength(options.socketPath) > 107) {
    throw new Error(`the egress proxy socket path is too long for a Unix socket (${Buffer.byteLength(options.socketPath)} bytes, the limit is 107): ${options.socketPath}`)
  }

  try {
    const existing = lstatSync(options.socketPath)
    // A leftover socket from an interrupted run is replaced; anything else is refused so the proxy never deletes a real file or a symlink.
    if (!existing.isSocket()) throw new Error(`refusing to start the egress proxy: ${options.socketPath} already exists and is not a socket`)
    unlinkSync(options.socketPath)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('refusing')) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(options.socketPath)
  })
  // Set the socket itself to 0600 as well as the 0700 directory, so a later directory-mode mistake does not expose it; if that fails the listener is closed rather than left open.
  try {
    chmodSync(options.socketPath, 0o600)
  } catch (error) {
    closing = true
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }

  return {
    socketPath: options.socketPath,
    stats,
    addAllow(entries: readonly string[]): void {
      for (const entry of entries) {
        if (isValidLiveAllowEntry(entry)) allow.add(entry)
      }
    },
    removeAllow(entries: readonly string[]): void {
      for (const entry of entries) {
        if (!allow.delete(entry)) continue
        for (const route of routes.get(entry) ?? []) revoke(route)
      }
    },
    async close(): Promise<void> {
      closing = true
      // Now, not on each socket's close event: the session's record is finished right after this.
      for (const report of meters) report()
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await closed
      try {
        unlinkSync(options.socketPath)
      } catch {
      }
    },
  }
}
