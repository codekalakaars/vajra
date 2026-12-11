import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Abstract unix sockets belong to a network namespace, not to the filesystem, so the view and the path rules
 * cannot hide them. With the network open the confined shell shares the host's namespace, so a host's
 * abstract sockets (X11, and on many desktops the D-Bus session bus) are reachable unless Landlock scoping
 * (ABI 6, Linux 6.12) forbids it. With a restricted network the shell has its own namespace and cannot
 * see them at all.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { currentCapabilities } = await import(pathToFileURL(join(dist, 'guard', 'enforcement.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const abi = currentCapabilities(process.env).abi ?? 0

const client = name => `
import socket
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(5)
try:
    s.connect('\\0${name}'); print('REACHED', s.recv(32).decode())
except Exception as e:
    print('BLOCKED', type(e).__name__)
`

async function withHostSocket(name, body) {
  const server = spawn('python3', ['-c', `
import socket
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind('\\0${name}'); s.listen(4); s.settimeout(30)
print('READY', flush=True)
while True:
    try:
        c, _ = s.accept(); c.sendall(b'HOST-SECRET'); c.close()
    except Exception:
        break
`], { stdio: ['ignore', 'pipe', 'ignore'] })
  // Bounded readiness: an unbounded wait here hangs before the try block,
  // so the finally never kills the server and the leaked child (and its
  // pipes) keep this file's process alive after the test times out.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('host socket server did not become ready within 15s')), 15000)
    const done = fn => data => { clearTimeout(timer); fn(data) }
    server.stdout.once('data', done(resolve))
    server.once('error', done(reject))
    server.once('exit', done(() => reject(new Error('host socket server exited before becoming ready'))))
  }).catch(e => { server.kill(); throw e })
  try { return await body() } finally { server.kill() }
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-abstract-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  const run = (...args) => spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', ...args], {
    cwd: project,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  return { run }
}

test('open network: a host abstract socket is blocked by Landlock scoping on ABI 6+, reachable (a documented gap) before it', { skip }, async t => {
  const { run } = fixture(t)
  const name = `vajra-test-open-${process.pid}`
  const result = await withHostSocket(name, () => run('--network', 'open', '--agent', 'none', '--', 'python3', '-c', client(name)))
  assert.equal(result.status, 0, result.stderr)
  if (abi >= 6) assert.match(result.stdout, /BLOCKED/, `ABI ${abi} must block abstract sockets created outside the sandbox: ${result.stdout}`)
  else assert.match(result.stdout, /REACHED HOST-SECRET/, `ABI ${abi} cannot scope abstract sockets; the gap is documented in docs/threat-model.md and this pin changes when the kernel can: ${result.stdout}`)
})

test('restricted network: the shell has its own namespace and cannot reach a host abstract socket on any kernel', { skip }, async t => {
  const { run } = fixture(t)
  const name = `vajra-test-netns-${process.pid}`
  const result = await withHostSocket(name, () => run('--learn-network', '--agent', 'none', '--', 'python3', '-c', client(name)))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /BLOCKED/)
})

test('a socket the sandboxed processes make among themselves still works under scoping', { skip }, t => {
  const { run } = fixture(t)
  const result = run('--network', 'open', '--agent', 'none', '--', 'python3', '-c', `
import socket, os
a = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); a.bind('\\0inside-${process.pid}'); a.listen(1)
pid = os.fork()
if pid == 0:
    c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); c.connect('\\0inside-${process.pid}'); c.sendall(b'hi'); os._exit(0)
conn, _ = a.accept(); print('INSIDE', conn.recv(2).decode()); os.waitpid(pid, 0)
`)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /INSIDE hi/)
})
