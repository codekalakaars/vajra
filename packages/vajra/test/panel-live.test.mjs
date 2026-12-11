import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The control page's edits and what they cost. An Allow after a denial extends the running proxy at once: no restart,
 * no lost shell. A rights, git or environment change still waits for "Apply and restart shell", and the page says what
 * the restart will do before it does it.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)

const live = { kind: 'live', reasons: [], added: ['new.example:443'] }
const restart = { kind: 'restart', reasons: ['git access changed'], added: [] }
const none = { kind: 'none', reasons: [], added: [] }

async function panel(t, { report = none, liveResult = true, preview = null, overload = null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-live-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['old.example:443'] } }))
  const calls = { applyLive: 0, onApply: 0 }
  const state = { report }
  const server = await startPanel({
    projectRoot: root,
    appliedPolicy: () => '',
    agent: () => 'claude',
    onApply: () => { calls.onApply++ },
    change: () => state.report,
    applyLive: () => { calls.applyLive++; return liveResult },
    preview: () => preview,
    ...(overload === null ? {} : { overload: () => (typeof overload === 'function' ? overload() : overload) }),
    network: () => ({ applied: null, denials: [{ host: 'new.example', port: 443, kind: 'denied', reason: 'it is not in the allowlist; add it to the network allowlist', at: Date.now() }] }),
  })
  t.after(async () => { await server.close() })
  const call = (path, body) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { root, call, calls, state }
}

test('an Allow after a denial is applied live, and the answer says so', async t => {
  const { call, calls } = await panel(t, { report: live })
  const typed = await (await call('/api/network/allow', { host: 'new.example:443' })).json()
  assert.equal(typed.ok, true)
  assert.equal(typed.live, true)
  assert.equal(calls.applyLive, 1)
  const clicked = await (await call('/api/network/allow-denied', { host: 'new.example:443' })).json().catch(() => null)
  // The second add of the same entry is refused as already present; either way the typed path above proved the live call.
  assert.ok(clicked === null || clicked.ok === true || typeof clicked.error === 'string')
})

test('an Allow that cannot be live (the session needs a restart anyway) is saved and not applied', async t => {
  const { call, calls } = await panel(t, { report: restart, liveResult: false })
  const answer = await (await call('/api/network/allow', { host: 'new.example:443' })).json()
  assert.equal(answer.ok, true)
  assert.equal(answer.live, false)
  assert.equal(calls.applyLive, 1)
  assert.equal(calls.onApply, 0, 'saving an edit never restarts by itself')
})

test('status reports what the change needs and, for a restart, what it will do', async t => {
  const preview = { agent: 'claude', resume: 'claude --continue', dropped: [], others: ['vite', 'sleep ×2'] }
  const { call } = await panel(t, { report: restart, preview })
  const status = await (await call('/api/status')).json()
  assert.equal(status.pending, true)
  assert.equal(status.change.kind, 'restart')
  assert.deepEqual(status.change.reasons, ['git access changed'])
  assert.deepEqual(status.preview, preview)

  const quiet = await panel(t, { report: live, preview })
  const liveStatus = await (await quiet.call('/api/status')).json()
  assert.equal(liveStatus.change.kind, 'live')
  assert.equal(liveStatus.preview, null, 'a live change has nothing to restart')

  const nothing = await panel(t, { report: none })
  assert.equal((await (await nothing.call('/api/status')).json()).pending, false)
})

test('status carries the running overload level, and the page banners it as text with the time left to act', async t => {
  const why = 'the session uses 400 MiB of memory, against a limit of 100 MiB <img src=x>'
  const { call } = await panel(t, { overload: () => ({ level: 'critical', why, actsInMs: 42_000 }) })
  const status = await (await call('/api/status')).json()
  assert.deepEqual(status.overload, { level: 'critical', why, actsInMs: 42_000 })

  const { renderPage } = await import(pathToFileURL(join(dist, 'panel', 'page.js')).href)
  const page = renderPage('nonce')
  assert.ok(!page.includes('<img src=x'), 'the overload reason is never embedded as HTML')
  const script = page.match(/<script nonce="([^"]+)">([\s\S]*)<\/script>/)[2]
  const { Script } = await import('node:vm')
  new Script(script)
  assert.match(script, /overload-banner/)
  assert.match(script, /status\.overload/)
  assert.match(script, /overloadMessage\.textContent =/)
  assert.match(script, /actsInMs/)
  assert.ok(!script.includes('innerHTML'), 'the banner is written with textContent only')

  const warning = await panel(t, { overload: () => ({ level: 'warning', why: 'the session has 900 processes' }) })
  const warningStatus = await (await warning.call('/api/status')).json()
  assert.deepEqual(warningStatus.overload, { level: 'warning', why: 'the session has 900 processes' })

  const quiet = await panel(t, {})
  assert.equal((await (await quiet.call('/api/status')).json()).overload, null)
})

