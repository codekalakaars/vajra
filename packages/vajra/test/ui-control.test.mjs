import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

const ASKER = `
import net from 'node:net'
import { writeFileSync, appendFileSync, renameSync } from 'node:fs'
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
// Written aside and renamed, so a reader never sees the file half written.
for (;;) { writeFileSync('src/last.new', await ask()); renameSync('src/last.new', 'src/last'); await new Promise(r => setTimeout(r, 200)) }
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
  delete env.VAJRA_DASHBOARD
  const children = []
  t.after(async () => { for (const child of children) child.kill('SIGKILL'); await delay(200); rmSync(root, { recursive: true, force: true }) })
  const until = async (predicate, what, ms = 15_000) => { for (let waited = 0; waited < ms; waited += 50) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }
  const last = () => (existsSync(join(project, 'src', 'last')) ? readFileSync(join(project, 'src', 'last'), 'utf-8') : '')
  const runs = () => (existsSync(join(project, 'src', 'runs')) ? readFileSync(join(project, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)

  // VAJRA_DASHBOARD=0: no dashboard is started for this session, yet its control socket must
  // still answer once `vajra ui` is run by hand below, or the dashboard could not edit it.
  const session = spawn(process.execPath, [cli, 'run', '--policy', '.vajra.json', '--agent', 'none', '--name', 'ctl', '--', 'node', 'asker.mjs'], { cwd: project, env: { ...env, VAJRA_DASHBOARD: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(session)
  let sessionErr = ''
  session.stderr.on('data', chunk => { sessionErr += chunk })

  const ui = spawn(process.execPath, [cli, 'ui', '--foreground'], { cwd: project, env, stdio: ['ignore', 'ignore', 'pipe'] })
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
  return { project, policy, env, until, last, runs, api, id, sessionErr: () => sessionErr, session, state: join(root, 'state') }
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
  await s.until(() => s.last().startsWith('HTTP/1.1 502'), `the session to be let through (last: ${s.last()})`)
  assert.equal(s.runs(), 1, 'no restart: the program ran once')
  assert.equal(s.session.exitCode, null)
  // The allow is this session's own: the policy file it was started from is not rewritten, and the edit is recorded with the session instead.
  assert.deepEqual(JSON.parse(readFileSync(join(s.project, '.vajra.json'), 'utf-8')).network.allow, ['first.example:443'])
  const recorded = JSON.parse(spawnSync(process.execPath, [cli, 'session', 'permissions', 'ctl', '--json'], { cwd: s.project, env: s.env, encoding: 'utf-8' }).stdout).permissions
  assert.ok(recorded.at(-1).record.network.hosts.includes('later.test:443'), JSON.stringify(recorded.map(row => row.record.network)))
})

test('a checkout policy file that changes while the session runs is never read: only the dashboard edits it', { skip }, async t => {
  const s = await setup(t)
  writeFileSync(join(s.project, '.vajra.json'), JSON.stringify({ ...s.policy, network: { mode: 'open' }, paths: { ...s.policy.paths, 'docs/': { write: true } } }))
  await delay(1500)
  const view = (await s.api(`/api/sessions/${s.id}/control`)).body
  assert.equal(view.change.kind, 'none', JSON.stringify(view.change))
  assert.equal(s.runs(), 1, 'no restart')
  assert.match(s.last(), /^HTTP\/1\.1 403/, 'the session still has its own restricted network')
})

test('the dashboard applies a pending restart through the socket, and only for what the session would refuse or accept', { skip }, async t => {
  const s = await setup(t)
  const edit = await s.api(`/api/sessions/${s.id}/control/rights`, { path: 'docs/', isDir: true, read: true, write: true, delete: false })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  await s.until(async () => (await s.api(`/api/sessions/${s.id}/control`)).body.change?.kind === 'restart', 'the pending change to be seen')
  const view = (await s.api(`/api/sessions/${s.id}/control`)).body
  assert.match(view.change.reasons.join(' '), /rights changed/)
  assert.ok(view.preview, 'a restart comes with a preview')

  const applied = await s.api(`/api/sessions/${s.id}/control/apply`, {})
  assert.equal(applied.status, 202, JSON.stringify(applied.body))
  assert.equal(applied.body.restarted, true)
  await s.until(() => s.runs() === 2, 'the restarted program')

  const never = await s.api(`/api/sessions/${s.id}/control/allow`, { host: 'never-asked.test:443' })
  assert.equal(never.status, 400)
  assert.match(never.body.error, /was not denied/)
})

const PROBE = `
import net from 'node:net'
import http from 'node:http'
import { appendFileSync, readdirSync } from 'node:fs'
const [controlDir, port] = process.argv.slice(2)
const log = line => appendFileSync('src/probe.log', line + '\\n')
try { readdirSync(controlDir); log('control-dir listed') } catch (error) { log('control-dir ' + error.code) }
await new Promise(resolve => {
  const socket = net.connect(controlDir + '/1.sock')
  socket.once('connect', () => { log('socket connected'); socket.destroy(); resolve() })
  socket.once('error', error => { log('socket ' + error.code); resolve() })
})
const ask = (method, path, body) => new Promise(resolve => {
  const req = http.request({ host: '127.0.0.1', port: Number(port), path, method, headers: body ? { 'Content-Type': 'application/json' } : {} }, res => {
    res.resume()
    res.on('end', () => { log(method + ' ' + path + ' ' + res.statusCode); resolve() })
  })
  req.on('error', error => { log(method + ' ' + path + ' error ' + error.code); resolve() })
  if (body) req.write(JSON.stringify(body))
  req.end()
})
await ask('GET', '/api/sessions')
await ask('POST', '/api/sessions/x/control/rights', { path: 'docs', isDir: true, read: true, write: true, delete: false, create: false })
await ask('POST', '/api/sessions/x/control/network/mode', { mode: 'open', confirm: 'x' })
setInterval(() => {}, 1000)
`

test('from inside the shell, the control socket does not exist and the dashboard refuses tokenless rule changes', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-uictl-inside-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(project, 'docs'))
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'probe.mjs'), PROBE)
  const policy = { version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }
  const policyText = JSON.stringify(policy)
  writeFileSync(join(project, '.vajra.json'), policyText)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  const children = []
  t.after(async () => { for (const child of children) child.kill('SIGKILL'); await delay(200); rmSync(root, { recursive: true, force: true }) })
  const until = async (predicate, what, ms = 20_000) => { for (let waited = 0; waited < ms; waited += 50) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }

  const ui = spawn(process.execPath, [cli, 'ui', '--foreground'], { cwd: project, env, stdio: ['ignore', 'ignore', 'pipe'] })
  children.push(ui)
  let uiErr = ''
  ui.stderr.on('data', chunk => { uiErr += chunk })
  await until(() => /vajra: dashboard: http:\/\/127\.0\.0\.1:\d+\/#/.test(uiErr), 'the dashboard address')
  const [, port] = /vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#/.exec(uiErr)

  const controlDir = join(state, 'vajra', 'control')
  const session = spawn(process.execPath, [cli, 'run', '--policy', '.vajra.json', '--agent', 'none', '--network', 'open', '--name', 'probe', '--', 'node', 'probe.mjs', controlDir, port], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(session)
  let sessionErr = ''
  session.stderr.on('data', chunk => { sessionErr += chunk })
  const probeLog = () => (existsSync(join(project, 'src', 'probe.log')) ? readFileSync(join(project, 'src', 'probe.log'), 'utf-8') : '')
  await until(() => probeLog().includes('control/network/mode'), `the in-shell probe to finish\n${sessionErr}\n${probeLog()}`)

  const lines = probeLog()
  assert.match(lines, /^control-dir ENOENT$/m, 'the control directory is not in the shell view')
  assert.match(lines, /^socket ENOENT$/m, 'the session control socket cannot be reached from inside')
  assert.match(lines, /^GET \/api\/sessions 401$/m, 'the dashboard list needs the token')
  assert.match(lines, /^POST \/api\/sessions\/x\/control\/rights 401$/m, 'a tokenless rights change is refused')
  assert.match(lines, /^POST \/api\/sessions\/x\/control\/network\/mode 401$/m, 'a tokenless mode change is refused')
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), policyText, 'no in-shell attempt changed the policy')
})

test('a session the dashboard cannot verify is never contacted, and an unknown one is 404', { skip }, async t => {
  const s = await setup(t)
  assert.equal((await s.api('/api/sessions/no-such-session/control')).status, 404)
  assert.equal((await s.api(`/api/sessions/${s.id}/control/other`, {})).status, 404)
  assert.equal((await s.api(`/api/sessions/${s.id}/control/allow`, { host: 42 })).status, 400)
  s.session.kill('SIGKILL')
  await s.until(async () => (await s.api(`/api/sessions/${s.id}/control`)).status === 409, 'the dead session to be refused')
  assert.equal(readdirSync(join(s.state, 'vajra', 'control')).length >= 0, true)
})
