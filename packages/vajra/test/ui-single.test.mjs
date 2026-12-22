import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-single-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) {
      try { child.kill('SIGKILL') } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  })
  const uiFile = join(state, 'vajra', 'ui.json')
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 30_000 })
  async function startUi(args = []) {
    const child = track(spawn(process.execPath, [cli, 'ui', '--foreground', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }))
    let text = ''
    const found = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no dashboard line after 15s; got:\n${text}`)), 15_000)
      child.stdout.on('data', chunk => { text += chunk })
      child.stderr.on('data', chunk => {
        text += chunk
        const match = text.match(/vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/)
        if (match) { clearTimeout(timer); resolve({ port: Number(match[1]), token: match[2] }) }
      })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`ui exited early (${code}):\n${text}`)) })
    })
    try {
      const { port, token } = await found
      return {
        child, port, token,
        exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
      }
    } catch (error) {
      try { child.kill('SIGKILL') } catch {}
      throw error
    }
  }
  return { root, project, home, state, env, track, run, startUi, uiFile }
}

async function waitFor(predicate, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

function procStartTime(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
}

function processGone(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] === 'Z'
  } catch {
    return true
  }
}

async function exitedWithin(promise, ms = 10_000) {
  return Promise.race([promise, delay(ms, undefined, { ref: false }).then(() => null)])
}

function rawCall(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('the dashboard writes ui.json at mode 0600 and removes it on SIGTERM', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)), 'ui.json was not written')
  assert.equal(statSync(fx.uiFile).mode & 0o777, 0o600)
  const record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.version, 1, 'ui.json carries its format version')
  assert.equal(record.pid, ui.child.pid)
  assert.equal(record.port, ui.port)
  assert.equal(record.token, ui.token)
  assert.equal(record.procStartTime, procStartTime(ui.child.pid))

  ui.child.kill('SIGTERM')
  assert.ok(await exitedWithin(ui.exited), 'ui did not exit on SIGTERM')
  assert.equal(existsSync(fx.uiFile), false, 'ui.json was left behind')
})

test('a second vajra ui prints already running with the same token, starts nothing, exits 0', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))

  const second = fx.run(['ui'])
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
  assert.ok(second.stderr.includes(`vajra: dashboard already running: http://127.0.0.1:${ui.port}/#${ui.token}`), second.stderr)

  const page = await fetch(`http://127.0.0.1:${ui.port}/`)
  assert.equal(page.status, 200)
  await page.text()
  const record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.pid, ui.child.pid)
  assert.equal(record.token, ui.token)

  ui.child.kill('SIGTERM')
  assert.ok(await exitedWithin(ui.exited))
})

test('a stale ui.json from a killed dashboard is removed and a new one starts', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))

  ui.child.kill('SIGKILL')
  assert.ok(await exitedWithin(ui.exited))
  assert.equal(existsSync(fx.uiFile), true, 'a SIGKILLed dashboard cannot remove its file; the next start must')

  const again = await fx.startUi()
  assert.ok(await waitFor(() => {
    try { return JSON.parse(readFileSync(fx.uiFile, 'utf-8')).pid === again.child.pid } catch { return false }
  }))
  const record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.token, again.token)
  assert.notEqual(record.token, ui.token)
  assert.notEqual(record.pid, ui.child.pid)

  again.child.kill('SIGTERM')
  assert.ok(await exitedWithin(again.exited))
  assert.ok(await waitFor(() => !existsSync(fx.uiFile)), 'ui.json was left behind')
})

test('a ui.json naming a live non-vajra pid is stale: not trusted and not signalled', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  assert.ok(await waitFor(() => existsSync(`/proc/${sleeper.pid}/cmdline`)))
  mkdirSync(join(fx.state, 'vajra'), { recursive: true })
  writeFileSync(fx.uiFile, JSON.stringify({
    pid: sleeper.pid,
    port: 1,
    token: 'forged-token',
    procStartTime: procStartTime(sleeper.pid),
  }), { mode: 0o600 })

  const ui = await fx.startUi()
  assert.equal(processGone(sleeper.pid), false, 'the named pid was signalled')
  const record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.pid, ui.child.pid)
  assert.equal(record.token, ui.token)
  assert.notEqual(record.token, 'forged-token')

  ui.child.kill('SIGTERM')
  assert.ok(await exitedWithin(ui.exited))
  assert.equal(processGone(sleeper.pid), false)
})

