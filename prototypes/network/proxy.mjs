#!/usr/bin/env node
// This runs on the host because only it has a route to the Internet.
import net from 'node:net'
import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'
import { unlinkSync } from 'node:fs'

const socketPath = process.env.PROXY_SOCKET ?? '/tmp/vajra-egress.sock'
const allow = new Set((process.env.ALLOW ?? 'example.com:443').split(',').filter(Boolean))
const timeoutMs = 3000
const maxHeader = 8192
const testResolved = process.env.TEST_RESOLVE ?? '' // host=address entries exercise DNS-rebinding checks locally.
const testAllowLoopback = process.env.TEST_ALLOW_LOOPBACK ?? '' // Only the local TLS fallback may use loopback.

function injected(host) {
  for (const entry of testResolved.split(',')) {
    const [name, address] = entry.split('=')
    if (name === host && address) return [{ address, family: isIP(address) }]
  }
  return null
}

function forbiddenAddress(address) {
  const family = isIP(address)
  if (family === 4) {
    const n = address.split('.').map(Number)
    return n[0] === 0 || n[0] === 10 || n[0] === 127 || n[0] >= 224 ||
      (n[0] === 100 && n[1] >= 64 && n[1] <= 127) ||
      (n[0] === 169 && n[1] === 254) || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) ||
      (n[0] === 192 && (n[1] === 168 || n[1] === 0 || (n[1] === 88 && n[2] === 99))) ||
      (n[0] === 198 && (n[1] === 18 || n[1] === 19 || (n[1] === 51 && n[2] === 100))) ||
      (n[0] === 203 && n[1] === 0 && n[2] === 113)
  }
  if (family === 6) {
    const v = address.toLowerCase().split('%')[0]
    const first = Number.parseInt(v.split(':')[0] || '0', 16)
    // Only global unicast is routable; this also excludes ULA, link-local, multicast and mapped IPv4.
    return first < 0x2000 || first > 0x3fff || v.startsWith('2001:db8:') || v.startsWith('2001:2:')
  }
  return true
}

function reply(socket, status, message) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`)
}

async function tunnel(client, initial = Buffer.alloc(0)) {
  client.setTimeout(timeoutMs, () => reply(client, '408 Request Timeout', 'CONNECT header timed out\n'))
  let data = initial
  const done = await new Promise(resolve => {
    const inspect = chunk => {
      data = Buffer.concat([data, chunk])
      if (data.length > maxHeader) { resolve('oversize'); return }
      const end = data.indexOf('\r\n\r\n')
      if (end >= 0) { resolve({ end }); return }
    }
    client.on('data', inspect)
    if (data.includes('\r\n\r\n')) resolve({ end: data.indexOf('\r\n\r\n') })
    else if (data.length > maxHeader) resolve('oversize')
    client.once('close', () => resolve('closed'))
  })
  client.removeAllListeners('data')
  if (done === 'oversize') return reply(client, '431 Request Header Fields Too Large', 'CONNECT headers exceed 8192 bytes\n')
  if (done === 'closed') return
  const headerEnd = done.end + 4
  const text = data.subarray(0, done.end).toString('latin1')
  const lines = text.split('\r\n')
  const match = /^CONNECT ([a-zA-Z0-9.-]+):([0-9]{1,5}) HTTP\/1\.1$/.exec(lines[0] ?? '')
  if (!match || lines.some(line => /^(transfer-encoding|content-length)\s*:/i.test(line)) || lines.slice(1).some(line => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+:\s*[^\r\n]*$/.test(line))) {
    return reply(client, '400 Bad Request', 'Expected one unambiguous CONNECT host:port request\n')
  }
  const host = match[1].toLowerCase().replace(/\.$/, '')
  const port = Number(match[2])
  if (port < 1 || port > 65535 || isIP(host)) return reply(client, '403 Forbidden', `IP-literal CONNECT targets are denied: ${host}:${port}\n`)
  if (!allow.has(`${host}:${port}`)) return reply(client, '403 Forbidden', `Denied ${host}:${port}; add it to Vajra's network allowlist to permit it.\n`)
  if (port !== 443) return reply(client, '403 Forbidden', `Denied port ${port}; only TCP 443 is permitted.\n`)
  let records
  try { records = injected(host) ?? await dns.lookup(host, { all: true, verbatim: true }) }
  catch { return reply(client, '502 Bad Gateway', `Could not resolve allowed host ${host}.\n`) }
  const localTest = testAllowLoopback.split(',').includes(host)
  if (!records.length || records.some(row => forbiddenAddress(row.address) && !(localTest && ['127.0.0.1', '::1'].includes(row.address)))) {
    return reply(client, '403 Forbidden', `Denied ${host}:${port}; DNS resolved to a loopback, private, link-local or special-use address.\n`)
  }
  const target = net.connect({ host: records[0].address, port, family: records[0].family })
  target.setTimeout(timeoutMs, () => target.destroy(new Error('connect timeout')))
  target.once('error', err => reply(client, '502 Bad Gateway', `Could not connect to ${host}:${port}: ${err.message}\n`))
  target.once('connect', () => {
    client.setTimeout(0)
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    target.setTimeout(0)
    const remainder = data.subarray(headerEnd)
    if (remainder.length) target.write(remainder)
    client.pipe(target).pipe(client)
  })
}

try { unlinkSync(socketPath) } catch {}
const server = net.createServer(tunnel)
server.listen(socketPath, () => process.stdout.write(`proxy listening on ${socketPath}; allow=${[...allow].join(',')}\n`))
process.on('SIGTERM', () => server.close(() => { try { unlinkSync(socketPath) } catch {}; process.exit(0) }))
