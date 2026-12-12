import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { FakePageHarness } from './support/fake-dom.mjs'

// Machine figures for the dashboard strip: parsers and the snapshot builder
// run on fixture text, the route runs against a real dashboard spawned with
// a temporary HOME/state and a non-default port (never the owner's live
// dashboard or state), and the strip itself runs in the fake DOM.

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const {
  parseMeminfo,
  parseLoadavg,
  parseCpuStat,
  cpuPercentBetween,
  parseUptime,
  buildSystemSnapshot,
  collectSystemSnapshot,
} = await import(pathToFileURL(join(dist, 'ui', 'system.js')).href)
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)

const GIB = 1024 ** 3

test('parsers read fixture /proc text, and refuse malformed text field by field', () => {
  assert.deepEqual(parseMeminfo([
    'MemTotal:       16384000 kB',
    'MemFree:         1024000 kB',
    'MemAvailable:    8192000 kB',
    'SwapTotal:       4194304 kB',
    'SwapFree:        3145728 kB',
    '',
  ].join('\n')), {
    totalBytes: 16384000 * 1024,
    availableBytes: 8192000 * 1024,
    swapTotalBytes: 4194304 * 1024,
    swapFreeBytes: 3145728 * 1024,
  })
  assert.deepEqual(parseMeminfo('MemFree: 10 kB\n'), {
    totalBytes: null, availableBytes: null, swapTotalBytes: null, swapFreeBytes: null,
  })
  assert.equal(parseMeminfo('MemTotal: nope kB\n').totalBytes, null)
  assert.equal(parseMeminfo('').availableBytes, null)

  assert.deepEqual(parseLoadavg('0.52 0.58 0.59 2/1234 999\n'), { one: 0.52, five: 0.58, fifteen: 0.59 })
  assert.equal(parseLoadavg('1 2\n'), null)
  assert.equal(parseLoadavg('a b c\n'), null)
  assert.equal(parseLoadavg('-1 0 0\n'), null)

  // Guest time is already inside user/nice, so it must not inflate the total.
  const before = parseCpuStat('cpu  100 0 100 700 100 0 0 0 50 50\ncpu0 1 1 1 1 1 1 1 1 1 1\n')
  const after = parseCpuStat('cpu  150 0 150 800 100 0 0 0 60 60\n')
  assert.deepEqual(before, { total: 1000, idle: 800 })
  assert.deepEqual(after, { total: 1200, idle: 900 })
  assert.equal(cpuPercentBetween(before, after), 50)
  assert.equal(parseCpuStat('cpu0 1 1 1 1\n'), null, 'per-core lines are not the aggregate')
  assert.equal(parseCpuStat('cpu 1 2 x 4\n'), null)
  assert.equal(cpuPercentBetween(after, before), null, 'counters going backwards measure nothing')
  assert.equal(cpuPercentBetween(before, before), null, 'identical samples measure nothing')

  assert.equal(parseUptime('123456.78 900000.00\n'), 123456)
  assert.equal(parseUptime(''), null)
  assert.equal(parseUptime('-5 0\n'), null)
})

function fakeDeps(overrides = {}) {
  const sleeps = []
  const statCalls = []
  const statTexts = overrides.statTexts ?? [
    'cpu  100 0 100 700 100 0 0 0 0 0\n',
    'cpu  150 0 150 800 100 0 0 0 0 0\n',
  ]
  const texts = {
    meminfo: 'MemTotal: 16384000 kB\nMemFree: 1024000 kB\nMemAvailable: 8192000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
    loadavg: '0.52 0.58 0.59 2/1234 999\n',
    uptime: '123456.78 900000.00\n',
    ...(overrides.texts ?? {}),
  }
  const deps = {
    candidates: overrides.candidates ?? [{ role: 'state', path: '/state' }],
    cores: 8,
    now: () => 42,
    readProc: name => (name === 'stat' ? (statTexts.shift() ?? null) : (texts[name] ?? null)),
    sleep: async ms => { sleeps.push(ms) },
    statfs: path => {
      statCalls.push(path)
      return (overrides.statfs ?? { '/state': { bsize: 1024, blocks: 1000, bavail: 250 } })[path] ?? null
    },
    statDev: path => (overrides.devs ?? { '/state': 1 })[path] ?? null,
  }
  return { deps, sleeps, statCalls }
}

