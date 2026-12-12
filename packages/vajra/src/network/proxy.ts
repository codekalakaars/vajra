import { chmodSync, lstatSync, statSync, unlinkSync } from 'node:fs'
import { createServer, connect, isIP, type Server, type Socket } from 'node:net'
import { lookup } from 'node:dns/promises'
import { dirname } from 'node:path'
import { blockedAddress, isValidDnsName, looksLikeIpLiteral } from './address.js'
import type { LoopbackEndpoint } from './forward.js'

export type { LoopbackEndpoint }

/**
 * The host-side egress proxy: a Unix-socket CONNECT server that speaks for the
 * confined shell. It is deliberately small. It parses one bounded header block,
 * applies an exact host:port allowlist, resolves the name itself, refuses every
 * private or special-use answer, and pins one checked address.
 *
 * It never opens a TCP listener. Only port 443 is permitted in this version.
 * There is no environment-variable test hook: tests inject `resolver` and
 * `connector` so the same production path runs in the tests.
 */

/** The only destination port this version permits. */
export const ALLOWED_PORTS: readonly number[] = [443]

/**
 * Whether one live-Allow entry is exactly what the policy parser (`guard/network-policy.ts`)
 * accepts: a lowercase ASCII DNS name (a punycode or single-label name included), never an IP
 * literal in any spelling, on a permitted port written without a leading zero. An entry that
 * fails here could never match a CONNECT the parser produces, because parseTarget normalises
 * case and one trailing dot and refuses IP literals outright, so storing it would only list a
 * permission nothing can use. Shared by the proxy and the session that reports the list.
 */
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

/** A connector returns a Socket that is opening or already connected. */
export type Connector = (options: ConnectorOptions) => Socket

export interface ProxyDecision {
  host: string
  port: number
  allowed: boolean
  /**
   * The structured outcome, so a caller never has to guess the kind of refusal from the
   * reason text: `denied` is policy refusing the request, `failed` is an allowed host that
   * could not be resolved or reached, and `allowed` is a tunnel that was established.
   * The distinction matters because only a policy denial can be fixed by allowlisting the host.
   */
  kind: 'allowed' | 'denied' | 'failed'
  reason: string
}

export interface ProxyLimits {
  /** The CONNECT header block, including its final blank line. */
  maxHeaderBytes: number
  maxHeaderCount: number
  headerTimeoutMs: number
  dnsTimeoutMs: number
  connectTimeoutMs: number
  /** Reset a tunnel that stays silent this long. */
  idleTimeoutMs: number
  maxConnections: number
}

export interface ProxyStats {
  /** Connections accepted from the shell. */
  connections: number
  allowed: number
  denied: number
  failed: number
  /** Connections currently open, including one still reading its header. */
  active: number
}

export interface EgressProxy {
  readonly socketPath: string
  readonly stats: ProxyStats
  /**
   * Allow more exact `host:port` entries from the next connection on. For an edit the developer approved while a
   * shell runs, so it does not have to restart. Additions only: tunnels already open are untouched, and a removal
   * still needs a new proxy. The shell cannot call this; only the process that started the proxy holds the handle.
   * An entry that is not a lowercase DNS name on an allowed port is ignored, as the policy parser would refuse it.
   */
  addAllow(entries: readonly string[]): void
  close(): Promise<void>
}

export interface EgressProxyOptions {
  socketPath: string
  /** Exact `host:port` entries, lowercase ASCII. No wildcards or subdomains. */
  allow: readonly string[]
  /**
   * Learning mode: any hostname on an allowed port is let through so the caller can record which hosts a
   * program really needs. Every other check stays: only port 443, no IP literals, and a name that
   * resolves to a loopback, private or special-use address is still refused.
   */
  learn?: boolean
  /**
   * Exact (family, port) pairs on the host's own loopback the shell may reach, for a program that runs a
   * local service the confined agent must talk to, such as a host program's own MCP endpoint. `127.0.0.1:<port>` is
   * let through only for a family-4 pair and dialled on 127.0.0.1; `[::1]:<port>` only for a family-6
   * pair, dialled on ::1; `localhost:<port>` resolves to an allowed pair for that port, preferring
   * family 4. A bare number is a family-4 pair (the original `--allow-loopback <port>`). Nothing is ever
   * resolved through DNS, and every other loopback or private target stays refused.
   */
  loopbackPorts?: readonly (number | LoopbackEndpoint)[]
  resolver?: Resolver
  connector?: Connector
  onDecision?: (decision: ProxyDecision) => void
  /** Called if the listener closes without `close()` being called, so the shell can say the route is gone. */
  onUnexpectedClose?: () => void
  limits?: Partial<ProxyLimits>
}

