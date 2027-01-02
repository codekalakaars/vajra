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
  readCpuTemperature,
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
    cpuTemperature: overrides.cpuTemperature ?? (() => null),
    now: () => 42,
    readProc: name => (name === 'stat' ? (statTexts.shift() ?? null) : (texts[name] ?? null)),
    sleep: async ms => { sleeps.push(ms) },
    statfs: path => {
      statCalls.push(path)
      return (overrides.statfs ?? { '/state': { bsize: 1024, blocks: 1000, bfree: 250, bavail: 250 } })[path] ?? null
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
    label: 'Vajra data', roles: ['state'], totalBytes: 1024000, freeBytes: 256000, usedBytes: 768000, reservedBytes: 0, usedPercent: 75,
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
      '/state': { bsize: 1000, blocks: 100, bfree: 25, bavail: 25 },
      '/proj-b': { bsize: 1000, blocks: 200, bfree: 100, bavail: 100 },
    },
  })
  const snapshot = await buildSystemSnapshot(deps)
  // State, home and the first project share one filesystem: it is named for
  // home, and carries all three roles so the popup can say what it holds.
  assert.deepEqual(snapshot.disks.map(disk => disk.label), ['home', 'project', 'project 2'])
  assert.deepEqual(snapshot.disks[0].roles, ['state', 'home', 'project'])
  assert.equal(snapshot.disks[0].usedPercent, 75)
  assert.equal(snapshot.disks[1].usedPercent, 50)
  assert.deepEqual(snapshot.disks[2], {
    label: 'project 2', roles: ['project'], totalBytes: null, freeBytes: null, usedBytes: null, reservedBytes: null, usedPercent: null,
  })
  assert.ok(!statCalls.includes('/home') && !statCalls.includes('/proj-a'), 'a repeated filesystem is not measured again')
  for (const disk of snapshot.disks) {
    assert.deepEqual(Object.keys(disk).sort(), ['freeBytes', 'label', 'reservedBytes', 'roles', 'totalBytes', 'usedBytes', 'usedPercent'])
  }
})

test('buildSystemSnapshot: disk used and percent follow df, with the reserve reported separately', async () => {
  // The shape of a real root filesystem: blocks 41043634 at 4096, of which
  // 8191564 are free in all and only 6088448 are available to you. df calls
  // that 126G of 157G at 85%; the old total-minus-free arithmetic charged
  // the reserve to the reader and reported about 133 GiB used instead.
  const bsize = 4096
  const blocks = 41043634
  const bfree = 8191564
  const bavail = 6088448
  const { deps } = fakeDeps({
    candidates: [{ role: 'home', path: '/home' }],
    devs: { '/home': 9 },
    statfs: { '/home': { bsize, blocks, bfree, bavail } },
  })
  const [disk] = (await buildSystemSnapshot(deps)).disks
  const used = (blocks - bfree) * bsize
  const free = bavail * bsize
  assert.equal(disk.label, 'home')
  assert.deepEqual(disk.roles, ['home'])
  assert.equal(disk.totalBytes, blocks * bsize)
  assert.equal(disk.usedBytes, used)
  assert.equal(disk.freeBytes, free)
  assert.equal(disk.reservedBytes, (bfree - bavail) * bsize)
  assert.equal(disk.usedBytes + disk.freeBytes + disk.reservedBytes, disk.totalBytes, 'used, free and reserved add up to the size')
  assert.ok(Math.abs(disk.usedPercent - (used / (used + free)) * 100) < 0.06, `percent is used/(used+free), got ${disk.usedPercent}`)
  assert.ok(disk.usedBytes < disk.totalBytes - disk.freeBytes, 'the reserve is not counted as used')

  // A statfs answer that cannot be told apart from nonsense (here, more
  // available than free) is unavailable as a whole, never partly shown.
  const bad = fakeDeps({
    candidates: [{ role: 'home', path: '/home' }],
    devs: { '/home': 9 },
    statfs: { '/home': { bsize: 1000, blocks: 100, bfree: 10, bavail: 25 } },
  })
  const [badDisk] = (await buildSystemSnapshot(bad.deps)).disks
  assert.deepEqual(badDisk, {
    label: 'home', roles: ['home'], totalBytes: null, freeBytes: null, usedBytes: null, reservedBytes: null, usedPercent: null,
  })
})

