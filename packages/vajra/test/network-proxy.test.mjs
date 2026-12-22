import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clientHello } from './support/client-hello.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { startEgressProxy, ALLOWED_PORTS } = await import(pathToFileURL(join(dist, 'network', 'proxy.js')).href)
const { blockedAddress } = await import(pathToFileURL(join(dist, 'network', 'address.js')).href)
const { startNetworkSession } = await import(pathToFileURL(join(dist, 'network', 'session.js')).href)

const PUBLIC = '93.184.216.34'
const PUBLIC2 = '93.184.216.35'
// A tunnel to a named host opens with a TLS hello for that host, or the proxy refuses it (network-sni.test.mjs).
const HELLO = clientHello('example.com')

const resolverOf = (...addresses) => async () => addresses.map(address => ({
  address,
  family: address.includes(':') ? 6 : 4,
}))

function place(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-proxy-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, socketPath: join(dir, 'egress.sock') }
}

async function proxy(t, overrides = {}) {
  const { dir, socketPath } = place(t)
  const instance = await startEgressProxy({
    socketPath,
    allow: ['example.com:443'],
    resolver: resolverOf(PUBLIC),
    ...overrides,
  })
  t.after(() => instance.close())
  return { proxy: instance, socketPath, dir }
}

function exchange(socketPath, payload, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    const chunks = []
    let done = false
    const finish = error => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) {
        socket.destroy()
        reject(error)
      } else {
        resolve(Buffer.concat(chunks))
      }
    }
    const timer = setTimeout(() => finish(new Error('proxy exchange timed out')), timeout)
    socket.on('connect', () => socket.write(payload))
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => {
      finish()
      socket.destroy()
    })
    socket.on('close', () => finish())
    socket.on('error', error => finish(error))
  })
}

function replyOf(buffer) {
  const text = buffer.toString('latin1')
  const first = text.split('\r\n')[0] ?? ''
  const status = Number(/^HTTP\/1\.1 ([0-9]{3})\b/.exec(first)?.[1] ?? NaN)
  const body = text.includes('\r\n\r\n') ? text.slice(text.indexOf('\r\n\r\n') + 4) : ''
  return { status, first, body, text }
}

function echoServer(t) {
  const open = new Set()
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    socket.on('data', chunk => socket.write(chunk))
    socket.on('end', () => socket.end())
    socket.on('error', () => {})
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      t.after(async () => {
        for (const socket of open) socket.destroy()
        await new Promise(done => server.close(done))
      })
      resolve({ server, port: server.address().port })
    })
  })
}

async function openClient(socketPath) {
  const socket = net.connect(socketPath)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return socket
}

function reader(socket) {
  let buffer = Buffer.alloc(0)
  const waiters = []
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    for (const waiter of [...waiters]) waiter()
  })
  const waitFor = (predicate, timeout = 8000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      remove(check)
      reject(new Error('timed out waiting for tunnel data'))
    }, timeout)
    const check = () => {
      if (predicate(buffer)) {
        clearTimeout(timer)
        remove(check)
        resolve()
      }
    }
    const remove = waiter => {
      const index = waiters.indexOf(waiter)
      if (index >= 0) waiters.splice(index, 1)
    }
    waiters.push(check)
    check()
  })
  return {
    get: () => buffer,
    take: () => {
      const out = buffer
      buffer = Buffer.alloc(0)
      return out
    },
    readHeader: async () => {
      await waitFor(data => data.indexOf('\r\n\r\n') >= 0)
      const index = buffer.indexOf('\r\n\r\n')
      const head = buffer.subarray(0, index + 4).toString('latin1')
      buffer = buffer.subarray(index + 4)
      return head
    },
    waitFor,
  }
}

