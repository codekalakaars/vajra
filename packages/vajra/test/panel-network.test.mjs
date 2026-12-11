import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)
const { loadProjectPolicy, PolicyFileError } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { parseNetworkPolicy } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { modeConfirmation, offerableTargets, saveNetworkAllow, summariseDenials } = await import(pathToFileURL(join(dist, 'panel', 'network.js')).href)
const { startNetworkSession } = await import(pathToFileURL(join(dist, 'network', 'session.js')).href)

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
  assert.deepEqual(state.pending.effective, ['allowed.example:443', 'api.anthropic.com:443', 'platform.claude.com:443'])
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
  assert.deepEqual(loadProjectPolicy(root).network.effective, ['allowed.example:443', 'api.anthropic.com:443', 'new.example:443', 'platform.claude.com:443'])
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
    kind: 'denied',
    reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.',
    count: 2,
    lastSeen: 2000,
    offerable: true,
  })
  const res = await call('/api/network/allow-denied', { method: 'POST', body: { host: 'denied.example:443' } })
  assert.equal(res.status, 200)
  assert.deepEqual(savedNetwork(root).allow, ['allowed.example:443', 'denied.example:443'])
})

test('summariseDenials groups denied and failed records for the same target separately', () => {
  const denials = [
    { host: 'mixed.example', port: 443, kind: 'denied', reason: 'Denied mixed.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 1000 },
    { host: 'mixed.example', port: 443, kind: 'denied', reason: 'Denied mixed.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 2000 },
    { host: 'mixed.example', port: 443, kind: 'failed', reason: 'Could not resolve allowed host mixed.example.', at: 3000 },
    { host: 'failed.example', port: 443, kind: 'failed', reason: 'Could not connect to failed.example:443: refused.', at: 4000 },
    { host: 'failed.example', port: 443, kind: 'failed', reason: 'Could not connect to failed.example:443: refused.', at: 5000 },
    // No kind: data from before the distinction existed was a policy denial.
    { host: 'legacy.example', port: 443, reason: 'not in the allowlist', at: 6000 },
  ]
  const summary = summariseDenials(denials)
  assert.equal(summary.length, 4, 'the same host refused and failing is two rows, not one merged row')
  const byKind = Object.fromEntries(summary.map(entry => [`${entry.target}:${entry.kind}`, entry]))
  assert.deepEqual(byKind['mixed.example:443:denied'], {
    host: 'mixed.example', port: 443, target: 'mixed.example:443', kind: 'denied',
    reason: 'Denied mixed.example:443; add it to the network allowlist in .vajra.json to permit it.',
    count: 2, lastSeen: 2000, offerable: true,
  })
  assert.deepEqual(byKind['mixed.example:443:failed'], {
    host: 'mixed.example', port: 443, target: 'mixed.example:443', kind: 'failed',
    reason: 'Could not resolve allowed host mixed.example.',
    count: 1, lastSeen: 3000, offerable: false,
  }, 'a failed record is never offerable, even for a host that was also denied')
  assert.equal(byKind['failed.example:443:failed'].count, 2)
  assert.equal(byKind['failed.example:443:failed'].offerable, false)
  assert.equal(byKind['legacy.example:443:denied'].offerable, true, 'a record with no kind keeps the old denial meaning')
  // Only the denied rows are offerable; the mixed host qualifies through its denial.
  assert.deepEqual(offerableTargets(denials), new Set(['mixed.example:443', 'legacy.example:443']))
})

test('a host whose only records are failures cannot be allowed through the one-click endpoint', async (t) => {
  const denials = [
    { host: 'failed.example', port: 443, kind: 'failed', reason: 'Could not resolve allowed host failed.example.', at: 1 },
    { host: 'mixed.example', port: 443, kind: 'failed', reason: 'Could not resolve allowed host mixed.example.', at: 2 },
    { host: 'mixed.example', port: 443, kind: 'denied', reason: 'Denied mixed.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 3 },
  ]
  const { call, file, root } = await panel(t, { policy: restrictedPolicy, denials })
  const state = await (await call('/api/network')).json()
  const failed = state.denials.find(denial => denial.target === 'failed.example:443')
  assert.equal(failed.kind, 'failed')
  assert.equal(failed.offerable, false)

  const before = readFile(file)
  const res = await call('/api/network/allow-denied', { method: 'POST', body: { host: 'failed.example:443' } })
  assert.equal(res.status, 400, 'the server re-checks the log and refuses a failed-only host')
  assert.match((await res.json()).error, /was not denied to the running shell/)
  assert.equal(readFile(file), before, 'the file was not written')

  // The same host is allowlistable once a policy denial for it is in the log.
  const allowed = await call('/api/network/allow-denied', { method: 'POST', body: { host: 'mixed.example:443' } })
  assert.equal(allowed.status, 200)
  assert.deepEqual(savedNetwork(root).allow, ['allowed.example:443', 'mixed.example:443'])
})

test('an allowed name that resolves to nothing is recorded as failed, not denied, through the panel', async (t) => {
  // The injected resolver returns no addresses: the name is in the allowlist, so policy
  // passes it and only the upstream lookup fails. That must not look like a denial.
  const session = await startNetworkSession({
    allow: ['unresolvable.example:443'],
    resolver: async () => [],
  })
  t.after(() => session.close())
  const status = await new Promise((resolve, reject) => {
    const socket = connect({ path: session.socketPath })
    let buffer = ''
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')) }, 5000)
    socket.on('connect', () => socket.write('CONNECT unresolvable.example:443 HTTP/1.1\r\nHost: unresolvable.example:443\r\n\r\n'))
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (!buffer.includes('\r\n\r\n')) return
      clearTimeout(timer)
      resolve(buffer.split('\r\n')[0])
      socket.destroy()
    })
    socket.on('error', error => { clearTimeout(timer); reject(error) })
  })
  assert.match(status, /^HTTP\/1\.1 502/)
  assert.equal(session.denials.length, 1, JSON.stringify(session.denials))
  assert.deepEqual(session.denials[0].kind, 'failed')
  assert.match(session.denials[0].reason, /Could not resolve allowed host unresolvable\.example/)
  assert.ok(!offerableTargets(session.denials).has('unresolvable.example:443'))

  const { call, file } = await panel(t, { policy: restrictedPolicy, denials: session.denials })
  const state = await (await call('/api/network')).json()
  assert.equal(state.denials.length, 1)
  assert.equal(state.denials[0].target, 'unresolvable.example:443')
  assert.equal(state.denials[0].kind, 'failed', 'the panel reads the failure as failed, not denied')
  assert.equal(state.denials[0].offerable, false)
  const before = readFile(file)
  const res = await call('/api/network/allow-denied', { method: 'POST', body: { host: 'unresolvable.example:443' } })
  assert.equal(res.status, 400)
  assert.equal(readFile(file), before)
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

test('a mode change creates .vajra.json when the project has none, starting from the balanced policy actually running', async (t) => {
  const { call, root } = await panel(t)
  const res = await call('/api/network/mode', { method: 'POST', body: { mode: 'restricted', confirm: modeConfirmation('restricted') } })
  assert.equal(res.status, 200)
  // No file existed, so the page started from the balanced default the
  // session is running: its rights and filtered env are in the new file,
  // with the network edit on top, not a bare read-only policy.
  assert.deepEqual(JSON.parse(readFile(join(root, '.vajra.json'))), {
    version: 1,
    default: { create: true },
    env: { mode: 'filtered' },
    paths: { 'src/': { write: true, delete: true } },
    network: { mode: 'restricted' },
  })
  assert.deepEqual(loadProjectPolicy(root).network, { mode: 'restricted', presets: [], allow: [], effective: [] })
  assert.deepEqual(loadProjectPolicy(root).env, { mode: 'filtered', allow: [], deny: [] })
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