test('buildSystemSnapshot: plain disk names for separate and shared filesystems', async () => {
  const statfs = path => ({ bsize: 1000, blocks: 100, bfree: 50, bavail: 40 })
  const labelsAndRoles = async (candidates, devs) => {
    const { deps } = fakeDeps({ candidates, devs, statfs: Object.fromEntries(candidates.map(c => [c.path, statfs(c.path)])) })
    return (await buildSystemSnapshot(deps)).disks.map(disk => [disk.label, disk.roles])
  }
  // State on its own filesystem is the disk nobody has a name for, so it
  // is called what it holds; home beside it keeps its own plain name.
  assert.deepEqual(await labelsAndRoles(
    [{ role: 'state', path: '/state' }, { role: 'home', path: '/home' }, { role: 'project', path: '/proj' }],
    { '/state': 1, '/home': 2, '/proj': 3 },
  ), [
    ['Vajra data', ['state']],
    ['home', ['home']],
    ['project', ['project']],
  ])
  // A project sharing Vajra's data disk does not rename it, and the next
  // project-only disk is still the first project disk: no gap.
  assert.deepEqual(await labelsAndRoles(
    [{ role: 'state', path: '/state' }, { role: 'home', path: '/home' }, { role: 'project', path: '/proj-a' }, { role: 'project', path: '/proj-b' }],
    { '/state': 1, '/home': 2, '/proj-a': 1, '/proj-b': 3 },
  ), [
    ['Vajra data', ['state', 'project']],
    ['home', ['home']],
    ['project', ['project']],
  ])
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
    assert.deepEqual(snapshot.disks.map(disk => disk.label), ['home'],
      'state, home and the running project share this temp filesystem, so it is listed once as the home disk')
    // The fixture's sleeper may or may not verify as a running session on
    // this machine, so the project role is not asserted: state and home
    // sharing the filesystem is what names it, and every role is fixed.
    assert.ok(snapshot.disks[0].roles.includes('state') && snapshot.disks[0].roles.includes('home'))
    assert.ok(snapshot.disks[0].roles.every(role => ['state', 'home', 'project'].includes(role)))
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
  const child = track(spawn(process.execPath, [cli, 'ui', '--foreground', '--port', String(wantedPort)], {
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
  assert.deepEqual(Object.keys(body).sort(), ['cpu', 'cpuTemperature', 'disks', 'load', 'memory', 'sampledAt', 'swap', 'uptimeSeconds'])
  assert.equal(typeof body.sampledAt, 'number')

  assert.deepEqual(Object.keys(body.memory).sort(), ['availableBytes', 'totalBytes', 'usedBytes', 'usedPercent'])
  assert.equal(body.memory.usedBytes, body.memory.totalBytes - body.memory.availableBytes)
  assert.ok(Math.abs(body.memory.usedPercent - (body.memory.usedBytes / body.memory.totalBytes) * 100) < 0.11)

  assert.deepEqual(Object.keys(body.cpu).sort(), ['cores', 'percent'])
  assert.ok(body.cpu.percent >= 0 && body.cpu.percent <= 100 && Number.isInteger(body.cpu.cores) && body.cpu.cores >= 1)
  if (body.cpuTemperature !== null) assert.deepEqual(Object.keys(body.cpuTemperature).sort(), ['celsius', 'limitCelsius'], 'no sensor name or path')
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
  assert.deepEqual(Object.keys(disk).sort(), ['freeBytes', 'label', 'reservedBytes', 'roles', 'totalBytes', 'usedBytes', 'usedPercent'])
  assert.equal(disk.label, 'home')
  assert.ok(disk.roles.includes('state') && disk.roles.includes('home'))
  assert.ok(disk.roles.every(role => ['state', 'home', 'project'].includes(role)), 'roles are short fixed names only')
  assert.equal(disk.usedBytes + disk.freeBytes + disk.reservedBytes, disk.totalBytes, 'used, free and the system reserve add up to the size')
  assert.ok(Math.abs(disk.usedPercent - (disk.usedBytes / (disk.usedBytes + disk.freeBytes)) * 100) < 0.11,
    'the percent is used/(used+free) as df reports it, not used/total')
  assert.ok(disk.totalBytes > 0)

  const page = await fetch(base + '/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /id="system-strip"/)
  assert.match(html, /id="system-summary"/)
  assert.match(html, /id="system-toggle"/)
  assert.match(html, /id="system-dialog"/)
  assert.match(html, /aria-haspopup="dialog"/)
  assert.match(html, /\/api\/system/)
  assert.ok(!html.includes('innerHTML'), 'the strip script must not build HTML')

  child.kill('SIGTERM')
  const end = await Promise.race([exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
  await assert.rejects(fetch(base + '/'), 'the dashboard still answers after its process was stopped')
})

function systemFixture(overrides = {}) {
  return {
    sampledAt: 1700000000000,
    memory: { totalBytes: 16 * GIB, availableBytes: 8 * GIB, usedBytes: 8 * GIB, usedPercent: 50 },
    swap: { totalBytes: 4 * GIB, freeBytes: 3 * GIB, usedBytes: 1 * GIB, usedPercent: 25 },
    cpu: { percent: 23, cores: 8 },
    load: { one: 0.82, five: 0.6, fifteen: 0.45, cores: 8 },
    disks: [{ label: 'home', roles: ['home', 'state', 'project'], totalBytes: 510 * GIB, freeBytes: 380 * GIB, usedBytes: 120 * GIB, reservedBytes: 10 * GIB, usedPercent: 24 }],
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

// The popup rows as [label, value] pairs, in the order they are shown:
// several sections reuse a label such as Used, so the pairs are read with
// their section heading rather than flattened into one map.
function popupSections(h) {
  return h.byId('system-figures').children
    .filter(node => node.className === 'sys-section')
    .map(sec => {
      const heading = sec.children.find(node => node.tagName === 'H3')
      return { title: heading ? heading.textContent : '', text: sec.textContent, sec }
    })
}

function popupRows(h) {
  const out = []
  for (const sec of popupSections(h)) {
    for (const row of sec.sec.querySelectorAll('.sys-row')) {
      out.push({ section: sec.title, label: row.children[0].textContent, value: row.children[1].textContent, valueClass: row.children[1].className })
    }
  }
  return out
}

function popupRow(h, section, label) {
  const row = popupRows(h).find(r => r.section === section && r.label === label)
  assert.ok(row, `no popup row ${section}/${label} in ${JSON.stringify(popupRows(h))}`)
  return row
}

test('dashboard strip: a quiet Machine OK chip in the header opens the full figures in a dialog', async () => {
  // The popup is a native dialog sized for narrow screens, over the page's
  // own theme variables; pin those rules since the fake DOM ignores CSS.
  const page = renderUiPage('nonce')
  assert.match(page, /#system-dialog \{[^}]*100vw/)
  assert.match(page, /#system-dialog::backdrop/)
  assert.match(page, /<dialog id="system-dialog" aria-labelledby="system-dialog-title">/)
  assert.doesNotMatch(page, /Hide details/)
  const { harness: h } = bootSystem()
  await h.flush()
  const summary = h.textOf('system-summary')
  assert.equal(summary, 'Machine OK', 'the collapsed chip says Machine OK when nothing is high')
  assert.doesNotMatch(summary, /Memory|CPU|Load|disk/, 'the figures stay out of the header chip')
  const dialog = h.byId('system-dialog')
  const toggle = h.byId('system-toggle')
  assert.equal(dialog.open, false, 'the popup starts closed')
  assert.equal(toggle.hidden, false)
  assert.equal(h.textOf('system-toggle'), 'Machine OK')
  assert.ok(toggle.className.includes('sys-ok'))
  assert.equal(toggle.getAttribute('aria-haspopup'), 'dialog')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(toggle.getAttribute('aria-controls'), 'system-dialog')
  assert.ok(h.fetchCalls.some(call => call.url === '/api/system' && call.headers['X-Vajra-Dashboard-Secret'] === 'login-secret' && call.headers.Authorization === undefined))

  h.click(toggle)
  await h.flush()
  assert.equal(dialog.open, true, 'clicking the chip opens the popup')
  assert.equal(h.dialogCalls.filter(call => call.method === 'showModal').length, 1)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')

  assert.equal(popupRow(h, 'Memory', 'Used').value, '8 GiB (50%)')
  assert.equal(popupRow(h, 'Memory', 'Available').value, '8 GiB')
  assert.equal(popupRow(h, 'Memory', 'Total').value, '16 GiB')
  assert.equal(popupRow(h, 'Swap', 'Used').value, '1 GiB (25%)')
  assert.equal(popupRow(h, 'Swap', 'Free').value, '3 GiB')
  assert.equal(popupRow(h, 'Swap', 'Total').value, '4 GiB')
  assert.equal(popupRow(h, 'CPU', 'Use').value, '23% (short sample)')
  assert.equal(popupRow(h, 'CPU', 'Cores').value, '8')
  assert.equal(popupRow(h, 'Load', '1 minute').value, '0.82')
  assert.equal(popupRow(h, 'Load', '5 minutes').value, '0.60')
  assert.equal(popupRow(h, 'Load', '15 minutes').value, '0.45')
  assert.equal(popupRow(h, 'Load', 'Cores').value, '8')
  assert.equal(popupRow(h, 'home disk', 'Used').value, '120 GiB (24%)')
  assert.equal(popupRow(h, 'home disk', 'Free').value, '380 GiB')
  assert.equal(popupRow(h, 'home disk', 'Reserved by the system').value, '10 GiB')
  assert.equal(popupRow(h, 'home disk', 'Size').value, '510 GiB')
  assert.ok(h.textOf('system-detail').includes("Holds: home folder, Vajra's records, project files"),
    'the merged home disk says in words everything it holds')
  assert.equal(popupRow(h, 'System', 'Uptime').value, '3d 4h')
  assert.match(popupRow(h, 'System', 'Last updated').value, /^\d{2}:\d{2}:\d{2}$/)

  // The Close button closes it and focus returns to the header chip.
  h.click(h.byId('system-close'))
  await h.flush()
  assert.equal(dialog.open, false)
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(h.focusedElement, toggle, 'closing returns focus to the chip')

  // Esc closes a modal dialog in the browser without any page handler:
  // the dialog simply closes, and the page's close handler syncs and
  // refocuses exactly as it does for the Close button.
  h.click(toggle)
  await h.flush()
  assert.equal(dialog.open, true)
  dialog.close()
  await h.flush()
  assert.equal(dialog.open, false, 'Esc (the browser closing the dialog) closes the popup')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(h.focusedElement, toggle)

  // A click on the backdrop has the dialog itself as its target; a click
  // inside the popup names the child hit and must not close it.
  h.click(toggle)
  await h.flush()
  assert.equal(dialog.open, true)
  dialog.onclick({ target: h.byId('system-detail'), preventDefault: () => {} })
  assert.equal(dialog.open, true, 'a click inside the popup does not close it')
  h.click(dialog)
  await h.flush()
  assert.equal(dialog.open, false, 'a click on the backdrop closes the popup')
  assert.equal(h.focusedElement, toggle)
})

test('dashboard strip: a disk below the high mark keeps the chip OK and the popup shows its exact percent', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      disks: [{ label: 'home', roles: ['home'], totalBytes: 41043634 * 4096, freeBytes: 6088448 * 4096, usedBytes: (41043634 - 8191564) * 4096, reservedBytes: (8191564 - 6088448) * 4096, usedPercent: 84.4 }],
    }),
  })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine OK')
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.equal(popupRow(h, 'home disk', 'Used').value, '125.3 GiB (84.4%)')
})

test('dashboard strip: a value above 90% (or load over the cores) turns the chip into the warning text', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      memory: { totalBytes: 16 * GIB, availableBytes: 0.8 * GIB, usedBytes: 15.2 * GIB, usedPercent: 95 },
      load: { one: 9.5, five: 8, fifteen: 7, cores: 8 },
      disks: [{ label: 'home', roles: ['home'], totalBytes: 500 * GIB, freeBytes: 15 * GIB, usedBytes: 485 * GIB, reservedBytes: 0, usedPercent: 97 }],
    }),
  })
  await h.flush()
  const chip = h.textOf('system-summary')
  assert.match(chip, /^Machine high: /)
  assert.match(chip, /Memory 15\.2 GiB of 16 GiB \(95%\)/)
  assert.match(chip, /home disk 97%/)
  assert.match(chip, /Load 9\.50 of 8 cores/)
  assert.doesNotMatch(chip, /CPU/, 'an ordinary CPU figure is not called high')
  const toggle = h.byId('system-toggle')
  assert.ok(toggle.className.includes('sys-warn'), 'the warning chip carries the warning class')
  assert.match(toggle.getAttribute('aria-label'), /Machine high: /)

  // The popup says the same in words, on the row itself, not by colour.
  h.click(toggle)
  await h.flush()
  assert.equal(popupRow(h, 'Memory', 'Used').value, '15.2 GiB (95%) — high')
  assert.equal(popupRow(h, 'Memory', 'Used').valueClass, 'sys-high')
  assert.equal(popupRow(h, 'home disk', 'Used').value, '485 GiB (97%) — high')
  assert.equal(popupRow(h, 'Load', '1 minute').value, '9.50 — high')
})