test('buildSystemSnapshot: memory is total minus MemAvailable, CPU comes from two samples', async () => {
  const { deps, sleeps } = fakeDeps()
  const snapshot = await buildSystemSnapshot(deps)
  assert.equal(snapshot.sampledAt, 42)
  // MemFree (1 GiB) would give a very different figure: used follows MemAvailable.
  assert.deepEqual(snapshot.memory, {
    totalBytes: 16384000 * 1024,
    availableBytes: 8192000 * 1024,
    usedBytes: 8192000 * 1024,
    usedPercent: 50,
  })
  assert.deepEqual(snapshot.swap, { totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPercent: 0 })
  assert.deepEqual(snapshot.cpu, { percent: 50, cores: 8 })
  assert.deepEqual(sleeps, [200], 'the two CPU samples are a short pause apart, inside this one request')
  assert.deepEqual(snapshot.load, { one: 0.52, five: 0.58, fifteen: 0.59, cores: 8 })
  assert.equal(snapshot.uptimeSeconds, 123456)
  assert.deepEqual(snapshot.disks, [{
    label: 'state', totalBytes: 1024000, freeBytes: 256000, usedBytes: 768000, usedPercent: 75,
  }])
})

test('buildSystemSnapshot: unreadable sources are unavailable, not zero, and do not break the rest', async () => {
  const { deps, sleeps } = fakeDeps({ texts: { meminfo: null, loadavg: null, uptime: null }, statTexts: [null] })
  deps.readProc = () => null
  const snapshot = await buildSystemSnapshot(deps)
  assert.equal(snapshot.memory, null)
  assert.equal(snapshot.swap, null)
  assert.equal(snapshot.cpu, null)
  assert.equal(snapshot.load, null)
  assert.equal(snapshot.uptimeSeconds, null)
  assert.deepEqual(sleeps, [], 'no second CPU sample is waited for when the first cannot be read')
  assert.equal(snapshot.disks.length, 1)
  assert.equal(snapshot.disks[0].usedPercent, 75, 'the disk still reports while /proc does not')
})

test('buildSystemSnapshot: each filesystem is listed once, and a failing statfs is an unavailable entry', async () => {
  const { deps, statCalls } = fakeDeps({
    candidates: [
      { role: 'state', path: '/state' },
      { role: 'home', path: '/home' },
      { role: 'project', path: '/proj-a' },
      { role: 'project', path: '/proj-b' },
      { role: 'project', path: '/proj-c' },
    ],
    devs: { '/state': 1, '/home': 1, '/proj-a': 1, '/proj-b': 2, '/proj-c': 3 },
    statfs: {
      '/state': { bsize: 1000, blocks: 100, bavail: 25 },
      '/proj-b': { bsize: 1000, blocks: 200, bavail: 100 },
    },
  })
  const snapshot = await buildSystemSnapshot(deps)
  assert.deepEqual(snapshot.disks.map(disk => disk.label), ['state', 'project', 'project 2'])
  assert.equal(snapshot.disks[0].usedPercent, 75)
  assert.equal(snapshot.disks[1].usedPercent, 50)
  assert.deepEqual(snapshot.disks[2], {
    label: 'project 2', totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null,
  })
  assert.ok(!statCalls.includes('/home') && !statCalls.includes('/proj-a'), 'a repeated filesystem is not measured again')
  for (const disk of snapshot.disks) {
    assert.deepEqual(Object.keys(disk).sort(), ['freeBytes', 'label', 'totalBytes', 'usedBytes', 'usedPercent'])
  }
})

