import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer, request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { DEFAULT_DASHBOARD_PORT, preferredDashboardPort, startUiServer } = await import(pathToFileURL(join(dist, 'ui', 'server.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-server-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.BROWSER
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_DASHBOARD_PORT
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) {
      try { child.kill('SIGKILL') } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  })
  const uiFile = join(state, 'vajra', 'ui.json')
  const activityDir = join(state, 'vajra', 'activity')
  const record = (id, meta = {}, events = []) => {
    const dir = join(activityDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1,
      id,
      startedAt: Date.now() - 60_000,
      project,
      agent: 'claude',
      policy: 'balanced',
      network: 'restricted',
      allowlistSize: 2,
      headless: false,
      sources: { net: true, exec: true, files: true, changes: true },
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''))
    return dir
  }
  async function startUi(args = [], envExtra = {}) {
    const child = track(spawn(process.execPath, [cli, 'ui', ...args], { cwd: project, env: { ...env, ...envExtra }, stdio: ['ignore', 'pipe', 'pipe'] }))
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    let text = ''
    const found = new Promise((resolve, reject) => {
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
    try {
      const { port, token } = await found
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
      const raw = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers }, res => { res.resume(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end()
      })
      return {
        child, port, token, base, call, raw, exited,
        get text() { return text },
      }
    } catch (error) {
      try { child.kill('SIGKILL') } catch {}
      throw error
    }
  }
  const run = (args, envExtra = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...envExtra }, encoding: 'utf-8', timeout: 30_000 })
  async function gonePid() {
    const child = spawn('true', [], { env: { PATH: process.env.PATH } })
    await new Promise(resolve => child.once('exit', resolve))
    return child.pid
  }
  return { root, project, home, state, env, track, uiFile, record, startUi, run, gonePid }
}

