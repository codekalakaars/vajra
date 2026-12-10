import { createConnection, createServer, type Server, type Socket } from 'node:net'

/**
 * Loopback forwarding for a restricted shell, in both directions.
 *
 * A restricted shell has its own network namespace, so its 127.0.0.1 is not the host's. Two things that
 * real tools need cross that line, each for an exact port the developer named and nothing else:
 *
 *  - Outward (`--allow-loopback <port>`): a service on the HOST's loopback the confined program must use,
 *    such as T3 Code's MCP endpoint. Inside the namespace a listener on 127.0.0.1:<port> carries each
 *    connection to the egress proxy as `CONNECT 127.0.0.1:<port>`, and the proxy, which owns the policy,
 *    lets exactly the named ports through. A program keeps using the same URL it was given.
 *
 *  - Inward (`--publish <port>`): a server the confined program runs that the HOST must reach, such as an
 *    `opencode serve` behind the OpenCode broker. Inside, a listener on a Unix socket in a directory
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

/**
 * Inside the namespace: listen on 127.0.0.1:<port> and carry each connection to the host's 127.0.0.1:<port>
 * through the egress proxy. The proxy's answer decides; a refusal closes the connection.
 */
export async function startOutwardForward(port: number, proxySocket: string): Promise<Forwarder> {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, client => {
    tracked(sockets, client)
    if (sockets.size > MAX_CONNECTIONS) { client.destroy(); return }
    client.pause()
    const upstream = tracked(sockets, createConnection({ path: proxySocket, allowHalfOpen: true }))
    let header = Buffer.alloc(0)
    const fail = (): void => { client.destroy(); upstream.destroy() }
    upstream.on('error', fail)
    client.on('error', fail)
    upstream.once('connect', () => upstream.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`))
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
  })
  server.on('error', () => {})
  await listening(server, () => server.listen(port, '127.0.0.1'))
  return { close: closer(server, sockets) }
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