function closed(socket, timeout = 10000) {
  if (socket.readyState === 'closed') return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket did not close')), timeout)
    socket.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// Poll until the proxy reports no active connections with a generous deadline: a fixed 100x20ms gave only 2s to notice a destroyed client, which is not always enough under load, and the failure should say what the proxy still believed was active.
async function waitForNoActive(instance) {
  const deadline = Date.now() + 10000
  while (instance.stats.active !== 0 && Date.now() < deadline) await delay(20)
  assert.equal(instance.stats.active, 0, `proxy still reports ${instance.stats.active} active connection(s) after a client went away`)
}

test('the one address table allows global unicast and names each special-use range', () => {
  for (const address of ['8.8.8.8', PUBLIC, '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '198.20.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(blockedAddress(address), null, address)
  }
  assert.match(blockedAddress('127.0.0.1'), /loopback/)
  assert.match(blockedAddress('10.0.0.1'), /private/)
  assert.match(blockedAddress('100.64.0.1'), /carrier-grade NAT/)
  assert.match(blockedAddress('169.254.169.254'), /link-local/)
  assert.match(blockedAddress('198.18.0.1'), /benchmarking/)
  assert.match(blockedAddress('192.0.2.1'), /documentation/)
  assert.match(blockedAddress('fc00::1'), /unique-local/)
  assert.match(blockedAddress('fe80::1'), /link-local/)
  assert.match(blockedAddress('ff02::1'), /multicast/)
})

test('an allowed CONNECT tunnels bytes both ways through the checked address', async t => {
  const upstream = await echoServer(t)
  const seen = []
  let calls = 0
  const { socketPath } = await proxy(t, {
    resolver: async () => {
      calls++
      return [{ address: PUBLIC, family: 4 }]
    },
    connector: ({ address }) => {
      seen.push(address)
      return net.connect({ host: '127.0.0.1', port: upstream.port })
    },
  })

  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  const head = await read.readHeader()
  assert.match(head, /^HTTP\/1\.1 200 Connection Established\r\n/)
  client.write(HELLO)
  await read.waitFor(data => data.equals(HELLO))
  read.take()
  client.write('hello both ways')
  await read.waitFor(data => data.toString() === 'hello both ways')
  client.end()
  await closed(client)

  assert.equal(calls, 1, 'the resolver was consulted once')
  assert.deepEqual(seen, [PUBLIC], 'the connector used the checked address')
})

test('a large payload survives backpressure and a half-close', async t => {
  const upstream = await echoServer(t)
  const { socketPath } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const payload = Buffer.concat([HELLO, randomBytes(1024 * 1024)])

  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  client.end(payload)
  await closed(client, 15000)
  const echoed = read.take()
  assert.equal(echoed.length, payload.length)
  assert.ok(echoed.equals(payload), 'every byte came back in order')
})

test('a pipelined second CONNECT is tunneled, never interpreted', async t => {
  const upstream = await echoServer(t)
  const { socketPath } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const second = 'CONNECT evil.example:443 HTTP/1.1\r\n\r\n'
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write(Buffer.concat([Buffer.from('CONNECT example.com:443 HTTP/1.1\r\n\r\n'), HELLO, Buffer.from(second)]))
  const head = await read.readHeader()
  assert.match(head, /^HTTP\/1\.1 200/)
  await read.waitFor(data => data.toString().includes('evil.example'))
  client.end()
  await closed(client)
  const echoed = read.take()
  assert.ok(echoed.equals(Buffer.concat([HELLO, Buffer.from(second)])))
  assert.match(head, /^HTTP\/1\.1 200 Connection Established\r\n\r\n$/, 'only the first request was answered')
})

test('binary tunnel bytes in the same read as CONNECT are not parsed as headers', async t => {
  const upstream = await echoServer(t)
  const { socketPath } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const payload = Buffer.concat([HELLO, randomBytes(4096)])
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write(Buffer.concat([Buffer.from('CONNECT example.com:443 HTTP/1.1\r\n\r\n', 'latin1'), payload]))
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  await read.waitFor(data => data.length >= payload.length)
  client.end()
  await closed(client)
  assert.ok(read.take().equals(payload), 'every binary byte was tunneled')
})

test('exact host policy: unlisted names, subdomains and other ports are refused', async t => {
  const { socketPath } = await proxy(t)
  const unlisted = replyOf(await exchange(socketPath, 'CONNECT other.example:443 HTTP/1.1\r\n\r\n'))
  assert.equal(unlisted.status, 403)
  assert.equal(unlisted.body, "Denied other.example:443; add it to this session's network allowlist in the dashboard (vajra ui).\n")

  const subdomain = replyOf(await exchange(socketPath, 'CONNECT api.example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(subdomain.status, 403)

  const wrongPort = replyOf(await exchange(socketPath, 'CONNECT example.com:8443 HTTP/1.1\r\n\r\n'))
  assert.equal(wrongPort.status, 403)
  assert.equal(wrongPort.body, 'Denied port 8443; only TCP 443 is permitted.\n')

  assert.deepEqual([...ALLOWED_PORTS], [443])
})

test('uppercase and one trailing dot are normalized; two trailing dots are refused', async t => {
  const upstream = await echoServer(t)
  const seen = []
  const { socketPath } = await proxy(t, {
    resolverOf: undefined,
    connector: ({ address }) => {
      seen.push(address)
      return net.connect({ host: '127.0.0.1', port: upstream.port })
    },
  })

  for (const target of ['EXAMPLE.COM:443', 'Example.Com.:443']) {
    const client = await openClient(socketPath)
    const read = reader(client)
    client.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`)
    assert.match(await read.readHeader(), /^HTTP\/1\.1 200/, target)
    client.end()
    await closed(client)
  }
  assert.equal(seen.length, 2)
  assert.ok(seen.every(address => address === PUBLIC))

  const doubleDot = replyOf(await exchange(socketPath, 'CONNECT example.com..:443 HTTP/1.1\r\n\r\n'))
  assert.equal(doubleDot.status, 400)
  assert.match(doubleDot.body, /more than one trailing dot/)
})

test('IP literals in every spelling are denied before the allowlist', async t => {
  const { socketPath } = await proxy(t)
  const literals = [
    '127.0.0.1:443',
    '2130706433:443',
    '0x7f000001:443',
    '017700000001:443',
    '127.1:443',
    '0x7f.0.0.1:443',
    '[::1]:443',
    '[::ffff:127.0.0.1]:443',
    '[64:ff9b::7f00:1]:443',
    '::1:443',
  ]
  for (const target of literals) {
    const response = replyOf(await exchange(socketPath, `CONNECT ${target} HTTP/1.1\r\n\r\n`))
    assert.equal(response.status, 403, target)
    assert.match(response.body, /IP-literal CONNECT targets are denied/, target)
  }
})

test('the malicious CONNECT table is refused with a clear 4xx', async t => {
  const { socketPath } = await proxy(t)
  const manyHeaders = Array.from({ length: 70 }, (_, index) => `X-${index}: 1`).join('\r\n')
  const cases = [
    ['other method', 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n', 400],
    ['POST method', 'POST / HTTP/1.1\r\nHost: example.com\r\n\r\n', 400],
    ['origin form', 'CONNECT / HTTP/1.1\r\n\r\n', 400],
    ['origin form with host', 'CONNECT /example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['absolute form', 'CONNECT http://example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['absolute https form', 'CONNECT https://example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['missing port', 'CONNECT example.com HTTP/1.1\r\n\r\n', 400],
    ['empty port', 'CONNECT example.com: HTTP/1.1\r\n\r\n', 400],
    ['empty host', 'CONNECT :443 HTTP/1.1\r\n\r\n', 400],
    ['content-length 0', 'CONNECT example.com:443 HTTP/1.1\r\nContent-Length: 0\r\n\r\n', 400],
    ['content-length body', 'CONNECT example.com:443 HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello', 400],
    ['transfer-encoding', 'CONNECT example.com:443 HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n', 400],
    ['duplicate header', 'CONNECT example.com:443 HTTP/1.1\r\nX: 1\r\nX: 2\r\n\r\n', 400],
    ['duplicate content-length', 'CONNECT example.com:443 HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n', 400],
    ['folded header', 'CONNECT example.com:443 HTTP/1.1\r\nX: 1\r\n 2\r\n\r\n', 400],
    ['bare LF', 'CONNECT example.com:443 HTTP/1.1\n\n', 400],
    ['bare LF in header', 'CONNECT example.com:443 HTTP/1.1\r\nX: 1\n\n', 400],
    ['bare CR', 'CONNECT exa\rXmple.com:443 HTTP/1.1\r\n\r\n', 400],
    ['NUL in host', 'CONNECT exa\0mple.com:443 HTTP/1.1\r\n\r\n', 400],
    ['NUL in header', 'CONNECT example.com:443 HTTP/1.1\r\nX: a\0b\r\n\r\n', 400],
    ['control in request', 'CONNECT example.com:443 HTTP/1.1\r\nX: \x01\r\n\r\n', 400],
    ['userinfo', 'CONNECT user@example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['userinfo with password', 'CONNECT user:pass@example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['IPv4 dotted', 'CONNECT 192.168.1.1:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv4 decimal', 'CONNECT 3232235777:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv4 hex', 'CONNECT 0xc0a80101:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv4 octal', 'CONNECT 0300.0250.1.1:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv4 shortened', 'CONNECT 192.168.1:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv4 long', 'CONNECT 1.2.3.4.5:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv6 bracketed', 'CONNECT [::1]:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv6 mapped', 'CONNECT [::ffff:127.0.0.1]:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv6 bare', 'CONNECT ::1:443 HTTP/1.1\r\n\r\n', 403],
    ['IPv6 NAT64', 'CONNECT [64:ff9b::7f00:1]:443 HTTP/1.1\r\n\r\n', 403],
    ['wildcard', 'CONNECT *.example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['leading dot', 'CONNECT .example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['underscore', 'CONNECT _dmarc.example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['space in authority', 'CONNECT example .com:443 HTTP/1.1\r\n\r\n', 400],
    ['tab in authority', 'CONNECT example\t.com:443 HTTP/1.1\r\n\r\n', 400],
    ['path in authority', 'CONNECT example.com/path:443 HTTP/1.1\r\n\r\n', 400],
    ['scheme-relative', 'CONNECT //example.com:443 HTTP/1.1\r\n\r\n', 400],
    ['HTTP/2 version', 'CONNECT example.com:443 HTTP/2.0\r\n\r\n', 400],
    ['extra after version', 'CONNECT example.com:443 HTTP/1.1 extra\r\n\r\n', 400],
    ['port 0', 'CONNECT example.com:0 HTTP/1.1\r\n\r\n', 400],
    ['port too large', 'CONNECT example.com:99999 HTTP/1.1\r\n\r\n', 400],
    ['port leading zero', 'CONNECT example.com:0443 HTTP/1.1\r\n\r\n', 400],
    ['negative port', 'CONNECT example.com:-1 HTTP/1.1\r\n\r\n', 400],
    ['plus port', 'CONNECT example.com:+443 HTTP/1.1\r\n\r\n', 400],
    ['double trailing dot', 'CONNECT example.com..:443 HTTP/1.1\r\n\r\n', 400],
    ['non-ASCII host', 'CONNECT bücher.example:443 HTTP/1.1\r\n\r\n', 400],
    ['blank request line', '\r\n\r\n', 400],
    ['empty authority', 'CONNECT : HTTP/1.1\r\n\r\n', 400],
    ['three colons', 'CONNECT example.com:443:444 HTTP/1.1\r\n\r\n', 400],
    ['too many headers', `CONNECT example.com:443 HTTP/1.1\r\n${manyHeaders}\r\n\r\n`, 400],
    ['oversized header', `CONNECT example.com:443 HTTP/1.1\r\nX-Pad: ${'a'.repeat(9000)}\r\n\r\n`, 431],
  ]

  for (const [name, raw, status] of cases) {
    const response = replyOf(await exchange(socketPath, raw))
    assert.equal(response.status, status, `${name}: ${response.first}`)
    assert.ok(response.body.length > 0, `${name} has a text body`)
  }
})

test('the header timeout closes a slowloris request with 408', async t => {
  const { socketPath } = await proxy(t, { limits: { headerTimeoutMs: 100 } })
  const response = replyOf(await exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n'))
  assert.equal(response.status, 408)
  assert.match(response.body, /header timed out/)
})

test('the idle timeout tears down a tunnel that goes quiet', async t => {
  const upstream = await echoServer(t)
  const { socketPath } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
    limits: { idleTimeoutMs: 100 },
  })
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  client.write(HELLO)
  await read.waitFor(data => data.equals(HELLO))
  await closed(client, 3000)
})

test('a resolver answer in any private or special-use range denies the name', async t => {
  let answers = []
  const { socketPath } = await proxy(t, {
    resolver: async () => answers,
    connector: () => {
      throw new Error('the connector must not run for a denied DNS answer')
    },
  })
  const blocked = [
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::10.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::a00:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    '2001:db8::1',
    '2001:2::1',
    'ff02::1',
    '4000::1',
  ]
  for (const address of blocked) {
    assert.notEqual(blockedAddress(address), null, `${address} is in the range table`)
    answers = [{ address, family: address.includes(':') ? 6 : 4 }]
    const response = replyOf(await exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
    assert.equal(response.status, 403, address)
    assert.match(response.body, /DNS resolved to a loopback, private, link-local or special-use address/, address)
  }

  answers = [
    { address: PUBLIC, family: 4 },
    { address: '10.0.0.1', family: 4 },
  ]
  const mixed = replyOf(await exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(mixed.status, 403, 'one private answer denies the whole name')
})

test('a DNS failure is a 502 and a DNS timeout is a 504', async t => {
  const decisions = []
  const failed = await proxy(t, {
    resolver: async () => { throw new Error('nxdomain') },
    onDecision: decision => decisions.push(decision),
  })
  const failure = replyOf(await exchange(failed.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(failure.status, 502)
  assert.match(failure.body, /Could not resolve allowed host example\.com/)
  assert.deepEqual(decisions, [{
    host: 'example.com',
    port: 443,
    allowed: false,
    kind: 'failed',
    reason: 'Could not resolve allowed host example.com.',
  }])
  assert.equal(failed.proxy.stats.failed, 1)
  assert.equal(failed.proxy.stats.denied, 0)

  const timed = await proxy(t, {
    resolver: () => new Promise(() => {}),
    limits: { dnsTimeoutMs: 100 },
  })
  const timeout = replyOf(await exchange(timed.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(timeout.status, 504)
})

test('a refused or timed-out connection is a 502 or 504', async t => {
  const refused = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: 1 }),
  })
  const refusal = replyOf(await exchange(refused.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(refusal.status, 502)
  assert.match(refusal.body, /Could not connect to example\.com:443/)

  const timed = await proxy(t, {
    connector: () => new net.Socket(),
    limits: { connectTimeoutMs: 100 },
  })
  const timeout = replyOf(await exchange(timed.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(timeout.status, 504)
})

test('the next checked address is tried without resolving again', async t => {
  const upstream = await echoServer(t)
  const seen = []
  let calls = 0
  const { socketPath } = await proxy(t, {
    resolver: async () => {
      calls++
      return [{ address: PUBLIC, family: 4 }, { address: PUBLIC2, family: 4 }]
    },
    connector: ({ address }) => {
      seen.push(address)
      if (address === PUBLIC) {
        const socket = new net.Socket()
        process.nextTick(() => socket.destroy(new Error('simulated connect failure')))
        return socket
      }
      return net.connect({ host: '127.0.0.1', port: upstream.port })
    },
  })

  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  client.end()
  await closed(client)

  assert.equal(calls, 1, 'the resolver was never called a second time')
  assert.deepEqual(seen, [PUBLIC, PUBLIC2])
})

test('a second resolver answer is never consulted after the first connects', async t => {
  const upstream = await echoServer(t)
  const { socketPath } = await proxy(t, {
    resolver: async () => [{ address: PUBLIC, family: 4 }],
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  client.end()
  await closed(client)
  assert.equal(upstream.server.listening, true)
})

test('the proxy refuses a socket directory that group or others can reach', async t => {
  const { dir, socketPath } = place(t)
  const options = { socketPath, allow: ['example.com:443'], resolver: resolverOf(PUBLIC) }
  chmodSync(dir, 0o755)
  await assert.rejects(startEgressProxy(options), /mode 0700/)
  chmodSync(dir, 0o770)
  await assert.rejects(startEgressProxy(options), /mode 0700/)
  chmodSync(dir, 0o700)
  const instance = await startEgressProxy(options)
  await instance.close()
})

test('the proxy refuses a missing directory and an existing non-socket file', async t => {
  const { dir, socketPath } = place(t)
  const missing = join(dir, 'missing', 'egress.sock')
  await assert.rejects(startEgressProxy({ socketPath: missing, allow: [] }), /does not exist/)

  writeFileSync(socketPath, 'do not delete me')
  await assert.rejects(startEgressProxy({ socketPath, allow: [] }), /already exists and is not a socket/)
  assert.equal(existsSync(socketPath), true)
})

test('the concurrency cap answers 503 and recovers when a tunnel closes', async t => {
  const upstream = await echoServer(t)
  const { socketPath, proxy: instance } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
    limits: { maxConnections: 1 },
  })
  const first = await openClient(socketPath)
  const read = reader(first)
  first.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)

  const second = replyOf(await exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n'))
  assert.equal(second.status, 503)

  first.destroy()
  await waitForNoActive(instance)

  const third = await openClient(socketPath)
  const thirdRead = reader(third)
  third.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await thirdRead.readHeader(), /^HTTP\/1\.1 200/)
  third.destroy()
})

test('close removes the socket file and is idempotent', async t => {
  const { socketPath, proxy: instance } = await proxy(t)
  assert.equal(existsSync(socketPath), true)
  await instance.close()
  assert.equal(existsSync(socketPath), false)
  await instance.close()
  await assert.rejects(openClient(socketPath))
})

test('a client that resets mid-stream does not crash the proxy', async t => {
  const upstream = await echoServer(t)
  const { socketPath, proxy: instance } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const first = await openClient(socketPath)
  const read = reader(first)
  first.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  first.write(HELLO)
  first.write('some bytes')
  first.destroy()
  await waitForNoActive(instance)

  const second = await openClient(socketPath)
  const secondRead = reader(second)
  second.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await secondRead.readHeader(), /^HTTP\/1\.1 200/)
  second.write(HELLO)
  await secondRead.waitFor(data => data.equals(HELLO))
  secondRead.take()
  second.write('still alive')
  await secondRead.waitFor(data => data.toString() === 'still alive')
  second.end()
  await closed(second)
})

test('decisions are reported without console output', async t => {
  const decisions = []
  const { socketPath } = await proxy(t, { onDecision: decision => decisions.push(decision) })
  await exchange(socketPath, 'CONNECT other.example:443 HTTP/1.1\r\n\r\n')
  assert.deepEqual(decisions, [{
    host: 'other.example',
    port: 443,
    allowed: false,
    kind: 'denied',
    reason: "Denied other.example:443; add it to this session's network allowlist in the dashboard (vajra ui).",
  }])
})

test('addAllow lets the next CONNECT through, adds nothing else, and ignores a malformed entry', async t => {
  const upstream = await echoServer(t)
  const { proxy: instance, socketPath } = await proxy(t, { connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }) })

  const refuse = async host => {
    const client = await openClient(socketPath)
    const read = reader(client)
    client.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`)
    const head = await read.readHeader()
    client.destroy()
    return head
  }
  assert.match(await refuse('later.example'), /^HTTP\/1\.1 403/)

  instance.addAllow(['later.example:443', 'not a host', '*:443', ''])
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT later.example:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200 Connection Established\r\n/)
  client.destroy()

  assert.match(await refuse('other.example'), /^HTTP\/1\.1 403/, 'only the named host was added')
  assert.match(await refuse('anything.example'), /^HTTP\/1\.1 403/, 'a wildcard entry is not accepted')
})

test('addAllow accepts exactly the entries the policy parser accepts', async t => {
  const upstream = await echoServer(t)
  const { proxy: instance, socketPath } = await proxy(t, { connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }) })
  const statusOf = async host => {
    const client = await openClient(socketPath)
    const read = reader(client)
    client.write(`CONNECT ${host} HTTP/1.1\r\n\r\n`)
    const head = await read.readHeader()
    client.destroy()
    return head
  }
  instance.addAllow([
    'xn--bcher-kva.example:443',
    'intranet:443',
    '127.0.0.1:443',
    'UPPER.example:443',
    'trailing.example.:443',
    `${'a'.repeat(64)}.example:443`,
    'oddport.example:8443',
    'zero.example:0443',
  ])
  assert.match(await statusOf('xn--bcher-kva.example:443'), /^HTTP\/1\.1 200/, 'a punycode name is allowed live')
  assert.match(await statusOf('intranet:443'), /^HTTP\/1\.1 200/, 'a single-label name is allowed live')
  assert.match(await statusOf('upper.example:443'), /^HTTP\/1\.1 403/, 'an uppercase entry is ignored, not normalised')
  assert.match(await statusOf('127.0.0.1:443'), /^HTTP\/1\.1 403/, 'an IP-literal entry opens nothing')
  assert.match(await statusOf('oddport.example:443'), /^HTTP\/1\.1 403/, 'an entry on another port opens nothing')
})

