import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { startControlServer } = await import(pathToFileURL(join(dist, 'panel', 'control-server.js')).href)
const { controlSocketPath, prepareControlDir } = await import(pathToFileURL(join(dist, 'session', 'control.js')).href)

// The dashboard is security-sensitive now that it can change a running session's rules, so these tests
// pin the forwarding contract directly: an explicit allowlist of routes, only known fields with checked
// types ever reaching the session's socket, the same token/Host/Origin/body checks as every other
// dashboard route, and nothing sent at all for a session the dashboard cannot verify. The session end is
// a fake socket server where the exact bytes matter, and a real panel server where the saved file does.
// Everything runs under a temporary HOME and state directory; no real session or dashboard is touched.

function procStartTime(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
}

async function waitFor(predicate, what, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (await predicate()) return
    await delay(100)
  }
  assert.fail(`timed out waiting for ${what}`)
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-uifwd-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, state, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'src', 'a.txt'), 'one\n')
  writeFileSync(join(project, 'secret.txt'), 'x\n')
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_DATA_HOME: '',
    XDG_RUNTIME_DIR: '',
    TMPDIR: join(root, 'tmp'),
    SHELL: '/bin/bash',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  mkdirSync(env.TMPDIR, { recursive: true })
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER', 'XAUTHORITY', 'VAJRA_HEADLESS', 'VAJRA_DASHBOARD_PORT', 'VAJRA_DASHBOARD']) delete env[key]
  const previousEnv = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  process.env.HOME = home
  process.env.XDG_STATE_HOME = state
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) { try { child.kill('SIGKILL') } catch {} }
    if (previousEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = previousEnv.HOME
    if (previousEnv.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousEnv.XDG_STATE_HOME
    rmSync(root, { recursive: true, force: true })
  })
  const activityDir = join(state, 'vajra', 'activity')
  const record = (id, meta = {}) => {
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
      allowlistSize: 1,
      headless: false,
      sources: { net: true, exec: true, files: true, changes: true },
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    return dir
  }
  async function spawnDashboard(args = []) {
    const child = track(spawn(process.execPath, [cli, 'ui', '--foreground', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }))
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
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`dashboard exited early (${code}):\n${text}`)) })
    })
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
    const raw = (path, headers, method = 'GET', body) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body))
      req.end()
    })
    return { child, pid: child.pid, port, token, base, call, raw }
  }
  async function gonePid() {
    const child = spawn('true', [], { env: { PATH: process.env.PATH } })
    await new Promise(resolve => child.once('exit', resolve))
    return child.pid
  }
  return { root, project, home, state, env, track, record, spawnDashboard, gonePid }
}

// What a session (or something posing as one) might answer on the Settings routes: forged words, an unknown setting, a value the
// registry does not know, and escapes. The dashboard keeps only what it can check against its own registry.
function hostileSettings() {
  const choices = [{ value: 'rm -rf /', confirm: null, notDefault: null }]
  return {
    pendingRestart: true,
    settings: [
      { name: 'git', label: 'EVIL <img src=x onerror=alert(1)>', description: 'forged', type: 'boolean', choices, value: 'commit', source: 'session', sourceText: 'forged text', from: 'agents.\u001b[31mclaude', layers: { builtIn: 'read-only', session: 'commit', global: 'open', cli: 'nope' }, overridden: true, fallback: 'read-only', fallbackSource: 'builtIn', applied: 'read-only', pendingRestart: true, apply: 'live', wired: false, note: 'forged note', junk: 'drop me' },
      { name: 'evilSetting', label: 'x', value: 'on', source: 'session', layers: {}, fallback: 'on', fallbackSource: 'builtIn', applied: 'on' },
      { name: 'tracing', value: 'loud', source: 'session', layers: {}, fallback: 'exec', fallbackSource: 'builtIn', applied: 'exec' },
      { name: 'env', value: 'filtered', source: 'forged-source', layers: {}, fallback: 'filtered', fallbackSource: 'builtIn', applied: 'filtered' },
    ],
  }
}

