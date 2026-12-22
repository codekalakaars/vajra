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
    const child = track(spawn(process.execPath, [cli, 'ui', '--foreground', ...args], { cwd: project, env: { ...env, ...envExtra }, stdio: ['ignore', 'pipe', 'pipe'] }))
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
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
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
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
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
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('GET /api/sessions/:id/panel is gone: no per-session page address exists to offer or leak', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  const panelToken = 'panel-token-0123456789abcdef'
  // A stale panel record from before the control page was removed must be ignored entirely:
  // its token is never offered, because there is no per-session page any more.
  const controlDir = join(fx.state, 'vajra', 'control')
  mkdirSync(controlDir, { recursive: true })
  writeFileSync(join(controlDir, `${ui.child.pid}.panel.json`), JSON.stringify({
    version: 1, pid: ui.child.pid, port: 43111, token: panelToken, procStartTime: procStartTime(ui.child.pid),
  }), { mode: 0o600 })
  fx.record('20260101-000100-a001', { pid: ui.child.pid, procStartTime: procStartTime(ui.child.pid) })

  const panelPath = id => `/api/sessions/${id}/panel`
  const unauthenticated = await ui.call(panelPath('20260101-000100-a001'), { token: null })
  assert.equal(unauthenticated.status, 401)
  assert.ok(!(await unauthenticated.text()).includes(panelToken), 'a refused answer leaked the old panel token')
  assert.equal((await ui.call(panelPath('20260101-000100-a001'), { token: 'wrong' })).status, 401)
  const auth = { Authorization: `Bearer ${ui.token}` }
  assert.equal(await ui.raw(panelPath('20260101-000100-a001'), { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await ui.raw(panelPath('20260101-000100-a001'), { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }), 403)
  for (const id of ['20260101-000100-a001', 'no-such-session']) {
    const res = await ui.call(panelPath(id))
    assert.equal(res.status, 404, `${id}: the panel route still answers`)
    assert.ok(!(await res.text()).includes(panelToken), `${id}: the old panel token leaked`)
  }
  assert.equal((await ui.call(panelPath('20260101-000100-a001'), { method: 'POST', body: {} })).status, 404)
  assert.ok(!ui.text.includes(panelToken), 'the old panel token reached the dashboard output')

  const listed = spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(listed.status, 0, listed.stderr)
  const view = JSON.parse(listed.stdout).sessions.find(session => session.id === '20260101-000100-a001')
  assert.ok(view, 'status did not list the recorded session')
  assert.equal('controlPage' in view, false, 'status still carries a control-page address')
  assert.ok(!listed.stdout.includes(panelToken), 'status leaked the old panel token')

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('--idle-exit closes cleanly and removes the record when nothing is running or viewing', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi(['--idle-exit', '1'])
  assert.ok(await waitFor(() => existsSync(fx.uiFile)), 'ui.json was not written')
  const end = await Promise.race([ui.exited, delay(15_000, undefined, { ref: false }).then(() => null)])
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
  const end = await Promise.race([ui.exited, delay(15_000, undefined, { ref: false }).then(() => null)])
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
  const end = await Promise.race([ui.exited, delay(15_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null && end.code === 0, 'the dashboard did not idle-exit after polling stopped')
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind by the idle exit')
})

test('POST /api/sessions/:id/remove removes an ended and a stale record with their companion files, and leaves the rest alone', async t => {
  const fx = fixture(t)
  const endedDir = fx.record('20260101-000200-b001', { endedAt: Date.now() - 2000, exitCode: 3 })
  writeFileSync(join(endedDir, 'baseline.json'), '{"companion":true}\n')
  const gone = await fx.gonePid()
  const staleDir = fx.record('20260101-000201-b002', { pid: gone, procStartTime: '1' })
  writeFileSync(join(staleDir, 'baseline.json'), '{"companion":true}\n')
  const keepDir = fx.record('20260101-000202-b003', { endedAt: Date.now() - 1000, exitCode: 0 })
  const ui = await fx.startUi()

  const ended = await ui.call('/api/sessions/20260101-000200-b001/remove', { method: 'POST', body: {} })
  assert.equal(ended.status, 200)
  assert.deepEqual(await ended.json(), { ok: true, message: 'Removed session 20260101-000200-b001.' })
  assert.ok(!existsSync(endedDir), 'the ended record directory, companion files included, is gone')

  const stale = await ui.call('/api/sessions/20260101-000201-b002/remove', { method: 'POST', body: {} })
  assert.equal(stale.status, 200)
  assert.ok(!existsSync(staleDir), 'the stale record directory, companion files included, is gone')

  assert.ok(existsSync(join(keepDir, 'meta.json')), 'a neighbouring record was left alone')
  assert.equal((await ui.call('/api/sessions/20260101-000202-b003/remove', { method: 'POST', body: {} })).status, 200)
  assert.ok(!existsSync(keepDir))

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('POST /api/sessions/:id/remove refuses a running session, bad and traversal ids, wrong token/Host/Origin, and an unknown id', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  const runningDir = fx.record('20260101-000210-b010', { pid: sleeper.pid, procStartTime: procStartTime(sleeper.pid) })
  const endedDir = fx.record('20260101-000211-b011', { endedAt: Date.now() - 1000, exitCode: 0 })
  const ui = await fx.startUi()
  const auth = { Authorization: `Bearer ${ui.token}` }

  // A running session is refused on the server's check, whatever a page might claim.
  const running = await ui.call('/api/sessions/20260101-000210-b010/remove', { method: 'POST', body: {} })
  assert.equal(running.status, 409)
  assert.match((await running.json()).error, /still running/)
  assert.ok(existsSync(join(runningDir, 'meta.json')), 'the running record was kept')

  // GET does not remove anything.
  assert.equal((await ui.call('/api/sessions/20260101-000211-b011/remove')).status, 404)
  assert.ok(existsSync(join(endedDir, 'meta.json')))

  // Bad and traversal ids are refused before any path is built from them.
  for (const bad of ['not-an-id', '20260101-000211', '../etc', '../../ui.json', '20260101-000211-b011/extra', '20260101_000211-b011', '20260101-000211-B011']) {
    const res = await ui.call(`/api/sessions/${encodeURIComponent(bad)}/remove`, { method: 'POST', body: {} })
    assert.equal(res.status, 400, bad)
    await res.text()
  }
  assert.ok(existsSync(join(endedDir, 'meta.json')), 'a bad id removed nothing')

  // An unknown but well-formed id is 404.
  const unknown = await ui.call('/api/sessions/20260101-000299-b099/remove', { method: 'POST', body: {} })
  assert.equal(unknown.status, 404)
  assert.match((await unknown.json()).error, /no session matches/)

  // The token, Host and Origin checks are the same as every other state-changing route.
  assert.equal((await ui.call('/api/sessions/20260101-000211-b011/remove', { method: 'POST', body: {}, token: null })).status, 401)
  assert.equal((await ui.call('/api/sessions/20260101-000211-b011/remove', { method: 'POST', body: {}, token: 'wrong' })).status, 401)
  assert.equal(await ui.raw('/api/sessions/20260101-000211-b011/remove', { ...auth, Host: 'evil.example' }, 'POST'), 403)
  assert.equal(await ui.raw('/api/sessions/20260101-000211-b011/remove', { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }, 'POST'), 403)
  assert.ok(existsSync(join(endedDir, 'meta.json')), 'a refused request removed nothing')

  // The same call with the right token, Host and Origin still works afterwards.
  assert.equal((await ui.call('/api/sessions/20260101-000211-b011/remove', { method: 'POST', body: {} })).status, 200)
  assert.ok(!existsSync(endedDir))

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
})

test('GET /api/sessions carries each recorded command redacted and bounded, and null for a plain shell', async t => {
  const fx = fixture(t)
  // The agent record is what a headless `vajra run -- claude` leaves: an agent name and its command, headless or not.
  fx.record('20260101-000300-c001', {
    pid: await fx.gonePid(), endedAt: Date.now() - 1000, agent: 'claude', headless: true,
    command: ['claude', '--token=supersecretvalue', 'x'.repeat(2000)],
  })
  fx.record('20260101-000301-c002', {
    pid: await fx.gonePid(), endedAt: Date.now() - 2000, agent: null,
    command: ['curl', 'https://example.com', '--api-key', 'supersecretvalue', 42, null],
  })
  fx.record('20260101-000302-c003', {
    pid: await fx.gonePid(), endedAt: Date.now() - 3000, agent: null, command: null,
  })
  const ui = await fx.startUi()

  const res = await ui.call('/api/sessions')
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.ok(!text.includes('supersecretvalue'), 'no recorded secret reached the list answer')
  const { sessions } = JSON.parse(text)
  const byId = Object.fromEntries(sessions.map(session => [session.id, session]))

  const agent = byId['20260101-000300-c001']
  assert.equal(agent.agent, 'claude')
  assert.equal(agent.headless, true)
  assert.equal(agent.command[0], 'claude')
  assert.equal(agent.command[1], '--token=<redacted>')
  assert.ok(agent.command[2].length <= 1024, 'a long command word is bounded in the list answer')

  const command = byId['20260101-000301-c002']
  assert.equal(command.agent, null)
  assert.deepEqual(command.command, ['curl', 'https://example.com', '--api-key', '<redacted>'], 'the command is redacted as the detail view redacts it, and non-string words are dropped')

  assert.equal(byId['20260101-000302-c003'].command, null, 'a plain shell ran no command')

  const detail = await (await ui.call('/api/sessions/20260101-000301-c002')).json()
  assert.deepEqual(detail.session.command, command.command, 'the detail view shows the same command the list carried')

  ui.child.kill('SIGTERM')
  const end = await Promise.race([ui.exited, delay(10_000, undefined, { ref: false }).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGTERM')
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