test('a network session reports only the live entries addAllow actually accepted', async t => {
  const session = await startNetworkSession({ allow: [] })
  t.after(() => session.close())
  session.addAllow([
    'good.example:443',
    '127.0.0.1:443',
    'BAD.example:443',
    'intranet:443',
    'a..b:443',
    'good.example:0443',
    'odd.example:8443',
    `${'a'.repeat(64)}.example:443`,
  ])
  assert.deepEqual(session.allow, ['good.example:443', 'intranet:443'])
})

test('a client that ends or vanishes before a complete header gives its slot back', async t => {
  const { socketPath, proxy: instance } = await proxy(t, { limits: { maxConnections: 4, headerTimeoutMs: 60000 } })
  const leave = {
    'ends without a byte': socket => socket.end(),
    'is destroyed without a byte': socket => socket.destroy(),
    'ends inside the header': socket => socket.end('CONNECT example.com:443 HT'),
  }
  for (const [name, go] of Object.entries(leave)) {
    for (let round = 0; round < 4; round++) {
      const client = await openClient(socketPath)
      client.on('error', () => {})
      client.resume()
      go(client)
      await closed(client)
    }
    await waitForNoActive(instance)
    const next = replyOf(await exchange(socketPath, 'CONNECT other.example:443 HTTP/1.1\r\n\r\n'))
    assert.equal(next.status, 403, `the proxy still answers after a client that ${name}`)
  }
})

