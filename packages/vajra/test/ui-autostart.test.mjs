import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnPty, ptyAvailable } from './support/pty.mjs'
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
  const pty = start(t, fx, ['run', '--network', 'open', ...args, '--agent', 'none', '--', 'true'])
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

/** What the page's Stop dashboard button posts after its in-page confirmation. */
function stopByButton(record) {
  return new Promise((resolve, reject) => {
    const body = '{}'
    const req = request({
      host: '127.0.0.1',
      port: record.port,
      path: '/api/dashboard/stop',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${record.token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end(body)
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
  const watching = await session(t, fx)
  assert.equal(fx.openedUrls().length, 2, 'a watched dashboard is not opened again')
  // Silence looked like a failed start: an existing tab is reported in one line, without the token.
  assert.match(watching, /vajra: dashboard already open in a browser tab \(vajra ui --open for another\)/, watching)
  assert.ok(!watching.includes(record.token), watching)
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

test('--no-browser starts the dashboard without opening it; headless starts nothing, even with --open', { skip }, async t => {
  const fx = await fixture(t)
  await session(t, fx, ['--headless', '--open'])
  assert.equal(fx.record(), null, 'headless started a dashboard for --open')
  assert.deepEqual(fx.openedUrls(), [], 'headless opened a browser for --open')
  await session(t, fx, ['--no-browser'])
  assert.ok(fx.record())
  assert.deepEqual(fx.openedUrls(), [])
  // --no-browser is an explicit choice: it says nothing about the dashboard or a browser.
  const silent = await session(t, fx, ['--no-browser'])
  assert.doesNotMatch(silent, /dashboard (opened|already open|is running)/, silent)
})

test('session --open opens a tab even when one is already watching, once per command, and --no-browser still wins', { skip }, async t => {
  const fx = await fixture(t)
  await session(t, fx)
  const record = fx.record()
  assert.ok(record)
  assert.equal(fx.openedUrls().length, 1)

  assert.equal(await watchOnce(record), 200)
  const output = await session(t, fx, ['--open'])
  assert.equal(fx.openedUrls().length, 2, 'an explicit --open did not open a tab while one was watching')
  assert.equal(fx.openedUrls()[1], fx.openedUrls()[0], '--open started another dashboard instead of opening the running one')
  assert.equal(fx.record().pid, record.pid)
  assert.ok(!output.includes(record.token), output)

  await session(t, fx, ['--open', '--no-browser'])
  assert.equal(fx.openedUrls().length, 2, '--no-browser --open opened a tab')

  await session(t, fx, ['--headless', '--open'])
  assert.equal(fx.openedUrls().length, 2, '--headless --open opened a tab')
})

test('session --open starts the dashboard despite VAJRA_DASHBOARD=0, where the automatic start stays off', { skip }, async t => {
  const fx = await fixture(t)
  fx.env.VAJRA_DASHBOARD = '0'
  await session(t, fx)
  assert.equal(fx.record(), null, 'the automatic start ran under VAJRA_DASHBOARD=0')
  assert.deepEqual(fx.openedUrls(), [])

  await session(t, fx, ['--open'])
  const record = fx.record()
  assert.ok(record, '--open under VAJRA_DASHBOARD=0 started no dashboard')
  assert.deepEqual(fx.openedUrls(), [`http://127.0.0.1:${record.port}/#${record.token}`])

  await session(t, fx)
  assert.equal(fx.openedUrls().length, 1, 'a later automatic session opened a tab under VAJRA_DASHBOARD=0')

  await session(t, fx, ['--open'])
  assert.equal(fx.openedUrls().length, 2, 'a second explicit --open did not open exactly one more tab')
  assert.equal(fx.record().pid, record.pid)
})

test('vajra ui --open opens the browser in every path: foreground, background start, already running, and --new', { skip }, async t => {
  const fx = await fixture(t)
  const runUi = args => spawnSync(process.execPath, [cli, 'ui', ...args], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  async function waitFor(predicate, label, ms = 20_000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (predicate()) return
      await delay(100)
    }
    throw new Error(`timed out waiting for ${label}; opened so far: ${fx.openedUrls().join(', ')}`)
  }
  async function serveForeground(args, openedCount) {
    const child = spawn(process.execPath, [cli, 'ui', ...args], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { try { child.kill('SIGKILL') } catch {} })
    let text = ''
    child.stdout.on('data', chunk => { text += chunk })
    child.stderr.on('data', chunk => { text += chunk })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    await waitFor(() => fx.openedUrls().length === openedCount && /vajra: dashboard: http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]+/.test(text), `opened tab ${openedCount} for ${args.join(' ')}`)
    const url = fx.openedUrls()[openedCount - 1]
    assert.ok(text.includes(`vajra: dashboard: ${url}`), `the served dashboard line names the opened address:\n${text}`)
    child.kill('SIGTERM')
    const end = await Promise.race([exited, delay(10_000, undefined, { ref: false }).then(() => null)])
    assert.ok(end !== null && end.code === 0, `ui ${args.join(' ')} did not exit cleanly on SIGTERM:\n${text}`)
    return url
  }

  // --foreground serving from this terminal.
  const foregroundUrl = await serveForeground(['--foreground', '--open'], 1)
  assert.equal(fx.record(), null, 'the foreground dashboard record was left behind')

  // Starting in the background: the command returns and its one opener call is the parent's.
  const background = runUi(['--open'])
  assert.equal(background.status, 0, `${background.stdout}\n${background.stderr}`)
  assert.equal(fx.openedUrls().length, 2, 'the background start did not open exactly one tab')
  const backgroundUrl = fx.openedUrls()[1]
  assert.ok(background.stderr.includes(`vajra: dashboard: ${backgroundUrl}`), background.stderr)
  assert.ok(background.stderr.includes('dashboard opened in your browser'), background.stderr)
  assert.ok(fx.record(), 'the background start recorded no dashboard')

  // Already running: no new dashboard, but the tab still opens.
  const running = runUi(['--open'])
  assert.equal(running.status, 0, `${running.stdout}\n${running.stderr}`)
  assert.equal(fx.openedUrls().length, 3, 'the already-running path did not open exactly one tab')
  assert.equal(fx.openedUrls()[2], backgroundUrl)
  assert.ok(running.stderr.includes(`vajra: dashboard already running: ${backgroundUrl}`), running.stderr)

  // --new: a second dashboard in this terminal, opened once, beside the first.
  const newUrl = await serveForeground(['--new', '--open'], 4)
  assert.notEqual(newUrl, backgroundUrl)
  assert.equal(fx.openedUrls().length, 4, '--new --open did not open exactly one tab')

  const stopped = runUi(['--stop'])
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.notEqual(foregroundUrl, backgroundUrl)
})

test('the Stop dashboard route ends the dashboard, a watched session leaves it stopped, and a later vajra ui starts one', { skip }, async t => {
  const fx = await fixture(t)
  const pty = start(t, fx, ['run', '--network', 'open', '--agent', 'none', '--', 'sleep', '90'])
  await pty.ready
  await pty.waitFor(() => fx.record(), 'the dashboard record', 30_000)
  const record = fx.record()

  const stopped = await stopByButton(record)
  assert.equal(stopped.status, 200, stopped.text)
  await pty.waitFor(() => fx.record() === null, 'the dashboard record to be removed', 10_000)
  assert.equal(pty.exited(), null, 'the running session ended with the dashboard')

  // Wait past the watch interval: a dashboard stopped by the button (record removed) must not come back.
  await delay(12_000)
  assert.equal(fx.record(), null, 'the watching session restarted a stopped dashboard')

  // The stop is not permanent: a later explicit vajra ui starts one normally.
  const runUi = spawnSync(process.execPath, [cli, 'ui'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(runUi.status, 0, `${runUi.stdout}\n${runUi.stderr}`)
  assert.ok(fx.record(), 'vajra ui started no dashboard after the button stop')
  const stoppedAgain = spawnSync(process.execPath, [cli, 'ui', '--stop'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(stoppedAgain.status, 0, stoppedAgain.stderr)
})

test('a crashed dashboard is restarted while a session runs; a stopped one is left stopped', { skip }, async t => {
  const fx = await fixture(t)
  const pty = start(t, fx, ['run', '--network', 'open', '--agent', 'none', '--', 'sleep', '90'])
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
