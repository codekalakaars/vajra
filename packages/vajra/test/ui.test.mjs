import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * `vajra ui`: one read-only dashboard over every recorded session, plus a
 * verified stop. Fake sessions are crafted under a temporary state home (as
 * in status.test.mjs); the one real stop needs bubblewrap and is skipped
 * without it. Every spawned process gets a temporary HOME/state home and
 * no display, and everything started here is killed by the test cleanup.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipReal = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true })
  })
  const activityDir = join(state, 'vajra', 'activity')
  const record = (id, meta, events = []) => {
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
  /** Start `vajra ui` and wait for the printed dashboard address. */
  async function startUi(args = []) {
    const child = track(spawn(process.execPath, [cli, 'ui', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }))
    let text = ''
    const found = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no dashboard line after 15s; got:\n${text}`)), 15_000)
      child.stdout.on('data', chunk => { text += chunk })
      child.stderr.on('data', chunk => {
        text += chunk
        const match = text.match(/vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/)
        if (match) { clearTimeout(timer); resolve({ port: Number(match[1]), token: match[2] }) }
      })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`ui exited early (${code}):\n${text}`)) })
    })
    try {
      const { port, token } = await found
      const base = `http://127.0.0.1:${port}`
      const call = (path, { method = 'GET', body, rawBody, contentType, headers = {}, token: given = token } = {}) => fetch(base + path, {
        method,
        headers: {
          ...(given ? { Authorization: `Bearer ${given}` } : {}),
          ...((body !== undefined || rawBody !== undefined) ? { 'Content-Type': contentType ?? 'application/json' } : {}),
          ...headers,
        },
        body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
      })
      const raw = (path, headers, method = 'GET') => new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, headers }, res => { res.resume(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end()
      })
      return { child, port, token, base, call, raw, exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) }
    } catch (error) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      throw error
    }
  }
  async function gonePid() {
    const child = spawn('true', [], { env: { PATH: process.env.PATH } })
    await new Promise(resolve => child.once('exit', resolve))
    return child.pid
  }
  return { root, project, home, state, env, track, record, startUi, gonePid }
}

async function waitFor(predicate, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

function processGone(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] === 'Z'
  } catch {
    return true
  }
}

test('ui with zero sessions: empty list, empty-state page, unknown detail is 404', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  const list = await ui.call('/api/sessions')
  assert.equal(list.status, 200)
  assert.deepEqual(await list.json(), { sessions: [], truncated: false })

  const page = await fetch(ui.base + '/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /No sessions yet|No confined sessions/)
  assert.match(html, /< never|Overview/)
  assert.match(html, /Commands/)
  assert.match(html, /Network/)
  assert.match(html, /Files/)
  assert.match(html, /Notes/)
  assert.match(html, /prefers-color-scheme/)
  assert.equal((await ui.call('/api/sessions/20260101-000000-aaaa')).status, 404)

  // Ctrl-C (SIGINT) ends it cleanly.
  ui.child.kill('SIGINT')
  const end = await Promise.race([ui.exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'ui did not exit on SIGINT')
})

test('ui refuses bad token, foreign Host and foreign Origin; page gets the control-page protections', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.equal((await ui.call('/api/sessions', { token: null })).status, 401)
  assert.equal((await ui.call('/api/sessions', { token: 'wrong' })).status, 401)
  assert.equal((await ui.call('/api/sessions/whatever/stop', { method: 'POST', body: {}, token: null })).status, 401)
  assert.equal((await ui.call('/api/sessions')).status, 200)

  const auth = { Authorization: `Bearer ${ui.token}` }
  assert.equal(await ui.raw('/api/sessions', { ...auth, Host: 'evil.example' }), 403)
  assert.equal(await ui.raw('/api/sessions', { ...auth, Host: `localhost:${ui.port}` }), 403)
  assert.equal(await ui.raw('/api/sessions', { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }), 403)
  assert.equal(await ui.raw('/api/sessions', { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: `http://127.0.0.1:${ui.port}` }), 200)

  const page = await fetch(ui.base + '/')
  const csp = page.headers.get('content-security-policy')
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /script-src 'nonce-/)
  assert.match(csp, /connect-src 'self'/)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(page.headers.get('x-frame-options'), 'DENY')
})

