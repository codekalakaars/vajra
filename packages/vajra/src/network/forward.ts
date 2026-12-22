import { createConnection, createServer, type Server, type Socket } from 'node:net'

// Family is kept end to end: a port found on the host's ::1 is never dialled on 127.0.0.1, where an unrelated service could be listening (and vice versa).
// Unix sockets cross network namespaces through the filesystem, which is the only reason inward publishing works at all; listeners inside are made before Landlock/seccomp, and the confined program cannot add more.

export interface Forwarder {
  close(): Promise<void>
}

export type LoopbackFamily = 4 | 6

export interface LoopbackEndpoint {
  port: number
  family: LoopbackFamily
}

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

// Counts clients only: each one also has a socket on the far side, which is tracked for closing but does not use up a place.
function admit(sockets: Set<Socket>, clients: Set<Socket>, client: Socket): boolean {
  tracked(sockets, client)
  if (clients.size >= MAX_CONNECTIONS) {
    client.destroy()
    return false
  }
  tracked(clients, client)
  return true
}

export interface OutwardForwardOptions {
  onWarning?: (line: string) => void
}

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
  const clients = new Set<Socket>()
  const handle = (viaFamily: LoopbackFamily) => (client: Socket): void => {
    if (!admit(sockets, clients, client)) return
    client.pause()
    const upstream = tracked(sockets, createConnection({ path: proxySocket, allowHalfOpen: true }))
    let header = Buffer.alloc(0)
    const fail = (): void => { client.destroy(); upstream.destroy() }
    upstream.on('error', fail)
    client.on('error', fail)
    // Half-open sockets do not close by themselves, so a proxy that ends without an answer would leave the client waiting for good.
    upstream.once('end', fail)
    upstream.once('close', fail)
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
      upstream.removeListener('end', fail)
      upstream.removeListener('close', fail)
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

export async function startInwardListener(socketPath: string, port: number): Promise<Forwarder> {
  const sockets = new Set<Socket>()
  const clients = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, client => {
    if (!admit(sockets, clients, client)) return
    const upstream = tracked(sockets, createConnection({ host: '127.0.0.1', port, allowHalfOpen: true }))
    pipeBoth(client, upstream)
  })
  server.on('error', () => {})
  await listening(server, () => server.listen(socketPath))
  return { close: closer(server, sockets) }
}

export async function startPublishedPort(port: number, socketPath: string): Promise<Forwarder> {
  const sockets = new Set<Socket>()
  const clients = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, client => {
    if (!admit(sockets, clients, client)) return
    const upstream = tracked(sockets, createConnection({ path: socketPath, allowHalfOpen: true }))
    pipeBoth(client, upstream)
  })
  server.on('error', () => {})
  await listening(server, () => server.listen(port, '127.0.0.1'))
  return { close: closer(server, sockets) }
}

export function inboundSocketName(port: number): string {
  return `in-${Math.trunc(port)}.sock`
}

export function parsePort(text: string, flag: string): number {
  if (!/^[0-9]{1,5}$/.test(text) || Number(text) < 1 || Number(text) > 65535) throw new Error(`${flag} needs a port number from 1 to 65535, not "${text}"`)
  return Number(text)
}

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