test('collectSystemSnapshot reports the state filesystem once for temp HOME/state and a running project', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-system-home-')))
  const home = join(root, 'home')
  const state = join(root, 'state')
  const project = join(root, 'project')
  for (const dir of [home, state, project]) mkdirSync(dir, { recursive: true })
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' })
  t.after(() => {
    try { sleeper.kill('SIGKILL') } catch {}
    rmSync(root, { recursive: true, force: true })
  })
  const activityDir = join(state, 'vajra', 'activity', '20260101-000000-sys1')
  mkdirSync(activityDir, { recursive: true })
  writeFileSync(join(activityDir, 'meta.json'), JSON.stringify({
    version: 1,
    id: '20260101-000000-sys1',
    pid: sleeper.pid,
    startedAt: Date.now() - 1000,
    project,
    agent: 'claude',
    policy: 'balanced',
    network: 'restricted',
    allowlistSize: 0,
    headless: false,
    sources: { net: true, exec: true, files: true, changes: true },
  }))
  writeFileSync(join(activityDir, 'events.jsonl'), '')

  const saved = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  process.env.HOME = home
  process.env.XDG_STATE_HOME = state
  try {
    const snapshot = await collectSystemSnapshot()
    assert.ok(snapshot.memory !== null && snapshot.memory.totalBytes > 0, 'real /proc meminfo was not read')
    assert.ok(snapshot.cpu !== null && snapshot.cpu.percent >= 0 && snapshot.cpu.percent <= 100)
    assert.ok(snapshot.load !== null && snapshot.load.cores >= 1)
    assert.deepEqual(snapshot.disks.map(disk => disk.label), ['state'],
      'state, home and the running project share this temp filesystem, so it is listed once')
    assert.ok(!JSON.stringify(snapshot).includes(project), 'no path the client did not choose is exposed')
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME
    if (saved.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved.XDG_STATE_HOME
  }
})

async function freePort() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const server = createServer()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    await new Promise(resolve => server.close(resolve))
    if (port !== 7717) return port
  }
  throw new Error('could not find a non-default free port')
}