async function waitFor(predicate, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

function procStartTime(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
}

function closeServer(server) {
  return new Promise(resolve => {
    try { server.closeAllConnections?.() } catch {}
    server.close(() => resolve())
  })
}

test('preferredDashboardPort validates VAJRA_DASHBOARD_PORT by hand and otherwise falls back to the default', () => {
  assert.equal(DEFAULT_DASHBOARD_PORT, 7717)
  assert.equal(preferredDashboardPort({}), 7717)
  assert.equal(preferredDashboardPort({ VAJRA_DASHBOARD_PORT: '7717' }), 7717)
  assert.equal(preferredDashboardPort({ VAJRA_DASHBOARD_PORT: '1' }), 1)
  assert.equal(preferredDashboardPort({ VAJRA_DASHBOARD_PORT: '65535' }), 65535)
  assert.equal(preferredDashboardPort({ VAJRA_DASHBOARD_PORT: '08080' }), 8080)
  for (const bad of ['', 'abc', '0', '65536', '99999', '-1', '+7717', ' 7717', '7717 ', '77.17', '1e3']) {
    assert.equal(preferredDashboardPort({ VAJRA_DASHBOARD_PORT: bad }), 7717, `bad value ${JSON.stringify(bad)} was not refused`)
  }
})

test('startUiServer moves past taken ports, reports the requested port, and never goes above 65535', async t => {
  const blockers = []
  t.after(async () => { for (const server of blockers) await closeServer(server) })

  let ports = null
  for (let attempt = 0; attempt < 20 && ports === null; attempt += 1) {
    const group = []
    const first = createServer()
    await listenOn(first, 0)
    group.push(first)
    const base = first.address().port
    let ok = true
    for (const offset of [1, 2]) {
      const server = createServer()
      try {
        await listenOn(server, base + offset)
        group.push(server)
      } catch {
        ok = false
        break
      }
    }
    if (ok) {
      ports = group.map(server => server.address().port)
      blockers.push(...group)
    } else {
      for (const server of group) await closeServer(server)
    }
  }
  assert.ok(ports !== null, 'could not take three neighbouring ports for the test')
  const wanted = ports[0]
  const server = await startUiServer({ port: wanted, record: false })
  t.after(() => server.close())
  assert.equal(server.requestedPort, wanted)
  assert.ok(!ports.includes(server.port), `dashboard stayed on a taken port ${server.port}`)
  assert.ok(server.port > ports[2], `dashboard did not try the following ports first (on ${server.port})`)
  const page = await fetch(`http://127.0.0.1:${server.port}/`)
  assert.equal(page.status, 200)
  await page.text()

  const topBlocker = createServer()
  blockers.push(topBlocker)
  try { await listenOn(topBlocker, 65535) } catch {}
  const top = await startUiServer({ port: 65535, record: false })
  try {
    assert.equal(top.requestedPort, 65535)
    assert.notEqual(top.port, 65535, 'the top port was used even though it was taken')
    assert.ok(top.port >= 1 && top.port <= 65535)
  } finally {
    await top.close()
  }

  const probe = createServer()
  let privilegedTaken = false
  try {
    await listenOn(probe, 80)
    blockers.push(probe)
  } catch {
    privilegedTaken = true
  }
  if (privilegedTaken) {
    const moved = await startUiServer({ port: 80, record: false })
    try {
      assert.equal(moved.requestedPort, 80)
      assert.notEqual(moved.port, 80, 'a port that cannot be bound was not skipped')
    } finally {
      await moved.close()
    }
  }

  const free = await startUiServer({ record: false })
  try {
    assert.equal(free.requestedPort, 0)
    assert.ok(free.port > 0)
  } finally {
    await free.close()
  }

  await assert.rejects(startUiServer({ port: 99999, record: false }), /port/)
  await assert.rejects(startUiServer({ port: -1, record: false }), /port/)
  await assert.rejects(startUiServer({ port: 1.5, record: false }), /port/)
  await assert.rejects(startUiServer({ record: false, idleExitSeconds: 0 }), /idle exit/)
  await assert.rejects(startUiServer({ record: false, idleExitSeconds: 1.5 }), /idle exit/)
  await assert.rejects(startUiServer({ record: false, viewerRecentMs: 0 }), /viewer window/)
})

test('the viewers route counts other authenticated requests, not itself, and expires', async t => {
  const server = await startUiServer({ port: 0, record: false, viewerRecentMs: 300 })
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.port}`
  const auth = { Authorization: `Bearer ${server.token}` }
  const call = (path, headers = auth) => fetch(base + path, { headers })
  const raw = (path, headers) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path, method: 'GET', headers }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })

  assert.equal((await fetch(base + '/api/viewers')).status, 401)
  assert.equal((await call('/api/viewers', { Authorization: 'Bearer wrong' })).status, 401)
  assert.equal(await raw('/api/viewers', { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await raw('/api/viewers', { ...auth, Host: `127.0.0.1:${server.port}`, Origin: 'http://evil.example' }), 403)

  assert.deepEqual(await (await call('/api/viewers')).json(), { recent: false })
  assert.deepEqual(await (await call('/api/viewers')).json(), { recent: false }, 'the viewers route counted itself')

  assert.equal((await call('/api/nope')).status, 404)
  assert.deepEqual(await (await call('/api/viewers')).json(), { recent: true })

  await delay(450)
  assert.deepEqual(await (await call('/api/viewers')).json(), { recent: false })
  assert.equal((await call('/api/nope', { Authorization: 'Bearer wrong' })).status, 401)
  assert.deepEqual(await (await call('/api/viewers')).json(), { recent: false }, 'a refused request counted as a viewer')
})

test('vajra ui with no --port uses the preferred port from the environment and warns when it moves', async t => {
  const fx = fixture(t)
  const blocker = createServer()
  await listenOn(blocker, 0)
  t.after(() => closeServer(blocker))
  const wanted = blocker.address().port

  const ui = await fx.startUi([], { VAJRA_DASHBOARD_PORT: String(wanted) })
  assert.notEqual(ui.port, wanted)
  const warning = `vajra: warning: port ${wanted} is not available; the dashboard is on port ${ui.port}\n`
  assert.ok(await waitFor(() => ui.text.includes(warning)), `warning line missing from:\n${ui.text}`)

  const second = fx.run(['ui'], { VAJRA_DASHBOARD_PORT: String(wanted) })
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  assert.ok(second.stderr.includes(`vajra: dashboard already running: http://127.0.0.1:${ui.port}/#${ui.token}`), second.stderr)

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000).then(() => null)])
  assert.ok(end !== null && end.code === 0, 'ui did not exit cleanly on SIGTERM')
})

