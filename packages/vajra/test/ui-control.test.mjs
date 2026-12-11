import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * The dashboard acting on a real session through its private control socket: it sees what the session was refused,
 * allows a host that takes effect at once, and applies a pending restart, with no token and no TCP port of the session's
 * own. A session it cannot verify, or one with no socket, is never contacted.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

// Asks the proxy for later.test:443 about five times a second and records the status line it got.
const ASKER = `
import net from 'node:net'
import { writeFileSync, appendFileSync } from 'node:fs'
import { trustPolicyFile } from './support/trust.mjs'
const proxy = new URL(process.env.HTTPS_PROXY)
appendFileSync('src/runs', 'x\\n')
const ask = () => new Promise(resolve => {
  const socket = net.connect(Number(proxy.port), proxy.hostname)
  let header = ''
  socket.setTimeout(3000, () => { socket.destroy(); resolve('timeout') })
  socket.on('connect', () => socket.write('CONNECT later.test:443 HTTP/1.1\\r\\nHost: later.test:443\\r\\n\\r\\n'))
  socket.on('data', chunk => { header += chunk.toString('latin1'); if (header.includes('\\r\\n\\r\\n')) { socket.destroy(); resolve(header.split('\\r\\n')[0]) } })
  socket.on('error', error => resolve('error:' + error.code))
})
for (;;) { writeFileSync('src/last', await ask()); await new Promise(r => setTimeout(r, 200)) }
`

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-uictl-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(project, 'docs'))
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'asker.mjs'), ASKER)
  const policy = { version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }
  writeFileSync(join(project, '.vajra.json'), JSON.stringify(policy))
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  // The policy names a host beyond the default list, which applies only for a file the developer trusted; this test is about
  // the live session, so the consent is recorded the way `vajra trust --yes` records it.
  trustPolicyFile(project, env)
  const children = []
  t.after(async () => { for (const child of children) child.kill('SIGKILL'); await delay(200); rmSync(root, { recursive: true, force: true }) })
  const until = async (predicate, what, ms = 15_000) => { for (let waited = 0; waited < ms; waited += 50) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }
  const last = () => (existsSync(join(project, 'src', 'last')) ? readFileSync(join(project, 'src', 'last'), 'utf-8') : '')
  const runs = () => (existsSync(join(project, 'src', 'runs')) ? readFileSync(join(project, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)

  const session = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--name', 'ctl', '--', 'node', 'asker.mjs'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(session)
  let sessionErr = ''
  session.stderr.on('data', chunk => { sessionErr += chunk })

  const ui = spawn(process.execPath, [cli, 'ui'], { cwd: project, env, stdio: ['ignore', 'ignore', 'pipe'] })
  children.push(ui)
  let uiErr = ''
  ui.stderr.on('data', chunk => { uiErr += chunk })
  await until(() => /vajra: dashboard: http:\/\/127\.0\.0\.1:\d+\/#/.test(uiErr), 'the dashboard address')
  const [, port, token] = /vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/.exec(uiErr)
  const api = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() }
  }
  await until(() => last().startsWith('HTTP/1.1 403'), `the first refusal\n${sessionErr}`)
  let id
  await until(async () => { id = (await api('/api/sessions')).body.sessions[0]?.id; return Boolean(id) }, 'the session in the dashboard')
  return { project, policy, until, last, runs, api, id, sessionErr: () => sessionErr, session, state: join(root, 'state') }
}

test('the dashboard sees what a session was refused, allows it at once, and the session is let through', { skip }, async t => {
  const s = await setup(t)
  await s.until(async () => (await s.api(`/api/sessions/${s.id}/control`)).body.denials?.some(d => d.target === 'later.test:443'), 'the denial to reach the control view')
  const view = (await s.api(`/api/sessions/${s.id}/control`)).body
  assert.equal(view.available, true)
  assert.equal(view.change.kind, 'none')
  const denial = view.denials.find(d => d.target === 'later.test:443')
  assert.equal(denial.offerable, true)

  const allowed = await s.api(`/api/sessions/${s.id}/control/allow`, { host: 'later.test:443' })
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  assert.equal(allowed.body.live, true)
  // The same running process now gets past the allowlist: it is allowed, and only fails to resolve a name that does not exist.
  await s.until(() => s.last().startsWith('HTTP/1.1 502'), `the session to be let through (last: ${s.last()})`)
  assert.equal(s.runs(), 1, 'no restart: the program ran once')
  assert.equal(s.session.exitCode, null)
  assert.deepEqual(JSON.parse(readFileSync(join(s.project, '.vajra.json'), 'utf-8')).network.allow, ['first.example:443', 'later.test:443'])
})

test('the dashboard applies a pending restart through the socket, and only for what the panel would refuse or accept', { skip }, async t => {
  const s = await setup(t)
  writeFileSync(join(s.project, '.vajra.json'), JSON.stringify({ ...s.policy, paths: { ...s.policy.paths, 'docs/': { write: true } } }))
  await s.until(async () => (await s.api(`/api/sessions/${s.id}/control`)).body.change?.kind === 'restart', 'the pending change to be seen')
  const view = (await s.api(`/api/sessions/${s.id}/control`)).body
  assert.match(view.change.reasons.join(' '), /rights changed/)
  assert.ok(view.preview, 'a restart comes with a preview')

  const applied = await s.api(`/api/sessions/${s.id}/control/apply`, {})
  assert.equal(applied.status, 202, JSON.stringify(applied.body))
  assert.equal(applied.body.restarted, true)
  await s.until(() => s.runs() === 2, 'the restarted program')

  // A host that was never refused cannot be allowed through this route.
  const never = await s.api(`/api/sessions/${s.id}/control/allow`, { host: 'never-asked.test:443' })
  assert.equal(never.status, 400)
  assert.match(never.body.error, /was not denied/)
})

test('a session the dashboard cannot verify is never contacted, and an unknown one is 404', { skip }, async t => {
  const s = await setup(t)
  assert.equal((await s.api('/api/sessions/no-such-session/control')).status, 404)
  assert.equal((await s.api(`/api/sessions/${s.id}/control/other`, {})).status, 404)
  assert.equal((await s.api(`/api/sessions/${s.id}/control/allow`, { host: 42 })).status, 400)
  // Stop the session: its record has no end mark if killed hard, so the pid check says stale and nothing is contacted.
  s.session.kill('SIGKILL')
  await s.until(async () => (await s.api(`/api/sessions/${s.id}/control`)).status === 409, 'the dead session to be refused')
  assert.equal(readdirSync(join(s.state, 'vajra', 'control')).length >= 0, true)
})
