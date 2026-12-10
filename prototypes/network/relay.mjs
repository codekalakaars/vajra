#!/usr/bin/env node
// This runs before Landlock in the isolated namespace; its Unix-socket fd is its only egress path.
import net from 'node:net'
const socketPath = process.env.PROXY_SOCKET ?? '/tmp/vajra-egress.sock'
const server = net.createServer(local => {
  const upstream = net.createConnection(socketPath)
  upstream.once('error', () => local.destroy())
  local.pipe(upstream).pipe(local)
})
server.listen(18080, '127.0.0.1', () => process.stdout.write('relay listening on 127.0.0.1:18080\n'))
