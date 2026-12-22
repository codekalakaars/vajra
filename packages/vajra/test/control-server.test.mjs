import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { startControlServer } = await import(pathToFileURL(join(dist, 'panel', 'control-server.js')).href)
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
const { ActivityLog } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { getUiSession } = await import(pathToFileURL(join(dist, 'ui', 'data.js')).href)

async function panel(t, { policy, applied = '', preview, change, gitFlag } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-server-')))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'a.ts'), 'x')
  writeFileSync(join(root, 'secret.txt'), 'x')
  if (policy) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const calls = { applied: 0 }
  const socket = join(root, 'control.sock')
  const server = await startControlServer({
    projectRoot: root,
    controlSocket: socket,
    appliedPolicy: () => applied,
    agent: () => 'claude',
    onApply: () => { calls.applied++ },
    ...(preview !== undefined ? { preview: () => preview } : {}),
    ...(change !== undefined ? { change: () => change } : {}),
    ...(gitFlag !== undefined ? { gitFlag } : {}),
  })
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }) })
  const call = (path, options = {}) => controlCall(socket, path, options)
  return { root, server, socket, call, calls }
}

test('a session opens no TCP listener and serves no page: only the private control socket answers the API', async (t) => {
  const { server, socket, call } = await panel(t)
  assert.equal('port' in server, false, 'no TCP port is opened for control')
  assert.equal('token' in server, false, 'no per-session token exists any more')
  assert.equal('browserUrl' in server, false)
  assert.equal(lstatSync(socket).isSocket(), true)
  assert.equal(lstatSync(socket).mode & 0o777, 0o600, 'the socket file is owner-only')
  assert.equal((await call('/')).status, 404, 'there is no page to serve')
  // The socket's permissions are the authority, so its API needs no token; the dashboard still
  // verifies the session's process before it forwards anything to this socket (ui-control-forward).
  assert.equal((await call('/api/status')).status, 200)
})

test('a listing shows the rights of each entry', async (t) => {
  const { call } = await panel(t, { policy: { version: 1, paths: { 'src/': { write: true } } } })
  const { entries } = await (await call('/api/list?path=')).json()
  assert.equal(entries.find(e => e.name === 'src').rights.write, true)
  assert.equal(entries.find(e => e.name === 'secret.txt').rights.write, false)
  const inside = (await (await call('/api/list?path=src')).json()).entries
  assert.equal(inside[0].source, 'inherited')
})

test('a read-only rules answer lists the project-wide defaults and every explicit rule, without writing anything', async (t) => {
  const policy = {
    version: 1,
    default: { create: true },
    paths: {
      'secret.txt': { read: false },
      'src/': { write: true, delete: true },
    },
  }
  const { call, root } = await panel(t, { policy })
  const file = join(root, '.vajra.json')
  const before = readFileSync(file, 'utf-8')
  const res = await call('/api/rules')
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body, {
    default: { read: true, write: false, delete: false, create: true },
    rules: [
      { path: 'secret.txt', isDir: false, rights: { read: false, write: false, delete: false, create: false } },
      { path: 'src', isDir: true, rights: { read: true, write: true, delete: true, create: false } },
    ],
  })
  assert.equal(readFileSync(file, 'utf-8'), before, 'reading the rules wrote nothing')
  assert.equal((await call('/api/rules', { method: 'POST', body: {} })).status, 404, 'the rules route is read-only')
})

test('a path outside the project is refused', async (t) => {
  const { call } = await panel(t)
  for (const bad of ['..', '../..', '/etc', 'src/../..']) assert.equal((await call(`/api/list?path=${encodeURIComponent(bad)}`)).status, 400, bad)
  const res = await call('/api/rights', { method: 'POST', body: { path: '../x', isDir: false, read: true, write: true, delete: false } })
  assert.equal(res.status, 400)
})

test('changing a right writes the file, and it shows as waiting to be applied', async (t) => {
  const { call, root } = await panel(t, { applied: '' })
  assert.equal((await (await call('/api/status')).json()).pending, false, 'no file and nothing applied: nothing waiting')
  const res = await call('/api/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false } })
  assert.equal(res.status, 200)
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.env, { mode: 'filtered' })
  assert.deepEqual(saved.paths, { 'secret.txt': { write: true } }, 'the default grants nothing of its own')
  const status = await (await call('/api/status')).json()
  assert.equal(status.pending, true)
  assert.equal(status.agent, 'claude')
  assert.equal(status.problem, null)
})

