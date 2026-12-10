import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Loopback forwarding for a restricted shell: exact host ports the shell may reach (`--allow-loopback`,
 * `--allow-parent-loopback`) and exact ports of its own servers the host may reach (`--publish`). Every other
 * loopback port stays on its own side of the namespace.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { startEgressProxy } = await import(pathToFileURL(join(dist, 'network', 'proxy.js')).href)
const { parentLoopbackPorts } = await import(pathToFileURL(join(dist, 'network', 'parent-loopback.js')).href)
const { parseLoopbackEndpoint, parsePort } = await import(pathToFileURL(join(dist, 'network', 'forward.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function server(t, reply = 'HOST-SERVICE') {
  const sockets = new Set()
  const srv = net.createServer(socket => { sockets.add(socket); socket.on('error', () => {}); socket.end(`HTTP/1.0 200 OK\r\nContent-Length: ${reply.length}\r\n\r\n${reply}`) })
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise(done => { for (const s of sockets) s.destroy(); srv.close(done) }))
    resolve(srv.address().port)
  }))
}

/** Whether this host has a ::1 loopback address at all; the IPv6 cases below skip cleanly without one. */
const ipv6Works = await new Promise(resolve => {
  const probe = net.createServer()
  probe.once('error', () => resolve(false))
  probe.listen(0, '::1', () => probe.close(() => resolve(true)))
})
const skip6 = skip || (ipv6Works ? false : 'this host has no ::1 loopback address')

function server6(t, reply = 'HOST6-SERVICE', port = 0) {
  const sockets = new Set()
  const srv = net.createServer(socket => { sockets.add(socket); socket.on('error', () => {}); socket.end(`HTTP/1.0 200 OK\r\nContent-Length: ${reply.length}\r\n\r\n${reply}`) })
  return new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(port, '::1', () => {
      t.after(() => new Promise(done => { for (const s of sockets) s.destroy(); srv.close(done) }))
      resolve(srv.address().port)
    })
  })
}

function connectThrough(socketPath, target) {
  return new Promise(resolve => {
    const socket = net.connect(socketPath)
    let data = ''
    socket.on('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`))
    socket.on('data', chunk => { data += chunk; if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data.split('\r\n')[0]) } })
    socket.on('error', () => resolve('error'))
    setTimeout(() => { socket.destroy(); resolve(data.split('\r\n')[0] || 'timeout') }, 5000)
  })
}