test('a refused client that never closes its side does not keep its slot', async t => {
  const { socketPath, proxy: instance } = await proxy(t, { limits: { refusalLingerMs: 100 } })
  const client = net.connect({ path: socketPath, allowHalfOpen: true })
  t.after(() => client.destroy())
  client.on('error', () => {})
  const read = reader(client)
  client.write('CONNECT other.example:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 403/, 'the refusal is delivered before the connection is dropped')
  await waitForNoActive(instance)
})

test('a dead address listed first does not hold up a working one', async t => {
  const upstream = await echoServer(t)
  const dead = []
  const { socketPath } = await proxy(t, {
    resolver: resolverOf('2606:4700::1', '2606:4700::2', '2606:4700::3', PUBLIC),
    connector: ({ address }) => {
      if (address === PUBLIC) return net.connect({ host: '127.0.0.1', port: upstream.port })
      const socket = new net.Socket()
      dead.push(socket)
      return socket
    },
  })
  const client = await openClient(socketPath)
  const read = reader(client)
  const started = Date.now()
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`)
  assert.equal(dead.length, 1, 'the other family is tried second')
  assert.ok(dead.every(socket => socket.destroyed), 'the attempt that lost is dropped at once')
  client.destroy()
})

test('every address is checked before any is tried, and one connection is kept when several answer', async t => {
  const upstream = await echoServer(t)
  const tried = []
  const slowly = ({ address }) => {
    tried.push(address)
    const socket = new net.Socket()
    setTimeout(() => { if (!socket.destroyed) socket.connect({ host: '127.0.0.1', port: upstream.port }) }, 600)
    return socket
  }
  const refused = await proxy(t, { resolver: resolverOf(PUBLIC, PUBLIC2, '10.0.0.1'), connector: slowly })
  assert.equal(replyOf(await exchange(refused.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')).status, 403)
  assert.deepEqual(tried, [])

  let live = 0
  upstream.server.on('connection', socket => { live++; socket.on('close', () => { live-- }) })
  const { socketPath, proxy: instance } = await proxy(t, { resolver: resolverOf(PUBLIC, PUBLIC2), connector: slowly })
  const client = await openClient(socketPath)
  const read = reader(client)
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  assert.match(await read.readHeader(), /^HTTP\/1\.1 200/)
  assert.deepEqual(tried, [PUBLIC, PUBLIC2])
  await delay(700)
  assert.equal(live, 1)
  assert.equal(instance.stats.allowed, 1)
  client.destroy()
})

test('closing the proxy during a dial starts no other, and is not recorded as a failed host', async t => {
  const tried = []
  const decisions = []
  let dialled
  const dialling = new Promise(resolve => { dialled = resolve })
  const { proxy: instance, socketPath } = await proxy(t, {
    resolver: resolverOf(PUBLIC, PUBLIC2),
    connector: ({ address }) => { tried.push(address); dialled(); return new net.Socket() },
    onDecision: decision => decisions.push(decision),
  })
  const client = await openClient(socketPath)
  client.on('error', () => {})
  client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  await dialling
  await instance.close()
  await delay(400)
  assert.deepEqual(tried, [PUBLIC])
  assert.deepEqual(decisions, [])
  client.destroy()
})

test('bytes are reported per host while a tunnel is open, and exactly once in all', async t => {
  const upstream = await echoServer(t)
  const total = { sent: 0, received: 0 }
  const seen = new Set()
  const { socketPath, proxy: instance } = await proxy(t, {
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
    limits: { trafficReportMs: 50 },
    onTraffic: ({ host, port, sent, received }) => { seen.add(`${host}:${port}`); total.sent += sent; total.received += received },
  })
  const size = 300_000 + HELLO.length
  const start = async first => {
    const client = await openClient(socketPath)
    client.on('error', () => {})
    const read = reader(client)
    client.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n')
    await read.readHeader()
    client.write(first)
    await read.waitFor(data => data.length >= first.length)
    return client
  }
  const client = await start(Buffer.concat([HELLO, randomBytes(300_000)]))
  await delay(200)
  assert.deepEqual(total, { sent: size, received: size }, 'reported before the tunnel closes')
  client.destroy()
  await waitForNoActive(instance)
  await delay(100)
  assert.deepEqual(total, { sent: size, received: size }, 'closing does not count them again')

  await start(HELLO)
  const closing = instance.close()
  assert.deepEqual(total, { sent: size + HELLO.length, received: size + HELLO.length }, 'close reports what is left before it returns')
  await closing
  assert.deepEqual([...seen], ['example.com:443'])
})

test('removeAllow refuses the next CONNECT and closes the open connections to that host only', async t => {
  const upstream = await echoServer(t)
  const { proxy: instance, socketPath } = await proxy(t, {
    allow: ['example.com:443', 'kept.example:443'],
    connector: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  const open = async host => {
    const client = await openClient(socketPath)
    client.on('error', () => {})
    t.after(() => client.destroy())
    const read = reader(client)
    client.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`)
    return { client, head: await read.readHeader(), read }
  }
  const removed = await open('example.com')
  const second = await open('example.com')
  const kept = await open('kept.example')
  for (const { head } of [removed, second, kept]) assert.match(head, /^HTTP\/1\.1 200/)

  instance.removeAllow(['example.com:443', 'never.listed:443'])
  await Promise.all([closed(removed.client), closed(second.client)])
  assert.match((await open('example.com')).head, /^HTTP\/1\.1 403/)
  assert.equal(kept.client.destroyed, false)
  assert.match((await open('kept.example')).head, /^HTTP\/1\.1 200/)

  instance.addAllow(['example.com:443'])
  assert.match((await open('example.com')).head, /^HTTP\/1\.1 200/, 'a removed host can be added again')
})