test('ui lists running/stale first then ended, and detail bounds hosts, changes, commands, files and notes', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  const gone = await fx.gonePid()
  fx.record('20260101-000000-aaaa', { pid: sleeper.pid, name: 'ui-test-run' }, [
    { kind: 'net', t: 1, host: 'api.example.com', port: 443, outcome: 'allowed' },
    { kind: 'net', t: 2, host: 'refused.example.com', port: 443, outcome: 'denied' },
    { kind: 'net', t: 3, host: 'refused.example.com', port: 443, outcome: 'denied' },
    { kind: 'exec', t: 4, pid: 1, argv: ['make', 'test'] },
    { kind: 'file', t: 5, op: 'write', path: 'src/x.ts', zone: 'project' },
    { kind: 'file', t: 6, op: 'read', path: '/etc/passwd', zone: 'outside', inView: false },
    { kind: 'note', t: 7, text: 'a note' },
  ])
  fx.record('20260101-000001-bbbb', { pid: gone, startedAt: Date.now() - 120_000 })
  fx.record('20260101-000002-cccc', { pid: gone, startedAt: Date.now() - 180_000, endedAt: Date.now() - 1_000, exitCode: 3, agent: null })

  const ui = await fx.startUi()
  const list = await (await ui.call('/api/sessions')).json()
  assert.deepEqual(list.sessions.map(session => session.id), ['20260101-000000-aaaa', '20260101-000001-bbbb', '20260101-000002-cccc'])
  const [running, stale, ended] = list.sessions
  assert.equal(running.state, 'running')
  assert.equal(running.name, 'ui-test-run')
  assert.equal(running.agent, 'claude')
  assert.equal(running.project, fx.project)
  assert.equal(running.network, 'restricted')
  assert.equal(running.allowlistSize, 2)
  assert.equal(running.pid, sleeper.pid)
  assert.equal(running.headless, false)
  assert.ok(running.ageMs >= 60_000)
  assert.equal(stale.state, 'stale')
  assert.equal(ended.state, 'ended')
  assert.equal(ended.pid, gone)

  const detailRes = await ui.call('/api/sessions/20260101-000000-aaaa')
  assert.equal(detailRes.status, 200)
  const detail = await detailRes.json()
  assert.equal(detail.session.id, '20260101-000000-aaaa')
  assert.equal(detail.session.state, 'running')
  assert.equal(detail.session.name, 'ui-test-run')
  const refused = detail.hosts.find(host => host.host === 'refused.example.com')
  assert.equal(refused.denied, 2)
  assert.equal(refused.offerable, true)
  assert.equal(detail.hosts.find(host => host.host === 'api.example.com').allowed, 1)
  assert.deepEqual(detail.commands.lines, ['make test'])
  assert.equal(detail.commands.total, 1)
  const outside = detail.fileOperations.find(attempt => attempt.zone === 'outside')
  assert.deepEqual(outside.byOp.read, ['/etc/passwd'])
  assert.deepEqual(outside.notInView, ['/etc/passwd'])
  assert.deepEqual(detail.notes, ['a note'])

  // A refused/invalid stop cannot signal a stale or ended session.
  assert.equal((await ui.call('/api/sessions/20260101-000001-bbbb/stop', { method: 'POST', body: {} })).status, 409)
  assert.equal((await ui.call('/api/sessions/20260101-000002-cccc/stop', { method: 'POST', body: {} })).status, 409)
  assert.equal((await ui.call('/api/sessions/nope/stop', { method: 'POST', body: {} })).status, 404)
  assert.equal(processGone(sleeper.pid), false, 'a refused stop signalled something')
})

test('ui detail computes a running session\'s project changes live, as activity show does', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  const dir = fx.record('20260101-000010-dddd', { pid: sleeper.pid, sources: { net: false, exec: false, files: false, changes: true } }, [])
  writeFileSync(join(fx.project, 'new.txt'), 'new\n')
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify({
    files: {
      'a.txt': { size: 999, mtimeMs: 1 },
      'gone.txt': { size: 1, mtimeMs: 1 },
    },
    truncated: false,
  }))
  const ui = await fx.startUi()
  const detail = await (await ui.call('/api/sessions/20260101-000010-dddd')).json()
  assert.equal(detail.session.liveChanges, true)
  assert.deepEqual(detail.changes.modified, ['a.txt'])
  assert.deepEqual(detail.changes.created, ['new.txt'])
  assert.deepEqual(detail.changes.deleted, ['gone.txt'])
  assert.equal(detail.commands, null, 'an untraced session reports commands as not looked, not empty')
  assert.equal(detail.fileOperations, null)
})

test('ui bounds every list and cuts long strings, whatever the record holds', async t => {
  const fx = fixture(t)
  const gone = await fx.gonePid()
  const events = []
  for (let index = 0; index < 150; index += 1) events.push({ kind: 'net', t: index, host: `h${index}.example.com`, port: 443, outcome: 'allowed' })
  for (let index = 0; index < 150; index += 1) events.push({ kind: 'note', t: index, text: `note ${index} ${'x'.repeat(2000)}` })
  for (let index = 0; index < 150; index += 1) events.push({ kind: 'change', t: index, op: 'created', path: `f${index}.txt` })
  for (let index = 0; index < 150; index += 1) events.push({ kind: 'exec', t: index, pid: 1, argv: [`prog${index}`] })
  fx.record('20260101-000020-eeee', { pid: gone, endedAt: Date.now() - 1_000 }, events)
  // 105 ended sessions in all, so the list cap is what is being measured.
  for (let index = 1; index < 105; index += 1) {
    fx.record(`20260101-${String(index).padStart(6, '0')}-${index.toString(16).padStart(4, '0')}`, { pid: gone, endedAt: Date.now() - 1_000 - index })
  }
  const ui = await fx.startUi()
  const list = await (await ui.call('/api/sessions')).json()
  assert.equal(list.sessions.length, 100)
  assert.ok(list.truncated === true || list.sessions.length === 100)

  const detail = await (await ui.call('/api/sessions/20260101-000020-eeee')).json()
  assert.equal(detail.hosts.length, 100)
  assert.equal(detail.notes.length, 50)
  assert.equal(detail.changes.created.length, 100)
  assert.equal(detail.commands.lines.length, 100)
  assert.ok(detail.notes.every(note => note.length <= 1024))
  assert.equal(detail.truncated, true)
})