test('dashboard strip: unavailable fields are named unavailable in the details, never shown as zero', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      memory: null,
      swap: null,
      cpu: null,
      load: null,
      disks: [{ label: 'home', roles: ['home', 'state'], totalBytes: null, freeBytes: null, usedBytes: null, reservedBytes: null, usedPercent: null }],
      uptimeSeconds: null,
    }),
  })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine unavailable')
  assert.equal(h.byId('system-toggle').hidden, false)
  h.click(h.byId('system-toggle'))
  await h.flush()
  const detail = h.textOf('system-detail')
  for (const title of ['Memory', 'Swap', 'CPU', 'Load', 'home disk']) {
    const sec = popupSections(h).find(s => s.title === title)
    assert.ok(sec, `no ${title} section in the popup`)
    assert.match(sec.text, /unavailable/, `${title} says unavailable, never a zero figure`)
  }
  assert.equal(popupRow(h, 'System', 'Uptime').value, 'unavailable')
  assert.match(detail, /Holds: home folder, Vajra's records/, 'an unavailable disk still says what it holds')
})

test('dashboard strip: no swap configured is said plainly and takes no room in the line', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({ swap: { totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPercent: 0 } }),
  })
  await h.flush()
  assert.doesNotMatch(h.textOf('system-summary'), /Swap/)
  h.click(h.byId('system-toggle'))
  await h.flush()
  const swapSec = popupSections(h).find(s => s.title === 'Swap')
  assert.ok(swapSec && swapSec.text.includes('none configured'), 'the popup says plainly that no swap is configured')
})

