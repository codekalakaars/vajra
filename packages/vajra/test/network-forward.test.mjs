import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { startInwardListener, startOutwardForward, startPublishedPort } = await import(pathToFileURL(join(dist, 'network', 'forward.js')).href)

const LIMIT = 64

async function listen(t, handler, where) {
  const open = new Set()
  const server = net.createServer(socket => {
    open.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => open.delete(socket))
    handler(socket)
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(...where, resolve) })
  t.after(async () => {
    for (const socket of open) socket.destroy()
    await new Promise(done => server.close(done))
  })
  return server
}

async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

function place(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-forward-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'x.sock')
}

const greet = socket => socket.write('hi')

// Resolves to whether the connection was served, and leaves a served one open.
function visit(t, target) {
  const socket = net.connect(target)
  t.after(() => socket.destroy())
  const served = new Promise(resolve => {
    socket.once('data', () => resolve(true))
    socket.once('close', () => resolve(false))
    socket.on('error', () => {})
  })
  return { socket, served }
}

async function checkLimit(t, target) {
  const visits = Array.from({ length: LIMIT }, () => visit(t, target))
  const served = await Promise.all(visits.map(entry => entry.served))
  assert.equal(served.filter(Boolean).length, LIMIT, 'every client up to the limit is served at the same time')
  assert.equal(await visit(t, target).served, false, 'the limit still holds')
  visits[0].socket.destroy()
  const deadline = Date.now() + 5000
  let again = false
  while (!again && Date.now() < deadline) again = await visit(t, target).served
  assert.equal(again, true, 'a closed client gives its place back')
}

test('a published port serves 64 clients at once, not 32', async t => {
  const path = place(t)
  await listen(t, greet, [path])
  const port = await freePort()
  const forwarder = await startPublishedPort(port, path)
  t.after(() => forwarder.close())
  await checkLimit(t, { port, host: '127.0.0.1' })
})

test('the listener inside the shell for a published port serves 64 clients at once', async t => {
  const path = place(t)
  const server = await listen(t, greet, [0, '127.0.0.1'])
  const forwarder = await startInwardListener(path, server.address().port)
  t.after(() => forwarder.close())
  await checkLimit(t, { path })
})

test('a forwarded loopback port serves 64 clients at once', async t => {
  const path = place(t)
  await listen(t, socket => socket.once('data', () => socket.write('HTTP/1.1 200 Connection Established\r\n\r\nhi')), [path])
  const port = await freePort()
  const forwarder = await startOutwardForward(port, path)
  t.after(() => forwarder.close())
  await checkLimit(t, { port, host: '127.0.0.1' })
})

test('a forwarded connection is closed when the proxy ends without answering', async t => {
  const path = place(t)
  await listen(t, socket => socket.end(), [path])
  const port = await freePort()
  const forwarder = await startOutwardForward(port, path)
  t.after(() => forwarder.close())
  const { served } = visit(t, { port, host: '127.0.0.1' })
  const timeout = new Promise(resolve => setTimeout(() => resolve('still open'), 1500))
  assert.equal(await Promise.race([served, timeout]), false)
})
