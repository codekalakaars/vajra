import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `--allow-parent-loopback` opens the loopback ports of the programs that started Vajra, and only theirs. These tests pin the
 * edges of "ancestor": a service manager that adopted the chain is not one, a listener that is not on 127.0.0.1 or ::1 is
 * not one, and a process that is not above this one is never read.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { parentLoopbackPorts } = await import(pathToFileURL(join(dist, 'network', 'parent-loopback.js')).href)

function fakeProc(t) {
  const proc = mkdtempSync(join(tmpdir(), 'vajra-proc-'))
  t.after(() => rmSync(proc, { recursive: true, force: true }))
  mkdirSync(join(proc, 'net'))
  const add = (pid, ppid, name, inodes = []) => {
    mkdirSync(join(proc, String(pid), 'fd'), { recursive: true })
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${name}) S ${ppid} 1 1 0 -1 0\n`)
    writeFileSync(join(proc, String(pid), 'cmdline'), `${name}\0`)
    inodes.forEach((inode, index) => symlinkSync(`socket:[${inode}]`, join(proc, String(pid), 'fd', String(index + 3))))
  }
  const row = (local, state, inode) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1`
  const listen = (tcp, tcp6 = []) => {
    writeFileSync(join(proc, 'net', 'tcp'), ['  sl  local_address ...', ...tcp.map(([local, inode]) => row(local, '0A', inode))].join('\n'))
    writeFileSync(join(proc, 'net', 'tcp6'), ['  sl ...', ...tcp6.map(([local, inode]) => row(local, '0A', inode))].join('\n'))
  }
  return { proc, add, listen }
}

test('a service manager that adopted the chain is not an ancestor, whatever it listens on', t => {
  const fx = fakeProc(t)
  fx.add(1, 0, 'systemd')
  // `systemd --user` holds the sockets of socket-activated services and adopts every orphan of the session. A
  // wrapper whose real parent is gone, or any program started from a desktop terminal, has it above it.
  fx.add(1500, 1, 'systemd', ['9001'])
  fx.add(200, 1500, 'node', ['9002'])
  fx.add(300, 200, 'sh')
  fx.listen([['0100007F:2329', '9001'], ['0100007F:232A', '9002']])
  assert.deepEqual(parentLoopbackPorts(300, { procRoot: fx.proc }), [0x232A], 'only the real ancestor\'s port, not the service manager\'s')
})

test('a real ancestor below a service manager still counts', t => {
  const fx = fakeProc(t)
  fx.add(1, 0, 'systemd')
  fx.add(1500, 1, 'systemd')
  fx.add(1600, 1500, 'gnome-terminal-', ['9003'])
  fx.add(300, 1600, 'bash')
  fx.listen([['0100007F:2329', '9003']])
  // gnome-terminal-server is a real ancestor here, so it still counts; the walk only stops at the manager above it.
  assert.deepEqual(parentLoopbackPorts(300, { procRoot: fx.proc }), [0x2329])
})

test('listeners on other addresses and non-listening sockets are never ports of an ancestor', t => {
  const fx = fakeProc(t)
  fx.add(1, 0, 'init')
  fx.add(200, 1, 'node', ['1', '2', '3', '4', '5'])
  fx.add(300, 200, 'sh')
  fx.listen([
    ['00000000:1F90', '1'],      // 0.0.0.0: reachable from the network, not a private loopback service
    ['0200007F:1F91', '2'],      // 127.0.0.2
    ['0100007F:1F92', '9'],      // listening, but no ancestor holds it
  ], [
    ['00000000000000000000000000000000:1F93', '3'],   // :: (any address)
    ['0000000000000000FFFF00000100007F:1F94', '4'],   // ::ffff:127.0.0.1 (dual-stack mapped): not claimed as ::1
  ])
  assert.deepEqual(parentLoopbackPorts(300, { procRoot: fx.proc }), [])
})

test('a broken chain stops the walk: a process above a missing pid is not an ancestor', t => {
  const fx = fakeProc(t)
  fx.add(1, 0, 'init')
  // pid 250's parent (999) has no entry: the chain is broken, so nothing above is an ancestor of this process.
  fx.add(250, 999, 'node', ['9005'])
  fx.add(300, 250, 'sh')
  fx.add(999 + 1, 1, 'node', ['9006'])
  fx.listen([['0100007F:2329', '9005'], ['0100007F:232A', '9006']])
  assert.deepEqual(parentLoopbackPorts(300, { procRoot: fx.proc }), [0x2329])
})

// ---- the proxy side: no spelling of a loopback address other than 127.0.0.1 and localhost reaches a named port

import net from 'node:net'
const { startEgressProxy } = await import(pathToFileURL(join(dist, 'network', 'proxy.js')).href)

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