test('dashboard strip: losing the server marks the chip stale, and recovery clears it', async () => {
  const { harness: h, routes, setSystem } = bootSystem()
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine OK')
  const systemCalls = () => h.fetchCalls.filter(call => call.url === '/api/system').length
  assert.equal(systemCalls(), 1)

  h.routes = url => (url === '/api/sessions' || url === '/api/system')
    ? { networkError: new Error('fetch failed') }
    : routes(url)
  await h.runIntervals()
  assert.equal(h.textOf('system-summary'), 'Machine OK · stale')
  assert.equal(systemCalls(), 1, 'the system poll follows the sessions backoff instead of retrying on its own')
  await h.runIntervals()
  assert.match(h.textOf('system-summary'), /stale/, 'the chip stays labelled stale through the backoff ticks')
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.match(h.textOf('system-detail'), /Stale — showing the last values received/)
  assert.match(h.textOf('system-detail'), /8 GiB \(50%\)/, 'the last figures stay in the popup while stale')
  h.click(h.byId('system-close'))
  await h.flush()

  setSystem(systemFixture({
    memory: { totalBytes: 16 * GIB, availableBytes: 12 * GIB, usedBytes: 4 * GIB, usedPercent: 25 },
  }))
  h.routes = routes
  for (let tick = 0; tick < 12; tick += 1) await h.runIntervals()
  assert.equal(h.textOf('system-summary'), 'Machine OK')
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
      disks: [{ label: hostile, roles: [hostile, 'project'], totalBytes: 100, freeBytes: 25, usedBytes: 75, reservedBytes: 0, usedPercent: 75 }],
    }),
  })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine OK')
  assert.equal(h.all('img').length, 0)
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.ok(h.textOf('system-detail').includes(hostile), 'the label is shown in the popup heading as text')
  assert.ok(h.textWrites.some(write => write.text.includes(hostile)), 'the label was written as text')
  assert.equal(h.all('img').length, 0)
  // The hostile role is not one of the fixed names, so it contributes no
  // words of its own; only the recognised project role is described.
  assert.ok(h.textOf('system-detail').includes('Holds: project files'))
  assert.equal(h.all('img').length, 0)
})

