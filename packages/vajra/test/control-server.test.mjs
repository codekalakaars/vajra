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

async function panel(t, { policy, applied = '' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-server-')))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'a.ts'), 'x')
  writeFileSync(join(root, 'secret.txt'), 'x')
  if (policy) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const calls = { applied: 0 }
  const socket = join(root, 'control.sock')
  const server = await startControlServer({ projectRoot: root, controlSocket: socket, appliedPolicy: () => applied, agent: () => 'claude', onApply: () => { calls.applied++ } })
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
  assert.match(extractDashboardScript(), /control\/git/, 'the dashboard posts the Git mode to the control socket route')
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