test('staged rights and Git changes are held unsaved, reviewable in status, and save as one batch that restarts', async t => {
  const policy = { version: 1, paths: { 'src/': { write: true } } }
  const preview = { agent: 'claude', resume: 'claude --continue', dropped: [], others: ['vite'] }
  const { call, root, calls } = await panel(t, { policy, preview, applied: JSON.stringify(policy) })
  mkdirSync(join(root, '.git'))
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')

  assert.equal((await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })).status, 200)
  assert.equal((await call('/api/draft/git', { method: 'POST', body: { git: 'commit' } })).status, 200)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before, 'staging wrote nothing to the policy file')

  const status = await (await call('/api/status')).json()
  assert.deepEqual(status.draft.rights, [{
    path: 'secret.txt',
    isDir: false,
    before: { read: true, write: false, delete: false, create: false },
    after: { read: true, write: true, delete: false, create: false },
  }])
  assert.deepEqual(status.draft.git, { from: 'read-only', to: 'commit' })
  assert.deepEqual(status.draft.reasons, ['rights changed (a path rule)', 'git access changed'])
  assert.equal(status.draft.conflict, null)
  assert.deepEqual(status.preview, preview, 'a staged batch comes with the restart preview, before saving')
  assert.equal(status.pending, false, 'nothing is on disk yet, so nothing is pending')

  // Ticking a right back to what is on disk unstages just that change.
  assert.equal((await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: false, delete: false, create: false } })).status, 200)
  const unstaged = await (await call('/api/status')).json()
  assert.deepEqual(unstaged.draft.rights, [], 'the file change was unstaged by ticking it back')
  assert.deepEqual(unstaged.draft.git, { from: 'read-only', to: 'commit' }, 'the Git change is still staged')

  // Saving writes the batch and restarts through the same apply path.
  assert.equal((await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })).status, 200)
  const saved = await call('/api/draft/save', { method: 'POST', body: {} })
  assert.equal(saved.status, 202, JSON.stringify(await saved.clone().json()))
  const savedBody = await saved.json()
  assert.equal(savedBody.saved, true)
  assert.equal(savedBody.restarted, true)
  assert.equal(calls.applied, 1, 'the shell was restarted once for the whole batch')
  const written = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.equal(written.git, 'commit')
  assert.deepEqual(written.paths, { 'src/': { write: true }, 'secret.txt': { write: true } })
  assert.equal((await (await call('/api/status')).json()).draft, null, 'the batch is gone once saved')
})

test('allowing a blocked file attempt stages the narrowest right for review, and refuses hidden, protected and never-denied paths', async t => {
  const policy = { version: 1, paths: { 'src/': { write: true } } }
  const { call, root, calls } = await panel(t, { policy, applied: JSON.stringify(policy) })
  mkdirSync(join(root, 'components'))
  writeFileSync(join(root, 'components', 'button.js'), 'old\n')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'config'), 'x\n')
  writeFileSync(join(root, 'secret.env'), 'x\n')
  const stateHome = join(root, 'state-home')
  const previousState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateHome
  const log = ActivityLog.start({
    project: root,
    agent: 'claude',
    policy: 'balanced',
    network: 'restricted',
    sources: { net: true, exec: true, files: true, changes: true },
  }, join(stateHome, 'vajra', 'activity'))
  t.after(() => {
    try { log.end(0) } catch {}
    if (previousState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousState
  })
  const denied = { kind: 'refused', rule: 'no write', fix: 'add "write": true' }
  log.append({ kind: 'file', op: 'write', path: join(root, 'components', 'button.js'), zone: 'project', denied })
  log.append({ kind: 'file', op: 'write', path: join(root, '.git', 'config'), zone: 'project', denied })
  log.append({ kind: 'file', op: 'read', path: join(root, 'secret.env'), zone: 'project', denied: { kind: 'hidden', rule: 'hidden', fix: 'leave it hidden' } })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')

  // The session detail the dashboard renders marks only the allowables attempt offerable.
  const detail = getUiSession(log.id)
  const byPath = Object.fromEntries(detail.fileOperations[0].denied.map(entry => [entry.path, entry]))
  assert.equal(byPath[join(root, 'components', 'button.js')].offerable, true)
  assert.equal(byPath[join(root, 'components', 'button.js')].allowPath, join(root, 'components', 'button.js'))
  assert.equal(byPath[join(root, '.git', 'config')].offerable, false, 'a protected Git path is never offered')
  assert.equal(byPath[join(root, 'secret.env')].offerable, false, 'a hidden path is never offered')
  assert.match(extractDashboardScript(), /Stage allow/, 'the dashboard offers to stage an allow for a blocked attempt')
  assert.match(extractDashboardScript(), /control\/draft\/allow-denied/, 'staging goes through the draft route, never a save')

  const staged = await call('/api/draft/allow-denied', { method: 'POST', body: { path: join(root, 'components', 'button.js'), op: 'write' } })
  assert.equal(staged.status, 200, JSON.stringify(await staged.clone().json()))
  assert.deepEqual((await staged.json()).path, 'components/button.js')
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before, 'staging an allow wrote nothing')
  assert.equal(calls.applied, 0, 'staging did not restart the shell')
  const status = await (await call('/api/status')).json()
  assert.deepEqual(status.draft.rights, [{
    path: 'components/button.js',
    isDir: false,
    before: { read: true, write: false, delete: false, create: false },
    after: { read: true, write: true, delete: false, create: false },
  }], 'the staged change is the file write right, for review')

  for (const [label, body, pattern] of [
    ['protected Git path', { path: join(root, '.git', 'config'), op: 'write' }, /cannot be allowed with a file rule/],
    ['hidden path', { path: join(root, 'secret.env'), op: 'read' }, /cannot be allowed with a file rule/],
    ['never denied', { path: join(root, 'src', 'a.ts'), op: 'write' }, /was not denied to the running shell/],
    ['wrong operation', { path: join(root, 'components', 'button.js'), op: 'delete' }, /was not denied to the running shell/],
  ]) {
    const refused = await call('/api/draft/allow-denied', { method: 'POST', body })
    assert.equal(refused.status, 400, label)
    assert.match((await refused.json()).error, pattern, label)
  }
  assert.equal((await (await call('/api/status')).json()).draft.rights.length, 1, 'the refusals staged nothing more')

  // Saving the reviewed batch writes the one right and restarts, like any staged change.
  assert.equal((await call('/api/draft/save', { method: 'POST', body: {} })).status, 202)
  assert.equal(calls.applied, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, { 'src/': { write: true }, 'components/button.js': { write: true } })
})