test('dashboard popup: a poll while it is open refreshes it in place, keeping focus and scroll', async () => {
  const { harness: h, setSystem } = bootSystem()
  await h.flush()
  const dialog = h.byId('system-dialog')
  const toggle = h.byId('system-toggle')
  h.click(toggle)
  await h.flush()
  assert.equal(dialog.open, true)
  assert.equal(h.focusedElement, h.byId('system-close'))
  dialog.scrollTop = 37
  const showModals = () => h.dialogCalls.filter(call => call.method === 'showModal').length
  assert.equal(showModals(), 1)

  setSystem(systemFixture({
    memory: { totalBytes: 16 * GIB, availableBytes: 12 * GIB, usedBytes: 4 * GIB, usedPercent: 25 },
  }))
  await h.runIntervals()
  assert.equal(dialog.open, true, 'the popup stays open across a poll')
  assert.equal(showModals(), 1, 'the poll does not reopen the dialog')
  assert.equal(h.focusedElement, h.byId('system-close'), 'the poll does not move focus out of the popup')
  assert.equal(dialog.scrollTop, 37, 'the poll does not reset the popup scroll')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(popupRow(h, 'Memory', 'Used').value, '4 GiB (25%)', 'the figures update in place')
})

test('dashboard popup: losing the server marks the open popup stale, without closing it', async () => {
  const { harness: h, routes } = bootSystem()
  await h.flush()
  const dialog = h.byId('system-dialog')
  h.click(h.byId('system-toggle'))
  await h.flush()
  assert.equal(dialog.open, true)

  h.routes = url => (url === '/api/sessions' || url === '/api/system')
    ? { networkError: new Error('fetch failed') }
    : routes(url)
  await h.runIntervals()
  assert.equal(dialog.open, true, 'losing the server does not close the popup')
  assert.match(h.textOf('system-detail'), /Stale — showing the last values received/)
  assert.match(h.textOf('system-summary'), /stale/)
  assert.equal(popupRow(h, 'Memory', 'Used').value, '8 GiB (50%)', 'the last figures stay, marked stale')
})

