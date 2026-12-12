import { createConnection, createServer, type Server, type Socket } from 'node:net'

/**
 * Loopback forwarding for a restricted shell, in both directions.
 *
 * A restricted shell has its own network namespace, so its 127.0.0.1 is not the host's. Two things that
 * real tools need cross that line, each for an exact port the developer named and nothing else:
 *
 *  - Outward (`--allow-loopback <port>`, `--allow-loopback '[::1]:<port>'`): a service on the HOST's
 *    loopback the confined program must use, such as a host program's own MCP endpoint. Inside the namespace a
 *    listener carries each connection to the egress proxy as `CONNECT 127.0.0.1:<port>` (or
 *    `CONNECT [::1]:<port>` for an IPv6 entry), and the proxy, which owns the policy, lets exactly the
 *    named (family, port) pairs through. The address family is kept end to end: a port found on the
 *    host's ::1 is never dialled on 127.0.0.1, where an unrelated service could be listening. A program
 *    keeps using the same URL it was given.
 *
 *  - Inward (`--publish <port>`): a server the confined program runs that the HOST must reach, such as an
 *    `opencode serve` started by a host program. Inside, a listener on a Unix socket in a directory
 *    shared with the host carries each connection to 127.0.0.1:<port> in the namespace; on the host, a
 *    listener on 127.0.0.1:<port> carries each connection to that socket. Unix sockets cross network
 *    namespaces through the filesystem, which is the only reason this works at all.
 *
 * Every listener inside the namespace is made before Landlock and seccomp are applied, like the relay, and
 * the confined program cannot add more: it has neither the proxy's policy nor a way to make a namespace.
 */

export interface Forwarder {
  close(): Promise<void>
}

/** The loopback address family an exact (family, port) pair was named or found on. */
export type LoopbackFamily = 4 | 6

/**
 * One exact host loopback endpoint: a port on one address family only. `127.0.0.1:<port>` and
 * `[::1]:<port>` are different endpoints even at the same port, and allowing one never allows the other.
 */
export interface LoopbackEndpoint {
  port: number
  family: LoopbackFamily
}

/** Dedupe exact (family, port) pairs, keeping first-seen order. */
export function dedupeLoopbackEndpoints(endpoints: Iterable<LoopbackEndpoint>): LoopbackEndpoint[] {
  const seen = new Set<string>()
  const out: LoopbackEndpoint[] = []
  for (const endpoint of endpoints) {
    const key = `${endpoint.family}:${endpoint.port}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ port: endpoint.port, family: endpoint.family })
  }
  return out
}

/** The CLI spelling of an endpoint: a plain port for IPv4, `[::1]:<port>` for IPv6. */
export function loopbackEndpointText(endpoint: LoopbackEndpoint): string {
  return endpoint.family === 6 ? `[::1]:${endpoint.port}` : String(endpoint.port)
}

const MAX_CONNECTIONS = 64
const HEADER_LIMIT = 8192

function pipeBoth(a: Socket, b: Socket): void {
  const kill = (): void => {
    if (!a.destroyed) a.destroy()
    if (!b.destroyed) b.destroy()
  }
  a.on('error', kill)
  b.on('error', kill)
  a.on('close', () => { if (!b.destroyed) b.end() })
  b.on('close', () => { if (!a.destroyed) a.end() })
  a.pipe(b)
  b.pipe(a)
}

function listening(server: Server, listen: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => { server.removeListener('listening', onListening); reject(error) }
    const onListening = (): void => { server.removeListener('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    listen()
  })
}

function closer(server: Server, sockets: Set<Socket>): () => Promise<void> {
  let closing = false
  return async () => {
    if (closing) return
    closing = true
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await closed
  }
}

function tracked(sockets: Set<Socket>, socket: Socket): Socket {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  return socket
}

export interface OutwardForwardOptions {
  /**
   * Called once when IPv6 loopback is unavailable in this namespace and the IPv6 listener had to be
   * dropped (the IPv4 listener still forwards to `[::1]:<port>`). The caller says it once per session.
   */
  onWarning?: (line: string) => void
}

/**
 * Inside the namespace: listen locally and carry each connection to the host's loopback endpoint through
 * the egress proxy. The proxy's answer decides; a refusal closes the connection.
 *
 * One forwarder serves one port for one or both families. It always listens on 127.0.0.1:<port>, and on
 * [::1]:<port> too when family 6 was named, so a program inside keeps using whatever URL it was given
 * (an `[::1]` URL, a `127.0.0.1` URL, or `localhost`). What the proxy is asked to dial keeps the family
 * of the endpoint that was named or found: a connection arriving on the IPv4 listener goes to
 * 127.0.0.1 when family 4 was named (the historical behaviour of `--allow-loopback <port>`), and to
 * [::1] when only family 6 was named; a connection arriving on the IPv6 listener always goes to [::1].
 */
export async function startOutwardForward(
  port: number,
  proxySocket: string,
  families: LoopbackFamily | readonly LoopbackFamily[] = 4,
  options: OutwardForwardOptions = {},
): Promise<Forwarder> {
  const named = [...new Set((Array.isArray(families) ? families : [families]).filter(family => family === 4 || family === 6))]
  if (named.length === 0) throw new Error('a loopback forward needs address family 4, 6, or both')
  const authorityFor = (viaFamily: LoopbackFamily): string =>
    viaFamily === 6 || !named.includes(4) ? `[::1]:${port}` : `127.0.0.1:${port}`
  const sockets = new Set<Socket>()
  const handle = (viaFamily: LoopbackFamily) => (client: Socket): void => {
    tracked(sockets, client)
    if (sockets.size > MAX_CONNECTIONS) { client.destroy(); return }
    client.pause()
    const upstream = tracked(sockets, createConnection({ path: proxySocket, allowHalfOpen: true }))
    let header = Buffer.alloc(0)
    const fail = (): void => { client.destroy(); upstream.destroy() }
    upstream.on('error', fail)
    client.on('error', fail)
    const authority = authorityFor(viaFamily)
    upstream.once('connect', () => upstream.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`))
    const onData = (chunk: Buffer): void => {
      header = Buffer.concat([header, chunk])
      const end = header.indexOf('\r\n\r\n')
      if (end < 0) {
        if (header.length > HEADER_LIMIT) fail()
        return
      }
      upstream.removeListener('data', onData)
      if (!/^HTTP\/1\.[01] 200 /.test(header.subarray(0, end).toString('latin1'))) { fail(); return }
      // Bytes after the proxy's answer belong to the tunnel already.
      const rest = header.subarray(end + 4)
      if (rest.length > 0) client.write(rest)
      pipeBoth(client, upstream)
      client.resume()
    }
    upstream.on('data', onData)
  }
  const servers: Server[] = []
  const listenOn = async (family: LoopbackFamily): Promise<void> => {
    const server = createServer({ allowHalfOpen: true }, handle(family))
    server.on('error', () => {})
    servers.push(server)
    await listening(server, () => server.listen(port, family === 6 ? '::1' : '127.0.0.1'))
  }
  try {
    await listenOn(4)
    if (named.includes(6)) {
      try {
        await listenOn(6)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // A namespace whose loopback has no ::1 (IPv6 disabled) cannot take the IPv6 listener.
        // Fall back to the IPv4 listener, which still forwards to [::1] on the host, and say so
        // once per forwarder; anything else (a port already taken) is a real refusal.
        if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT' && code !== 'EINVAL') throw error
        servers.pop()
        options.onWarning?.(
          `vajra: warning: IPv6 loopback (::1) is not available in this shell's network namespace, so [::1]:${port} inside the shell will not be answered; connections to 127.0.0.1:${port} still reach the host's [::1]:${port}\n`,
        )
      }
    }
  } catch (error) {
    for (const server of servers) server.close()
    for (const socket of sockets) socket.destroy()
    throw error
  }
  let closing = false
  return {
    close: async () => {
      if (closing) return
      closing = true
      const closed = servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await Promise.all(closed)
    },
  }
}

