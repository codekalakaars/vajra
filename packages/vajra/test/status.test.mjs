import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * `vajra status` and `vajra stop`: the live list is built from the activity
 * record cross-checked against /proc, and stop signals only a verified
 * outer vajra pid. The real-running-session test needs bubblewrap and is
 * skipped without it; the stale, reused-pid, non-vajra and hostile-record
 * tests craft a record under a temporary state home and need no sandbox.
 * Every spawned process gets a temporary HOME/state home and no display.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipReal = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skipRestricted = skipReal || (netns.works ? false : `a private network namespace is unavailable here: ${netns.detail}`)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-status-')))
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
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true })
  })
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  const activityDir = join(state, 'vajra', 'activity')
  /** Write a hand-made session record, as an older build or a crash might leave one. */
  const record = (id, meta) => {
    const dir = join(activityDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1,
      id,
      startedAt: Date.now() - 60_000,
      project,
      agent: null,
      policy: 'balanced',
      network: 'open',
      sources: { net: false, exec: false, files: false, changes: true },
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    return dir
  }
  return { root, project, home, state, env, run, track, record }
}

async function waitFor(predicate, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

/** Field 22 of /proc/<pid>/stat, the same number stop verifies against. */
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

/** A pid that really is gone: a short-lived child that has exited and been reaped. */
async function gonePid(t) {
  const child = spawn('true', [], { env: { PATH: process.env.PATH } })
  await new Promise(resolve => child.once('exit', resolve))
  assert.equal(processGone(child.pid), true)
  return child.pid
}

test('status lists a running session and stop ends it (outer process gone)', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const child = fx.track(spawn(process.execPath, [cli, 'run', '--headless', '--network', 'open', '--agent', 'none', '--', 'sleep', '30'], {
    cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'],
  }))
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))

  // --json first: it is also how the session id is found without scraping text.
  let listed = null
  const found = await waitFor(() => {
    const result = fx.run(['status', '--json'])
    if (result.status !== 0) return false
    try { listed = JSON.parse(result.stdout) } catch { return false }
    return listed.sessions?.length === 1 && listed.sessions[0].pid === child.pid
  })
  assert.ok(found, 'status --json never listed the running session')
  const [view] = listed.sessions
  assert.deepEqual(Object.keys(view).sort(), ['age', 'ageMs', 'agent', 'allowlistSize', 'cgroup', 'command', 'controlPage', 'headless', 'id', 'name', 'network', 'overload', 'pid', 'project', 'refusedHosts', 'rulesChanged', 'startedAt', 'state'].sort())
  assert.equal(view.controlPage, null, 'a headless session has no control page to show')
  assert.deepEqual(view.refusedHosts, [], 'and no refused hosts')
  assert.equal(view.name, 'shell@project')
  assert.equal(view.state, 'running')
  assert.equal(view.project, fx.project)
  assert.equal(view.agent, null)
  assert.deepEqual(view.command, ['sleep', '30'])
  assert.ok(!Number.isNaN(Date.parse(view.startedAt)), view.startedAt)
  assert.ok(view.ageMs >= 0)
  assert.equal(view.network, 'open')
  assert.equal(view.allowlistSize, null)
  assert.equal(view.headless, true)

  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  assert.ok(human.stdout.includes(view.id), human.stdout)
  assert.ok(human.stdout.includes('running'), human.stdout)
  assert.ok(human.stdout.includes(String(child.pid)), human.stdout)
  assert.ok(human.stdout.includes(fx.project), human.stdout)
  assert.ok(human.stdout.includes('sleep 30'), human.stdout)
  assert.ok(human.stdout.includes('open'), human.stdout)
  assert.ok(human.stdout.includes('yes'), human.stdout)

  const stopped = fx.run(['stop', view.id])
  assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`)
  assert.match(stopped.stdout, /Stopped/)
  const end = await Promise.race([exited, delay(10_000).then(() => null)])
  assert.ok(end !== null, 'the vajra run process did not exit after stop')
  assert.ok(await waitFor(() => processGone(child.pid)), 'the outer process is still there after stop')

  const after = fx.run(['status'])
  assert.equal(after.status, 0, after.stderr)
  assert.match(after.stdout, /No confined sessions are running\./)
})

test('status with no sessions prints one line and exits 0 (human and JSON)', t => {
  const fx = fixture(t)
  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  // The dashboard line is always last, running or not (see ui-single.test.mjs for the running case).
  assert.deepEqual(human.stdout.trim().split('\n'), ['No confined sessions are running.', 'dashboard: not running (start it with vajra ui)'])
  const json = fx.run(['status', '--json'])
  assert.equal(json.status, 0, json.stderr)
  assert.deepEqual(JSON.parse(json.stdout), { sessions: [], dashboard: { running: false, port: null } })
})

test('a record whose outer process is gone is shown and stopped as stale', async t => {
  const fx = fixture(t)
  const pid = await gonePid(t)
  fx.record('20260101-000000-aaaa', { pid, procStartTime: '12345' })
  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /20260101-000000-aaaa\s+shell@project\s+stale/)
  const json = JSON.parse(fx.run(['status', '--json']).stdout)
  assert.equal(json.sessions[0].state, 'stale')
  const stopped = fx.run(['stop', '20260101-000000-aaaa'])
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /stale/)
})

test('stop refuses a pid reused with a different start time, and does not signal it', async t => {
  const fx = fixture(t)
  // A live process whose cmdline looks like vajra's, so the start-time check
  // (not the cmdline check) is the one that must refuse.
  const fake = join(fx.root, 'vajra')
  writeFileSync(fake, 'setInterval(() => {}, 1000)\n')
  const impostor = fx.track(spawn(process.execPath, [fake], { env: fx.env, stdio: 'ignore' }))
  assert.ok(await waitFor(() => existsSync(`/proc/${impostor.pid}/cmdline`)))
  fx.record('20260101-000001-bbbb', { pid: impostor.pid, procStartTime: '1' })
  const stopped = fx.run(['stop', '20260101-000001-bbbb'])
  assert.equal(stopped.status, 1, `${stopped.stdout}\n${stopped.stderr}`)
  assert.match(stopped.stderr, /reused/)
  assert.equal(processGone(impostor.pid), false, 'the reused pid was signalled anyway')
})

test('stop refuses a non-vajra pid even when its start time matches', async t => {
  const fx = fixture(t)
  const sleeper = fx.track(spawn('sleep', ['30'], { env: fx.env, stdio: 'ignore' }))
  assert.ok(await waitFor(() => existsSync(`/proc/${sleeper.pid}/cmdline`)))
  fx.record('20260101-000002-cccc', { pid: sleeper.pid, procStartTime: procStartTime(sleeper.pid) })
  const stopped = fx.run(['stop', '20260101-000002-cccc'])
  assert.equal(stopped.status, 1, `${stopped.stdout}\n${stopped.stderr}`)
  assert.match(stopped.stderr, /not a vajra/)
  assert.equal(processGone(sleeper.pid), false, 'the non-vajra pid was signalled anyway')
})

test('a hostile recorded command is sanitized and its secret redacted in status', async t => {
  const fx = fixture(t)
  const pid = await gonePid(t)
  const hostile = '\u001b[31mEVIL\u001b[0m\nvajra: forged line --token=supersecretvalue'
  fx.record('20260101-000003-dddd', {
    pid,
    command: ['sleep', hostile],
    project: `${fx.project}\u001b[31m`,
  })
  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  assert.ok(!human.stdout.includes('\u001b'), 'a raw escape reached the terminal')
  assert.ok(human.stdout.includes('\\x1b'), human.stdout)
  assert.ok(!human.stdout.includes('supersecretvalue'), human.stdout)
  assert.ok(!human.stdout.split('\n').some(line => line.startsWith('vajra: forged')), human.stdout)

  const jsonOut = fx.run(['status', '--json'])
  assert.equal(jsonOut.status, 0, jsonOut.stderr)
  assert.ok(!jsonOut.stdout.includes('\u001b'))
  assert.ok(!jsonOut.stdout.includes('supersecretvalue'))
  const view = JSON.parse(jsonOut.stdout).sessions[0]
  assert.ok(view.command[1].includes('\\x1b'), JSON.stringify(view.command))
  assert.ok(!view.project.includes('\u001b'))
})

test('status shows a running session control page on demand and its refused hosts with the reason', { skip: skipRestricted }, async t => {
  const fx = fixture(t)
  const bin = join(fx.root, 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }))
  // The same refused CONNECT the terminal-denials tests use, spoken to the proxy.
  writeFileSync(join(fx.project, 'ask.cjs'), `
const net = require('node:net')
const proxy = new URL(process.env.HTTPS_PROXY)
const s = net.connect(Number(proxy.port), proxy.hostname)
s.on('connect', () => s.write('CONNECT refused.test:443 HTTP/1.1\\r\\nHost: refused.test:443\\r\\n\\r\\n'))
s.on('data', () => { s.destroy(); process.exit(0) })
s.on('error', () => process.exit(0))
`)
  // Attempts one refused host and one read-only write, then stays running so
  // status can be asked from this other terminal while it does.
  const looper = join(bin, 'looper')
  writeFileSync(looper, '#!/bin/sh\nnode ask.cjs\necho pwn > a.txt 2>/dev/null || true\ntouch src/attempted\nwhile :; do sleep 1; done\n')
  chmodSync(looper, 0o755)
  const env = { ...fx.env, PATH: `${bin}:${fx.env.PATH ?? ''}` }
  const child = fx.track(spawn(process.execPath, [cli, 'run', '--agent', 'none', '--', 'looper'], { cwd: fx.project, env, stdio: ['ignore', 'pipe', 'pipe'] }))
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'src', 'attempted'))), 'the looper never made its attempts')

  let view = null
  const found = await waitFor(() => {
    const result = spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: fx.project, env, encoding: 'utf-8', timeout: 30_000 })
    try { view = JSON.parse(result.stdout).sessions?.find(session => session.pid === child.pid) ?? null } catch { return false }
    return view !== null && view.refusedHosts.length === 1 && view.controlPage !== null
  })
  assert.ok(found, `status never showed the control page and the refusal:\n${stderr}`)
  assert.doesNotMatch(stderr, /#token=/, 'startup printed no token address')
  assert.match(view.controlPage, /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/)
  assert.equal(view.refusedHosts[0].host, 'refused.test')
  assert.equal(view.refusedHosts[0].port, 443)
  assert.equal(view.refusedHosts[0].denied, 1)
  assert.match(view.refusedHosts[0].reason, /network allowlist/)
  // The address status shows is the page itself, answering on loopback.
  const page = await fetch(view.controlPage.split('#')[0])
  assert.equal(page.status, 200)

  const human = spawnSync(process.execPath, [cli, 'status'], { cwd: fx.project, env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(human.status, 0, human.stderr)
  assert.ok(human.stdout.includes(`control page ${view.name}: ${view.controlPage}`), human.stdout)
  assert.ok(human.stdout.includes(`refused ${view.name}: refused.test:443 (not in the allowlist) — denied ×1`), human.stdout)
  assert.equal(human.stdout.trim().split('\n').at(-1), 'dashboard: not running (start it with vajra ui)', 'the dashboard line stays last')
})

test('status shows whether kernel limits are active per session, from the record, sanitized', async t => {
  const fx = fixture(t)
  const pid = await gonePid(t)
  fx.record('20260101-000004-eeee', {
    pid,
    cgroup: { mode: 'auto', active: true, path: '/sys/fs/cgroup/user.slice/vajra-1-abcd1234', parentDir: '/sys/fs/cgroup/user.slice', maxProcesses: 3000 },
  })
  fx.record('20260101-000005-ffff', {
    pid,
    cgroup: { mode: 'auto', active: false, reason: `no writable parent\u001b[31m\nvajra: forged --token=supersecretvalue` },
  })
  fx.record('20260101-000006-aaaa', {
    pid,
    cgroup: { mode: 'off', active: false, reason: 'kernel cgroup limits are off for this session (--no-cgroup)' },
  })
  fx.record('20260101-000007-bbbb', { pid, cgroup: { mode: 'sometimes', active: 'yes' } })
  const human = fx.run(['status'])
  assert.equal(human.status, 0, human.stderr)
  assert.ok(!human.stdout.includes('\u001b'), 'a raw escape reached the terminal')
  assert.ok(!human.stdout.includes('supersecretvalue'))
  assert.match(human.stdout, /kernel limits shell@project: active \(auto, pids\.max 3000\) at \/sys\/fs\/cgroup\/user\.slice\/vajra-1-abcd1234/)
  assert.match(human.stdout, /kernel limits shell@project: not active \(no writable parent/)
  assert.match(human.stdout, /kernel limits shell@project: not active \(off \(--no-cgroup\)\)/)
  const json = JSON.parse(fx.run(['status', '--json']).stdout)
  const byId = Object.fromEntries(json.sessions.map(session => [session.id, session.cgroup]))
  assert.deepEqual(byId['20260101-000004-eeee'], { mode: 'auto', active: true, path: '/sys/fs/cgroup/user.slice/vajra-1-abcd1234', parentDir: '/sys/fs/cgroup/user.slice', reason: null, maxProcesses: 3000 })
  assert.equal(byId['20260101-000005-ffff'].active, false)
  assert.ok(!byId['20260101-000005-ffff'].reason.includes('supersecretvalue'))
  assert.equal(byId['20260101-000007-bbbb'], null, 'a misshapen recorded cgroup state is null, never trusted')
})

test('stop usage errors are 125 and an unknown session is 1', t => {
  const fx = fixture(t)
  assert.equal(fx.run(['stop']).status, 125)
  assert.equal(fx.run(['stop', '--bogus']).status, 125)
  assert.equal(fx.run(['stop', '20260101-000000-aaaa', 'extra']).status, 125)
  assert.equal(fx.run(['status', '--bogus']).status, 125)
  const unknown = fx.run(['stop', 'no-such-session'])
  assert.equal(unknown.status, 1)
})