test('a host removed while its connection is still being made is refused', async t => {
  const upstream = await echoServer(t)
  let dialled
  const dialling = new Promise(resolve => { dialled = resolve })
  let looked
  const looking = new Promise(resolve => { looked = resolve })
  const sockets = []
  const during = async (overrides, reached) => {
    const { proxy: instance, socketPath } = await proxy(t, overrides)
    const answer = exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
    await reached
    instance.removeAllow(['example.com:443'])
    return replyOf(await answer)
  }
  let dialledAfterLookup = false
  const lookup = await during({
    resolver: async () => { looked(); await delay(100); return [{ address: PUBLIC, family: 4 }] },
    connector: () => { dialledAfterLookup = true; return net.connect({ host: '127.0.0.1', port: upstream.port }) },
  }, looking)
  assert.equal(lookup.status, 403)
  assert.equal(dialledAfterLookup, false, 'a removed host is not contacted once the lookup returns')
  const connect = await during({
    connector: () => {
      const socket = new net.Socket()
      sockets.push(socket)
      setTimeout(() => { if (!socket.destroyed) socket.connect({ host: '127.0.0.1', port: upstream.port }) }, 100)
      dialled()
      return socket
    },
  }, dialling)
  assert.equal(connect.status, 403)
  assert.ok(sockets.every(socket => socket.destroyed))
})

