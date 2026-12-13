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

async function panel(t, { policy, applied = '', preview, change } = {}) {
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
  assert.deepEqual(saved.paths, { 'src/': { write: true, delete: true }, 'secret.txt': { write: true } })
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
  assert.match(clashed.draft.conflict, /rights for secret\.txt changed in \.vajra\.json since/)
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
  assert.match(extractDashboardScript(), /control\/draft\/git/, 'the dashboard stages the Git mode through the control socket route')
  assert.match(extractDashboardScript(), /control\/draft\/save/, 'the dashboard saves a staged batch through the control socket route')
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
