import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)
const { loadProjectPolicy, PolicyFileError } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { parseNetworkPolicy } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { modeConfirmation, offerableTargets, saveNetworkAllow } = await import(pathToFileURL(join(dist, 'panel', 'network.js')).href)

const restrictedPolicy = {
  version: 1,
  paths: { 'a.txt': { read: true } },
  network: { mode: 'restricted', presets: ['anthropic'], allow: ['allowed.example:443'] },
}

async function panel(t, { policy, applied = null, denials = [] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-net-panel-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'a.txt'), 'x\n')
  if (policy !== undefined) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const server = await startPanel({
    projectRoot: root,
    appliedPolicy: () => '',
    agent: () => 'claude',
    onApply: () => {},
    network: () => ({ applied, denials }),
  })
  t.after(async () => { await server.close() })
  const base = `http://127.0.0.1:${server.port}`
  const call = (path, { method = 'GET', body, headers = {}, token = server.token } = {}) => fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { root, server, base, call, file: join(root, '.vajra.json') }
}

const readFile = path => readFileSync(path, 'utf-8')
const savedNetwork = root => JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).network

test('the network state shows the applied policy and the on-disk policy separately', async (t) => {
  const applied = parseNetworkPolicy({ mode: 'restricted', allow: ['applied.example:443'] })
  const { call } = await panel(t, { policy: restrictedPolicy, applied })
  const state = await (await call('/api/network')).json()
  assert.equal(state.applied.mode, 'restricted')
  assert.deepEqual(state.applied.effective, ['applied.example:443'])
  assert.equal(state.pending.mode, 'restricted')
  assert.deepEqual(state.pending.allow, ['allowed.example:443'])
  assert.deepEqual(state.pending.effective, ['allowed.example:443', 'api.anthropic.com:443'])
  assert.deepEqual(state.problem, null)
  assert.match(state.confirm.restricted, /Switch to restricted networking: .*127\.0\.0\.1/)
  assert.match(state.confirm.open, /Switch to open networking: the network restriction is removed/)
})

test('a typed allow adds one exact host, keeps the network key and the key order', async (t) => {
  const { call, root } = await panel(t, { policy: restrictedPolicy })
  const res = await call('/api/network/allow', { method: 'POST', body: { host: 'new.example:443' } })
  assert.equal(res.status, 200)
  const saved = JSON.parse(readFile(join(root, '.vajra.json')))
  assert.deepEqual(Object.keys(saved), ['version', 'paths', 'network'], 'paths keeps its place before network')
  assert.deepEqual(saved.paths, { 'a.txt': { read: true } })
  assert.deepEqual(saved.network, {
    mode: 'restricted',
    presets: ['anthropic'],
    allow: ['allowed.example:443', 'new.example:443'],
  })
  assert.deepEqual(loadProjectPolicy(root).network.effective, ['allowed.example:443', 'api.anthropic.com:443', 'new.example:443'])
})

test('a typed allow refuses everything the parser refuses, and leaves the file untouched', async (t) => {
  const { call, file } = await panel(t, { policy: restrictedPolicy })
  const before = readFile(file)
  const refused = [
    ['IP literal', '127.0.0.1:443', /IP literal/],
    ['non-443 port', 'new.example:8443', /only port 443/],
    ['wildcard', '*.example:443', /wildcard/],
    ['uppercase', 'New.example:443', /lowercase/],
    ['missing port', 'new.example', /missing its port/],
    ['URL scheme', 'https://new.example:443', /not a URL/],
    ['path', 'new.example:443/x', /without a path/],
    ['empty', '', /is empty/],
    ['duplicate', 'allowed.example:443', /already in the allowlist/],
    ['empty label', 'new..example:443', /not a valid lowercase DNS name/],
  ]
  for (const [name, host, expected] of refused) {
    const res = await call('/api/network/allow', { method: 'POST', body: { host } })
    assert.equal(res.status, 400, name)
    assert.match((await res.json()).error, expected, name)
    assert.equal(readFile(file), before, `${name}: the file was not written`)
  }
  assert.equal((await call('/api/network/allow', { method: 'POST', body: { host: 7 } })).status, 400)
})

test('adding a host while the file says open is refused and changes nothing', async (t) => {
  const open = { version: 1, paths: {} }
  const { call, file } = await panel(t, { policy: open })
  const before = readFile(file)
  const res = await call('/api/network/allow', { method: 'POST', body: { host: 'new.example:443' } })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /network is open/)
  assert.equal(readFile(file), before)
})