test('removing a host drops the connection being dialled for it, and tries no other address, even if it is added back', async t => {
  for (const addBack of [false, true]) {
    const tried = []
    let dialled
    const dialling = new Promise(resolve => { dialled = resolve })
    const { proxy: instance, socketPath } = await proxy(t, {
      resolver: resolverOf(PUBLIC, PUBLIC2),
      connector: ({ address }) => {
        const socket = new net.Socket()
        tried.push({ address, socket })
        dialled()
        return socket
      },
    })
    const answer = exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
    await dialling
    instance.removeAllow(['example.com:443'])
    if (addBack) instance.addAllow(['example.com:443'])
    assert.equal(tried[0].socket.destroyed, true, 'dropped at once')
    assert.equal(replyOf(await answer).status, 403)
    assert.deepEqual(tried.map(entry => entry.address), [PUBLIC])
    await waitForNoActive(instance)
  }
})

test('removing a host drops every racing dial for it and starts none of the waiting ones', async t => {
  const dials = []
  let twoDialled
  const racing = new Promise(resolve => { twoDialled = resolve })
  const { proxy: instance, socketPath } = await proxy(t, {
    resolver: resolverOf(PUBLIC, PUBLIC2, '93.184.216.36'),
    limits: { connectStaggerMs: 60 },
    connector: ({ address }) => {
      const socket = new net.Socket()
      dials.push({ address, socket })
      if (dials.length === 2) twoDialled()
      return socket
    },
  })
  const answer = exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
  await racing
  instance.removeAllow(['example.com:443'])
  assert.ok(dials.every(dial => dial.socket.destroyed), 'both are dropped at once')
  assert.equal(replyOf(await answer).status, 403)
  await delay(150)
  assert.equal(dials.length, 2)
  await waitForNoActive(instance)
})

