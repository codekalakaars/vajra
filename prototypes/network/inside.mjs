#!/usr/bin/env node
// Exercise paths from the same network namespace as a confined shell.
import net from 'node:net'
import dgram from 'node:dgram'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
const show = (name, result) => console.log(`${name}: ${result}`)
const attemptTcp = (host, port, ms = 700) => new Promise(resolve => {
  const socket = net.createConnection({ host, port }); socket.setTimeout(ms)
  socket.once('connect', () => { socket.destroy(); resolve('UNEXPECTED CONNECT') })
  socket.once('timeout', () => { socket.destroy(); resolve('FAIL timeout') })
  socket.once('error', e => resolve(`FAIL ${e.code ?? e.message}`))
})
const proxyRequest = request => new Promise(resolve => {
  const socket = net.createConnection('/tmp/vajra-egress.sock'); let out = ''
  socket.once('connect', () => socket.write(request))
  socket.on('data', chunk => { out += chunk.toString(); if (out.includes('\r\n\r\n')) { socket.end(); resolve(out.split('\r\n')[0] + ' ' + out.split('\r\n\r\n')[1]?.trim()) } })
  socket.setTimeout(1500, () => { socket.destroy(); resolve('FAIL timeout') })
  socket.once('error', e => resolve(`FAIL ${e.code}`))
})

show('direct IPv4 TCP 1.1.1.1:443', await attemptTcp('1.1.1.1', 443))
show('direct IPv6 TCP 2606:4700:4700::1111:443', await attemptTcp('2606:4700:4700::1111', 443))
show('direct public-name TCP example.com:443', await attemptTcp('example.com', 443))
for (const mode of ['udp', 'tcp']) {
  const s = mode === 'udp' ? dgram.createSocket('udp4') : net.createConnection({ host: '8.8.8.8', port: 53 })
  const outcome = await new Promise(resolve => {
    const timer = setTimeout(() => { s.close?.(); s.destroy?.(); resolve('FAIL no DNS reply (timeout)') }, 700)
    if (mode === 'udp') s.send(Buffer.from([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 101, 120, 97, 109, 112, 108, 101, 3, 99, 111, 109, 0, 0, 1, 0, 1]), 53, '8.8.8.8', err => { if (err) { clearTimeout(timer); resolve(`FAIL ${err.code}`) } })
    else { s.setTimeout(700, () => { clearTimeout(timer); s.destroy(); resolve('FAIL timeout') }); s.once('connect', () => { clearTimeout(timer); s.end(); resolve('UNEXPECTED CONNECT') }); s.once('error', e => { clearTimeout(timer); resolve(`FAIL ${e.code}`) }) }
    s.once('message', () => { clearTimeout(timer); resolve('UNEXPECTED DNS REPLY') })
  })
  show(`direct DNS ${mode.toUpperCase()} to 8.8.8.8:53`, outcome)
}
const getent = spawnSync('timeout', ['2', 'getent', 'hosts', 'example.com'], { encoding: 'utf8' })
show('getent hosts example.com', getent.status === 0 ? `UNEXPECTED ${getent.stdout.trim()}` : `FAIL exit ${getent.status || 124}`)
const ping = spawnSync('timeout', ['2', 'ping', '-c', '1', '-W', '1', '1.1.1.1'], { encoding: 'utf8' })
show('ICMP ping 1.1.1.1', ping.status === 0 ? 'UNEXPECTED REPLY' : `FAIL exit ${ping.status || 124}`)
const raw = spawnSync('python3', ['-c', 'import socket; socket.socket(socket.AF_INET,socket.SOCK_RAW,socket.IPPROTO_ICMP)'], { encoding: 'utf8' })
show('raw socket creation', raw.status === 0 ? 'SOCKET CREATED (network isolation still blocks egress)' : `FAIL ${raw.stderr.trim().split('\n').at(-1)}`)
show(`host loopback TCP ${process.env.HOST_PORT}`, await attemptTcp('127.0.0.1', Number(process.env.HOST_PORT)))
for (const address of ['192.168.29.62', '172.17.0.1', '172.18.0.1', '172.20.0.1', '192.168.122.1']) show(`host/LAN/bridge TCP ${address}:5432`, await attemptTcp(address, 5432))
const abstract = spawnSync('python3', ['-c', `import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(.5); s.connect(b'\\0vajra-netns-probe')`], { encoding: 'utf8' })
show('host abstract Unix socket @vajra-netns-probe', abstract.status === 0 ? 'UNEXPECTED CONNECT' : `FAIL ${abstract.stderr.trim().split('\n').at(-1)}`)
const docker = await new Promise(resolve => {
  const s = net.createConnection('/run/docker.sock'); let out = ''
  s.once('connect', () => s.write('GET /_ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'))
  s.on('data', b => { out += b.toString(); if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out.split('\r\n')[0] + ' ' + out.split('\r\n\r\n')[1]?.trim()) } })
  s.setTimeout(1000, () => { s.destroy(); resolve('FAIL timeout') })
  s.once('error', e => resolve(`FAIL ${e.code}`))
})
show('host filesystem Docker socket /run/docker.sock', docker)

