import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Network learning (`--learn-network`): the proxy lets any hostname on port 443 through and records it,
 * and keeps every other refusal: other ports, IP literals, and names that resolve to a private address.
 * No Internet and no real DNS: a resolver and a connector are injected, as in network-proxy.test.mjs.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { startNetworkSession, NetworkSessionManager } = await import(pathToFileURL(join(dist, 'network', 'session.js')).href)
const { learnedReport } = await import(pathToFileURL(join(dist, 'cli', 'shell.js')).href)

const PUBLIC = '93.184.216.34'

function upstream(t) {
  const server = net.createServer(socket => { socket.on('data', chunk => socket.write(chunk)); socket.on('error', () => {}) })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise(done => server.close(done)))
    resolve(server.address().port)
  }))
}

function connect(socketPath, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let data = ''
    socket.on('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`))
    socket.on('data', chunk => { data += chunk.toString('latin1'); if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data.split('\r\n')[0]) } })
    socket.on('error', reject)
    setTimeout(() => { socket.destroy(); resolve(data.split('\r\n')[0] || 'timeout') }, 5000)
  })
}

async function session(t, options = {}) {
  const port = await upstream(t)
  const lines = []
  const manager = new NetworkSessionManager()
  const started = await manager.start({
    allow: [],
    learn: true,
    resolver: async host => [{ address: host === 'internal.example' ? '10.0.0.5' : PUBLIC, family: 4 }],
    connector: () => net.connect({ host: '127.0.0.1', port }),
    write: line => lines.push(line),
    ...options,
  })
  t.after(() => manager.close())
  return { manager, started, lines }
}

test('learning lets any host on 443 through and records each one once', async t => {
  const { manager, started } = await session(t)
  assert.match(await connect(started.socketPath, 'one.example:443'), /^HTTP\/1\.1 200/)
  assert.match(await connect(started.socketPath, 'two.example:443'), /^HTTP\/1\.1 200/)
  assert.match(await connect(started.socketPath, 'one.example:443'), /^HTTP\/1\.1 200/)
  assert.deepEqual(manager.learned, ['one.example:443', 'two.example:443'])
  assert.equal(started.learning, true)
})

test('learning keeps the other refusals: port, IP literal and private resolution', async t => {
  const { manager, started } = await session(t)
  assert.match(await connect(started.socketPath, 'one.example:80'), /^HTTP\/1\.1 403/)
  assert.match(await connect(started.socketPath, '1.2.3.4:443'), /^HTTP\/1\.1 403/)
  assert.match(await connect(started.socketPath, 'internal.example:443'), /^HTTP\/1\.1 403/)
  assert.deepEqual(manager.learned, [], 'a refused target is never recorded as learned')
})

test('without learning an unlisted host is still denied and nothing is learned', async t => {
  const { manager, started } = await session(t, { learn: false, allow: ['listed.example:443'] })
  assert.match(await connect(started.socketPath, 'other.example:443'), /^HTTP\/1\.1 403/)
  assert.match(await connect(started.socketPath, 'listed.example:443'), /^HTTP\/1\.1 200/)
  assert.deepEqual(manager.learned, [])
  assert.equal(started.learning, false)
})

test('hosts learned before a restart are still in the final report', async t => {
  const { manager, started } = await session(t)
  assert.match(await connect(started.socketPath, 'before.example:443'), /^HTTP\/1\.1 200/)
  const port = await upstream(t)
  const next = await manager.restart({ allow: [], learn: true, resolver: async () => [{ address: PUBLIC, family: 4 }], connector: () => net.connect({ host: '127.0.0.1', port }) })
  assert.match(await connect(next.socketPath, 'after.example:443'), /^HTTP\/1\.1 200/)
  assert.deepEqual(manager.learned, ['before.example:443', 'after.example:443'])
})

test('the report lists sorted hosts and a ready-to-paste network key, or says nothing was used', () => {
  assert.match(learnedReport([]).join('\n'), /made no connection through the proxy/)
  const report = learnedReport(['b.example:443', 'a.example:443']).join('\n')
  assert.match(report, /2 hosts used/)
  assert.ok(report.indexOf('a.example:443') < report.indexOf('b.example:443'))
  assert.match(report, /"network": \{ "mode": "restricted", "allow": \["a\.example:443", "b\.example:443"\] \}/)
})

const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('a learning run says so, has no direct route out, and reports an unused proxy', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-learn-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'a.txt'), 'x\n')
  const run = (...command) => spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), 'run', '--no-browser', '--headless', '--learn-network', '--agent', 'none', '--', ...command], {
    cwd: project,
    env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  const quiet = run('true')
  assert.equal(quiet.status, 0, quiet.stderr)
  assert.match(quiet.stderr, /network: learning \(every host on 443 allowed and logged\)/)
  assert.match(quiet.stderr, /warning: network learning: every host on port 443 is allowed and recorded; this is not a restricted network/)
  assert.match(quiet.stderr, /made no connection through the proxy/)
  // A direct connection must have no route: learning widens the proxy, not the namespace.
  const direct = run('bash', '-c', '(exec 3<>/dev/tcp/93.184.216.34/443) 2>/dev/null && echo connected || echo no-route')
  assert.match(direct.stdout, /no-route/)
})