test('--new forces a second dashboard that does not write ui.json', async t => {
  const fx = fixture(t)
  const first = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))

  const second = await fx.startUi(['--new'])
  assert.notEqual(second.port, first.port)
  assert.notEqual(second.token, first.token)
  let record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.pid, first.child.pid)
  assert.equal(record.port, first.port)
  assert.equal(record.token, first.token)

  second.child.kill('SIGTERM')
  assert.ok(await exitedWithin(second.exited))
  assert.equal(existsSync(fx.uiFile), true, 'the --new dashboard removed a record that was not its')
  record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.equal(record.pid, first.child.pid)

  first.child.kill('SIGTERM')
  assert.ok(await exitedWithin(first.exited))
  assert.equal(existsSync(fx.uiFile), false)
})

test('--port on another port than the running dashboard starts nothing and names it, exit 1', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))
  const otherPort = ui.port === 65535 ? ui.port - 1 : ui.port + 1

  const conflict = fx.run(['ui', '--port', String(otherPort)])
  assert.equal(conflict.status, 1, `${conflict.stdout}\n${conflict.stderr}`)
  assert.ok(conflict.stderr.includes(`http://127.0.0.1:${ui.port}/`), conflict.stderr)
  assert.ok(conflict.stderr.includes('already running'), conflict.stderr)

  const same = fx.run(['ui', '--port', String(ui.port)])
  assert.equal(same.status, 0, `${same.stdout}\n${same.stderr}`)
  assert.ok(same.stderr.includes(`vajra: dashboard already running: http://127.0.0.1:${ui.port}/#${ui.token}`), same.stderr)

  const page = await fetch(`http://127.0.0.1:${ui.port}/`)
  assert.equal(page.status, 200)
  await page.text()

  ui.child.kill('SIGTERM')
  assert.ok(await exitedWithin(ui.exited))
})

test('vajra ui --stop stops the recorded dashboard; with none running it exits 1', async t => {
  const fx = fixture(t)

  const none = fx.run(['ui', '--stop'])
  assert.equal(none.status, 1, `${none.stdout}\n${none.stderr}`)
  assert.match(none.stderr, /not running/)

  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))

  const stopped = fx.run(['ui', '--stop'])
  assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`)
  assert.ok(await exitedWithin(ui.exited), 'the dashboard was not stopped')
  assert.ok(await waitFor(() => processGone(ui.child.pid)))
  assert.equal(existsSync(fx.uiFile), false)

  const again = fx.run(['ui', '--stop'])
  assert.equal(again.status, 1)
  assert.match(again.stderr, /not running/)
})

test('POST /api/dashboard/stop checks auth, Host and Origin, answers 200, removes ui.json and exits; vajra ui starts again', async t => {
  const fx = fixture(t)
  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))
  const postStop = headers => rawCall(ui.port, '/api/dashboard/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{}',
  })
  const sameHost = `127.0.0.1:${ui.port}`

  // Unauthenticated and wrong Host/Origin requests are refused and leave the dashboard running.
  assert.equal((await postStop({ Host: sameHost })).status, 401)
  assert.equal((await postStop({ Host: sameHost, Authorization: 'Bearer wrong' })).status, 401)
  assert.equal((await postStop({ Host: 'evil.example', Authorization: `Bearer ${ui.token}` })).status, 403)
  assert.equal((await postStop({ Host: sameHost, Origin: 'http://evil.example', Authorization: `Bearer ${ui.token}` })).status, 403)
  assert.equal(ui.child.exitCode, null, 'a refused stop request ended the dashboard')
  assert.equal(existsSync(fx.uiFile), true, 'a refused stop request removed ui.json')
  const alive = await fetch(`http://127.0.0.1:${ui.port}/api/sessions`, { headers: { Authorization: `Bearer ${ui.token}` } })
  assert.equal(alive.status, 200)
  await alive.text()

  // The page stops it with the browser login pair, not the bearer token.
  const login = await rawCall(ui.port, '/api/login', {
    method: 'POST',
    headers: { Host: sameHost, Authorization: `Bearer ${ui.token}`, 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(login.status, 200, login.text)
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  const browser = { Host: sameHost, Origin: `http://127.0.0.1:${ui.port}`, Cookie: cookie, 'X-Vajra-Dashboard-Secret': login.json.secret }
  // A cookie without the derived header secret is still refused.
  assert.equal((await postStop({ Host: sameHost, Cookie: cookie })).status, 401)
  assert.equal(ui.child.exitCode, null)

  const stopped = await postStop(browser)
  assert.equal(stopped.status, 200, stopped.text)
  assert.equal(stopped.json.ok, true)
  const end = await exitedWithin(ui.exited)
  assert.ok(end !== null, 'the dashboard did not exit after the stop route answered')
  assert.equal(end.code, 0)
  assert.equal(existsSync(fx.uiFile), false, 'ui.json was left behind')

  // Nothing marks the stop as permanent: an explicit vajra ui starts a new dashboard.
  const again = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))
  assert.notEqual(again.token, ui.token, 'the new dashboard reused the old token')
  again.child.kill('SIGTERM')
  assert.ok(await exitedWithin(again.exited))
})