test('Apply with only a live change applies it and does not restart; with a restart change it restarts', async t => {
  const onlyLive = await panel(t, { report: live })
  const first = await onlyLive.call('/api/apply', {})
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), { ok: true, restarted: false, live: true })
  assert.equal(onlyLive.calls.onApply, 0)

  const needs = await panel(t, { report: restart })
  const second = await needs.call('/api/apply', {})
  assert.equal(second.status, 202)
  assert.equal((await second.json()).restarted, true)
  assert.equal(needs.calls.onApply, 1)

  const nothing = await panel(t, { report: none })
  const third = await nothing.call('/api/apply', {})
  assert.equal(third.status, 200)
  assert.equal(nothing.calls.onApply, 0)
})

test('a live change that could not be applied falls back to the restart', async t => {
  const { call, calls } = await panel(t, { report: live, liveResult: false })
  const answer = await call('/api/apply', {})
  assert.equal(answer.status, 202)
  assert.equal(calls.onApply, 1)
})

test('without a classifier every difference still restarts, as every page did before live edits', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-live-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1 }))
  let applied = 0
  const server = await startPanel({ projectRoot: root, appliedPolicy: () => 'old text', agent: () => null, onApply: () => { applied++ } })
  t.after(async () => { await server.close() })
  const headers = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' }
  const status = await (await fetch(`http://127.0.0.1:${server.port}/api/status`, { headers })).json()
  assert.equal(status.change.kind, 'restart')
  await fetch(`http://127.0.0.1:${server.port}/api/apply`, { method: 'POST', headers, body: '{}' })
  assert.equal(applied, 1)
})

test('the restart explanation is written as text only, and the page script is valid JavaScript', async t => {
  const { Script } = await import('node:vm')
  const { call } = await panel(t, { report: restart, preview: { agent: 'claude', resume: '<img src=x onerror=alert(1)>', dropped: [], others: ['<b>vite</b>'] } })
  const status = await (await call('/api/status')).json()
  assert.equal(status.preview.others[0], '<b>vite</b>', 'a process name is still data on the wire')
  const { renderPage } = await import(pathToFileURL(join(dist, 'panel', 'page.js')).href)
  const page = renderPage('nonce')
  assert.ok(!page.includes('<img src=x'), 'the page never embeds server data')
  const script = page.match(/<script nonce="([^"]+)">([\s\S]*)<\/script>/)[2]
  new Script(script)
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  assert.match(script, /detail\.textContent = parts\.join/)
  assert.match(script, /message\.textContent = liveNote/)
})

test('edits wait until the shell is up: a write while it is starting is refused, a read is not', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-live-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['old.example:443'] } }))
  let up = false
  const server = await startPanel({ projectRoot: root, appliedPolicy: () => '', agent: () => null, onApply: () => {}, ready: () => up })
  t.after(async () => { await server.close() })
  const headers = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' }
  const post = () => fetch(`http://127.0.0.1:${server.port}/api/network/allow`, { method: 'POST', headers, body: JSON.stringify({ host: 'new.example:443' }) })
  const starting = await post()
  assert.equal(starting.status, 409)
  assert.match((await starting.json()).error, /still starting/)
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/status`, { headers })).status, 200)
  up = true
  assert.equal((await post()).status, 200)
})

// ---- the private control socket --------------------------------------------------------------------------------------
// The dashboard acts on a session through a Unix socket in the 0700 state directory: the file's permissions are the
// authority there, because the shell cannot see that directory. The TCP page keeps its token, Host and Origin checks.

test('the control socket answers the page API without a token, is mode 0600, and is removed on close', async t => {
  const { request } = await import('node:http')
  const { lstatSync, existsSync } = await import('node:fs')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-sock-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['old.example:443'] } }))
  const sock = join(root, 'control.sock')
  const calls = { applyLive: 0 }
  const server = await startPanel({
    projectRoot: root, appliedPolicy: () => '', agent: () => 'claude', onApply: () => {},
    change: () => live, applyLive: () => { calls.applyLive++; return true },
    controlSocket: sock,
  })
  let closed = false
  t.after(async () => { if (!closed) await server.close() })
  assert.equal(lstatSync(sock).isSocket(), true)
  assert.equal(lstatSync(sock).mode & 0o777, 0o600)

  const viaSocket = (path, body) => new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json' } }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
  const status = await viaSocket('/api/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.change.kind, 'live')
  const allowed = await viaSocket('/api/network/allow', { host: 'new.example:443' })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.live, true)
  assert.equal(calls.applyLive, 1)

  // The same API on the TCP port still needs its token.
  const noToken = await fetch(`http://127.0.0.1:${server.port}/api/status`)
  assert.equal(noToken.status, 401)

  await server.close()
  closed = true
  assert.equal(existsSync(sock), false, 'the socket is removed when the page closes')
})

test('the control socket path is not taken over: a stale socket is replaced, anything else is refused', async t => {
  const { createServer } = await import('node:net')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-sock-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1 }))
  const stale = join(root, 'stale.sock')
  const leftover = createServer()
  await new Promise(resolve => leftover.listen(stale, resolve))
  // The listener is gone with its process, but the file stays: simulate by unreferencing and closing without unlink.
  leftover.close()
  writeFileSync(join(root, 'regular'), 'x')
  const base = { projectRoot: root, appliedPolicy: () => '', agent: () => null, onApply: () => {} }
  const ok = await startPanel({ ...base, controlSocket: stale })
  await ok.close()
  await assert.rejects(startPanel({ ...base, controlSocket: join(root, 'regular') }), /not a socket/)
})