test('only 127.0.0.1 and localhost reach a named loopback port; every other spelling of loopback stays refused', async t => {
  const hits = []
  const srv = net.createServer(socket => { hits.push(socket.remoteAddress); socket.end('HTTP/1.0 200 OK\r\n\r\nSERVICE') })
  const port = await new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)))
  t.after(() => new Promise(done => srv.close(done)))
  const dir = mkdtempSync(join(tmpdir(), 'vajra-lbh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'egress.sock')
  const proxy = await startEgressProxy({ socketPath, allow: [], loopbackPorts: [port] })
  t.after(() => proxy.close())
  const refused = [
    `0x7f.0.0.1:${port}`, `2130706433:${port}`, `127.1:${port}`, `127.000.000.001:${port}`, `0177.0.0.1:${port}`,
    `127.0.0.2:${port}`, `127.255.255.254:${port}`, `0.0.0.0:${port}`, `0:${port}`,
    `[::1]:${port}`, `[::ffff:127.0.0.1]:${port}`, `[0:0:0:0:0:ffff:7f00:1]:${port}`, `::1:${port}`,
    `localhost.localdomain:${port}`, `foo.localhost:${port}`, `127.0.0.1@evil.example:${port}`, `localhost@127.0.0.1:${port}`,
    `127.0.0.1:0`, `127.0.0.1:${port + 1}`, `localhost:${port + 1}`, `127.0.0.1:00${port}`, `127.0.0.1:${port}x`, `127.0.0.1:+${port}`,
  ]
  for (const target of refused) assert.doesNotMatch(await connectThrough(socketPath, target), /^HTTP\/1\.1 200/, `${target} must not reach the loopback service`)
  assert.deepEqual(hits, [], 'the service was never touched by a refused spelling')
  for (const target of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `localhost.:${port}`]) {
    assert.match(await connectThrough(socketPath, target), /^HTTP\/1\.1 200/, target)
  }
  assert.ok(hits.every(address => address === '127.0.0.1'), 'localhost is dialled as 127.0.0.1, never resolved through DNS or ::1')
})

test('a port 0 or out-of-range entry is never a named loopback port', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-lbh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'egress.sock')
  const proxy = await startEgressProxy({ socketPath, allow: [], loopbackPorts: [0, 70000, -1, 1.5] })
  t.after(() => proxy.close())
  for (const target of ['127.0.0.1:0', '127.0.0.1:70000', 'localhost:0', '127.0.0.1:1']) {
    assert.doesNotMatch(await connectThrough(socketPath, target), /^HTTP\/1\.1 200/, target)
  }
})

// ---- the inbound-socket directory, through the real shell

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('the confined program cannot create, replace, link or remove anything in the inbound directory of a published port', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-inb-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  const port = 47381
  writeFileSync(join(project, 'probe.py'), `
import os, socket
d = '/tmp/.vajra-inbound'
sock = d + '/in-${port}.sock'
def attempt(name, fn):
    try:
        fn(); print(name + ':ALLOWED')
    except Exception as e:
        print(name + ':denied')
attempt('create', lambda: open(d + '/evil', 'w').close())
attempt('bind', lambda: socket.socket(socket.AF_UNIX).bind(d + '/new.sock'))
attempt('symlink', lambda: os.symlink('/etc/passwd', d + '/sl'))
attempt('hardlink', lambda: os.link(sock, d + '/hl'))
attempt('rename', lambda: os.rename(sock, d + '/moved'))
attempt('unlink', lambda: os.unlink(sock))
attempt('mkdir', lambda: os.mkdir(d + '/sub'))
attempt('list', lambda: os.listdir(d))
attempt('write-egress', lambda: open('/tmp/.vajra-egress/x', 'w').close())
attempt('unlink-egress', lambda: os.unlink('/tmp/.vajra-egress/egress.sock'))
c = socket.socket(socket.AF_UNIX); c.settimeout(3)
try:
    c.connect(sock); print('connect-own-listener:ok')
except Exception as e:
    print('connect-own-listener:failed')
`)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.DISPLAY; delete env.WAYLAND_DISPLAY; delete env.XAUTHORITY
  const result = spawnSync('node', [join(dist, 'cli', 'index.js'), 'run', '--no-browser', '--headless', '--publish', String(port), '--agent', 'none', '--', 'python3', 'probe.py'], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  for (const name of ['create', 'bind', 'symlink', 'hardlink', 'rename', 'unlink', 'mkdir', 'list', 'write-egress', 'unlink-egress']) assert.match(result.stdout, new RegExp(`^${name}:denied$`, 'm'), `${name} must be denied`)
  assert.doesNotMatch(result.stdout, /:ALLOWED/)
  assert.match(result.stdout, /connect-own-listener:ok/, 'the program can still talk to its own published listener')
})
