import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { startRelay } = await import(pathToFileURL(join(dist, 'network', 'relay.js')).href)
const { startOutwardForward } = await import(pathToFileURL(join(dist, 'network', 'forward.js')).href)

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'vajra-relay-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, upstreamPath: join(directory, 'upstream.sock') }
}

function listenUnix(t, path, handler) {
  const accepted = new Set()
  const server = createServer(socket => {
    accepted.add(socket)
    socket.on('close', () => accepted.delete(socket))
    handler(socket)
  })
  t.after(() => {
    for (const socket of accepted) socket.destroy()
    return new Promise(resolve => server.close(() => resolve()))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => resolve(server))
  })
}

function connectRelay(port) {
  return connect(port, '127.0.0.1')
}

function readExactly(socket, length) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const onData = (chunk) => {
      chunks.push(chunk)
      total += chunk.length
      if (total < length) return
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onEnd = () => { cleanup(); reject(new Error(`ended after ${total} of ${length} bytes`)) }
    const onError = error => { cleanup(); reject(error) }
    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('error', onError)
    }
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('error', onError)
  })
}

function onceData(socket) {
  return new Promise((resolve, reject) => {
    socket.once('data', resolve)
    socket.once('error', reject)
  })
}

test('a relay started after a named loopback forwarder is given a different port', async t => {
  const { upstreamPath } = fixture(t)
  const probe = await startRelay({ socketPath: upstreamPath })
  const named = probe.port
  await probe.close()
  const forwarder = await startOutwardForward(named, upstreamPath, 4)
  t.after(() => forwarder.close())
  const relay = await startRelay({ socketPath: upstreamPath })
  t.after(() => relay.close())
  assert.notEqual(relay.port, named, 'the relay must not take the named loopback port')
})

test('the relay forwards bytes in both directions', async t => {
  const { upstreamPath } = fixture(t)
  await listenUnix(t, upstreamPath, upstream => {
    upstream.write('hello-from-upstream')
    upstream.on('data', chunk => upstream.write(Buffer.concat([Buffer.from('echo:'), chunk])))
  })
  const relay = await startRelay({ socketPath: upstreamPath })
  t.after(() => relay.close())

  const client = connectRelay(relay.port)
  t.after(() => client.destroy())
  assert.equal((await onceData(client)).toString(), 'hello-from-upstream')
  client.write('abc')
  assert.equal((await onceData(client)).toString(), 'echo:abc')
})

test('the relay carries a large payload without dropping or reordering bytes', async t => {
  const { upstreamPath } = fixture(t)
  await listenUnix(t, upstreamPath, upstream => {
    upstream.on('data', chunk => upstream.write(chunk))
  })
  const relay = await startRelay({ socketPath: upstreamPath })
  t.after(() => relay.close())

  const payload = Buffer.alloc(2 * 1024 * 1024)
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251
  const client = connectRelay(relay.port)
  t.after(() => client.destroy())
  const received = readExactly(client, payload.length)
  client.write(payload)
  const back = await received
  assert.equal(back.length, payload.length)
  assert.equal(createHash('sha256').update(back).digest('hex'), createHash('sha256').update(payload).digest('hex'))
})

test('a client half-close still receives the upstream answer and its end', async t => {
  const { upstreamPath } = fixture(t)
  let sawEnd = false
  await listenUnix(t, upstreamPath, upstream => {
    upstream.on('data', () => {})
    upstream.on('end', () => {
      sawEnd = true
      upstream.end('answer-after-client-end')
    })
  })
  const relay = await startRelay({ socketPath: upstreamPath })
  t.after(() => relay.close())

  const client = connectRelay(relay.port)
  t.after(() => client.destroy())
  let data = ''
  const ended = new Promise(resolve => {
    client.on('data', chunk => { data += chunk.toString() })
    client.on('end', resolve)
  })
  client.write('question')
  client.end()
  await ended
  assert.equal(sawEnd, true)
  assert.equal(data, 'answer-after-client-end')
})

test('a client reset releases the upstream connection and the relay keeps serving', async t => {
  const { upstreamPath } = fixture(t)
  const upstreamClosed = []
  const upstreamSeen = []
  await listenUnix(t, upstreamPath, upstream => {
    upstreamSeen.push(upstream)
    upstream.on('data', chunk => upstream.write(chunk))
    upstream.on('close', () => upstreamClosed.push(true))
  })
  const relay = await startRelay({ socketPath: upstreamPath })
  t.after(() => relay.close())

  const first = connectRelay(relay.port)
  await new Promise((resolve, reject) => {
    first.once('connect', resolve)
    first.once('error', reject)
  })
  first.write('x')
  {
    const deadline = Date.now() + 10000
    while (upstreamSeen.length === 0 && Date.now() < deadline) await delay(20)
    assert.ok(upstreamSeen.length > 0, 'the relay never opened the upstream connection')
  }
  first.resetAndDestroy()
  {
    const deadline = Date.now() + 10000
    while (upstreamClosed.length === 0 && Date.now() < deadline) await delay(20)
  }
  assert.equal(upstreamClosed.length, 1, 'the upstream socket is closed when the client resets')

  const second = connectRelay(relay.port)
  t.after(() => second.destroy())
  second.write('still-here')
  const echo = await onceData(second)
  assert.equal(echo.toString(), 'still-here')
})

test('the relay closes connections beyond its cap instead of queueing them', async t => {
  const { upstreamPath } = fixture(t)
  const upstreams = []
  await listenUnix(t, upstreamPath, upstream => { upstreams.push(upstream) })
  const relay = await startRelay({ socketPath: upstreamPath, maxConnections: 2 })
  t.after(() => { for (const socket of upstreams) socket.destroy(); return relay.close() })

  const keep = [connectRelay(relay.port), connectRelay(relay.port)]
  t.after(() => { for (const socket of keep) socket.destroy() })
  await Promise.all(keep.map(socket => new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })))

  const third = connectRelay(relay.port)
  t.after(() => third.destroy())
  let thirdClosed = false
  const closed = new Promise(resolve => { third.once('close', () => { thirdClosed = true; resolve() }) })
  third.on('error', () => {})
  third.write('over-cap')
  await Promise.race([closed, delay(10000, undefined, { ref: false }).then(() => { throw new Error('the over-cap connection stayed open for 10s') })])
  assert.equal(thirdClosed, true)
  assert.ok(upstreams.length <= 2, 'no upstream is opened past the cap')
})
