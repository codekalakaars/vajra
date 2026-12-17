import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { startControlServer } = await load('panel/control-server.js')
const { settingsView } = await load('panel/settings.js')
const { createSessionSettings } = await load('session/settings-state.js')
const { resolveSettings, settingDef, SettingsError } = await load('settings/registry.js')

// The session's end of the Settings tab, in-process: the real control server, the real registry and the real state, with a
// stand-in for "what the shell started with" so the pending-restart answers can be seen. The same server is also started
// below with no settings port, to show the routes are not there when a session cannot take them.
async function panel(t, { port = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-settings-control-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  const state = createSessionSettings()
  const applied = resolveSettings({})
  const calls = { onApply: 0, gitStore: 0 }
  const settings = {
    view: () => settingsView(resolveSettings({ session: state.values() }), applied, name => state.has(name)),
    set: (name, value) => { state.set(name, value); return state.tryLive(name, value) ? 'live' : 'restart' },
    clear: name => { state.clear(name); return 'restart' },
    overridden: name => state.has(name),
  }
  const socket = join(root, 'control.sock')
  const server = await startControlServer({
    projectRoot: root,
    controlSocket: socket,
    appliedPolicy: () => '',
    agent: () => 'claude',
    onApply: () => { calls.onApply++ },
    ...(port ? { settings } : {}),
  })
  t.after(async () => { await server.close() })
  const call = (path, body, method = body === undefined ? 'GET' : 'POST') => controlCall(socket, path, { method, ...(body === undefined ? {} : { body }) })
  const rows = async () => Object.fromEntries((await (await call('/api/settings')).json()).settings.map(row => [row.name, row]))
  return { root, socket, call, state, calls, rows }
}

test('the Settings answer lists every setting with its value, its source and whether it is pending, over a socket only its owner can open', async t => {
  const { call, socket } = await panel(t)
  assert.equal(statSync(socket).mode & 0o777, 0o600)
  const view = await (await call('/api/settings')).json()
  assert.equal(view.pendingRestart, false)
  assert.deepEqual(view.settings.map(row => row.name), ['network', 'git', 'env', 'tracing', 'overloadGuard', 'clipboardImages'])
  const git = view.settings.find(row => row.name === 'git')
  assert.deepEqual([git.value, git.source, git.overridden, git.apply, git.wired], ['read-only', 'builtIn', false, 'restart', true])
  assert.equal(view.settings.find(row => row.name === 'clipboardImages').wired, true)
})

test('a choice for this session is a session-sourced pending value, which restarts nothing by itself and can be cleared', async t => {
  const { call, rows, calls, state } = await panel(t)
  const set = await (await call('/api/settings', { name: 'tracing', value: 'off' })).json()
  assert.equal(set.ok, true)
  assert.equal(set.live, false, 'nothing wired today applies live')
  assert.equal(set.restarted, false)
  assert.equal(calls.onApply, 0, 'saving a setting never restarts the shell')
  const row = (await rows()).tracing
  assert.deepEqual([row.value, row.source, row.overridden, row.pendingRestart, row.applied, row.fallback, row.fallbackSource], ['off', 'session', true, true, 'exec', 'exec', 'builtIn'])
  assert.deepEqual(state.values(), { tracing: 'off' })
  assert.equal((await (await call('/api/settings')).json()).pendingRestart, true)

  const cleared = await (await call('/api/settings', { name: 'tracing', value: null })).json()
  assert.equal(cleared.ok, true)
  const after = (await rows()).tracing
  assert.deepEqual([after.value, after.source, after.overridden, after.pendingRestart], ['exec', 'builtIn', false, false])
})

test('unknown settings, bad values and malformed requests are refused before anything changes', async t => {
  const { call, state, rows } = await panel(t)
  const refused = async (body, pattern) => {
    const answer = await call('/api/settings', body)
    assert.equal(answer.status, 400, JSON.stringify(body))
    assert.match((await answer.json()).error, pattern, JSON.stringify(body))
  }
  await refused({ name: 'nonsense', value: 'on' }, /unknown setting "nonsense"/)
  await refused({ name: '__proto__', value: 'on' }, /unknown setting/)
  await refused({ name: 'constructor', value: 'on' }, /unknown setting/)
  await refused({ value: 'on' }, /unknown setting/)
  await refused({ name: 42, value: 'on' }, /unknown setting/)
  await refused({ name: 'tracing', value: 'loud' }, /off, exec, full, reads/)
  await refused({ name: 'tracing', value: true }, /off, exec, full, reads/)
  await refused({ name: 'tracing', value: ['off'] }, /off, exec, full, reads/)
  await refused({ name: 'tracing', value: { toString: 'off' } }, /off, exec, full, reads/)
  await refused({ name: 'clipboardImages', value: 'maybe' }, /on or off/)
  await refused({ name: 'clipboardImages', value: 1 }, /on or off/)
  await refused({ name: 'overloadGuard' }, /on or off/)
  assert.deepEqual(state.values(), {}, 'a refused request leaves the session as it was')
  assert.equal((await rows()).tracing.source, 'builtIn')

  const notJson = await call('/api/settings', undefined, 'POST')
  assert.equal(notJson.status, 400, 'a POST with no body names no setting')
})

test('a choice that loosens confinement needs its own confirmation sentence, exactly', async t => {
  const { call, state } = await panel(t)
  const cases = [['network', 'open', /open networking/], ['git', 'commit', /Git commits/], ['env', 'passthrough', /every variable/], ['overloadGuard', false, /overload protection off/]]
  for (const [name, value, sentence] of cases) {
    const bare = await call('/api/settings', { name, value })
    assert.equal(bare.status, 400, name)
    assert.match((await bare.json()).error, new RegExp(`not confirmed.*${sentence.source}`, 's'), name)
    const wrong = await call('/api/settings', { name, value, confirm: 'yes' })
    assert.equal(wrong.status, 400, `${name} with a made-up confirmation`)
    const same = await call('/api/settings', { name, value, confirm: settingDef(name).loosens(value) })
    assert.equal(same.status, 200, `${name}: ${await same.text()}`)
  }
  assert.deepEqual(state.values(), { network: 'open', git: 'commit', env: 'passthrough', overloadGuard: false })
  // Tightening needs nothing, and a value that is not loosening ignores a confirmation it was not asked for.
  assert.equal((await call('/api/settings', { name: 'network', value: 'restricted' })).status, 200)
  assert.equal((await call('/api/settings', { name: 'tracing', value: 'off', confirm: 'unneeded' })).status, 200)
})

test('a setting that can change live is applied live only when something registered to take it, and the answer says so', async t => {
  const { call, state, rows } = await panel(t)
  const first = await (await call('/api/settings', { name: 'clipboardImages', value: false })).json()
  assert.equal(first.live, false, 'declared restart: it waits for the restart')
  assert.equal((await rows()).clipboardImages.pendingRestart, true)
  // Nothing wired is live today, so a row is declared live here to see the path a future handler would use.
  const def = settingDef('clipboardImages')
  def.apply = 'live'
  t.after(() => { def.apply = 'restart' })
  const unregistered = await (await call('/api/settings', { name: 'clipboardImages', value: true })).json()
  assert.equal(unregistered.live, false, 'declared live but nothing registered to take it: it waits for a restart')
  const taken = []
  state.onLive('clipboardImages', value => { taken.push(value); return true })
  const second = await (await call('/api/settings', { name: 'clipboardImages', value: true })).json()
  assert.equal(second.live, true)
  assert.deepEqual(taken, [true])
})

test('while a setting holds this session\'s own value, the older Git and network-mode controls are refused, not left to disagree', async t => {
  const { call } = await panel(t)
  assert.equal((await call('/api/settings', { name: 'git', value: 'commit', confirm: settingDef('git').loosens('commit') })).status, 200)
  for (const [path, body] of [['/api/git', { git: 'read-only' }], ['/api/draft/git', { git: 'read-only' }]]) {
    const answer = await call(path, body)
    assert.equal(answer.status, 400, path)
    assert.match((await answer.json()).error, /set for this session in the Settings tab/, path)
  }
  assert.equal((await call('/api/settings', { name: 'network', value: 'open', confirm: settingDef('network').loosens('open') })).status, 200)
  const mode = await call('/api/network/mode', { mode: 'restricted', confirm: 'x' })
  assert.equal(mode.status, 400)
  assert.match((await mode.json()).error, /Network is set for this session in the Settings tab/)
  assert.equal((await call('/api/settings', { name: 'git', value: null })).status, 200)
  const free = await call('/api/git', { git: 'read-only' })
  assert.notEqual((await free.json()).error?.includes('Settings tab'), true, 'cleared: the older control works again')
})

test('a session without a settings port answers 404 for both routes', async t => {
  const { call } = await panel(t, { port: false })
  assert.equal((await call('/api/settings')).status, 404)
  assert.equal((await call('/api/settings', { name: 'tracing', value: 'off' })).status, 404)
})