test('vajra ui --port moves to a following port when the asked port is taken, instead of failing', async t => {
  const fx = fixture(t)
  const blocker = createServer()
  await listenOn(blocker, 0)
  t.after(() => closeServer(blocker))
  const wanted = blocker.address().port

  const ui = await fx.startUi(['--port', String(wanted)])
  assert.notEqual(ui.port, wanted)
  const warning = `vajra: warning: port ${wanted} is not available; the dashboard is on port ${ui.port}\n`
  assert.ok(await waitFor(() => ui.text.includes(warning)), `warning line missing from:\n${ui.text}`)
  const page = await fetch(ui.base + '/')
  assert.equal(page.status, 200)
  await page.text()

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000).then(() => null)])
  assert.ok(end !== null && end.code === 0, 'ui did not exit cleanly on SIGTERM')
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind')
})

test('GET /api/viewers over the command line: same auth, page loads do not count, polling does', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()

  assert.equal((await ui.call('/api/viewers', { token: null })).status, 401)
  assert.equal((await ui.call('/api/viewers', { token: 'wrong' })).status, 401)
  const auth = { Authorization: `Bearer ${ui.token}` }
  assert.equal(await ui.raw('/api/viewers', { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await ui.raw('/api/viewers', { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }), 403)

  assert.deepEqual(await (await ui.call('/api/viewers')).json(), { recent: false })

  const page = await fetch(ui.base + '/')
  assert.equal(page.status, 200)
  await page.text()
  assert.deepEqual(await (await ui.call('/api/viewers')).json(), { recent: false }, 'loading the page counted as viewing it')

  assert.equal((await ui.call('/api/sessions')).status, 200)
  assert.deepEqual(await (await ui.call('/api/viewers')).json(), { recent: true })

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('GET /api/sessions/:id/panel offers a verified control page and refuses the rest without leaking its token', async t => {
  const fx = fixture(t)
  const panel = createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('panel ok') })
  await listenOn(panel, 0)
  t.after(() => closeServer(panel))
  const panelPort = panel.address().port
  const panelToken = 'panel-token-0123456789abcdef'

  const second = await fx.startUi(['--new'])
  const third = await fx.startUi(['--new'])
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  const gone = await fx.gonePid()
  const ui = await fx.startUi()

  const controlDir = join(fx.state, 'vajra', 'control')
  const writePanelRecord = (pid, port, token) => {
    mkdirSync(controlDir, { recursive: true })
    writeFileSync(join(controlDir, `${pid}.panel.json`), JSON.stringify({
      version: 1, pid, port, token, procStartTime: procStartTime(pid),
    }), { mode: 0o600 })
  }
  writePanelRecord(second.child.pid, panelPort, panelToken)

  fx.record('20260101-000100-a001', { pid: second.child.pid, procStartTime: procStartTime(second.child.pid) })
  fx.record('20260101-000101-a002', { pid: third.child.pid, procStartTime: procStartTime(third.child.pid) })
  fx.record('20260101-000102-a003', { pid: second.child.pid, procStartTime: procStartTime(second.child.pid), headless: true })
  fx.record('20260101-000103-a004', { pid: second.child.pid, procStartTime: procStartTime(second.child.pid), endedAt: Date.now() - 1000 })
  fx.record('20260101-000104-a005', { pid: gone, procStartTime: '1' })
  fx.record('20260101-000105-a006', { pid: sleeper.pid, procStartTime: procStartTime(sleeper.pid) })

  const panelPath = id => `/api/sessions/${id}/panel`

  const unauthenticated = await ui.call(panelPath('20260101-000100-a001'), { token: null })
  assert.equal(unauthenticated.status, 401)
  assert.ok(!(await unauthenticated.text()).includes(panelToken), 'the panel token reached a refused answer')
  assert.equal((await ui.call(panelPath('20260101-000100-a001'), { token: 'wrong' })).status, 401)
  const auth = { Authorization: `Bearer ${ui.token}` }
  assert.equal(await ui.raw(panelPath('20260101-000100-a001'), { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await ui.raw(panelPath('20260101-000100-a001'), { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }), 403)
  assert.equal((await ui.call(panelPath('no-such-session'))).status, 404)
  assert.equal((await ui.call(panelPath('20260101-000100-a001'), { method: 'POST', body: {} })).status, 404)

  const good = await ui.call(panelPath('20260101-000100-a001'))
  assert.equal(good.status, 200)
  const goodBody = await good.json()
  assert.deepEqual(goodBody, { available: true, url: `http://127.0.0.1:${panelPort}/#token=${panelToken}` })
  assert.ok(!ui.text.includes(panelToken), 'the panel token reached the dashboard output')

  // Spawned rather than spawnSync so this process stays free to answer as the fake panel while status verifies it.
  const statusRun = await new Promise((resolve, reject) => {
    const child = fx.track(spawn(process.execPath, [cli, 'status', '--json'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] }))
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', code => resolve({ code, stdout, stderr }))
  })
  assert.equal(statusRun.code, 0, statusRun.stderr)
  const views = JSON.parse(statusRun.stdout).sessions
  assert.equal(views.find(view => view.id === '20260101-000100-a001')?.controlPage, goodBody.url, 'vajra status no longer shows the shared verified panel address')
  assert.equal(views.find(view => view.id === '20260101-000102-a003')?.controlPage, null)

  const unavailable = async (id, pattern) => {
    const res = await ui.call(panelPath(id))
    assert.equal(res.status, 200, id)
    const body = await res.json()
    assert.equal(body.available, false, id)
    assert.match(body.reason, pattern, id)
    assert.ok(body.reason.endsWith('.'), `${id}: reason is not a plain sentence: ${body.reason}`)
    assert.ok(!JSON.stringify(body).includes(panelToken), `${id}: panel token leaked`)
  }
  await unavailable('20260101-000101-a002', /no control page record/)
  await unavailable('20260101-000102-a003', /headless/)
  await unavailable('20260101-000103-a004', /already ended/)
  await unavailable('20260101-000104-a005', /stale|already gone/)
  await unavailable('20260101-000105-a006', /not a vajra process/)

  const deadPortServer = createServer()
  await listenOn(deadPortServer, 0)
  const deadPort = deadPortServer.address().port
  await closeServer(deadPortServer)
  writePanelRecord(third.child.pid, deadPort, 'dead-panel-token-0123456789')
  await unavailable('20260101-000101-a002', /could not be verified as answering/)

  assert.ok(!ui.text.includes(panelToken), 'the panel token reached the dashboard output')
  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('--idle-exit closes cleanly and removes the record when nothing is running or viewing', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi(['--idle-exit', '1'])
  assert.ok(await waitFor(() => existsSync(fx.uiFile)), 'ui.json was not written')
  const end = await Promise.race([ui.exited, delay(15_000).then(() => null)])
  assert.ok(end !== null, 'the dashboard did not idle-exit')
  assert.equal(end.code, 0)
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind by the idle exit')
})

test('--idle-exit stays up while a session is running and exits once it is gone', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  fx.record('20260101-000106-a007', { pid: sleeper.pid })
  const ui = await fx.startUi(['--idle-exit', '1'])
  let exited = false
  ui.exited.then(() => { exited = true })
  await delay(2500)
  assert.equal(exited, false, 'the dashboard idle-exited while a session was running')
  sleeper.kill('SIGKILL')
  const end = await Promise.race([ui.exited, delay(15_000).then(() => null)])
  assert.ok(end !== null && end.code === 0, 'the dashboard did not idle-exit after the session ended')
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind by the idle exit')
})

test('--idle-exit stays up while a viewer polls and exits once polling stops', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi(['--idle-exit', '2'])
  let exited = false
  ui.exited.then(() => { exited = true })
  for (let poll = 0; poll < 6; poll += 1) {
    assert.equal((await ui.call('/api/sessions')).status, 200)
    await delay(500)
    assert.equal(exited, false, 'the dashboard idle-exited while a viewer was polling')
  }
  const end = await Promise.race([ui.exited, delay(15_000).then(() => null)])
  assert.ok(end !== null && end.code === 0, 'the dashboard did not idle-exit after polling stopped')
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind by the idle exit')
})

test('--idle-exit is hidden, needs a positive whole number, and does not combine with --stop', async t => {
  const fx = fixture(t)
  for (const value of ['0', 'abc', '1.5', '-1']) {
    const run = fx.run(['ui', '--idle-exit', value])
    assert.equal(run.status, 125, `--idle-exit ${value}: ${run.stdout}\n${run.stderr}`)
  }
  assert.equal(fx.run(['ui', '--idle-exit']).status, 125)
  const combo = fx.run(['ui', '--stop', '--idle-exit', '5'])
  assert.equal(combo.status, 125)
  assert.match(combo.stderr, /--idle-exit/)
  const help = fx.run(['ui', '--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.ok(!help.stdout.includes('--idle-exit'), 'the hidden option showed in help')
  assert.ok(help.stdout.includes('--port'))
})