test('removing a host during its name lookup answers at once, and records a refusal even if the lookup then fails', async t => {
  let fail
  const decisions = []
  let looked
  const looking = new Promise(resolve => { looked = resolve })
  const { proxy: instance, socketPath } = await proxy(t, {
    resolver: () => new Promise((_, reject) => { fail = reject; looked() }),
    onDecision: decision => decisions.push(decision.kind),
  })
  const answer = exchange(socketPath, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n', 1000)
  await looking
  instance.removeAllow(['example.com:443'])
  instance.addAllow(['example.com:443'])
  assert.equal(replyOf(await answer).status, 403)
  fail(new Error('lookup failed'))
  await waitForNoActive(instance)
  assert.deepEqual(decisions, ['denied'])
})

test('an upload goes on after the server has ended its side', async t => {
  let uploaded = 0
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {})
    socket.on('data', chunk => { uploaded += chunk.length })
    socket.end('done talking')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  const { proxy: instance, socketPath } = await proxy(t, { loopbackPorts: [port] })
  const client = net.connect({ path: socketPath, allowHalfOpen: true })
  t.after(() => client.destroy())
  client.on('error', () => {})
  client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`)
  client.resume()
  await new Promise(resolve => client.once('end', resolve))
  for (let i = 0; i < 10; i++) { client.write('xx'); await delay(20) }
  client.end()
  await waitForNoActive(instance)
  assert.equal(uploaded, 20)
})