test('discarding a staged batch leaves the policy file untouched, and saving with nothing staged changes nothing', async t => {
  const { call, root, calls } = await panel(t, { policy: { version: 1 } })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  assert.equal((await call('/api/draft/save', { method: 'POST', body: {} })).status, 200)
  assert.equal(calls.applied, 0, 'nothing staged, no restart')
  await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })
  await call('/api/draft/git', { method: 'POST', body: { git: 'commit' } })
  assert.equal((await call('/api/draft/discard', { method: 'POST', body: {} })).status, 200)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before, 'discarding wrote nothing')
  assert.equal((await (await call('/api/status')).json()).draft, null)
  assert.equal(calls.applied, 0)
})

test('a batch saved over a folder and the file inside it ends with the reviewed rights, whichever was staged first', async t => {
  const { call, root } = await panel(t, { policy: { version: 1, paths: { 'src/': { write: true } } } })
  // The file is staged first (write off, inside a write folder), then the folder itself loses
  // write. Saved folder-first, the file needs no rule of its own: both end without write.
  await call('/api/draft/rights', { method: 'POST', body: { path: 'src/a.ts', isDir: false, read: true, write: false, delete: false, create: false } })
  await call('/api/draft/rights', { method: 'POST', body: { path: 'src', isDir: true, read: true, write: false, delete: false, create: false } })
  assert.equal((await call('/api/draft/save', { method: 'POST', body: {} })).status, 202)
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, {}, 'folder write off leaves no rules behind')
})

test('a concurrent edit to a staged rule refuses the save and keeps the batch; an unrelated concurrent edit rebases', async t => {
  const policy = { version: 1, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true } } }
  const { call, root, calls } = await panel(t, { policy })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })

  // Someone else edits the same rule on disk in the meantime.
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ ...policy, paths: { 'src/': { write: true }, 'secret.txt': { read: false } } }))
  const clashed = await (await call('/api/status')).json()
  assert.match(clashed.draft.conflict, /rights for secret\.txt changed .* since/)
  const refused = await call('/api/draft/save', { method: 'POST', body: {} })
  assert.equal(refused.status, 409)
  assert.match((await refused.json()).error, /Saving is refused/)
  assert.equal(calls.applied, 0, 'the shell was not restarted')
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths['secret.txt'], { read: false }, 'the outside edit stands')
  assert.ok((await (await call('/api/status')).json()).draft, 'the batch is still staged after the refusal')
  assert.notEqual(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)

  // Discard, stage again against the file as it is, and an unrelated outside edit (a live host
  // allow) no longer blocks the save: the batch lands on top of it.
  await call('/api/draft/discard', { method: 'POST', body: {} })
  await call('/api/draft/rights', { method: 'POST', body: { path: 'secret.txt', isDir: false, read: true, write: true, delete: false, create: false } })
  const withHost = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ ...withHost, network: { mode: 'restricted', allow: ['first.example:443', 'later.example:443'] } }))
  assert.equal((await (await call('/api/status')).json()).draft.conflict, null, 'an unrelated edit does not conflict')
  assert.equal((await call('/api/draft/save', { method: 'POST', body: {} })).status, 202)
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.network.allow, ['first.example:443', 'later.example:443'], 'the outside network edit survived the save')
  assert.deepEqual(saved.paths['secret.txt'], { write: true }, 'the rebased batch landed on the file as it is now')
})