test('the proxy lets exactly the named host loopback ports through, and nothing else on loopback', async t => {
  const allowed = await server(t)
  const other = await server(t)
  const dir = mkdtempSync(join(tmpdir(), 'vajra-lb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const proxy = await startEgressProxy({ socketPath: join(dir, 'egress.sock'), allow: [], loopbackPorts: [allowed] })
  t.after(() => proxy.close())
  assert.match(await connectThrough(join(dir, 'egress.sock'), `127.0.0.1:${allowed}`), /^HTTP\/1\.1 200/)
  assert.match(await connectThrough(join(dir, 'egress.sock'), `localhost:${allowed}`), /^HTTP\/1\.1 200/)
  assert.match(await connectThrough(join(dir, 'egress.sock'), `127.0.0.1:${other}`), /^HTTP\/1\.1 403/, 'an unnamed host port stays refused')
  assert.match(await connectThrough(join(dir, 'egress.sock'), `127.0.0.2:${allowed}`), /^HTTP\/1\.1 403/, 'only 127.0.0.1 itself')
  assert.match(await connectThrough(join(dir, 'egress.sock'), `[::1]:${allowed}`), /^HTTP\/1\.1 403/)
  const none = await startEgressProxy({ socketPath: join(dir, 'none.sock'), allow: [] })
  t.after(() => none.close())
  assert.match(await connectThrough(join(dir, 'none.sock'), `127.0.0.1:${allowed}`), /^HTTP\/1\.1 403/, 'without the option loopback is refused as before')
})

test('ports parse strictly', () => {
  assert.equal(parsePort('3773', '--allow-loopback'), 3773)
  for (const bad of ['0', '65536', '-1', 'abc', '80x', '']) assert.throws(() => parsePort(bad, '--publish'), /port number/)
  // A plain port is the host's 127.0.0.1, as it has always meant; [::1]:<port> is the host's ::1 exactly.
  assert.deepEqual(parseLoopbackEndpoint('3773', '--allow-loopback'), { port: 3773, family: 4 })
  assert.deepEqual(parseLoopbackEndpoint('[::1]:3773', '--allow-loopback'), { port: 3773, family: 6 })
  for (const bad of ['0', '[::1]:0', '[::1]:65536', '[::1]3773', '::1:3773', '[::ffff:127.0.0.1]:3773', 'localhost:3773', '127.0.0.1:3773', '[0:0:0:0:0:0:0:1]:3773']) {
    assert.throws(() => parseLoopbackEndpoint(bad, '--allow-loopback'), /--allow-loopback needs/, bad)
  }
})

test('parent discovery reads only the ancestors\' listening loopback sockets', t => {
  const proc = mkdtempSync(join(tmpdir(), 'vajra-proc-'))
  t.after(() => rmSync(proc, { recursive: true, force: true }))
  const add = (pid, ppid, inodes) => {
    mkdirSync(join(proc, String(pid), 'fd'), { recursive: true })
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (x) S ${ppid} 1 1 0 -1 0\n`)
    writeFileSync(join(proc, String(pid), 'cmdline'), 'x\0')
    inodes.forEach((inode, index) => symlinkSync(`socket:[${inode}]`, join(proc, String(pid), 'fd', String(index + 3))))
  }
  add(1, 0, ['999'])
  add(100, 1, ['111', '222'])
  add(200, 100, ['333'])
  add(300, 200, [])
  add(400, 1, ['444'])
  mkdirSync(join(proc, 'net'))
  const row = (local, state, inode) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1`
  writeFileSync(join(proc, 'net', 'tcp'), ['  sl  local_address ...',
    row('0100007F:0EBD', '0A', '111'),   // 127.0.0.1:3773, listening, ancestor 100
    row('00000000:1F90', '0A', '222'),   // 0.0.0.0:8080: not loopback
    row('0100007F:1F91', '01', '333'),   // established, not listening
    row('0100007F:2000', '0A', '444'),   // listening, but not an ancestor
    row('0100007F:2001', '0A', '999'),   // pid 1 is never looked at
  ].join('\n'))
  writeFileSync(join(proc, 'net', 'tcp6'), ['  sl ...', row('00000000000000000000000001000000:1F92', '0A', '333')].join('\n'))
  assert.deepEqual(parentLoopbackPorts(300, { procRoot: proc }), [
    { port: 3773, family: 4 },
    // 8082 is the tcp6 ::1 listener of ancestor 200, kept as family 6: it opens [::1]:8082 only.
    { port: 8082, family: 6 },
  ])
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-fwd-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'inside.txt'), 'served-from-inside\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const run = args => spawnSync('node', [cli, 'run', '--no-browser', '--headless', ...args], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  const start = args => spawn('node', [cli, 'run', '--no-browser', '--headless', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  return { root, project, env, run, start }
}

const fetchWith = port => `python3 -c "
import urllib.request
try:
    print(urllib.request.urlopen('http://127.0.0.1:${port}/', timeout=5).read().decode())
except Exception as e: print('refused', type(e).__name__)"`

const fetchUrl = (label, url) => `python3 -c "
import urllib.request
try:
    print('${label}=' + urllib.request.urlopen('${url}', timeout=5).read().decode())
except Exception as e: print('${label}=refused', type(e).__name__)"`

// A raw IPv6 socket for the [::1] URL: python's urllib hands a bracketed [::1] URL to the *_PROXY
// relay (its NO_PROXY bypass does not match the bracketed spelling), which is the client's proxy-env
// handling, not the forwarding path under test. A program that connects to [::1] itself reaches the
// forwarder's ::1 listener, and that is what this exercises.
const fetch6 = (label, port) => `python3 -c "
import socket
try:
    s = socket.socket(socket.AF_INET6); s.settimeout(5); s.connect(('::1', ${port})); s.sendall(b'GET / HTTP/1.0\\r\\n\\r\\n')
    data = b''
    while True:
        chunk = s.recv(4096)
        if not chunk: break
        data += chunk
    print('${label}=' + data.split(b'\\r\\n\\r\\n', 1)[1].decode().strip())
except Exception as e: print('${label}=refused', type(e).__name__)"`

test('a restricted shell reaches a host loopback port only when it is named', { skip }, async t => {
  const fx = fixture(t)
  const port = await server(t)
  const other = await server(t, 'OTHER')
  const named = await new Promise(resolve => {
    const child = fx.start(['--allow-loopback', String(port), '--agent', 'none', '--', 'sh', '-c', `${fetchWith(port)}; ${fetchWith(other)}`])
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', status => resolve({ status, out }))
  })
  assert.equal(named.status, 0)
  assert.match(named.out, /HOST-SERVICE/)
  assert.doesNotMatch(named.out, /OTHER/)
  const unnamed = await new Promise(resolve => {
    const child = fx.start(['--agent', 'none', '--', 'sh', '-c', fetchWith(port)])
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', status => resolve({ status, out }))
  })
  assert.match(unnamed.out, /refused/)
  assert.doesNotMatch(unnamed.out, /HOST-SERVICE/)
})

test('a published port lets the host reach a server inside a restricted shell, and stops with it', { skip }, async t => {
  const fx = fixture(t)
  const probe = net.createServer()
  const port = await new Promise(resolve => probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)) }))
  const child = fx.start(['--publish', String(port), '--agent', 'none', '--', 'python3', '-m', 'http.server', String(port), '--bind', '127.0.0.1'])
  t.after(() => child.kill('SIGKILL'))
  let body = ''
  for (let i = 0; i < 60 && !body.includes('served-from-inside'); i++) {
    body = await fetch(`http://127.0.0.1:${port}/inside.txt`).then(r => r.text()).catch(() => '')
    if (!body.includes('served-from-inside')) await delay(250)
  }
  assert.match(body, /served-from-inside/)
  child.kill('SIGTERM')
  await new Promise(resolve => child.on('close', resolve))
  const after = await fetch(`http://127.0.0.1:${port}/inside.txt`).then(() => 'reached').catch(() => 'closed')
  assert.equal(after, 'closed', 'the host listener goes away with the session')
})