// The loopback listener belongs to this namespace; agents can still use their own dev servers.
const local = net.createServer(s => s.end('inside-ok'))
await new Promise(resolve => local.listen(0, '127.0.0.1', resolve))
const body = await new Promise(resolve => net.connect(local.address().port, '127.0.0.1', function () { this.on('data', b => resolve(b.toString().trim())) }))
show('namespace-local dev server', body === 'inside-ok' ? 'PASS 127.0.0.1 works inside namespace' : `FAIL ${body}`)
local.close()

show('Unix proxy denied host', await proxyRequest('CONNECT denied.invalid:443 HTTP/1.1\r\nHost: denied.invalid:443\r\n\r\n'))
show('CONNECT allowed host on 8443', await proxyRequest('CONNECT example.com:8443 HTTP/1.1\r\nHost: example.com:8443\r\n\r\n'))
show('CONNECT IP literal', await proxyRequest('CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n'))
show('CONNECT loopback-resolving allowed name', await proxyRequest('CONNECT loopback.test:443 HTTP/1.1\r\nHost: loopback.test:443\r\n\r\n'))
show('CONNECT smuggling request line', await proxyRequest('CONNECT example.com:443 HTTP/1.1 extra\r\nHost: example.com:443\r\n\r\n'))
show('CONNECT smuggling content-length', await proxyRequest('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nContent-Length: 4\r\n\r\nGET '))
show('oversized CONNECT', await proxyRequest(`CONNECT example.com:443 HTTP/1.1\r\nX-Large: ${'x'.repeat(9000)}\r\n\r\n`))

const curl = spawnSync('curl', ['--max-time', '5', '-sS', '-o', '/dev/null', '-w', 'HTTP %{http_code}', 'https://example.com/'], { encoding: 'utf8', env: process.env })
show('curl HTTPS_PROXY GET https://example.com/', curl.status === 0 ? `PASS ${curl.stdout}` : `FAIL exit ${curl.status}: ${(curl.stderr || curl.stdout).trim()}`)
const nodeFetch = spawnSync(process.execPath, ['-e', `fetch('https://example.com/',{signal:AbortSignal.timeout(1500)}).then(r=>{console.log('HTTP '+r.status)}).catch(e=>{console.log(e.cause?.code ?? e.name);process.exitCode=1})`], { encoding: 'utf8', timeout: 2500, env: process.env })
show('Node fetch with HTTPS_PROXY set (default runtime behavior)', nodeFetch.status === 0 ? `UNEXPECTED ${nodeFetch.stdout.trim()}` : `FAIL closed: ${(nodeFetch.stdout || nodeFetch.stderr || 'timeout').trim().split('\n').at(-1)}`)
await delay(20)
// Close every leftover probe socket so the one-command harness always tears down cleanly.
process.exit(0)
