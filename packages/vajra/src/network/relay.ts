import { createServer, createConnection, type Server, type Socket } from 'node:net'

// Runs inside the restricted shell's private network namespace before Landlock/seccomp; proxy variables name this relay, and a program that does not honour them has nowhere else to go, because the namespace has no route.
// Deliberately dumb: it never parses CONNECT, resolves a name, or decides what is allowed — the host proxy owns all policy.

export interface RelayOptions {
  socketPath: string
  maxConnections?: number
  quietAfterEndMs?: number
}

export interface Relay {
  readonly port: number
  close(): Promise<void>
}

const DEFAULT_MAX_CONNECTIONS = 64
const DEFAULT_QUIET_AFTER_END_MS = 10000

export async function startRelay(options: RelayOptions): Promise<Relay> {
  if (typeof options.socketPath !== 'string' || options.socketPath === '') {
    throw new Error('the relay needs the egress proxy socket path')
  }
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error('the relay connection limit must be a positive integer')
  }

  const quietMs = options.quietAfterEndMs ?? DEFAULT_QUIET_AFTER_END_MS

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
      // The client going away must release the proxy connection too, or a shell that repeatedly opens and abandons tunnels leaks proxy socket fds.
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
    upstream.on('close', () => {
      if (!client.writableEnded && !client.destroyed) client.destroy()
    })
    // The proxy has said all it will, and the client has been sent all of it. A client that never closes its own side would keep one of the relay's slots for good, so it is dropped once it goes quiet; one still uploading is not.
    client.once('finish', () => client.setTimeout(quietMs, kill))
    client.pipe(upstream)
    upstream.pipe(client)
  }

  const server: Server = createServer({ allowHalfOpen: true }, handle)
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