test('ui never lets a hostile recorded name become markup, a raw escape, or a leaked secret', async t => {
  const fx = fixture(t)
  const gone = await fx.gonePid()
  const hostile = '<script>alert(1)</script>'
  const esc = '\u001b[31mEVIL\u001b[0m\nvajra: forged --token=supersecretvalue'
  fx.record('20260101-000030-abcd', {
    pid: gone,
    endedAt: Date.now() - 1_000,
    project: `${fx.project}${hostile}${esc}`,
    agent: hostile,
    name: `${hostile}${esc}`,
    command: ['sleep', hostile, '--token=supersecretvalue'],
  }, [
    { kind: 'note', t: 1, text: `${hostile} ${esc}` },
    { kind: 'change', t: 2, op: 'created', path: `${hostile}.txt` },
    { kind: 'net', t: 3, host: hostile, port: 443, outcome: 'denied' },
  ])
  const ui = await fx.startUi()
  const listText = await (await ui.call('/api/sessions')).text()
  assert.ok(!listText.includes('\u001b'), 'a raw escape reached the JSON')
  assert.ok(!listText.includes('supersecretvalue'))
  const detailText = await (await ui.call('/api/sessions/20260101-000030-abcd')).text()
  assert.ok(!detailText.includes('\u001b'))
  assert.ok(!detailText.includes('supersecretvalue'))
  const detail = JSON.parse(detailText)
  assert.equal(detail.notes[0].includes('<script>'), true, 'the name is data, shown as text, not markup')
  assert.ok(!JSON.stringify(detail.session.command ?? []).includes('supersecretvalue'))

  const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
  const html = renderUiPage('abc')
  assert.match(html, /textContent/)
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!html.includes(unsafe), `page uses ${unsafe}`)
  }
})

test('the dashboard page script is valid JavaScript and refreshes without a framework', async t => {
  const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
  const html = renderUiPage('abc')
  const script = html.match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  assert.doesNotThrow(() => new Script(script))
  assert.match(script, /setInterval/)
  assert.match(script, /2000/)
  assert.match(script, /network\.allow/)
})

test('ui stop ends a real headless session, verified against /proc', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const child = fx.track(spawn(process.execPath, [cli, 'run', '--headless', '--network', 'open', '--agent', 'none', '--', 'sleep', '30'], {
    cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'],
  }))
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  const ui = await fx.startUi()
  let sessionId = null
  let listed = false
  for (let waited = 0; waited < 15_000 && !listed; waited += 100) {
    const res = await ui.call('/api/sessions')
    if (res.status === 200) {
      const data = await res.json()
      const hit = data.sessions.find(session => session.pid === child.pid)
      if (hit) { sessionId = hit.id; listed = true; break }
    }
    await delay(100)
  }
  assert.ok(listed && sessionId, 'the dashboard never listed the running session')
  const stopped = await ui.call(`/api/sessions/${sessionId}/stop`, { method: 'POST', body: {} })
  assert.equal(stopped.status, 200, await stopped.clone().text())
  const end = await Promise.race([exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'the real session did not exit after the dashboard stop')
  assert.ok(await waitFor(() => processGone(child.pid)), 'the outer process is still there after stop')
})

test('ui stop bodies are bounded JSON, and usage errors are 125', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.equal((await ui.call('/api/sessions/x/stop', { method: 'POST', rawBody: '{no', contentType: 'application/json' })).status, 400)
  assert.equal((await ui.call('/api/sessions/x/stop', { method: 'POST', rawBody: JSON.stringify({ x: 'a'.repeat(20_000) }), contentType: 'application/json' })).status, 400)
  assert.equal((await ui.call('/api/sessions/x/stop', { method: 'POST', rawBody: '{}', contentType: 'text/plain' })).status, 400)
  assert.equal((await ui.call('/api/sessions/x/stop', { method: 'POST', body: { force: 'yes' } })).status, 400)

  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(run(['ui', '--bogus']).status, 125)
  assert.equal(run(['ui', '--port', 'abc']).status, 125)
  assert.equal(run(['ui', '--port', '99999']).status, 125)
  assert.equal(run(['ui', 'extra']).status, 125)
})

test('ui refuses a port that is already taken and says so', async t => {
  const fx = fixture(t)
  const blocker = createServer()
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
  t.after(() => blocker.close())
  const { port } = blocker.address()
  const run = spawnSync(process.execPath, [cli, 'ui', '--port', String(port)], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.notEqual(run.status, 0)
  assert.match(`${run.stdout}\n${run.stderr}`, /already in use|EADDRINUSE|address/i)
})