test('--allow-parent-loopback reaches the port the program that started Vajra listens on', { skip }, async t => {
  const fx = fixture(t)
  // This test process is the parent: its own server is the "caller's" service.
  const port = await server(t, 'PARENT-MCP')
  const result = await new Promise(resolve => {
    const child = fx.start(['--allow-parent-loopback', '--agent', 'none', '--', 'sh', '-c', fetchWith(port)])
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', status => resolve({ status, out }))
  })
  assert.equal(result.status, 0)
  assert.match(result.out, /PARENT-MCP/)
})

test('a restricted shell named with --allow-loopback [::1]:<port> reaches the host ::1 service as [::1] and as localhost', { skip: skip6 }, async t => {
  const fx = fixture(t)
  const port = await server6(t)
  const script = [
    fetch6('V6', port),
    fetchUrl('LOCAL', `http://localhost:${port}/`),
    fetchUrl('V4URL', `http://127.0.0.1:${port}/`),
  ].join('; ')
  const result = await new Promise(resolve => {
    const child = fx.start(['--allow-loopback', `[::1]:${port}`, '--agent', 'none', '--', 'sh', '-c', script])
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', status => resolve({ status, out }))
  })
  assert.equal(result.status, 0)
  assert.match(result.out, /^V6=HOST6-SERVICE$/m, result.out)
  assert.match(result.out, /^LOCAL=HOST6-SERVICE$/m, result.out)
  // The forwarder also listens on 127.0.0.1 inside the namespace for a family-6 entry, and carries
  // that connection to [::1] on the host: a program given a 127.0.0.1 URL still reaches the IPv6
  // service it was pointed at, never an unrelated IPv4 one.
  assert.match(result.out, /^V4URL=HOST6-SERVICE$/m, result.out)
})