/** Inside the namespace: listen on a Unix socket and carry each connection to 127.0.0.1:<port> here. */
export async function startInwardListener(socketPath: string, port: number): Promise<Forwarder> {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, client => {
    tracked(sockets, client)
    if (sockets.size > MAX_CONNECTIONS) { client.destroy(); return }
    const upstream = tracked(sockets, createConnection({ host: '127.0.0.1', port, allowHalfOpen: true }))
    pipeBoth(client, upstream)
  })
  server.on('error', () => {})
  await listening(server, () => server.listen(socketPath))
  return { close: closer(server, sockets) }
}

/**
 * On the host: listen on 127.0.0.1:<port> and carry each connection to the Unix socket the namespace listens
 * on. Until the inside is ready a connection is simply closed, which a client sees as "not up yet".
 */
export async function startPublishedPort(port: number, socketPath: string): Promise<Forwarder> {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, client => {
    tracked(sockets, client)
    if (sockets.size > MAX_CONNECTIONS) { client.destroy(); return }
    const upstream = tracked(sockets, createConnection({ path: socketPath, allowHalfOpen: true }))
    pipeBoth(client, upstream)
  })
  server.on('error', () => {})
  await listening(server, () => server.listen(port, '127.0.0.1'))
  return { close: closer(server, sockets) }
}

/** The socket name inside the shared directory for one published port. */
export function inboundSocketName(port: number): string {
  return `in-${Math.trunc(port)}.sock`
}

/** A TCP port number, or a clear refusal. */
export function parsePort(text: string, flag: string): number {
  if (!/^[0-9]{1,5}$/.test(text) || Number(text) < 1 || Number(text) > 65535) throw new Error(`${flag} needs a port number from 1 to 65535, not "${text}"`)
  return Number(text)
}

/**
 * One `--allow-loopback` value: a plain port means the host's 127.0.0.1 (the original behaviour), and
 * `[::1]:<port>` means the host's ::1 exactly. Nothing else is a loopback endpoint spelling here: a
 * service on one family is never silently also allowed on the other, at the same port.
 */
export function parseLoopbackEndpoint(text: string, flag: string): LoopbackEndpoint {
  const ipv6 = /^\[::1\]:([0-9]{1,5})$/.exec(text)
  if (ipv6) {
    const port = Number(ipv6[1])
    if (port >= 1 && port <= 65535) return { port, family: 6 }
  } else if (/^[0-9]{1,5}$/.test(text)) {
    const port = Number(text)
    if (port >= 1 && port <= 65535) return { port, family: 4 }
  }
  throw new Error(`${flag} needs a port number from 1 to 65535 (the host's 127.0.0.1) or [::1]:<port> (the host's ::1), not "${text}"`)
}