const DEFAULT_LIMITS: ProxyLimits = {
  maxHeaderBytes: 8192,
  maxHeaderCount: 64,
  headerTimeoutMs: 5000,
  dnsTimeoutMs: 5000,
  connectTimeoutMs: 10000,
  idleTimeoutMs: 120000,
  maxConnections: 64,
}

const defaultResolver: Resolver = async host => {
  const rows = await lookup(host, { all: true, verbatim: true })
  return rows.map(row => ({ address: row.address, family: row.family }))
}

const defaultConnector: Connector = ({ address, port, family }) => connect({ host: address, port, family })

type HeaderInspection =
  | { kind: 'complete'; end: number }
  | { kind: 'error'; status: number; message: string }
  | { kind: 'wait' }

/** Move a pending DNS answer under a deadline so a stuck resolver cannot pin a connection. */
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

/** The caller owns the directory: it must be private and owned by this user. */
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

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** One bounded header block; bare LF, NUL, controls and non-ASCII bytes are refused. */
function inspectHeader(data: Buffer, maxHeaderBytes: number): HeaderInspection {
  const end = data.indexOf('\r\n\r\n')
  // Bytes after the blank line are tunnel payload, not headers. A TLS
  // ClientHello is binary and may arrive in the same read as CONNECT.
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

/** Parse one CONNECT authority. Uppercase is normalized; names are not resolved here. */
function parseTarget(target: string): Target {
  if (target === '') return { kind: 'bad', message: 'CONNECT target is empty.\n' }
  if (target.includes('@')) return { kind: 'bad', message: 'CONNECT targets must not contain userinfo.\n' }
  if (target.includes('://')) return { kind: 'bad', message: 'CONNECT target must be host:port, not an absolute URL.\n' }
  if (target.startsWith('/')) return { kind: 'bad', message: 'CONNECT target must be host:port, not an origin-form path.\n' }
  if (target.includes('[') || target.includes(']')) return { kind: 'ip', display: target }

  const colons = target.split(':').length - 1
  if (colons === 0) return { kind: 'bad', message: 'CONNECT target is missing its port.\n' }
  if (colons > 1) {
    // A bare IPv6 address (with or without an appended port) is never a hostname.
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

/** Parse the header block into a target, or the reason Vajra refuses it. */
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

/**
 * The allowlist as exact `${family}:${port}` keys. A bare number is family 4, as `--allow-loopback
 * <port>` has always meant; entries that are not a real port on a real family can never match, so a
 * stray 0 or 65536 in the list opens nothing.
 */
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

/**
 * The host loopback endpoint a CONNECT names, when it is an exact allowed (family, port) pair;
 * otherwise null and the request is refused under the ordinary rules. `127.0.0.1:<port>` matches a
 * family-4 pair only, `[::1]:<port>` a family-6 pair only (each dialled on its own address, so an
 * IPv6-only service is never reached through an unrelated IPv4 listener on the same port), and
 * `localhost:<port>` matches whichever allowed family exists for the port, preferring 4. Every other
 * spelling of loopback (`127.1`, `[::ffff:127.0.0.1]`, `0x7f.0.0.1`, …) does not match.
 */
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

function reply(socket: Socket, status: number, message: string): void {
  if (socket.destroyed) return
  socket.end(
    `HTTP/1.1 ${status} ${statusText(status)}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(message)}\r\n` +
    '\r\n' +
    message,
  )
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

  const connectOne = (address: string, family: number, port: number): Promise<Socket> => new Promise((resolve, reject) => {
    let socket: Socket
    try {
      socket = track(connector({ address, port, family }))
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
    socket.once('connect', connected)
    socket.once('error', failed)
    // A fresh net.Socket() also reports readyState "open"; only a socket with
    // an actual peer is already connected.
    if (socket.readyState === 'open' && (socket.remoteAddress !== undefined || socket.remotePort !== undefined)) connected()
  })

  const tunnel = (client: Socket, upstream: Socket): void => {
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
      // When the upstream ended normally, pipe() has already ended the client and
      // its buffered response must be allowed to flush. Otherwise this was an
      // abrupt close and the client must not be left half-open.
      if (!client.writableEnded && !client.destroyed) client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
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
      decide(host, port, false, kind, message.trim())
      reply(client, status, message)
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
        tunnel(client, upstream)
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
      if (options.learn !== true && !allow.has(`${host}:${port}`)) {
        finish(403, `Denied ${host}:${port}; add it to the network allowlist in .vajra.json to permit it.\n`, host, port)
        return
      }

      let records: readonly ResolvedAddress[]
      try {
        records = await withTimeout(
          Promise.resolve().then(() => resolver(host)),
          limits.dnsTimeoutMs,
          `DNS lookup for ${host} timed out`,
        )
      } catch (error) {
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

      let upstream: Socket | null = null
      let lastError: Error | null = null
      for (const record of checked) {
        try {
          upstream = await connectOne(record.address, record.family, port)
          break
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
        }
      }
      if (upstream === null) {
        const timedOut = lastError !== null && /timed out/.test(lastError.message)
        finish(
          timedOut ? 504 : 502,
          `Could not connect to ${host}:${port}${lastError ? `: ${lastError.message}` : ''}.\n`,
          host,
          port,
          'failed',
        )
        return
      }
      if (client.destroyed) {
        upstream.destroy()
        return
      }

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
      decide(host, port, true, 'allowed', 'allowed')
      tunnel(client, upstream)
    }
  }

  // allowHalfOpen keeps the client writable after it half-closes, so an upstream
  // response can still be delivered while the shell finishes sending.
  const server: Server = createServer({ allowHalfOpen: true }, client => {
    if (stats.active >= limits.maxConnections) {
      // Track the rejected socket too: close() must be able to tear it down if
      // the client keeps its half of the connection open.
      track(client)
      client.on('error', () => client.destroy())
      stats.connections++
      decide('', 0, false, 'denied', 'The egress proxy is at its connection limit; try again later.')
      reply(client, 503, 'The egress proxy is at its connection limit; try again later.\n')
      return
    }
    handle(client)
  })
  server.on('error', () => {
    // Runtime server errors are reported by the failed start or close; an
    // unhandled 'error' event on the listener would take the host process down.
  })
  server.on('close', () => {
    // The listener disappearing while a shell runs means the route is gone. The
    // caller keeps the namespace; it must not fall back to an open network.
    if (!closing) {
      try { onUnexpectedClose() } catch { /* a report must not throw */ }
    }
  })

  // A Unix socket path has a 108-byte limit (107 plus the terminating NUL). Node 22 does not refuse a longer one: it
  // binds the truncated path, a different file from the one named, and the chmod below then fails while the listener
  // stays open. Refuse it here on every version, before anything is created.
  if (Buffer.byteLength(options.socketPath) > 107) {
    throw new Error(`the egress proxy socket path is too long for a Unix socket (${Buffer.byteLength(options.socketPath)} bytes, the limit is 107): ${options.socketPath}`)
  }

  try {
    const existing = lstatSync(options.socketPath)
    // A leftover socket from an interrupted run is replaced. Anything else is
    // refused so the proxy never deletes a real file or a symlink.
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
  // The directory is 0700, but set the socket itself to 0600 as well so a later
  // directory-mode mistake does not expose it. If that fails the listener is closed
  // rather than left open with no owner.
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
    async close(): Promise<void> {
      closing = true
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await closed
      try {
        unlinkSync(options.socketPath)
      } catch {
        // Already gone: closing twice is harmless.
      }
    },
  }
}