test('a [::1]-only ancestor service is reached as [::1] and localhost, and the unrelated IPv4 listener on the same port is not', { skip: skip6 }, async t => {
  const fx = fixture(t)
  // The launcher is the ancestor process vajra walks: it holds only the [::1] listener. The IPv4
  // decoy on the same port is held by a child of the launcher — a sibling of vajra, never an
  // ancestor — so parent discovery cannot have found it, and the proxy must not dial it either.
  const launcher = join(fx.root, 'parent6-launcher.mjs')
  writeFileSync(launcher, `
import net from 'node:net'
import { spawn } from 'node:child_process'
const [cli, project, fetchScript] = process.argv.slice(2)
const reply = 'V6-PARENT'
const srv6 = net.createServer(socket => { socket.on('error', () => {}); socket.end('HTTP/1.0 200 OK\\r\\nContent-Length: ' + reply.length + '\\r\\n\\r\\n' + reply) })
await new Promise((resolve, reject) => { srv6.once('error', reject); srv6.listen(0, '::1', resolve) })
const port = srv6.address().port
const decoy = spawn(process.execPath, ['-e', "const net = require('net'); const s = net.createServer(c => { c.on('error', () => {}); c.end('HTTP/1.0 200 OK\\\\r\\\\nContent-Length: 9\\\\r\\\\n\\\\r\\\\nV4-DECOY') }); s.listen(" + port + ", '127.0.0.1', () => process.stdout.write('ready\\\\n'))"], { stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise(resolve => decoy.stdout.once('data', resolve))
const child = spawn(process.execPath, [cli, 'run', '--no-browser', '--headless', '--allow-parent-loopback', '--agent', 'none', '--', 'sh', '-c', fetchScript.replaceAll('__PORT__', String(port))], { cwd: project, stdio: 'inherit' })
const code = await new Promise(resolve => child.on('close', resolve))
decoy.kill('SIGKILL')
srv6.close()
process.exit(code ?? 1)
`)
  const script = [
    fetch6('V6', '__PORT__'),
    fetchUrl('LOCAL', 'http://localhost:__PORT__/'),
    fetchUrl('V4URL', 'http://127.0.0.1:__PORT__/'),
  ].join('; ')
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [launcher, cli, fx.project, script], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
    child.on('close', status => { clearTimeout(timer); resolve({ status, out, err }) })
  })
  assert.equal(result.status, 0, result.err)
  assert.match(result.out, /^V6=V6-PARENT$/m, result.out)
  assert.match(result.out, /^LOCAL=V6-PARENT$/m, result.out)
  assert.doesNotMatch(result.out, /V4-DECOY/, 'the unrelated IPv4 service on the same port must never be reached through a [::1]-only discovery')
})

test('bad ports are usage errors, and an open network ignores forwarding', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.run(['--allow-loopback', 'abc', '--agent', 'none', '--', 'true']).status, 125)
  assert.equal(fx.run(['--publish', '70000', '--agent', 'none', '--', 'true']).status, 125)
  const open = fx.run(['--network', 'open', '--allow-loopback', '1234', '--publish', '1235', '--agent', 'none', '--', 'sh', '-c', 'echo ran'])
  assert.equal(open.status, 0, open.stderr)
  assert.match(open.stdout, /ran/)
})
