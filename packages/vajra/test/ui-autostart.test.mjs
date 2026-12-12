import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnPty, ptyAvailable } from './support/pty.mjs'
import { trustPolicyFile } from './support/trust.mjs'
import { removeTree } from './support/remove-tree.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = (...parts) => import(pathToFileURL(join(dist, ...parts)).href)
const { probeBubblewrap } = await load('view', 'launch.js')
const { autoDashboardWanted } = await load('ui', 'autostart.js')
const { readDashboardRecord } = await load('ui', 'server.js')

const view = probeBubblewrap()
const ptyProblem = ptyAvailable()
const skip = !view.works ? `bubblewrap cannot build the view here: ${view.detail}`
  : ptyProblem ? `a real pseudo-terminal is unavailable here: ${ptyProblem}`
    : false

test('only a person at a terminal gets the dashboard', () => {
  const at = { headless: false, stdinTty: true, stderrTty: true }
  assert.equal(autoDashboardWanted(at, {}), true)
  assert.equal(autoDashboardWanted({ ...at, headless: true }, {}), false)
  assert.equal(autoDashboardWanted({ ...at, stdinTty: false }, {}), false)
  assert.equal(autoDashboardWanted({ ...at, stderrTty: false }, {}), false)
  assert.equal(autoDashboardWanted(at, { VAJRA_DASHBOARD: '0' }), false)
})

function related(needle) {
  const found = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    try {
      const cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
      const environ = readFileSync(`/proc/${entry}/environ`, 'utf8')
      if (!cmd.includes('pty-run.py') && (cmd.includes(needle) || environ.includes(needle))) found.push(Number(entry))
    } catch {}
  }
  return found
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

async function freePort() {
  const server = await listen(0)
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-auto-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const state = join(root, 's')
  const run = join(root, 'run')
  for (const dir of [project, home, bin, state, run]) mkdirSync(dir, { recursive: true })
  chmodSync(run, 0o700)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' } }))
  // The desktop opener, replaced by one that only writes down what it was asked to open.
  const opened = join(root, 'opened')
  writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\necho "$1" >> '${opened}'\n`)
  chmodSync(join(bin, 'xdg-open'), 0o755)
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    SHELL: '/bin/bash',
    TERM: 'xterm-256color',
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: run,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    DISPLAY: ':99',
    VAJRA_DASHBOARD: '1',
    VAJRA_DASHBOARD_PORT: String(await freePort()),
  }
  trustPolicyFile(project, env)
  t.after(async () => {
    const deadline = Date.now() + 10_000
    while (related(root).length > 0 && Date.now() < deadline) {
      for (const pid of related(root)) { try { process.kill(pid, 'SIGKILL') } catch {} }
      await delay(50)
    }
    await removeTree(root)
  })
  const openedUrls = () => { try { return readFileSync(opened, 'utf8').split('\n').filter(Boolean) } catch { return [] } }
  return { project, env, openedUrls, record: () => readDashboardRecord(env) }
}

function start(t, fx, args) {
  const pty = spawnPty({ argv: [process.execPath, cli, ...args], cwd: fx.project, env: fx.env })
  t.after(() => pty.kill())
  return pty
}

async function session(t, fx, args = []) {
  const pty = start(t, fx, ['run', ...args, '--agent', 'none', '--', 'true'])
  const ended = await pty.waitExit(60_000)
  assert.equal(ended.code, 0, pty.output())
  return pty.output()
}

/** What an open dashboard tab does: poll the session list with the token. */
function watchOnce(record) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: record.port, path: '/api/sessions', headers: { Authorization: `Bearer ${record.token}` } }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
}

test('a session starts the dashboard, opens it once a tab is needed, and never prints its token', { skip }, async t => {
  const fx = await fixture(t)
  const first = await session(t, fx)
  const record = fx.record()
  assert.ok(record, first)
  assert.equal(record.port, Number(fx.env.VAJRA_DASHBOARD_PORT))
  assert.deepEqual(fx.openedUrls(), [`http://127.0.0.1:${record.port}/#${record.token}`])
  assert.ok(!first.includes(record.token), first)

  // Nobody is watching yet, so the next session opens it again, on the same dashboard.
  await session(t, fx)
  assert.equal(fx.record().pid, record.pid)
  assert.equal(fx.openedUrls().length, 2)

  assert.equal(await watchOnce(record), 200)
  await session(t, fx)
  assert.equal(fx.openedUrls().length, 2, 'a watched dashboard is not opened again')
})

test('a busy port is warned about and another one is used', { skip }, async t => {
  const fx = await fixture(t)
  const wanted = Number(fx.env.VAJRA_DASHBOARD_PORT)
  const squatter = await listen(wanted)
  t.after(() => new Promise(resolve => squatter.close(resolve)))
  const output = await session(t, fx)
  const record = fx.record()
  assert.ok(record, output)
  assert.notEqual(record.port, wanted)
  assert.ok(output.includes(`port ${wanted} is not available; the dashboard is on port ${record.port}`), output)
})

test('--no-browser starts the dashboard without opening it; headless starts nothing', { skip }, async t => {
  const fx = await fixture(t)
  await session(t, fx, ['--headless'])
  assert.equal(fx.record(), null)
  await session(t, fx, ['--no-browser'])
  assert.ok(fx.record())
  assert.deepEqual(fx.openedUrls(), [])
})

test('a crashed dashboard is restarted while a session runs; a stopped one is left stopped', { skip }, async t => {
  const fx = await fixture(t)
  const pty = start(t, fx, ['run', '--agent', 'none', '--', 'sleep', '90'])
  await pty.ready
  await pty.waitFor(() => fx.record(), 'the dashboard record', 30_000)
  const first = fx.record()
  process.kill(first.pid, 'SIGKILL')
  await pty.waitFor(() => { const now = fx.record(); return now && now.pid !== first.pid }, 'a restarted dashboard', 40_000)

  const stopped = spawnSync(process.execPath, [cli, 'ui', '--stop'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(stopped.status, 0, stopped.stderr)
  await delay(12_000)
  assert.equal(fx.record(), null)
})
