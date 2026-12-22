import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clientHello, extension, helloMessage, nameEntry, records, serverName } from './support/client-hello.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { startEgressProxy } = await import(pathToFileURL(join(dist, 'network', 'proxy.js')).href)
const { ClientHelloReader } = await import(pathToFileURL(join(dist, 'network', 'client-hello.js')).href)

async function listen(t, server) {
  const open = new Set()
  server.on('connection', socket => { open.add(socket); socket.on('error', () => {}); socket.on('close', () => open.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of open) socket.destroy()
    await new Promise(done => server.close(done))
  })
  return server.address().port
}

// The upstream keeps every byte it is sent: a refused name must not reach it at all.
async function fixture(t, overrides = {}) {
  const received = []
  const port = overrides.port ?? await listen(t, net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('data', chunk => { received.push(chunk); socket.write(chunk) })
    socket.on('end', () => socket.end())
  }))
  const dir = mkdtempSync(join(tmpdir(), 'vajra-sni-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const decisions = []
  const socketPath = join(dir, 'egress.sock')
  const proxy = await startEgressProxy({
    socketPath,
    allow: ['allowed.example:443'],
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    connector: () => net.connect({ host: '127.0.0.1', port }),
    onDecision: decision => decisions.push(decision),
    ...overrides.options,
  })
  t.after(() => proxy.close())
  return { socketPath, received, decisions, proxy }
}

async function tunnel(t, socketPath, target = 'allowed.example:443', first = Buffer.alloc(0)) {
  const socket = net.connect({ path: socketPath, allowHalfOpen: true })
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  socket.write(Buffer.concat([Buffer.from(`CONNECT ${target} HTTP/1.1\r\n\r\n`), first]))
  let head = Buffer.alloc(0)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no CONNECT answer')), 5000)
    socket.on('data', function onData(chunk) {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.pause()
      if (end + 4 < head.length) socket.unshift(head.subarray(end + 4))
      resolve()
    })
  })
  assert.match(head.toString('latin1'), /^HTTP\/1\.1 200 /)
  return socket
}

function readAll(socket, enough = Infinity, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const timer = setTimeout(() => reject(new Error(`still open after ${total} bytes`)), timeout)
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks)) }
    socket.on('data', chunk => { chunks.push(chunk); total += chunk.length; if (total >= enough) done() })
    socket.on('end', () => { done(); socket.end() })
    socket.on('close', done)
    socket.resume()
  })
}