function cards(h) {
  return h.byId('system-now').querySelectorAll('.sys-card').map(card => ({ title: card.querySelector('h3').textContent, big: card.querySelector('.sys-big').textContent, state: card.querySelector('.sys-state')?.textContent ?? '', className: card.className, text: card.textContent, card }))
}
const headline = h => h.byId('system-now').querySelector('.sys-headline').textContent

test('dashboard popup: with nothing to worry about it says so, and shows a card for each resource', async () => {
  const { harness: h } = bootSystem()
  await h.flush()
  assert.equal(headline(h), 'Nothing needs attention')
  assert.deepEqual(cards(h).map(one => [one.title, one.big, one.state]), [['Memory', '50%', ''], ['CPU', '23%', ''], ['home disk', '24%', '']])
  assert.match(cards(h)[0].text, /8 GiB available of 16 GiB/)
  assert.match(cards(h)[1].text, /Load 0\.82 of the 8 it can carry/)
  assert.match(cards(h)[2].text, /380 GiB free of 510 GiB/)
  assert.equal(cards(h)[0].card.querySelector('.sys-meter').children[0].style.width, '50%')
})

test('dashboard popup: what is close to its limit is named first, and never rounded up to high', async () => {
  const disk = { label: 'home', roles: ['home'], totalBytes: 160 * GIB, freeBytes: 15 * GIB, usedBytes: 137 * GIB, reservedBytes: 8 * GIB, usedPercent: 89.9 }
  const { harness: h } = bootSystem({ system: systemFixture({ disks: [disk] }) })
  await h.flush()
  assert.equal(h.textOf('system-summary'), 'Machine OK', 'the chip speaks up only at the high mark')
  assert.equal(headline(h), 'Home disk is filling up: 15 GiB left')
  assert.deepEqual([cards(h)[0].title, cards(h)[0].big, cards(h)[0].state, cards(h)[0].className], ['home disk', '89%', 'Filling up', 'sys-card watch'], 'its card comes first')
})