test('a denial from the running proxy can be allowed with one click', async (t) => {
  const denials = [
    { host: 'denied.example', port: 443, reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 1000 },
    { host: 'denied.example', port: 443, reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 2000 },
  ]
  const { call, root } = await panel(t, { policy: restrictedPolicy, denials })
  const state = await (await call('/api/network')).json()
  assert.equal(state.denials.length, 1, 'the retry is a count, not another row')
  assert.deepEqual(state.denials[0], {
    host: 'denied.example',
    port: 443,
    target: 'denied.example:443',
    reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.',
    count: 2,
    lastSeen: 2000,
    offerable: true,
  })
  const res = await call('/api/network/allow-denied', { method: 'POST', body: { host: 'denied.example:443' } })
  assert.equal(res.status, 200)
  assert.deepEqual(savedNetwork(root).allow, ['allowed.example:443', 'denied.example:443'])
})

test('a host that was not denied cannot be allowed through the one-click endpoint', async (t) => {
  const denied = [{ host: 'denied.example', port: 443, reason: 'not in the allowlist', at: 1 }]
  const { call, file } = await panel(t, { policy: restrictedPolicy, denials: denied })
  const before = readFile(file)
  for (const host of ['other.example:443', 'denied.example:8443', 'denied.example']) {
    const res = await call('/api/network/allow-denied', { method: 'POST', body: { host } })
    assert.equal(res.status, 400, host)
    assert.match((await res.json()).error, /was not denied to the running shell/)
    assert.equal(readFile(file), before)
  }
  assert.equal((await call('/api/network/allow-denied', { method: 'POST', body: {} })).status, 400)
})

test('a denial that is not a valid DNS name on 443 is never offered and cannot be allowed', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>.example'
  const denials = [
    { host: hostile, port: 443, reason: 'not a valid DNS name', at: 1 },
    { host: '127.0.0.1', port: 443, reason: 'IP literal', at: 2 },
    { host: 'denied.example', port: 8443, reason: 'only port 443', at: 3 },
    { host: '', port: 0, reason: 'Expected exactly CONNECT host:port', at: 4 },
  ]
  const { call, file } = await panel(t, { policy: restrictedPolicy, denials })
  const state = await (await call('/api/network')).json()
  for (const denial of state.denials) assert.equal(denial.offerable, false, denial.target)
  assert.deepEqual(offerableTargets(denials), new Set())
  const before = readFile(file)
  for (const host of [`${hostile}:443`, '127.0.0.1:443', 'denied.example:8443']) {
    const res = await call('/api/network/allow-denied', { method: 'POST', body: { host } })
    assert.equal(res.status, 400, host)
    assert.equal(readFile(file), before, `${host}: the file was untouched`)
  }
})

test('the mode switch needs the exact confirmation text and changes only the network key', async (t) => {
  const { call, root, file } = await panel(t, { policy: restrictedPolicy })
  const before = readFile(file)
  assert.equal((await call('/api/network/mode', { method: 'POST', body: { mode: 'open' } })).status, 400)
  assert.equal((await call('/api/network/mode', { method: 'POST', body: { mode: 'open', confirm: 'yes' } })).status, 400)
  assert.equal(readFile(file), before, 'nothing was written without the exact confirmation')
  assert.equal((await call('/api/network/mode', { method: 'POST', body: { mode: 'strict', confirm: modeConfirmation('open') } })).status, 400)

  const opened = await call('/api/network/mode', { method: 'POST', body: { mode: 'open', confirm: modeConfirmation('open') } })
  assert.equal(opened.status, 200)
  const saved = JSON.parse(readFile(file))
  assert.deepEqual(Object.keys(saved), ['version', 'paths', 'network'])
  assert.deepEqual(saved.network, { mode: 'open' }, 'open mode cannot carry presets or allow entries')
  assert.deepEqual(saved.paths, { 'a.txt': { read: true } })

  const restricted = await call('/api/network/mode', { method: 'POST', body: { mode: 'restricted', confirm: modeConfirmation('restricted') } })
  assert.equal(restricted.status, 200)
  assert.deepEqual(savedNetwork(root), { mode: 'restricted' })
  assert.deepEqual(loadProjectPolicy(root).network.effective, [])
})

