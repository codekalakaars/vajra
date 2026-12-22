import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-restart-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }))
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  const children = []
  t.after(async () => {
    for (const child of children) child.kill('SIGKILL')
    await delay(200)
    rmSync(root, { recursive: true, force: true })
  })
  const start = (args, script) => {
    const child = spawn(process.execPath, [cli, 'run', ...args, '--policy', '.vajra.json', '--agent', 'none', '--', 'sh', '-c', script], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    children.push(child)
    return { child, stderr: () => stderr }
  }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  const runs = () => (existsSync(join(project, 'src', 'runs')) ? readFileSync(join(project, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  const waitFor = async (predicate, what, ms = 15_000) => {
    for (let waited = 0; waited < ms; waited += 50) { if (predicate()) return; await delay(50) }
    assert.fail(`timed out waiting for ${what}`)
  }
  const sessionId = () => {
    const listed = vajra(['status', '--json'])
    return JSON.parse(listed.stdout).sessions[0]?.id
  }
  return { project, start, vajra, runs, waitFor, sessionId }
}

test('restart asks the one running session in this project to restart, and the command runs again', { skip }, async t => {
  const fx = fixture(t)
  const session = fx.start([], 'echo x >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 1, 'the first start')
  const result = fx.vajra(['restart'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout + result.stderr, /Restart requested for session/)
  await fx.waitFor(() => fx.runs() === 2, 'the restarted command')
  assert.match(session.stderr(), /rules changed, restarting the command/)
  assert.equal(session.child.exitCode, null, 'the same vajra process carried on')
})

test('restart with no id finds the enclosing project session from a subdirectory', { skip }, async t => {
  const fx = fixture(t)
  const session = fx.start([], 'echo x >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 1, 'the first start')
  const result = fx.vajra(['restart'], join(fx.project, 'src'))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout + result.stderr, /Restart requested for session/)
  await fx.waitFor(() => fx.runs() === 2, 'the restarted command')
  assert.equal(session.child.exitCode, null, 'the same vajra process carried on')
})

test('a SIGUSR2 sent from inside the shell does not restart the session', { skip }, async t => {
  const fx = fixture(t)
  const session = fx.start([], 'echo x >> src/runs; ls /proc > src/procs; kill -USR2 1 2>>src/procs; echo after >> src/procs')
  await fx.waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 'the confined command to end')
  await delay(500)
  assert.equal(fx.runs(), 1, 'the command ran once: no restart reached the host session')
  assert.doesNotMatch(session.stderr(), /restarting the command/)
  const procs = readFileSync(join(fx.project, 'src', 'procs'), 'utf-8')
  assert.doesNotMatch(procs, new RegExp(`^${session.child.pid}$`, 'm'), 'the host vajra pid is not visible inside')
})

test('restart by session id keeps the imported snapshot when the file changes on disk', { skip }, async t => {
  const fx = fixture(t)
  const session = fx.start([], 'echo x >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 1, 'the first start')
  const id = fx.sessionId()
  assert.ok(id, 'the session is listed')
  writeFileSync(join(fx.project, '.vajra.json'), '{ broken')
  const result = fx.vajra(['restart', id], tmpdir())
  assert.equal(result.status, 0, result.stderr)
  await fx.waitFor(() => fx.runs() === 2, 'the restarted command')
  void session
})

test('restart is refused for a headless session (no restart loop), an unknown id, and when nothing runs here', { skip }, async t => {
  const fx = fixture(t)
  const none = fx.vajra(['restart'])
  assert.equal(none.status, 1)
  assert.match(none.stderr, /no running session in this project/)

  fx.start(['--headless'], 'echo x >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 1, 'the headless start')
  const headless = fx.vajra(['restart'])
  assert.equal(headless.status, 1)
  assert.match(headless.stderr, /headless/)
  await delay(500)
  assert.equal(fx.runs(), 1, 'a refused restart changes nothing')

  const unknown = fx.vajra(['restart', 'no-such-session'])
  assert.equal(unknown.status, 1)
})

test('restart with two sessions in this project names them and asks which', { skip }, async t => {
  const fx = fixture(t)
  fx.start([], 'echo a >> src/runs; sleep 60')
  fx.start([], 'echo b >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 2, 'both starts')
  const result = fx.vajra(['restart'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /more than one running session in this project/)
  assert.equal(fx.runs(), 2, 'nothing was restarted')
})

test('restart usage errors exit 125', () => {
  const result = spawnSync(process.execPath, [cli, 'restart', 'a', 'b'], { encoding: 'utf-8' })
  assert.equal(result.status, 125)
})

test('restart finds a session by its name, from any folder', { skip }, async t => {
  const fx = fixture(t)
  fx.start(['--name', 'api-server'], 'echo x >> src/runs; sleep 60')
  await fx.waitFor(() => fx.runs() === 1, 'the first start')
  const result = fx.vajra(['restart', 'api-server'], tmpdir())
  assert.equal(result.status, 0, result.stderr)
  await fx.waitFor(() => fx.runs() === 2, 'the restarted command')
})