test('dashboard popup: the worst thing is the headline and the others follow it', async () => {
  const { harness: h } = bootSystem({
    system: systemFixture({
      memory: { totalBytes: 16 * GIB, availableBytes: 2.4 * GIB, usedBytes: 13.6 * GIB, usedPercent: 85 },
      load: { one: 9.5, five: 8, fifteen: 7, cores: 8 },
    }),
  })
  await h.flush()
  assert.equal(headline(h), 'More work is waiting than the processor can do: load 9.50 on 8 cores')
  assert.deepEqual(h.byId('system-now').querySelectorAll('.sys-more').map(one => one.textContent), ['Memory is getting tight: 2.4 GiB available'])
  assert.deepEqual(cards(h).map(one => [one.title, one.state]), [['CPU', 'Overloaded'], ['Memory', 'Getting tight'], ['home disk', '']])
})

test('dashboard popup: what cannot be read is never called fine', async () => {
  const none = bootSystem({ system: systemFixture({ memory: null, swap: null, cpu: null, load: null, disks: [], uptimeSeconds: null }) }).harness
  await none.flush()
  assert.equal(headline(none), 'The figures are unavailable')
  const some = bootSystem({ system: systemFixture({ memory: null }) }).harness
  await some.flush()
  assert.equal(headline(some), 'Nothing needs attention in what could be read')
  assert.match(some.textOf('system-now'), /Not readable: memory/)
  assert.equal(cards(some)[0].big, 'unavailable')
  const [home] = systemFixture().disks
  const lost = bootSystem({ system: systemFixture({ disks: [home, { ...home, label: 'project', roles: ['project'], totalBytes: null, freeBytes: null, usedBytes: null, reservedBytes: null, usedPercent: null }] }) }).harness
  await lost.flush()
  assert.match(lost.textOf('system-now'), /Not readable: project disk/)
  assert.equal(cards(lost).length, 3, 'a disk that cannot be read takes no card')
})

test('dashboard popup: one busy moment is not called busy, three readings in a row are', async () => {
  const { harness: h } = bootSystem({ system: systemFixture({ cpu: { percent: 97, cores: 8 } }) })
  await h.flush()
  assert.equal(headline(h), 'Nothing needs attention')
  await h.runIntervals()
  await h.runIntervals()
  assert.equal(headline(h), 'The processor is busy: 97% in use')
  assert.deepEqual([cards(h)[0].title, cards(h)[0].state], ['CPU', 'Busy'])
})

test('dashboard popup: the trend appears once there are readings to compare', async () => {
  const { harness: h, setSystem } = bootSystem()
  await h.flush()
  assert.equal(h.byId('system-now').querySelectorAll('.sys-trend').length, 0)
  for (const percent of [61, 40]) {
    setSystem(systemFixture({ cpu: { percent, cores: 8 } }))
    await h.runIntervals()
  }
  assert.match(cards(h)[1].text, /between 23% and 61%/)
  assert.match(cards(h)[0].text, /steady at 50%/)
  assert.deepEqual(cards(h)[1].card.querySelector('.sys-trend').children.map(bar => bar.style.height), ['23%', '61%', '40%'])
})