test('a mode change creates .vajra.json when the project has none', async (t) => {
  const { call, root } = await panel(t)
  const res = await call('/api/network/mode', { method: 'POST', body: { mode: 'restricted', confirm: modeConfirmation('restricted') } })
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(readFile(join(root, '.vajra.json'))), { version: 1, network: { mode: 'restricted' } })
  assert.deepEqual(loadProjectPolicy(root).network, { mode: 'restricted', presets: [], allow: [], effective: [] })
})

test('a mode change that would leave an unusable policy is rolled back', async (t) => {
  // The network edit itself is valid, but the file's default write is not: the shell would refuse to start.
  const broken = { version: 1, default: { write: true }, network: { mode: 'restricted', allow: ['a.example:443'] } }
  const { call, file } = await panel(t, { policy: broken })
  const before = readFile(file)
  const res = await call('/api/network/mode', { method: 'POST', body: { mode: 'open', confirm: modeConfirmation('open') } })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /default "write" must be false/)
  assert.equal(readFile(file), before)
})

test('two quick edits are both kept', async (t) => {
  const { call, root } = await panel(t, { policy: restrictedPolicy })
  const [a, b] = await Promise.all([
    call('/api/network/allow', { method: 'POST', body: { host: 'first.example:443' } }),
    call('/api/network/allow', { method: 'POST', body: { host: 'second.example:443' } }),
  ])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.deepEqual(savedNetwork(root).allow, ['allowed.example:443', 'first.example:443', 'second.example:443'])
})

test('every new network endpoint needs the token', async (t) => {
  const { call } = await panel(t, { policy: restrictedPolicy, denials: [{ host: 'denied.example', port: 443, reason: 'x', at: 1 }] })
  assert.equal((await call('/api/network', { token: null })).status, 401)
  assert.equal((await call('/api/network', { token: 'wrong' })).status, 401)
  assert.equal((await call('/api/network/allow', { method: 'POST', body: { host: 'a.example:443' }, token: null })).status, 401)
  assert.equal((await call('/api/network/allow-denied', { method: 'POST', body: { host: 'denied.example:443' }, token: null })).status, 401)
  assert.equal((await call('/api/network/mode', { method: 'POST', body: { mode: 'open', confirm: modeConfirmation('open') }, token: null })).status, 401)
})

test('the new endpoints keep the Host and Origin checks', async (t) => {
  const { server } = await panel(t, { policy: restrictedPolicy })
  const raw = (path, headers) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path, method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json', ...headers } }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end('{}')
  })
  assert.equal(await raw('/api/network/allow', { Host: 'evil.example' }), 403)
  assert.equal(await raw('/api/network/allow', { Host: `127.0.0.1:${server.port}`, Origin: 'http://evil.example' }), 403)
  assert.equal(await raw('/api/network/mode', { Host: `127.0.0.1:${server.port}`, Origin: 'http://evil.example' }), 403)
})

test('the new endpoints require JSON and refuse an oversized body', async (t) => {
  const { call, base, server } = await panel(t, { policy: restrictedPolicy })
  const post = (path, body, type = 'application/json') => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': type }, body })
  assert.equal((await post('/api/network/allow', 'host=new.example:443', 'text/plain')).status, 400)
  assert.equal((await post('/api/network/allow', '[]')).status, 400)
  assert.equal((await post('/api/network/allow', JSON.stringify({ host: 'a'.repeat(20000) }))).status, 400)
  assert.equal((await post('/api/network/mode', '{not json')).status, 400)
  assert.equal((await call('/api/network/nope')).status, 404)
})

test('the denial-to-allow flow updates the file and the policy a restart reads', async (t) => {
  const { root } = await panel(t, { policy: restrictedPolicy })
  const fakeSession = { denials: [{ host: 'denied.example', port: 443, reason: 'not in the allowlist', at: 1 }] }
  assert.equal(offerableTargets(fakeSession.denials).has('denied.example:443'), true)
  saveNetworkAllow(root, 'denied.example:443')
  const restarted = loadProjectPolicy(root)
  assert.equal(restarted.network.mode, 'restricted')
  assert.ok(restarted.network.effective.includes('denied.example:443'))
  assert.throws(() => parseNetworkPolicy({ mode: 'restricted', allow: ['denied.example:443', 'denied.example:443'] }), PolicyFileError)
})