test('staging refuses what saving would refuse, without holding anything', async t => {
  const { call, root } = await panel(t, { policy: { version: 1 } })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  for (const body of [
    { path: 'secret.txt', isDir: false, read: true, write: true, delete: true, create: false },
    { path: '../outside.txt', isDir: false, read: true, write: true, delete: false, create: false },
    { path: '.vajra.json', isDir: false, read: true, write: true, delete: false, create: false },
    { path: '.git/config', isDir: false, read: true, write: true, delete: false, create: false },
  ]) {
    assert.equal((await call('/api/draft/rights', { method: 'POST', body })).status, 400, JSON.stringify(body))
  }
  assert.equal((await call('/api/draft/git', { method: 'POST', body: { git: 'writable' } })).status, 400)
  assert.equal((await (await call('/api/status')).json()).draft, null, 'nothing invalid was staged')
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
})

test('the Git access control saves only validated modes through the control socket', async t => {
  const { call, root } = await panel(t)
  mkdirSync(join(root, '.git'))
  assert.equal((await (await call('/api/status')).json()).git, 'read-only')
  assert.equal((await call('/api/git', { method: 'POST', body: { git: 'commit' } })).status, 200)
  assert.equal(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).git, 'commit')
  assert.equal((await (await call('/api/status')).json()).git, 'commit')
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  assert.equal((await call('/api/git', { method: 'POST', body: { git: 'writable' } })).status, 400)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
  assert.match(extractDashboardScript(), /control\/settings/, 'the dashboard changes the Git setting through the control socket settings route')
  assert.match(extractDashboardScript(), /control\/draft\/save/, 'the dashboard saves a staged batch through the control socket route')
})

test('a --git commit session shows commits as allowed and refuses to pretend it made git read-only', async t => {
  const { call, root } = await panel(t, { gitFlag: true })
  mkdirSync(join(root, '.git'))
  assert.equal((await (await call('/api/status')).json()).git, 'commit', 'the file says nothing, the flag says commit')
  for (const route of ['/api/git', '/api/draft/git']) {
    const refused = await call(route, { method: 'POST', body: { git: 'read-only' } })
    assert.equal(refused.status, 400, route)
    assert.match((await refused.json()).error, /started with --git commit/)
  }
  assert.equal(existsSync(join(root, '.vajra.json')), false, 'nothing was written')
  assert.equal((await (await call('/api/status')).json()).draft, null, 'nothing was staged')
})

test('a change the shell could not start from is a 400 with the reason, and the file is unchanged', async (t) => {
  const policy = { version: 1, paths: { 'src/': { write: true } } }
  const { call, root } = await panel(t, { policy })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  const res = await call('/api/rights', { method: 'POST', body: { path: 'src/a.ts', isDir: false, read: false, write: false, delete: false } })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /cannot lose write/)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
})

test('requests must be well-formed JSON of a sensible size', async (t) => {
  const { call, socket } = await panel(t)
  const post = (rawBody, contentType = 'application/json') => controlCall(socket, '/api/rights', { method: 'POST', rawBody, headers: { 'Content-Type': contentType } })
  assert.equal((await post('{not json')).status, 400)
  assert.equal((await post('[]')).status, 400)
  assert.equal((await post('{}', 'text/plain')).status, 400, 'a form post from another page cannot be JSON')
  assert.equal((await post(JSON.stringify({ path: 'a', isDir: 'yes', read: true, write: true, delete: false }))).status, 400)
  assert.equal((await post(JSON.stringify({ x: 'a'.repeat(20000) }))).status, 400)
  assert.equal((await call('/api/nope')).status, 404)
})

test('apply restarts the shell, but not into rules it could not start from', async (t) => {
  const { call, calls, root } = await panel(t)
  assert.equal((await call('/api/apply', { method: 'POST', body: {} })).status, 202)
  assert.equal(calls.applied, 1)
  writeFileSync(join(root, '.vajra.json'), '{ broken')
  const refused = await call('/api/apply', { method: 'POST', body: {} })
  assert.equal(refused.status, 409)
  assert.match((await refused.json()).error, /not restarted/)
  assert.equal(calls.applied, 1, 'the shell was left running')
})

test('closing the server removes the socket', async (t) => {
  const { server, socket, call } = await panel(t)
  await server.close()
  assert.equal(existsSync(socket), false)
  await assert.rejects(call('/api/status'))
})

function extractDashboardScript() {
  const html = renderUiPage('nonce')
  return html.match(/<script nonce="nonce">([\s\S]*)<\/script>/)[1]
}

test('the dashboard page script is valid JavaScript', () => {
  assert.doesNotThrow(() => new Script(extractDashboardScript()))
})

test('the dashboard page never turns a file name into HTML', () => {
  const script = extractDashboardScript()
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  assert.match(script, /textContent/)
})