test('GET /api/system over a spawned dashboard: same auth as the other routes, aggregates only, no paths', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-system-')))
  const project = join(root, 'project')
  const project2 = join(root, 'other-project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, project2, home, state, temp]) mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash' }
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'BROWSER', 'VAJRA_DASHBOARD_PORT', 'VAJRA_HEADLESS']) delete env[key]
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) { try { child.kill('SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true })
  })
  const sleeper = track(spawn('sleep', ['30'], { env, stdio: 'ignore' }))
  const activityDir = join(state, 'vajra', 'activity', '20260101-000100-sys2')
  mkdirSync(activityDir, { recursive: true })
  writeFileSync(join(activityDir, 'meta.json'), JSON.stringify({
    version: 1,
    id: '20260101-000100-sys2',
    pid: sleeper.pid,
    startedAt: Date.now() - 1000,
    project: project2,
    agent: 'claude',
    policy: 'balanced',
    network: 'restricted',
    allowlistSize: 0,
    headless: false,
    sources: { net: true, exec: true, files: true, changes: true },
  }))
  writeFileSync(join(activityDir, 'events.jsonl'), '')

  const wantedPort = await freePort()
  assert.notEqual(wantedPort, 7717)
  const child = track(spawn(process.execPath, [cli, 'ui', '--port', String(wantedPort)], {
    cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'],
  }))
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let text = ''
  const { port, token } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no dashboard line after 15s; got:\n${text}`)), 15_000)
    const onData = chunk => {
      text += chunk
      const match = text.match(/vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/)
      if (match) { clearTimeout(timer); resolve({ port: Number(match[1]), token: match[2] }) }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`ui exited early (${code}):\n${text}`)) })
  })
  const base = `http://127.0.0.1:${port}`
  const call = (path, { method = 'GET', body, headers = {}, token: given = token } = {}) => fetch(base + path, {
    method,
    headers: {
      ...(given ? { Authorization: `Bearer ${given}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const raw = (path, headers) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  const auth = { Authorization: `Bearer ${token}` }

  assert.equal((await call('/api/system', { token: null })).status, 401)
  assert.equal((await call('/api/system', { token: 'wrong' })).status, 401)
  assert.equal(await raw('/api/system', { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await raw('/api/system', { ...auth, Host: `127.0.0.1:${port}`, Origin: 'http://evil.example' }), 403)
  assert.equal(await raw('/api/system', { ...auth, Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }), 200)
  assert.equal((await call('/api/system', { method: 'POST', body: {} })).status, 404)

  // A query naming a path changes nothing: the client supplies no input.
  const res = await call('/api/system?path=/etc/passwd')
  assert.equal(res.status, 200)
  const rawBody = await res.text()
  assert.ok(!rawBody.includes(home) && !rawBody.includes(project2) && !rawBody.includes(project),
    'the route returned a filesystem path')
  const body = JSON.parse(rawBody)
  assert.deepEqual(Object.keys(body).sort(), ['cpu', 'disks', 'load', 'memory', 'sampledAt', 'swap', 'uptimeSeconds'])
  assert.equal(typeof body.sampledAt, 'number')

  assert.deepEqual(Object.keys(body.memory).sort(), ['availableBytes', 'totalBytes', 'usedBytes', 'usedPercent'])
  assert.equal(body.memory.usedBytes, body.memory.totalBytes - body.memory.availableBytes)
  assert.ok(Math.abs(body.memory.usedPercent - (body.memory.usedBytes / body.memory.totalBytes) * 100) < 0.11)

  assert.deepEqual(Object.keys(body.cpu).sort(), ['cores', 'percent'])
  assert.ok(body.cpu.percent >= 0 && body.cpu.percent <= 100 && Number.isInteger(body.cpu.cores) && body.cpu.cores >= 1)
  assert.deepEqual(Object.keys(body.load).sort(), ['cores', 'fifteen', 'five', 'one'])
  assert.equal(body.load.cores, body.cpu.cores)
  assert.ok(body.load.one >= 0 && body.load.five >= 0 && body.load.fifteen >= 0)

  if (body.swap !== null) {
    assert.deepEqual(Object.keys(body.swap).sort(), ['freeBytes', 'totalBytes', 'usedBytes', 'usedPercent'])
    assert.equal(body.swap.usedBytes + body.swap.freeBytes, body.swap.totalBytes)
  }
  assert.ok(body.uptimeSeconds === null || body.uptimeSeconds >= 0)

  assert.equal(body.disks.length, 1, 'temp state, home and running project share one filesystem')
  const disk = body.disks[0]
  assert.deepEqual(Object.keys(disk).sort(), ['freeBytes', 'label', 'totalBytes', 'usedBytes', 'usedPercent'])
  assert.equal(disk.label, 'state')
  assert.equal(disk.usedBytes + disk.freeBytes, disk.totalBytes)
  assert.ok(disk.totalBytes > 0)

  const page = await fetch(base + '/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /id="system-strip"/)
  assert.match(html, /id="system-summary"/)
  assert.match(html, /id="system-toggle"/)
  assert.match(html, /\/api\/system/)
  assert.ok(!html.includes('innerHTML'), 'the strip script must not build HTML')

  child.kill('SIGTERM')
  const end = await Promise.race([exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

function systemFixture(overrides = {}) {
  return {
    sampledAt: 1700000000000,
    memory: { totalBytes: 16 * GIB, availableBytes: 8 * GIB, usedBytes: 8 * GIB, usedPercent: 50 },
    swap: { totalBytes: 4 * GIB, freeBytes: 3 * GIB, usedBytes: 1 * GIB, usedPercent: 25 },
    cpu: { percent: 23, cores: 8 },
    load: { one: 0.82, five: 0.6, fifteen: 0.45, cores: 8 },
    disks: [{ label: 'state', totalBytes: 500 * GIB, freeBytes: 380 * GIB, usedBytes: 120 * GIB, usedPercent: 24 }],
    uptimeSeconds: 3 * 86400 + 4 * 3600 + 30 * 60,
    ...overrides,
  }
}

function bootSystem({ system = systemFixture(), down = false } = {}) {
  let current = system
  const routes = url => {
    if (url === '/api/login') return { ok: true, secret: 'login-secret' }
    if (down && (url === '/api/sessions' || url === '/api/system')) return { networkError: new Error('fetch failed') }
    if (url === '/api/sessions') return { sessions: [] }
    if (url === '/api/system') return current
    return undefined
  }
  const harness = new FakePageHarness(renderUiPage('nonce'), { routes, hash: '#token=sekret' })
  harness.run(renderUiPage('nonce'))
  return { harness, routes, setSystem: value => { current = value } }
}

test('dashboard strip: one line with the headline figures, the rest behind Details', async () => {
  // The fake DOM ignores the cascade, so pin the rule that keeps the
  // details hidden in a real browser: display:flex would override [hidden].
  assert.match(renderUiPage('nonce'), /#system-detail\[hidden\] \{ display: none; \}/)
  const { harness: h } = bootSystem()
  await h.flush()
  const summary = h.textOf('system-summary')
  assert.match(summary, /Memory 8 GiB of 16 GiB \(50%\)/)
  assert.match(summary, /CPU 23%/)
  assert.match(summary, /Load 0\.82 of 8 cores/)
  assert.match(summary, /Swap 1 GiB of 4 GiB \(25%\)/)
  assert.match(summary, /state disk 24%/)
  assert.equal(h.byId('system-detail').hidden, true)
  assert.equal(h.byId('system-toggle').hidden, false)
  assert.equal(h.textOf('system-toggle'), 'Details')
  assert.ok(h.fetchCalls.some(call => call.url === '/api/system' && call.headers['X-Vajra-Dashboard-Secret'] === 'login-secret' && call.headers.Authorization === undefined))

  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.equal(h.byId('system-detail').hidden, false)
  assert.equal(h.byId('system-toggle').textContent, 'Hide details')
  assert.equal(h.byId('system-toggle').getAttribute('aria-expanded'), 'true')
  const detail = h.textOf('system-detail')
  assert.match(detail, /Memory: 8 GiB used of 16 GiB \(50%\), 8 GiB available\./)
  assert.match(detail, /Swap: 1 GiB used of 4 GiB \(25%\), 3 GiB free\./)
  assert.match(detail, /CPU: 23% of 8 cores\./)
  assert.match(detail, /Load average: 0\.82 \/ 0\.60 \/ 0\.45 \(1, 5 and 15 minutes\) on 8 cores\./)
  assert.match(detail, /state disk: 120 GiB used, 380 GiB free of 500 GiB \(24%\)\./)
  assert.match(detail, /Up: 3d 4h\./)
})

test('dashboard strip: a value above 90% (or load over the cores) is marked in words, not colour alone', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      memory: { totalBytes: 16 * GIB, availableBytes: 0.8 * GIB, usedBytes: 15.2 * GIB, usedPercent: 95 },
      load: { one: 9.5, five: 8, fifteen: 7, cores: 8 },
      disks: [{ label: 'state', totalBytes: 500 * GIB, freeBytes: 15 * GIB, usedBytes: 485 * GIB, usedPercent: 97 }],
    }),
  })
  await h.flush()
  const spans = h.byId('system-summary').children
  const find = needle => spans.find(span => span.textContent.includes(needle))
  const memory = find('Memory')
  assert.match(memory.textContent, /95%\) — high/)
  assert.equal(memory.className, 'sys-high')
  const disk = find('state disk')
  assert.match(disk.textContent, /97% — high/)
  assert.equal(disk.className, 'sys-high')
  const load = find('Load')
  assert.match(load.textContent, /— high/)
  assert.equal(load.className, 'sys-high')
  const cpu = find('CPU')
  assert.equal(cpu.className, '', 'an ordinary CPU figure is not highlighted')
  assert.doesNotMatch(cpu.textContent, /high/)
})

test('dashboard strip: unavailable fields are named unavailable in the details, never shown as zero', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      memory: null,
      swap: null,
      cpu: null,
      load: null,
      disks: [{ label: 'state', totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null }],
      uptimeSeconds: null,
    }),
  })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine unavailable')
  assert.equal(h.byId('system-toggle').hidden, false)
  h.click(h.byId('system-toggle'))
  await h.flush()
  const detail = h.textOf('system-detail')
  assert.match(detail, /Memory: unavailable\./)
  assert.match(detail, /Swap: unavailable\./)
  assert.match(detail, /CPU: unavailable\./)
  assert.match(detail, /Load average: unavailable\./)
  assert.match(detail, /state disk: unavailable\./)
  assert.doesNotMatch(detail, /Up:/)
})

test('dashboard strip: no swap configured is said plainly and takes no room in the line', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({ swap: { totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPercent: 0 } }),
  })
  await h.flush()
  assert.doesNotMatch(h.textOf('system-summary'), /Swap/)
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.match(h.textOf('system-detail'), /Swap: none configured\./)
})

test('dashboard strip: losing the server marks the last values stale, and recovery replaces them', async () => {
  const { harness: h, routes, setSystem } = bootSystem()
  await h.flush()
  assert.match(h.textOf('system-summary'), /Memory 8 GiB/)
  const systemCalls = () => h.fetchCalls.filter(call => call.url === '/api/system').length
  assert.equal(systemCalls(), 1)

  h.routes = url => (url === '/api/sessions' || url === '/api/system')
    ? { networkError: new Error('fetch failed') }
    : routes(url)
  await h.runIntervals()
  assert.match(h.textOf('system-summary'), /Memory 8 GiB of 16 GiB \(50%\)/)
  assert.match(h.textOf('system-summary'), /state disk 24% · stale/)
  assert.equal(systemCalls(), 1, 'the system poll follows the sessions backoff instead of retrying on its own')
  await h.runIntervals()
  assert.match(h.textOf('system-summary'), /stale/, 'values stay labelled stale through the backoff ticks')

  setSystem(systemFixture({
    memory: { totalBytes: 16 * GIB, availableBytes: 12 * GIB, usedBytes: 4 * GIB, usedPercent: 25 },
  }))
  h.routes = routes
  for (let tick = 0; tick < 12; tick += 1) await h.runIntervals()
  assert.match(h.textOf('system-summary'), /Memory 4 GiB of 16 GiB \(25%\)/)
  assert.doesNotMatch(h.textOf('system-summary'), /stale/)
})

test('dashboard strip: a server that is down at first load shows unavailable, never figures', async () => {
  const { harness: h } = bootSystem({ down: true })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine unavailable')
  assert.equal(h.byId('system-toggle').hidden, true)
})

test('dashboard strip: a hostile disk label travels only as text', async () => {
  const hostile = '<img src=x onerror=alert(1)>'
  const { harness: h } = bootSystem({
    system: systemFixture({
      disks: [{ label: hostile, totalBytes: 100, freeBytes: 25, usedBytes: 75, usedPercent: 75 }],
    }),
  })
  await h.flush()
  assert.ok(h.textOf('system-summary').includes(hostile))
  assert.equal(h.all('img').length, 0)
  assert.ok(h.textWrites.some(write => write.text.includes(hostile)), 'the label was written as text')
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.ok(h.textOf('system-detail').includes(hostile))
  assert.equal(h.all('img').length, 0)
})