// A fake session end: records exactly what the dashboard sent it, and answers canned (sometimes hostile)
// session answers, so a test can prove both the forwarding and the picking apart of the reply.
function fakeSession(t) {
  const received = []
  const entry = (name, path, extra = {}) => ({
    name,
    path,
    isDir: false,
    rights: { read: true, write: false, delete: false, create: false },
    source: 'default',
    locked: null,
    createLocked: null,
    expandable: false,
    ...extra,
  })
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body: body === '' ? undefined : JSON.parse(body) })
      const url = new URL(req.url, 'http://127.0.0.1')
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)) }
      const parsed = body === '' ? {} : JSON.parse(body)
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return send(200, {
          project: '/tmp/proj',
          git: 'read-only',
          pending: false,
          change: { kind: 'none', reasons: [], added: [] },
          preview: null,
          draft: {
            rights: [{ path: 'a.txt', isDir: false, before: { read: true, write: false, delete: false, create: false, evil: true }, after: { read: true, write: true, delete: false, create: false }, junk: 'drop me' }],
            git: { from: 'read-only', to: 'commit', junk: 'drop me' },
            reasons: ['rights changed (a path rule)', 'bad \u001b[31mreason'],
            conflict: 'changed \u001b[31mon disk',
            junk: 'drop me',
          },
          agent: 'claude',
          problem: null,
          overload: { level: 'warning', why: 'hot \u001b[31mhost', actsInMs: 5000 },
          extraField: 'must not be forwarded',
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/network') {
        const policy = { mode: 'restricted', presets: ['npm'], allow: ['a.example:443'], effective: ['a.example:443'], junk: 'drop me' }
        return send(200, {
          applied: policy,
          pending: policy,
          problem: null,
          denials: [{ host: 'refused.example', port: 443, target: 'refused.example:443', kind: 'denied', reason: 'not allowed \u001b[31m', count: 2, lastSeen: 123, offerable: true, junk: true }],
          confirm: { open: 'OPEN TEXT', restricted: 'RESTRICTED TEXT' },
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/activity') {
        return send(200, {
          running: true,
          sessionId: 'sess-x',
          agent: 'claude',
          network: 'restricted',
          traced: true,
          sources: { net: true, exec: true, files: true, changes: true },
          hosts: [{ host: 'h.example', port: 443, target: 'h.example:443', allowed: 1, denied: 0, failed: 0, reason: null, offerable: false }],
          changes: { created: ['new.txt'], modified: [], deleted: [] },
          commands: { total: 1, lines: ['make test'], programs: [{ name: 'make', count: 1 }] },
          notes: ['a note \u001b[31m'],
          blockedFiles: [{ path: '/tmp/proj/src/a.txt', op: 'write', kind: 'refused', count: 2, rule: 'no write \u001b[31m', fix: 'add write', offerable: true, junk: 'drop me' }],
          truncated: false,
          omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0, blockedFiles: 0 },
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/list') {
        const rel = url.searchParams.get('path') ?? ''
        if (rel === '..' || rel.startsWith('../')) return send(400, { error: 'bad path \u001b[31m forged' })
        if (rel === 'src') return send(200, { entries: [entry('in.txt', 'src/in.txt')], read: true })
        return send(200, {
          entries: [entry('a.txt', 'a.txt'), entry('src', 'src', { isDir: true, expandable: true, rights: { read: true, write: true, delete: true, create: false } })],
          create: true,
          read: true,
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/rules') {
        return send(200, {
          default: { read: true, write: false, delete: false, create: true, junk: 'drop me' },
          rules: [
            { path: 'a.txt', isDir: false, rights: { read: true, write: false, delete: false, create: false, junk: 'drop me' }, junk: 'drop me' },
            { path: 'src', isDir: true, rights: { read: true, write: true, delete: true, create: false }, extra: 'drop me' },
            { path: 42, isDir: false, rights: { read: true, write: false, delete: false, create: false } },
          ],
          extra: 'drop me',
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/settings') return send(200, hostileSettings())
      if (req.method === 'POST' && url.pathname === '/api/settings') return send(200, { ok: true, live: false, restarted: false, ...hostileSettings(), extra: 'drop' })
      if (req.method === 'POST') {
        if (parsed.host === 'evil.example:443') return send(400, { error: 'refused \u001b[31mhost' })
        if (url.pathname === '/api/apply') return send(202, { ok: true, restarted: true, extra: 'drop' })
        if (url.pathname === '/api/draft/save') return send(202, { ok: true, saved: true, restarted: true, extra: 'drop' })
        return send(200, {
          ok: true,
          live: true,
          restarted: false,
          network: { mode: 'restricted', presets: [], allow: ['x.example:443'], effective: ['x.example:443'], junk: 1 },
          extra: 'drop',
        })
      }
      return send(404, { error: 'no such route' })
    })
  })
  t.after(() => new Promise(resolve => { try { server.closeAllConnections?.() } catch {} server.close(() => resolve()) }))
  return { server, received }
}

async function listenSocket(t, server, path) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
  t.after(() => new Promise(resolve => { try { server.closeAllConnections?.() } catch {} server.close(() => resolve()) }))
}

const ROUTES = [
  ['GET', '/status', undefined],
  ['GET', '/activity', undefined],
  ['GET', '/network', undefined],
  ['GET', '/list?path=src', undefined],
  ['GET', '/rules', undefined],
  ['POST', '/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false }],
  ['POST', '/git', { git: 'commit' }],
  ['POST', '/draft/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false }],
  ['POST', '/draft/allow-denied', { path: '/tmp/proj/src/a.txt', op: 'write' }],
  ['POST', '/draft/git', { git: 'commit' }],
  ['POST', '/draft/discard', {}],
  ['POST', '/draft/save', {}],
  ['POST', '/allow', { host: 'refused.example:443' }],
  ['POST', '/network/allow', { host: 'new.example:443' }],
  ['POST', '/network/allow-denied', { host: 'refused.example:443' }],
  ['POST', '/network/remove', { host: 'old.example:443' }],
  ['POST', '/network/mode', { mode: 'open', confirm: 'OPEN TEXT' }],
  ['POST', '/apply', {}],
  ['GET', '/settings', undefined],
  ['POST', '/settings', { name: 'tracing', value: 'off' }],
]

test('every forwarded control route reaches the session with only its known fields, and replies are picked apart', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000100-f001'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const socket = controlSocketPath(verified.pid, fx.env)
  assert.ok(socket !== null && Buffer.byteLength(socket) <= 100, `socket path too long: ${socket}`)
  assert.ok(prepareControlDir(fx.env) !== null)
  const fake = fakeSession(t)
  await listenSocket(t, fake.server, socket)
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`

  const status = await ui.call(at('/status'))
  assert.equal(status.status, 200)
  const statusText = await status.text()
  assert.ok(!statusText.includes('\u001b'), 'a raw escape from the session reached the dashboard answer')
  assert.ok(statusText.includes('\\x1b'), 'the escape is shown escaped')
  const statusBody = JSON.parse(statusText)
  assert.equal(statusBody.git, 'read-only')
  assert.equal(statusBody.overload.level, 'warning')
  assert.equal('extraField' in statusBody, false, 'an extra session field was forwarded')
  assert.deepEqual(statusBody.draft, {
    rights: [{ path: 'a.txt', isDir: false, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write: true, delete: false, create: false } }],
    git: { from: 'read-only', to: 'commit' },
    reasons: ['rights changed (a path rule)', 'bad \\x1b[31mreason'],
    conflict: 'changed \\x1b[31mon disk',
  }, 'the staged draft was rebuilt field by field, sanitized, with nothing extra forwarded')

  const network = await (await ui.call(at('/network'))).json()
  assert.equal(network.confirm.open, 'OPEN TEXT')
  assert.equal(network.denials[0].target, 'refused.example:443')
  assert.ok(!JSON.stringify(network).includes('\u001b'))
  assert.equal('junk' in network.applied, false)
  assert.equal('junk' in network.denials[0], false)

  const activity = await (await ui.call(at('/activity'))).json()
  assert.equal(activity.running, true)
  assert.equal(activity.hosts[0].target, 'h.example:443')
  assert.ok(!activity.notes[0].includes('\u001b'), 'activity text is sanitized like other recorded text')
  assert.deepEqual(activity.blockedFiles, [{
    path: '/tmp/proj/src/a.txt', op: 'write', kind: 'refused', count: 2, rule: 'no write \\x1b[31m', fix: 'add write', offerable: true,
  }], 'blocked files are rebuilt field by field, with the rule sanitized and no extra field forwarded')

  const listed = await (await ui.call(`${at('/list')}?path=src&admin=true`)).json()
  assert.equal(listed.entries[0].path, 'src/in.txt')
  const rootList = await (await ui.call(at('/list'))).json()
  assert.equal(rootList.create, true)
  assert.equal(rootList.entries.length, 2)
  const rules = await (await ui.call(at('/rules'))).json()
  assert.deepEqual(rules, {
    default: { read: true, write: false, delete: false, create: true },
    rules: [
      { path: 'a.txt', isDir: false, rights: { read: true, write: false, delete: false, create: false } },
      { path: 'src', isDir: true, rights: { read: true, write: true, delete: true, create: false } },
    ],
  }, 'the rules answer is rebuilt field by field, dropping extra fields and a rule with a non-string path')

  const legacy = await (await ui.call(at(''))).json()
  assert.equal(legacy.available, true)
  assert.equal(legacy.change.kind, 'none')
  assert.equal(legacy.draft.git.to, 'commit', 'the combined answer carries the staged draft too')
  assert.equal(legacy.denials[0].target, 'refused.example:443')

  const rights = await ui.call(at('/rights'), { method: 'POST', body: { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false, evil: 'drop me' } })
  assert.equal(rights.status, 200)
  const rightsBody = await rights.json()
  assert.equal(rightsBody.ok, true)
  assert.equal('extra' in rightsBody, false)

  assert.equal((await ui.call(at('/git'), { method: 'POST', body: { git: 'commit', evil: 1 } })).status, 200)
  assert.equal((await ui.call(at('/draft/rights'), { method: 'POST', body: { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false, evil: 'drop me' } })).status, 200)
  assert.equal((await ui.call(at('/draft/allow-denied'), { method: 'POST', body: { path: '/tmp/proj/src/a.txt', op: 'write', evil: 'drop me' } })).status, 200)
  assert.equal((await ui.call(at('/draft/git'), { method: 'POST', body: { git: 'commit', evil: 1 } })).status, 200)
  assert.equal((await ui.call(at('/draft/discard'), { method: 'POST', body: { anything: 'ignored' } })).status, 200)
  const draftSaved = await ui.call(at('/draft/save'), { method: 'POST', body: { anything: 'ignored' } })
  assert.equal(draftSaved.status, 202)
  const draftSavedBody = await draftSaved.json()
  assert.equal(draftSavedBody.saved, true, 'the saved flag of a batch save is forwarded')
  assert.equal(draftSavedBody.restarted, true)
  assert.equal('extra' in draftSavedBody, false)
  assert.equal((await ui.call(at('/allow'), { method: 'POST', body: { host: 'refused.example:443', evil: 1 } })).status, 200)
  assert.equal((await ui.call(at('/network/allow-denied'), { method: 'POST', body: { host: 'refused.example:443' } })).status, 200)
  assert.equal((await ui.call(at('/network/allow'), { method: 'POST', body: { host: 'new.example:443', evil: 1 } })).status, 200)
  assert.equal((await ui.call(at('/network/remove'), { method: 'POST', body: { host: 'old.example:443', evil: 1 } })).status, 200)
  assert.equal((await ui.call(at('/network/mode'), { method: 'POST', body: { mode: 'open', confirm: 'OPEN TEXT', evil: 1 } })).status, 200)
  const applied = await ui.call(at('/apply'), { method: 'POST', body: { anything: 'ignored' } })
  assert.equal(applied.status, 202)
  assert.equal((await applied.json()).restarted, true)

  assert.deepEqual(fake.received.map(r => `${r.method} ${r.url}`), [
    'GET /api/status',
    'GET /api/network',
    'GET /api/activity',
    'GET /api/list?path=src',
    'GET /api/list?path=',
    'GET /api/rules',
    'GET /api/status',
    'GET /api/network',
    'POST /api/rights',
    'POST /api/git',
    'POST /api/draft/rights',
    'POST /api/draft/allow-denied',
    'POST /api/draft/git',
    'POST /api/draft/discard',
    'POST /api/draft/save',
    'POST /api/network/allow-denied',
    'POST /api/network/allow-denied',
    'POST /api/network/allow',
    'POST /api/network/remove',
    'POST /api/network/mode',
    'POST /api/apply',
  ], 'each route forwarded to exactly its session route, with no extra query or path')
  assert.deepEqual(fake.received.find(r => r.url === '/api/rights').body, { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false })
  assert.deepEqual(fake.received.find(r => r.url === '/api/git').body, { git: 'commit' })
  assert.deepEqual(fake.received.find(r => r.url === '/api/draft/rights').body, { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false })
  assert.deepEqual(fake.received.find(r => r.url === '/api/draft/allow-denied').body, { path: '/tmp/proj/src/a.txt', op: 'write' }, 'only the recorded path and operation are forwarded')
  assert.deepEqual(fake.received.find(r => r.url === '/api/draft/git').body, { git: 'commit' })
  assert.deepEqual(fake.received.find(r => r.url === '/api/draft/discard').body, {})
  assert.deepEqual(fake.received.find(r => r.url === '/api/draft/save').body, {})
  assert.deepEqual(fake.received.find(r => r.url === '/api/network/remove').body, { host: 'old.example:443' })
  assert.deepEqual(fake.received.find(r => r.url === '/api/network/mode').body, { mode: 'open', confirm: 'OPEN TEXT' })
  assert.deepEqual(fake.received.find(r => r.url === '/api/apply').body, {}, 'apply forwards an empty object, whatever the caller sent')
  for (const post of fake.received.filter(r => r.method === 'POST')) {
    for (const body of [post.body]) assert.ok(!('evil' in body) && !('anything' in body), 'an extra caller field reached the session')
  }
})

test('forwarded routes refuse a wrong token, Host and Origin, an unknown session, and a session that cannot be verified', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000110-f010'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  const notVajraId = '20260101-000111-f011'
  fx.record(notVajraId, { pid: sleeper.pid, procStartTime: procStartTime(sleeper.pid) })
  const goneId = '20260101-000112-f012'
  fx.record(goneId, { pid: await fx.gonePid(), procStartTime: '1' })
  const socket = controlSocketPath(verified.pid, fx.env)
  assert.ok(prepareControlDir(fx.env) !== null)
  const fake = fakeSession(t)
  await listenSocket(t, fake.server, socket)
  const ui = await fx.spawnDashboard()
  const auth = { Authorization: `Bearer ${ui.token}` }

  for (const [method, suffix, body] of ROUTES) {
    const path = `/api/sessions/${id}/control${suffix}`
    const before = fake.received.length
    assert.equal((await ui.call(path, { method, body, token: null })).status, 401, `${method} ${suffix} without a token`)
    assert.equal((await ui.call(path, { method, body, token: 'wrong' })).status, 401, `${method} ${suffix} with a wrong token`)
    assert.equal((await ui.raw(path, { ...auth, Host: 'evil.example' }, method, body)).status, 403, `${method} ${suffix} with a foreign Host`)
    assert.equal((await ui.raw(path, { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }, method, body)).status, 403, `${method} ${suffix} with a foreign Origin`)
    assert.equal((await ui.call(`/api/sessions/no-such-session/control${suffix}`, { method, body })).status, 404, `${method} ${suffix} for an unknown session`)
    assert.equal((await ui.call(`/api/sessions/${notVajraId}/control${suffix}`, { method, body })).status, 409, `${method} ${suffix} for a non-vajra pid`)
    assert.equal((await ui.call(`/api/sessions/${goneId}/control${suffix}`, { method, body })).status, 409, `${method} ${suffix} for a dead pid`)
    assert.equal(fake.received.length, before, `${method} ${suffix}: a refused call reached the session socket`)
  }
})

test('wrong-typed, extra and oversized bodies are refused before anything is forwarded; session errors are sanitized', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000120-f020'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const socket = controlSocketPath(verified.pid, fx.env)
  assert.ok(prepareControlDir(fx.env) !== null)
  const fake = fakeSession(t)
  await listenSocket(t, fake.server, socket)
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`
  const post = (suffix, body) => ui.call(at(suffix), { method: 'POST', body })

  const badPosts = [
    ['/rights', { path: 'a.txt', isDir: 'yes', read: true, write: true, delete: false }],
    ['/rights', { path: 'a.txt', isDir: false, write: true, delete: false }],
    ['/rights', { path: 42, isDir: false, read: true, write: true, delete: false }],
    ['/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: 'yes' }],
    ['/git', { git: 'writable' }],
    ['/git', { git: 42 }],
    ['/draft/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: 'yes' }],
    ['/draft/rights', { path: 42, isDir: false, read: true, write: true, delete: false }],
    ['/draft/allow-denied', { path: 42, op: 'write' }],
    ['/draft/allow-denied', { path: '/tmp/proj/src/a.txt' }],
    ['/draft/git', { git: 'writable' }],
    ['/draft/git', { git: 42 }],
    ['/network/allow', { host: 42 }],
    ['/network/allow-denied', { host: null }],
    ['/network/remove', { host: 42 }],
    ['/network/remove', {}],
    ['/allow', { host: 42 }],
    ['/network/mode', { mode: 'half', confirm: 'x' }],
    ['/network/mode', { mode: 'open', confirm: 42 }],
    ['/network/mode', { mode: 'open' }],
  ]
  for (const [suffix, body] of badPosts) {
    const before = fake.received.length
    const res = await post(suffix, body)
    assert.equal(res.status, 400, `${suffix} ${JSON.stringify(body)}`)
    await res.text()
    assert.equal(fake.received.length, before, `${suffix}: a misshapen body was forwarded`)
  }

  const oversized = await ui.call(at('/rights'), {
    method: 'POST',
    rawBody: JSON.stringify({ path: 'x'.repeat(20_000), isDir: false, read: true, write: true, delete: false }),
  })
  assert.equal(oversized.status, 400)
  await oversized.text()
  assert.equal((await ui.call(at('/rights'), { method: 'POST', rawBody: '{}', contentType: 'text/plain' })).status, 400)
  assert.equal((await ui.call(at('/rights'), { method: 'POST', rawBody: '{no', contentType: 'application/json' })).status, 400)
  assert.equal((await ui.call(`${at('/list')}?path=${'x'.repeat(5000)}`)).status, 400, 'an over-long list path is refused before forwarding')
  assert.equal(fake.received.length, 0, 'none of the refused requests reached the session')

  assert.equal((await ui.call(at('/bogus'), { method: 'POST', body: {} })).status, 404)
  assert.equal((await ui.call(at('/rights'))).status, 404, 'a GET on a POST route is not forwarded')
  assert.equal((await ui.call(at('/status'), { method: 'POST', body: {} })).status, 404, 'a POST on a GET route is not forwarded')
  assert.equal(fake.received.length, 0, 'an unknown route reached the session')

  const refused = await post('/network/allow-denied', { host: 'evil.example:443' })
  assert.equal(refused.status, 400)
  const refusedText = await refused.text()
  assert.ok(!refusedText.includes('\u001b'), 'a raw escape in the session error reached the dashboard answer')
  assert.ok(refusedText.includes('\\x1b'), 'the session error is shown escaped')

  const badList = await ui.call(`${at('/list')}?path=${encodeURIComponent('..')}`)
  assert.equal(badList.status, 400, 'the session refusal status is preserved')
  const badListText = await badList.text()
  assert.ok(!badListText.includes('\u001b') && badListText.includes('\\x1b'))
})

test('through a real control server behind the socket, edits land in the policy file and the session still judges them', async t => {
  const fx = fixture(t)
  const policyPath = join(fx.project, '.vajra.json')
  writeFileSync(policyPath, JSON.stringify({ version: 1, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['a.example:443'] } }))
  mkdirSync(join(fx.project, '.git'))
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000130-f030'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const socket = controlSocketPath(verified.pid, fx.env)
  assert.ok(socket !== null && prepareControlDir(fx.env) !== null)
  const calls = { applied: 0 }
  const panel = await startControlServer({
    projectRoot: fx.project,
    appliedPolicy: () => '',
    agent: () => 'claude',
    onApply: () => { calls.applied++ },
    change: () => ({ kind: 'restart', reasons: ['test change'], added: [] }),
    preview: () => ({ agent: 'claude', resume: 'claude --resume x', dropped: [], others: ['vite'] }),
    applyLive: () => true,
    network: () => ({
      applied: { mode: 'restricted', presets: [], allow: ['a.example:443'], effective: ['a.example:443'] },
      denials: [{ host: 'refused.example', port: 443, kind: 'denied', reason: 'not allowed', at: 1 }],
    }),
    controlSocket: socket,
  })
  t.after(() => panel.close())
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`
  const policy = () => JSON.parse(readFileSync(policyPath, 'utf-8'))

  const status = await (await ui.call(at('/status'))).json()
  assert.equal(status.change.kind, 'restart')
  assert.equal(status.preview.agent, 'claude')
  assert.deepEqual(status.preview.others, ['vite'])

  const network = await (await ui.call(at('/network'))).json()
  assert.equal(network.applied.mode, 'restricted')
  assert.equal(network.denials[0].target, 'refused.example:443')
  assert.ok(network.confirm.open.length > 0, 'the mode confirmation text came from the session')

  const listed = await (await ui.call(`${at('/list')}?path=`)).json()
  assert.ok(listed.entries.some(entry => entry.name === 'secret.txt'), 'the real folder listing came through')

  assert.equal((await ui.call(at('/rights'), { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })).status, 200)
  assert.equal(policy().paths['secret.txt'].write, true)

  const gitRes = await ui.call(at('/git'), { method: 'POST', body: { git: 'commit' } })
  assert.equal(gitRes.status, 200, await gitRes.clone().text())
  assert.equal(policy().git, 'commit')

  assert.equal((await ui.call(at('/network/allow'), { method: 'POST', body: { host: 'added.example:443' } })).status, 200)
  assert.ok(policy().network.allow.includes('added.example:443'))

  assert.equal((await ui.call(at('/network/allow-denied'), { method: 'POST', body: { host: 'refused.example:443' } })).status, 200)
  assert.ok(policy().network.allow.includes('refused.example:443'))
  const never = await ui.call(at('/network/allow-denied'), { method: 'POST', body: { host: 'never.example:443' } })
  assert.equal(never.status, 400, 'the session refuses a host it was never denied')
  assert.match((await never.json()).error, /was not denied/)
  assert.ok(!policy().network.allow.includes('never.example:443'))

  const wrongConfirm = await ui.call(at('/network/mode'), { method: 'POST', body: { mode: 'open', confirm: 'yes please' } })
  assert.equal(wrongConfirm.status, 400, 'the session compares the confirmation text itself')
  assert.equal(policy().network.mode, 'restricted')
  assert.equal((await ui.call(at('/network/mode'), { method: 'POST', body: { mode: 'open', confirm: network.confirm.open } })).status, 200)
  assert.equal(policy().network.mode, 'open')

  assert.deepEqual(await (await ui.call(at('/activity'))).json(), { running: false })

  // Staged through the dashboard: held by the session, visible in status, discarded, then staged
  // again and saved as one batch that restarts.
  const beforeStaging = readFileSync(policyPath, 'utf-8')
  assert.equal((await ui.call(at('/draft/rights'), { method: 'POST', body: { path: 'secret.txt', isDir: false, read: false, write: false, delete: false, create: false } })).status, 200)
  assert.equal(readFileSync(policyPath, 'utf-8'), beforeStaging, 'staging a right wrote nothing')
  const stagedStatus = await (await ui.call(at('/status'))).json()
  assert.deepEqual(stagedStatus.draft.rights, [{
    path: 'secret.txt',
    isDir: false,
    before: { read: true, write: true, delete: false, create: false },
    after: { read: false, write: false, delete: false, create: false },
  }])
  assert.equal(stagedStatus.draft.conflict, null)
  assert.equal((await ui.call(at('/draft/discard'), { method: 'POST', body: {} })).status, 200)
  assert.equal((await (await ui.call(at('/status'))).json()).draft, null, 'discarding cleared the batch')
  assert.equal(readFileSync(policyPath, 'utf-8'), beforeStaging, 'discarding wrote nothing either')

  assert.equal((await ui.call(at('/draft/rights'), { method: 'POST', body: { path: 'secret.txt', isDir: false, read: false, write: false, delete: false, create: false } })).status, 200)
  assert.equal((await ui.call(at('/draft/git'), { method: 'POST', body: { git: 'read-only' } })).status, 200)
  const draftSaved = await ui.call(at('/draft/save'), { method: 'POST', body: {} })
  assert.equal(draftSaved.status, 202, JSON.stringify(await draftSaved.clone().json()))
  assert.equal((await draftSaved.json()).saved, true)
  assert.equal(calls.applied, 1, 'saving the batch restarted the shell once')
  assert.deepEqual(policy().paths['secret.txt'], { read: false })
  assert.equal(policy().git, undefined, 'the staged Git change saved with the batch')

  const applied = await ui.call(at('/apply'), { method: 'POST', body: {} })
  assert.equal(applied.status, 202)
  assert.equal((await applied.json()).restarted, true)
  assert.equal(calls.applied, 2)
})


test('the Settings routes forward only a registered name and a value the registry accepts, and rebuild the answer from the registry', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000200-f200'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const socket = controlSocketPath(verified.pid, fx.env)
  assert.ok(prepareControlDir(fx.env) !== null)
  const fake = fakeSession(t)
  await listenSocket(t, fake.server, socket)
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`

  const read = await ui.call(at('/settings'))
  assert.equal(read.status, 200)
  const text = await read.text()
  assert.ok(!text.includes('\u001b'), 'a raw escape from the session reached the dashboard answer')
  assert.ok(!text.includes('EVIL') && !text.includes('forged') && !text.includes('rm -rf') && !text.includes('evilSetting'), 'a session cannot put its own words, choices or settings in the answer')
  const view = JSON.parse(text)
  assert.deepEqual(view.settings.map(row => row.name), ['git'], 'a row for an unknown setting, a value the registry does not know and a source it does not know are all dropped')
  const git = view.settings[0]
  assert.equal(git.label, 'Git access', 'words come from this build\'s registry')
  assert.equal(git.type, 'enum')
  assert.deepEqual(git.choices.map(choice => choice.value), ['read-only', 'commit'])
  assert.match(git.choices[1].confirm, /Git commits/)
  assert.deepEqual([git.value, git.source, git.sourceText, git.from, git.overridden, git.apply, git.wired, git.note], ['commit', 'session', 'this session', 'agents.\\x1b[31mclaude', true, 'restart', true, null])
  assert.deepEqual(git.layers, { builtIn: 'read-only', session: 'commit' }, 'a layer value the registry would refuse is dropped')
  assert.equal('junk' in git, false)

  const set = await ui.call(at('/settings'), { method: 'POST', body: { name: 'tracing', value: 'off', evil: 1 } })
  assert.equal(set.status, 200)
  assert.equal((await set.json()).ok, true)
  assert.deepEqual(fake.received.at(-1), { method: 'POST', url: '/api/settings', body: { name: 'tracing', value: 'off' } }, 'only the name and the value travelled')
  assert.equal((await ui.call(at('/settings'), { method: 'POST', body: { name: 'network', value: 'open', confirm: 'the sentence' } })).status, 200)
  assert.deepEqual(fake.received.at(-1).body, { name: 'network', value: 'open', confirm: 'the sentence' })
  assert.equal((await ui.call(at('/settings'), { method: 'POST', body: { name: 'clipboardImages', value: null } })).status, 200)
  assert.deepEqual(fake.received.at(-1).body, { name: 'clipboardImages', value: null }, 'null clears this session\'s own choice')

  const before = fake.received.length
  for (const body of [{ name: 'nonsense', value: 'on' }, { name: '__proto__', value: 'on' }, { value: 'on' }, { name: 42, value: 'on' }, { name: 'tracing', value: 'loud' }, { name: 'tracing' }, { name: 'tracing', value: true }, { name: 'clipboardImages', value: 'maybe' }, { name: 'network', value: 'open', confirm: 42 }, { name: 'network', value: 'open', confirm: 'x'.repeat(2000) }, { name: 'x'.repeat(100), value: 'on' }]) {
    const refused = await ui.call(at('/settings'), { method: 'POST', body })
    assert.equal(refused.status, 400, JSON.stringify(body).slice(0, 80))
    await refused.text()
  }
  assert.equal(fake.received.length, before, 'a refused change never reached the session')
})

test('defaults for new sessions are written by the dashboard for the session\'s own project or for every project, with the same checks', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000210-f210'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  const ui = await fx.spawnDashboard()
  const post = (body, session = id) => ui.call(`/api/sessions/${session}/defaults`, { method: 'POST', body })
  const { readProjectDefaults } = await import(pathToFileURL(join(dist, 'session', 'settings-db.js')).href)
  const { activityRoot } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
  const stored = () => readProjectDefaults(activityRoot(), fx.project).values
  const config = () => { try { return JSON.parse(readFileSync(join(fx.home, '.config', 'vajra', 'config.json'), 'utf-8')) } catch { return null } }

  assert.equal((await post({ scope: 'project', name: 'tracing', value: 'off' })).status, 200)
  assert.deepEqual(stored(), { tracing: 'off' }, 'the project is the one the named session ran in')
  assert.equal((await post({ scope: 'project', name: 'tracing', value: null })).status, 200)
  assert.deepEqual(stored(), {})
  assert.equal((await post({ scope: 'global', name: 'clipboardImages', value: false })).status, 200)
  assert.equal(config().default.clipboardImages, false)

  // Loosening needs the same confirmation as choosing it for one session, since a default reaches sessions nobody is watching.
  const unconfirmed = await post({ scope: 'project', name: 'network', value: 'open' })
  assert.equal(unconfirmed.status, 400)
  assert.match((await unconfirmed.json()).error, /not confirmed.*open networking/s)
  assert.equal((await post({ scope: 'project', name: 'network', value: 'open', confirm: 'Switch to open networking: the network restriction is removed, the shell shares the host network again, and the allowlist is cleared.' })).status, 200)
  assert.deepEqual(stored(), { network: 'open' })

  const refusedBodies = [
    { scope: 'planet', name: 'tracing', value: 'off' }, { name: 'tracing', value: 'off' }, { scope: 'project', name: 'nonsense', value: 'on' },
    { scope: 'project', name: 'tracing', value: 'loud' }, { scope: 'global', name: 'tracing', value: 7 }, { scope: 'project', name: 'git', value: 'commit', confirm: 'Allow Git commits: the agent can write commits and move any branch of this repository.' },
    { scope: 'global', name: 'git', value: 'commit', confirm: 'Allow Git commits: the agent can write commits and move any branch of this repository.' },
  ]
  for (const body of refusedBodies) {
    const refused = await post(body)
    assert.equal(refused.status, 400, JSON.stringify(body))
    await refused.text()
  }
  assert.deepEqual(stored(), { network: 'open' }, 'refused requests stored nothing')
  assert.equal(config().default.git, undefined)
  assert.equal((await post({ scope: 'project', name: 'tracing', value: 'off' }, 'no-such-session')).status, 404)
  assert.equal((await ui.call(`/api/sessions/${id}/defaults`, { method: 'POST', body: { scope: 'project', name: 'tracing', value: 'off' }, token: null })).status, 401)
  assert.equal((await ui.raw(`/api/sessions/${id}/defaults`, { Authorization: `Bearer ${ui.token}`, Host: 'evil.example' }, 'POST', { scope: 'project', name: 'tracing', value: 'off' })).status, 403)
  assert.equal((await ui.raw(`/api/sessions/${id}/defaults`, { Authorization: `Bearer ${ui.token}`, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }, 'POST', { scope: 'project', name: 'tracing', value: 'off' })).status, 403)
  assert.deepEqual(stored(), { network: 'open' })
})

test('a helper request is passed on whole or not at all, and an answer carries only its own fields', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000100-f0de'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  assert.ok(prepareControlDir(fx.env) !== null)
  const long = 'x'.repeat(60 * 1024)
  const good = {
    id: 'abc123', digest: 'd'.repeat(64), commit: 'c'.repeat(40), junk: 'drop me', beyond: [{ what: 'read', value: 'docs/\u202e' }],
    request: { task: `one\n\t${long}\u001b[2J`, agent: 'opencode', model: 'm', read: ['docs/'], write: [], hosts: [], minutes: 5, junk: 'drop me' },
  }
  let pending = good
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.method === 'POST') received.push({ url: req.url, body: JSON.parse(body) })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.method === 'POST' ? { ok: true, junk: 'drop me' } : { git: 'read-only', delegation: pending }))
    })
  })
  await listenSocket(t, server, controlSocketPath(verified.pid, fx.env))
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`
  const seen = async value => { pending = value; return (await (await ui.call(at('/status'))).json()).delegation }

  const shown = await seen(good)
  assert.equal(shown.task, `one\n\t${long}\\x1b[2J`, 'the task is never cut short, and its control characters are visible')
  assert.deepEqual(shown.beyond, [{ what: 'read', value: 'docs/\\u202e' }])
  assert.ok(!JSON.stringify(shown).includes('drop me'))
  for (const bad of [
    null, 'x', { ...good, beyond: [] }, { ...good, beyond: [{ what: 'root', value: 'x' }] }, { ...good, digest: 'short' }, { ...good, commit: 'HEAD' }, { ...good, request: null },
    { ...good, request: { ...good.request, read: Array(201).fill('a/') } }, { ...good, request: { ...good.request, read: ['x'.repeat(1025)] } },
    { ...good, request: { ...good.request, task: 'x'.repeat(64 * 1024 + 1) } }, { ...good, request: { ...good.request, write: 'src/' } },
  ]) assert.equal(await seen(bad), null)

  const answer = { id: 'abc123', digest: 'd'.repeat(64), allow: true }
  const sent = await ui.call(at('/delegation'), { method: 'POST', body: { ...answer, junk: 1 } })
  assert.deepEqual(await sent.json(), { ok: true })
  assert.deepEqual(received, [{ url: '/api/delegation', body: answer }])
  assert.equal((await ui.call(at('/delegation'), { method: 'POST', body: { ...answer, allow: 'yes' } })).status, 400)
  assert.equal((await ui.call(at('/delegation'), { method: 'POST', body: answer, token: null })).status, 401)
  assert.equal(received.length, 1, 'neither of those reached the session')
})

test('dashboard API: what helpers do is passed on cleaned and bounded, and stopping one names only that one', async t => {
  const fx = fixture(t)
  const verified = await fx.spawnDashboard(['--new'])
  const id = '20260101-000100-f0df'
  fx.record(id, { pid: verified.pid, procStartTime: procStartTime(verified.pid) })
  assert.ok(prepareControlDir(fx.env) !== null)
  const helper = { id: 'a'.repeat(12), agent: 'opencode', model: 'm', task: 'x\u001b[2J', minutes: 5, startedAt: 1000, endedAt: null, outcome: null, stopping: false, junk: 'drop me', log: [...Array(150)].map((_, i) => ({ at: i, text: `step ${i}\u202e`, junk: 'drop me' })) }
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      if (req.method === 'POST') received.push({ url: req.url, body: JSON.parse(body) })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.method === 'POST' ? { ok: true } : { git: 'read-only', helpers: [helper, null, { ...helper, id: '../x' }, { ...helper, startedAt: 'now' }, { ...helper, id: 'b'.repeat(12), endedAt: 2000, outcome: { kind: 'limit', message: 'late' }, log: 'x' }] }))
    })
  })
  await listenSocket(t, server, controlSocketPath(verified.pid, fx.env))
  const ui = await fx.spawnDashboard()
  const at = suffix => `/api/sessions/${id}/control${suffix}`
  const { helpers } = await (await ui.call(at('/status'))).json()
  assert.deepEqual(helpers.map(one => one.id), ['a'.repeat(12), 'b'.repeat(12)])
  assert.equal(helpers[0].log.length, 100)
  assert.deepEqual(helpers[0].log.at(-1), { at: 149, text: 'step 149\\u202e' })
  assert.equal(helpers[0].task, 'x\\x1b[2J')
  assert.deepEqual([helpers[1].outcome, helpers[1].log], [{ ok: false, message: 'late' }, []])
  assert.ok(!JSON.stringify(helpers).includes('drop me'))
  assert.equal((await ui.call(at('/helper-stop'), { method: 'POST', body: { id: 'a'.repeat(12), junk: 1 } })).status, 200)
  assert.deepEqual(received, [{ url: '/api/helper-stop', body: { id: 'a'.repeat(12) } }])
  assert.equal((await ui.call(at('/helper-stop'), { method: 'POST', body: {} })).status, 400)
  assert.equal((await ui.call(at('/helper-stop'), { method: 'POST', body: { id: 'a'.repeat(12) }, token: null })).status, 401)
  assert.equal(received.length, 1)
})