async function settled(proxy) {
  const deadline = Date.now() + 5000
  while (proxy.stats.active !== 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(proxy.stats.active, 0, 'the refused connection gave its slot back')
}

test('SNI: a tunnel to an allowed host cannot carry a TLS handshake for another host', async t => {
  const { socketPath, received, decisions, proxy } = await fixture(t)
  const socket = await tunnel(t, socketPath)
  const reply = readAll(socket)
  socket.write(clientHello('blocked.example'))
  assert.deepEqual([...await reply], [21, 3, 1, 0, 2, 2, 112], 'the client gets a fatal unrecognized_name alert')
  assert.equal(Buffer.concat(received).length, 0, 'nothing reached the allowed host')
  assert.deepEqual(decisions.map(({ host, kind }) => [host, kind]), [['allowed.example', 'allowed'], ['allowed.example', 'failed']])
  assert.match(decisions[1].reason, /blocked\.example/)
  await settled(proxy)
})

test('SNI: a real TLS client gets through with the CONNECT name and not with another', async t => {
  const names = []
  const psk = Buffer.alloc(16, 1)
  const server = tls.createServer({ ciphers: 'PSK', maxVersion: 'TLSv1.2', pskCallback: () => psk }, socket => {
    names.push(socket.servername)
    socket.on('error', () => {})
    socket.end('hello from upstream')
  })
  server.on('tlsClientError', () => {})
  const port = await listen(t, server)
  const { socketPath, decisions } = await fixture(t, { port })
  const attempt = async servername => {
    const socket = await tunnel(t, socketPath)
    return new Promise(resolve => {
      const secure = tls.connect({ socket, servername, ciphers: 'PSK', maxVersion: 'TLSv1.2', pskCallback: () => ({ psk, identity: 'x' }), checkServerIdentity: () => undefined })
      let text = ''
      secure.on('data', chunk => { text += chunk })
      secure.on('end', () => resolve(text))
      secure.on('error', error => resolve(error))
    })
  }
  assert.equal(await attempt('allowed.example'), 'hello from upstream')
  const refused = await attempt('blocked.example')
  assert.ok(refused instanceof Error, 'the other name fails')
  assert.match(String(refused.code), /UNRECOGNIZED_NAME/)
  assert.deepEqual(names, ['allowed.example'])
  assert.deepEqual(decisions.map(decision => decision.allowed), [true, true, false])
})

test('SNI: a matching hello is delivered unchanged however it is split, with the bytes after it', async t => {
  const message = helloMessage([extension(0xfe0d, Buffer.alloc(3000, 9)), serverName('allowed.example')])
  const early = Buffer.concat([Buffer.from([23, 3, 3, 0, 5]), Buffer.from('early')])
  const shapes = {
    'one record': records(message),
    'one byte per record': records(message, 1),
    'records of 100 bytes': records(message, 100),
    'uppercase name': clientHello('ALLOWED.Example'),
    'one trailing dot': clientHello('allowed.example.'),
  }
  for (const [name, hello] of Object.entries(shapes)) {
    const payload = Buffer.concat([hello, early])
    const { socketPath, received } = await fixture(t)
    const socket = await tunnel(t, socketPath)
    const echoed = readAll(socket, payload.length)
    for (let at = 0; at < payload.length; at += 700) {
      socket.write(payload.subarray(at, at + 700))
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.ok((await echoed).equals(payload), name)
    assert.ok(Buffer.concat(received).equals(payload), name)
  }
  const { socketPath, received } = await fixture(t)
  const socket = await tunnel(t, socketPath, 'allowed.example:443', records(message))
  assert.equal((await readAll(socket, records(message).length)).length, records(message).length, 'a hello in the same write as CONNECT')
  assert.ok(Buffer.concat(received).equals(records(message)))
})

test('SNI: a missing, ambiguous or malformed name is refused before anything is sent on', async t => {
  const good = serverName('allowed.example')
  const message = helloMessage([good])
  const patched = (at, value) => { const copy = Buffer.from(message); copy[at] = value; return copy }
  const cases = {
    'no extensions': records(helloMessage(null)),
    'no server name': records(helloMessage([extension(10, Buffer.from([0, 2, 0, 29]))])),
    'an empty server name list': records(helloMessage([serverName()])),
    'an empty name': clientHello(''),
    'two server name extensions': records(helloMessage([good, serverName('blocked.example')])),
    'two names in one extension': records(helloMessage([serverName('allowed.example', 'blocked.example')])),
    'an unknown name type': records(helloMessage([serverName(nameEntry('allowed.example', 1))])),
    'a subdomain': clientHello('sub.allowed.example'),
    'a longer name': clientHello('allowed.example.blocked.example'),
    'a NUL after the name': clientHello('allowed.example\0'),
    'two trailing dots': clientHello('allowed.example..'),
    'trailing bytes in the extension': records(helloMessage([extension(0, Buffer.concat([good.subarray(4), Buffer.from([0])]))])),
    'an extension longer than the message': records(helloMessage([Buffer.from([0, 0, 0xff, 0xff])])),
    'an oversized session id': records(patched(38, 33)),
    'a different handshake message': records(patched(0, 2)),
    'a huge message length': records(patched(1, 1)),
    'bytes after the hello in its record': records(Buffer.concat([message, message])),
    'an empty record': Buffer.concat([Buffer.from([22, 3, 1, 0, 0]), records(message)]),
    'an oversized record': Buffer.from([22, 3, 1, 0xff, 0xff]),
    'another record between fragments': Buffer.concat([records(message.subarray(0, 20)), Buffer.from([20, 3, 3, 0, 1, 1]), records(message.subarray(20))]),
    'an SSLv2 hello': Buffer.from([0x80, 0x2e, 1, 3, 1, 0, 0x15]),
    'plain HTTP': Buffer.from('GET / HTTP/1.1\r\nHost: allowed.example\r\n\r\n'),
  }
  await Promise.all(Object.entries(cases).map(async ([name, bytes]) => {
    const { socketPath, received, decisions, proxy } = await fixture(t)
    const socket = await tunnel(t, socketPath)
    const reply = readAll(socket)
    socket.write(bytes)
    assert.ok((await reply).length <= 7, `${name}: at most an alert comes back`)
    assert.equal(Buffer.concat(received).length, 0, `${name}: nothing reached the host`)
    assert.deepEqual(decisions.map(decision => decision.allowed), [true, false], name)
    await settled(proxy)
  }))
})

test('SNI: a client that never finishes its hello is dropped, and one that sends nothing is no refusal', async t => {
  const slow = await fixture(t, { options: { limits: { helloTimeoutMs: 100 } } })
  const stalled = await tunnel(t, slow.socketPath)
  stalled.write(clientHello('allowed.example').subarray(0, 30))
  await readAll(stalled, Infinity, 3000)
  assert.equal(Buffer.concat(slow.received).length, 0)
  assert.deepEqual(slow.decisions.map(decision => decision.allowed), [true, false])
  await settled(slow.proxy)

  const quiet = await fixture(t)
  for (const leave of [socket => socket.end(), socket => socket.destroy()]) {
    leave(await tunnel(t, quiet.socketPath))
    await settled(quiet.proxy)
  }
  assert.deepEqual(quiet.decisions.map(decision => decision.allowed), [true, true])
})

test('SNI: an upstream that closes before the handshake releases the client', async t => {
  const port = await listen(t, net.createServer(socket => socket.resetAndDestroy()))
  const { socketPath, proxy } = await fixture(t, { port })
  const socket = net.connect(socketPath)
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  socket.write('CONNECT allowed.example:443 HTTP/1.1\r\n\r\n')
  await readAll(socket)
  await settled(proxy)
})

test('SNI: learning mode still ties the handshake to the CONNECT name', async t => {
  const { socketPath, received, decisions } = await fixture(t, { options: { allow: [], learn: true } })
  const socket = await tunnel(t, socketPath, 'learned.example:443')
  const reply = readAll(socket)
  socket.write(clientHello('hidden.example'))
  await reply
  assert.equal(Buffer.concat(received).length, 0)
  assert.deepEqual(decisions.map(decision => decision.allowed), [true, false])
})

test('SNI: a named loopback port carries any protocol', async t => {
  const received = []
  const port = await listen(t, net.createServer(socket => socket.on('data', chunk => { received.push(chunk); socket.write(chunk) })))
  const { socketPath } = await fixture(t, { options: { connector: undefined, loopbackPorts: [port] } })
  const socket = await tunnel(t, socketPath, `127.0.0.1:${port}`)
  const echoed = readAll(socket, 5)
  socket.write('plain')
  assert.equal((await echoed).toString(), 'plain')
})

test('SNI: the size limit gives the same answer however the bytes are read, and ignores what follows the hello', () => {
  const read = (bytes, size) => {
    const reader = new ClientHelloReader()
    for (let at = 0; at < bytes.length; at += size) {
      const result = reader.push(bytes.subarray(at, at + size))
      if (result.kind !== 'wait') return result.kind
    }
    return 'wait'
  }
  const padded = length => helloMessage([extension(21, Buffer.alloc(length)), serverName('allowed.example')])
  const wasteful = records(padded(22000), 1)
  const followed = Buffer.concat([records(padded(100)), Buffer.alloc(200000)])
  for (const size of [1, 7, 1024, 8192, 65536, 1 << 20]) {
    assert.equal(read(wasteful, size), 'refused', `over the limit, read ${size} at a time`)
    assert.equal(read(followed, size), 'name', `tunnel bytes after the hello, read ${size} at a time`)
  }
})

test('SNI: a refused handshake counts no bytes, and an accepted one counts its hello once', async t => {
  const traffic = []
  const { socketPath, proxy } = await fixture(t, { options: { onTraffic: entry => traffic.push(entry) } })
  const refused = await tunnel(t, socketPath)
  refused.write(clientHello('blocked.example'))
  await readAll(refused)
  await settled(proxy)
  assert.deepEqual(traffic, [])

  const hello = clientHello('allowed.example')
  const accepted = await tunnel(t, socketPath)
  accepted.write(hello)
  await readAll(accepted, hello.length)
  accepted.destroy()
  await settled(proxy)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(traffic, [{ host: 'allowed.example', port: 443, sent: hello.length, received: hello.length }])
})

test('SNI: removing a host cuts a tunnel whose handshake is half sent, and one that is under way', async t => {
  const hello = clientHello('allowed.example')
  const waiting = await fixture(t)
  const half = await tunnel(t, waiting.socketPath)
  half.write(hello.subarray(0, 30))
  await new Promise(resolve => setTimeout(resolve, 50))
  waiting.proxy.removeAllow(['allowed.example:443'])
  await readAll(half)
  await settled(waiting.proxy)
  assert.equal(Buffer.concat(waiting.received).length, 0)
  assert.deepEqual(waiting.decisions.map(decision => decision.kind), ['allowed'], 'the cut is not recorded as a failure of the host')

  const open = await fixture(t)
  const socket = await tunnel(t, open.socketPath)
  const echoed = readAll(socket, hello.length)
  socket.write(hello)
  await echoed
  open.proxy.removeAllow(['allowed.example:443'])
  await settled(open.proxy)
})
