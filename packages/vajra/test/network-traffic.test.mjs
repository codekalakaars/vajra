import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

test('a burst inside the write interval is written when the interval ends, without more traffic', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-totals-')))
  const before = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = root
  t.after(() => { if (before === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = before; rmSync(root, { recursive: true, force: true }) })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const load = name => import(pathToFileURL(join(dist, 'activity', name)).href)
  const { getOrStartActivityLog, recordNet, recordTraffic, finishActivity } = await load('session.js')
  const { readEvents } = await load('log.js')
  const { summarize } = await load('summary.js')
  const log = getOrStartActivityLog({ project: root, network: 'restricted', sources: { net: true, changes: false, exec: false, files: false }, agent: null, policy: 'balanced' })
  const target = { host: 'a.example', port: 443 }
  const recorded = () => { const [host] = summarize(readEvents(log.dir)).hosts; return [host.sent, host.received] }
  recordNet({ ...target, outcome: 'allowed' })
  recordTraffic({ ...target, sent: 5, received: 1 })
  assert.deepEqual(recorded(), [5, 1])
  for (let i = 0; i < 20; i++) recordTraffic({ ...target, sent: 10, received: 0 })
  assert.deepEqual(recorded(), [5, 1], 'not one write for each report')
  t.mock.timers.tick(15_000)
  assert.deepEqual(recorded(), [205, 1])
  const written = readEvents(log.dir).length
  t.mock.timers.tick(60_000)
  assert.equal(readEvents(log.dir).length, written, 'nothing is written while nothing changes')
  finishActivity(0)
})

test('an upload from a real session shows in every form of its record', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-traffic-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project)
  mkdirSync(join(root, 'home'))
  const SIZE = 3 * 1024 * 1024
  writeFileSync(join(project, 'send.mjs'), `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
const socket = net.connect(Number(proxy.port), proxy.hostname)
socket.write('CONNECT 127.0.0.1:' + process.argv[2] + ' HTTP/1.1\\r\\n\\r\\n')
socket.once('data', () => { socket.end(Buffer.alloc(${SIZE})); socket.resume() })
`)
  let arrived = 0
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {})
    socket.on('data', chunk => { arrived += chunk.length })
    socket.on('end', () => socket.end('thanks'))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()

  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--allow-loopback', String(port), '--', 'node', 'send.mjs', String(port)], { cwd: project, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0, stderr)
  assert.equal(arrived, SIZE)

  const activity = (...args) => spawnSync(process.execPath, [cli, 'activity', ...args], { cwd: project, env, encoding: 'utf-8' }).stdout
  const [host] = JSON.parse(activity('export', 'last', '--format', 'json')).hosts.reached
  assert.deepEqual([host.host, host.port, host.sent, host.received], ['127.0.0.1', port, SIZE, 6])
  assert.match(activity('show', 'last'), /allowed ×1, sent 3 MiB, received 6 B/)
  assert.match(activity('export', 'last'), /\| sent 3 MiB, received 6 B \|/)
  assert.match(activity('tail', 'last'), /sent 3 MiB, received 6 B/)
})