test('vajra status names the dashboard without its token, in text and JSON, and says how to open it signed in', async t => {
  const fx = fixture(t)

  const human0 = fx.run(['status'])
  assert.equal(human0.status, 0, human0.stderr)
  assert.equal(human0.stdout.trim().split('\n').at(-1), 'dashboard: not running (start it with vajra ui)')
  const json0 = fx.run(['status', '--json'])
  assert.equal(json0.status, 0, json0.stderr)
  assert.deepEqual(JSON.parse(json0.stdout).dashboard, { running: false, port: null })

  const ui = await fx.startUi()
  assert.ok(await waitFor(() => existsSync(fx.uiFile)))

  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  assert.equal(human.stdout.trim().split('\n').at(-1), `dashboard: http://127.0.0.1:${ui.port}/ (run vajra ui --open to open it signed in)`)
  assert.ok(!human.stdout.includes(ui.token), 'status printed the token')

  const json = fx.run(['status', '--json'])
  assert.equal(json.status, 0, json.stderr)
  assert.ok(!json.stdout.includes(ui.token), 'status --json printed the token')
  assert.deepEqual(JSON.parse(json.stdout).dashboard, { running: true, port: ui.port })

  ui.child.kill('SIGTERM')
  assert.ok(await exitedWithin(ui.exited))

  const humanAfter = fx.run(['status'])
  assert.equal(humanAfter.stdout.trim().split('\n').at(-1), 'dashboard: not running (start it with vajra ui)')
})

test('a plain `vajra ui` leaves the dashboard in the background and returns; --stop ends it', async t => {
  const fx = fixture(t)
  t.after(() => fx.run(['ui', '--stop']))
  const started = fx.run(['ui'])
  assert.equal(started.status, 0, started.stderr)
  const record = JSON.parse(readFileSync(fx.uiFile, 'utf-8'))
  assert.ok(started.stderr.includes(`vajra: dashboard: http://127.0.0.1:${record.port}/#${record.token}`), started.stderr)
  assert.match(started.stderr, /runs in the background/)
  assert.ok(!processGone(record.pid), 'the dashboard ended with the command that started it')
  const res = await fetch(`http://127.0.0.1:${record.port}/api/sessions`, { headers: { Authorization: `Bearer ${record.token}` } })
  assert.equal(res.status, 200)

  const stopped = fx.run(['ui', '--stop'])
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.ok(await waitFor(() => processGone(record.pid)), 'the background dashboard survived --stop')
})