test('readCpuTemperature: the hottest processor sensor with its own limit, and nothing from other devices', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-ui-hwmon-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = (name, devices) => {
    const dir = join(root, name)
    devices.forEach((files, index) => {
      mkdirSync(join(dir, `hwmon${index}`), { recursive: true })
      for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, `hwmon${index}`, file), `${text}\n`)
    })
    return readCpuTemperature(dir)
  }
  assert.deepEqual(read('intel', [
    { name: 'nvme', temp1_input: 99000, temp1_crit: 81850 },
    { name: 'coretemp', temp1_input: 68000, temp1_max: 80000, temp1_crit: 100000, temp2_input: 71250, temp2_crit: 100000 },
  ]), { celsius: 71.3, limitCelsius: 100 })
  assert.deepEqual(read('amd', [{ name: 'k10temp', temp1_label: 'Tctl', temp1_input: 87000, temp1_max: 70000, temp2_label: 'Tdie', temp2_input: 60000 }]),
    { celsius: 60, limitCelsius: null }, 'the offset figure and the unrelated max are not used')
  assert.deepEqual(read('odd', [{ name: 'coretemp', temp1_input: 0, temp2_input: 'x', temp3_input: 65261850, temp4_input: 50000, temp4_crit: 65261850 }]), { celsius: 50, limitCelsius: null })
  assert.equal(read('other', [{ name: 'acpitz', temp1_input: 25000 }]), null)
  assert.equal(readCpuTemperature(join(root, 'missing')), null)

  const heat = { celsius: 50, limitCelsius: 100 }
  assert.deepEqual((await buildSystemSnapshot(fakeDeps({ cpuTemperature: () => heat }).deps)).cpuTemperature, heat)
  const failing = await buildSystemSnapshot(fakeDeps({ cpuTemperature: () => { throw new Error('gone') } }).deps)
  assert.equal(failing.cpuTemperature, null)
  assert.ok(failing.memory !== null, 'a failing sensor does not break the rest')
})

test('dashboard popup: the CPU temperature has a card, and is called hot only after three readings near its limit', async () => {
  const at = (celsius, limitCelsius = 100) => systemFixture({ cpuTemperature: { celsius, limitCelsius } })
  const heatCard = h => cards(h).find(one => one.title === 'CPU temperature')
  const { harness: h, setSystem } = bootSystem({ system: at(71.6) })
  await h.flush()
  assert.deepEqual([heatCard(h).big, heatCard(h).state], ['71°C', ''])
  assert.match(heatCard(h).text, /29° below its 100°C limit/)
  assert.equal(heatCard(h).card.querySelector('.sys-meter').children[0].style.width, '71.6%')
  assert.equal(popupRow(h, 'CPU temperature', 'Now').value, '71.6°C')

  setSystem(at(93))
  await h.runIntervals()
  await h.runIntervals()
  assert.equal(headline(h), 'Nothing needs attention', 'a short burst is ordinary')
  assert.match(heatCard(h).text, /between 71°C and 93°C/)
  await h.runIntervals()
  assert.equal(headline(h), 'The processor is running hot: 93°C, and its limit is 100°C')
  assert.equal(heatCard(h).state, 'Hot')
  assert.equal(h.textOf('system-summary'), 'Machine OK')

  setSystem(at(100))
  for (let i = 0; i < 3; i += 1) await h.runIntervals()
  assert.equal(headline(h), 'The processor is at its heat limit: 100°C, so it may be slowing down')
  assert.equal(h.textOf('system-summary'), 'Machine high: CPU temperature 100°C')
  assert.equal(popupRow(h, 'CPU temperature', 'Now').value, '100°C — high')
})

test('dashboard popup: a temperature without a known limit is shown but not judged, and no sensor is not a problem', async () => {
  const { harness: h } = bootSystem({ system: systemFixture({ cpuTemperature: { celsius: 95, limitCelsius: null } }) })
  await h.flush()
  await h.runIntervals()
  await h.runIntervals()
  assert.equal(headline(h), 'Nothing needs attention')
  const card = cards(h).find(one => one.title === 'CPU temperature')
  assert.match(card.text, /95°C.*Its limit is not reported/)
  assert.equal(card.card.querySelector('.sys-meter'), null)
  const none = bootSystem({ system: systemFixture({ cpuTemperature: null }) }).harness
  await none.flush()
  assert.equal(headline(none), 'Nothing needs attention')
  assert.equal(cards(none).length, 3)
  assert.match(popupSections(none).find(one => one.title === 'CPU temperature').text, /no sensor to read/)
})
