import { createServer, createConnection, type Server, type Socket } from 'node:net'

/**
 * The namespace-local TCP relay.
 *
 * It runs inside the restricted shell's private network namespace, before Landlock and
 * seccomp are applied, and listens on that namespace's loopback only. Every accepted TCP
 * connection is forwarded byte-for-byte to the host egress proxy over the one bind-mounted
 * Unix socket. Proxy variables name this relay, so a program that honours them reaches the
 * proxy; a program that does not has nowhere else to go, because the namespace has no route.
 *
 * The relay is deliberately dumb: it never parses CONNECT, never resolves a name and never
 * decides what is allowed. The host proxy owns all policy.
 */

export interface RelayOptions {
  /** The host egress proxy socket, visible in the namespace as a read-only mount. */
  socketPath: string
  /** Connections beyond this are closed immediately instead of queued. */
  maxConnections?: number
}

export interface Relay {
  /** The namespace loopback port the OS chose. */
  readonly port: number
  close(): Promise<void>
}

const DEFAULT_MAX_CONNECTIONS = 64

export async function startRelay(options: RelayOptions): Promise<Relay> {
  if (typeof options.socketPath !== 'string' || options.socketPath === '') {
    throw new Error('the relay needs the egress proxy socket path')
  }
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error('the relay connection limit must be a positive integer')
  }

  const sockets = new Set<Socket>()
  let active = 0
  let closing = false

  const track = (socket: Socket): Socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    return socket
  }

  const handle = (client: Socket): void => {
    active++
    track(client)
    if (closing || active > maxConnections) {
      // No queue: a shell that opens too many tunnels would otherwise sit in an
      // unbounded backlog. Closing is the same failure it would get from a full proxy.
      client.destroy()
      client.once('close', () => { active-- })
      return
    }

    let upstream: Socket | null = null
    let killed = false
    const kill = (): void => {
      if (killed) return
      killed = true
      if (!client.destroyed) client.destroy()
      if (upstream && !upstream.destroyed) upstream.destroy()
    }

    client.once('close', () => {
      active--
      // The client going away must release the proxy connection too; otherwise a
      // shell that repeatedly opens and abandons tunnels leaks proxy socket fds.
      if (upstream && !upstream.destroyed) upstream.destroy()
    })
    client.on('error', kill)

    try {
      upstream = track(createConnection({ path: options.socketPath, allowHalfOpen: true }))
    } catch {
      kill()
      return
    }
    upstream.on('error', kill)
    // A normal upstream end must be allowed to flush into the client, and a client
    // half-close must still deliver the rest of the response. pipe() plus
    // allowHalfOpen gives both directions their own FIN.
    upstream.on('close', () => {
      if (!client.writableEnded && !client.destroyed) client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
  }

  const server: Server = createServer({ allowHalfOpen: true }, handle)
  // An unhandled 'error' on the listener would take the shell down. A start failure
  // is reported by the listen promise below; later errors end in a closed socket.
  server.on('error', () => {})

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
    server.listen(0, '127.0.0.1')
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('the relay did not get a loopback port')
  }

  return {
    port: address.port,
    async close(): Promise<void> {
      if (closing) return
      closing = true
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await closed
    },
  }
}
