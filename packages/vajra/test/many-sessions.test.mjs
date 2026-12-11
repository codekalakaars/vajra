import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * Many sessions at once: the headline use is running several confined
 * sessions against one state directory, and nothing else stressed the
 * races that creates — session ids and records minted in the same
 * instant, planted-policy markers shared by two no-policy sessions,
 * policy edits seen by sibling sessions, `stop all` mid-start,
 * SIGKILLed sessions going stale, the overload guard with several
 * trees in one machine, a dashboard over a hundred records, and two
 * dashboards started together.
 *
 * Every session here runs only `sleep` or a tiny script, and cleanup
 * kills everything this file started. State lives under a short
 * XDG_STATE_HOME so control socket paths fit.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { startOverloadGuard } = await import(pathToFileURL(join(dist, 'session', 'overload-guard.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skipReal = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const skipNet = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

const LOADABLE = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' }, env: { mode: 'passthrough' } })

async function until(predicate, what, ms = 30_000, context = () => '') {
  const deadline = Date.now() + ms
  for (;;) {
    let value
    try { value = await predicate() } catch { value = undefined }
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}\n${context()}`)
    await delay(80)
  }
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

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-many-')))
  const home = join(root, 'home')
  const state = join(root, 's')
  const temp = join(root, 'tmp')
  const runDir = join(root, 'run')
  for (const dir of [home, state, temp, runDir]) mkdirSync(dir, { recursive: true })
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runDir,
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'VAJRA_HEADLESS', 'VAJRA_PRESET']) delete env[name]
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(async () => {
    for (const child of spawned) { try { child.kill('SIGKILL') } catch { /* gone */ } }
    await delay(150)
    rmSync(root, { recursive: true, force: true })
  })
  const activityDir = join(state, 'vajra', 'activity')
  const controlDir = join(state, 'vajra', 'control')
  const project = (name, policy) => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}\n')
    if (policy !== undefined) { writeFileSync(join(dir, '.vajra.json'), JSON.stringify(policy)); trustPolicyFile(dir, env) }
    return dir
  }
  const vajraSync = (args, cwd) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 120_000 })
  const statusJson = cwd => {
    const result = vajraSync(['status', '--json'], cwd)
    assert.equal(result.status, 0, `status failed: ${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  const startSession = (proj, script, { name, extra = [] } = {}) => {
    const child = track(spawn(process.execPath, [cli, 'run', '--agent', 'none', ...(name !== undefined ? ['--name', name] : []), ...extra, '--', 'sh', '-c', script], {
      cwd: proj, env, stdio: ['ignore', 'pipe', 'pipe'],
    }))
    const session = { child, pid: child.pid, stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { session.stdout += chunk })
    child.stderr.on('data', chunk => { session.stderr += chunk })
    session.exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    return session
  }
  const startUi = cwd => {
    const child = track(spawn(process.execPath, [cli, 'ui'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }))
    let text = ''
    const ui = { child, pid: child.pid, text: () => text, exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) }
    child.stdout.on('data', chunk => { text += chunk })
    child.stderr.on('data', chunk => { text += chunk })
    ui.ready = until(() => {
      const match = /vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/.exec(text)
      return match === null ? null : { port: Number(match[1]), token: match[2] }
    }, 'the dashboard line', 30_000, () => text)
    ui.api = async (path, body, creds) => {
      const { port, token } = creds ?? await ui.ready
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      })
      return { status: res.status, body: await res.json() }
    }
    return ui
  }
  /** One request on a session's private control socket (no token: the socket's permissions are the authority). */
  const socketCall = (pid, path, body) => new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: join(controlDir, `${pid}.sock`), path,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      timeout: 15_000,
    }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(data) }) } catch { resolve({ status: res.statusCode, body: data }) } })
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error(`control socket timeout: ${path}`)) })
    if (body !== undefined) req.write(JSON.stringify(body))
    req.end()
  })
  const markerDirOf = proj => join(state, 'vajra', 'policy-trust', createHash('sha256').update(realpathSync(proj)).digest('hex').slice(0, 32))
  const markersOf = proj => {
    try { return readdirSync(markerDirOf(proj)).filter(name => name.startsWith('session-')).sort() } catch { return [] }
  }
  const tempFilesUnder = dir => {
    const found = []
    const walk = path => {
      let names
      try { names = readdirSync(path) } catch { return }
      for (const name of names) {
        if (name.includes('.tmp')) found.push(join(path, name))
        walk(join(path, name))
      }
    }
    walk(dir)
    return found
  }
  return { root, home, state, env, project, vajraSync, statusJson, startSession, startUi, socketCall, track, activityDir, controlDir, markersOf, markerDirOf, tempFilesUnder }
}

function fakeRecord(fx, id, meta) {
  const dir = join(fx.activityDir, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    version: 1, id, startedAt: Date.now() - 60_000, project: fx.root, agent: null,
    policy: 'balanced', network: 'open', sources: { net: false, exec: false, files: false, changes: false },
    ...meta,
  }))
  writeFileSync(join(dir, 'events.jsonl'), '')
  return dir
}

test('1. six sessions started at the same instant each get their own record, socket and listing', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project', { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  // All six spawns are issued before any waiting: same second, same state dir.
  const sessions = Array.from({ length: 6 }, (_, i) => fx.startSession(proj, `echo x >> src/runs-${i}; sleep 60`))
  const ctx = () => sessions.map(s => `pid ${s.pid}:\n${s.stderr}`).join('\n---\n')

  const listed = await until(() => {
    const view = fx.statusJson(proj)
    return view.sessions.length === 6 && view.sessions.every(s => s.state === 'running') ? view : null
  }, 'status to list six running sessions', 60_000, ctx)
  const ids = listed.sessions.map(s => s.id)
  assert.equal(new Set(ids).size, 6, `session ids are not distinct: ${ids}`)
  assert.deepEqual(new Set(listed.sessions.map(s => s.pid)), new Set(sessions.map(s => s.pid)), 'status pids are the six outer processes')

  for (const session of sessions) {
    const view = listed.sessions.find(s => s.pid === session.pid)
    assert.ok(view, `no record for pid ${session.pid}`)
    const dir = join(fx.activityDir, view.id)
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8'))
    assert.equal(meta.id, view.id)
    assert.equal(meta.pid, session.pid, 'each record carries its own pid')
    assert.equal(meta.project, proj)
    for (const line of readFileSync(join(dir, 'events.jsonl'), 'utf-8').split('\n').filter(Boolean)) {
      assert.doesNotThrow(() => JSON.parse(line), `corrupt event line in ${view.id}`)
    }
    // The control page starts once the first session is spawned, so the record can list a session as running a moment
    // before its socket exists: wait for the socket instead of reading it the instant the listing appears.
    await until(() => existsSync(join(fx.controlDir, `${session.pid}.sock`)) ? true : null, `a control socket for pid ${session.pid}`, 30_000, ctx)
    assert.doesNotMatch(session.stderr, /activity recording is off|EADDRINUSE|Error:|[^a-z]error|warning:/i, `pid ${session.pid} stderr:\n${session.stderr}`)
  }

  const ui = fx.startUi(proj)
  const creds = await ui.ready
  const dash = await until(async () => {
    const res = await ui.api('/api/sessions', undefined, creds)
    return res.status === 200 && res.body.sessions.filter(s => s.state === 'running').length === 6 ? res.body : null
  }, 'the dashboard to list six running sessions', 30_000, () => ui.text())
  assert.equal(dash.sessions.length, 6)
  ui.child.kill('SIGTERM')
  await ui.exited

  const stopped = fx.vajraSync(['stop', 'all'], proj)
  assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`)
  for (const session of sessions) await session.exited
  for (const session of sessions) {
    assert.equal(existsSync(join(fx.controlDir, `${session.pid}.sock`)), false, `control socket left for stopped pid ${session.pid}`)
  }
  assert.deepEqual(fx.tempFilesUnder(fx.state), [], 'temporary files were left in the state directory')
})

test('2. two no-policy sessions: a planted policy is judged by the writer, the sibling and the next starts', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project') // no .vajra.json
  const writer = fx.startSession(proj, `printf '%s' '${LOADABLE}' > .vajra.json; touch src/writer-planted; sleep 60`)
  const sibling = fx.startSession(proj, 'touch src/sibling-ready; sleep 60')
  const ctx = () => `writer:\n${writer.stderr}\n--- sibling:\n${sibling.stderr}`
  await until(() => existsSync(join(proj, 'src', 'writer-planted')) && existsSync(join(proj, 'src', 'sibling-ready')), 'both sessions running', 30_000, ctx)
  assert.equal(fx.markersOf(proj).length, 2, 'both no-policy sessions left a marker')

  // A third session starting now must set the writer's file aside before loading anything,
  // and must not clear either live session's marker.
  const third = fx.startSession(proj, 'touch src/third-ready; sleep 60')
  await until(() => existsSync(join(proj, 'src', 'third-ready')), 'the third session to run', 30_000, () => third.stderr)
  assert.match(third.stderr, /moved to \.vajra\.json\.untrusted-/, `third session stderr:\n${third.stderr}`)
  assert.equal(existsSync(join(proj, '.vajra.json')), false, 'the planted policy must not stay in place')
  assert.deepEqual(fx.markersOf(proj).length, 3, 'no live marker was cleared by the third start')
  const trusted = JSON.parse(readFileSync(join(fx.markerDirOf(proj), 'trusted.json'), 'utf-8'))
  assert.ok(Array.isArray(trusted), 'trusted.json is not corrupt')

  // The writer ends: its own end check finds nothing new, and the sibling's marker survives it.
  writer.child.kill('SIGTERM')
  await writer.exited
  await until(() => fx.markersOf(proj).length === 2, 'the writer marker to be removed', 15_000, ctx)
  assert.ok(fx.markersOf(proj).some(name => name.startsWith(`session-${sibling.pid}-`)), 'the sibling marker was cleared by the writer ending')
  assert.ok(fx.markersOf(proj).some(name => name.startsWith(`session-${third.pid}-`)), 'the third marker was cleared by the writer ending')

  // The sibling's next start (a restart) re-runs its command cleanly with no planted file about.
  const listed = fx.statusJson(proj)
  const siblingView = listed.sessions.find(s => s.pid === sibling.pid)
  assert.ok(siblingView, 'sibling is listed')
  const restarted = fx.vajraSync(['restart', siblingView.id], proj)
  assert.equal(restarted.status, 0, restarted.stderr)
  assert.equal(fx.markersOf(proj).length, 2, 'the sibling kept its marker across its restart')

  third.child.kill('SIGKILL')
  sibling.child.kill('SIGKILL')
  await Promise.all([third.exited, sibling.exited])

  // The trusted record written concurrently by two processes must not lose
  // updates: every hash either process recorded is still there.
  const program = `
    const { recordTrustedPolicy } = await import(${JSON.stringify(pathToFileURL(join(dist, 'guard', 'policy-trust.js')).href)})
    for (let i = 0; i < 8; i++) recordTrustedPolicy(${JSON.stringify(proj)}, ${JSON.stringify('text-') } + process.argv[1] + '-' + i, ${JSON.stringify(fx.env.XDG_STATE_HOME ? { XDG_STATE_HOME: fx.state } : {})})
  `
  const writers = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(tag => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, tag], { env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', code => resolve({ status: code, stderr }))
  })))
  for (const w of writers) assert.equal(w.status, 0, w.stderr)
  const hashes = JSON.parse(readFileSync(join(fx.markerDirOf(proj), 'trusted.json'), 'utf-8'))
  assert.ok(Array.isArray(hashes), 'trusted.json corrupt after concurrent writes')
  for (const tag of ['a', 'b', 'c', 'd', 'e', 'f']) {
    for (let i = 0; i < 8; i++) {
      const hash = createHash('sha256').update(`text-${tag}-${i}`).digest('hex')
      assert.ok(hashes.includes(hash), `trusted hash for ${tag}-${i} was lost to a concurrent write (${hashes.length} kept)`)
    }
  }
})

test('3. a policy edit through one session\'s control socket is seen by its siblings, and only a named restart picks it up', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project', { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  const tags = ['one', 'two', 'three']
  const sessions = tags.map(tag => fx.startSession(proj, `echo x >> src/runs-${tag}; sleep 60`, { name: `s-${tag}` }))
  const ctx = () => sessions.map(s => s.stderr).join('\n---\n')
  await until(() => tags.every(tag => existsSync(join(proj, 'src', `runs-${tag}`))), 'all three sessions running', 30_000, ctx)
  await until(() => sessions.every(s => existsSync(join(fx.controlDir, `${s.pid}.sock`))), 'all three control sockets', 30_000, ctx)

  // Edit via the FIRST session's own control socket.
  const edited = await fx.socketCall(sessions[0].pid, '/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false, create: false })
  assert.equal(edited.status, 200, JSON.stringify(edited.body))
  assert.match(readFileSync(join(proj, '.vajra.json'), 'utf-8'), /docs\//)

  const listed = await until(() => {
    const view = fx.statusJson(proj)
    const byName = Object.fromEntries(view.sessions.map(s => [s.name, s]))
    return byName['s-two']?.rulesChanged === true && byName['s-three']?.rulesChanged === true ? byName : null
  }, 'status to show rulesChanged for the two siblings', 30_000, ctx)

  const ui = fx.startUi(proj)
  await until(async () => {
    const res = await ui.api('/api/sessions')
    const byName = Object.fromEntries(res.body.sessions.map(s => [s.name, s]))
    return byName['s-two']?.rulesChanged === true && byName['s-three']?.rulesChanged === true ? byName : null
  }, 'the dashboard to show rulesChanged for the two siblings', 30_000, () => ui.text())
  ui.child.kill('SIGTERM')
  await ui.exited

  // Restarting one sibling by name picks the file up; the others are untouched.
  const result = fx.vajraSync(['restart', 's-two'], proj)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const runs = tag => readFileSync(join(proj, 'src', `runs-${tag}`), 'utf-8').split('\n').filter(Boolean).length
  await until(() => runs('two') === 2, 'the restarted sibling to run again', 30_000, ctx)
  await delay(700)
  assert.equal(runs('one'), 1, 'the first session was restarted too')
  assert.equal(runs('three'), 1, 'the third session was restarted too')
  assert.equal(sessions[1].child.exitCode, null, 'the restarted session is the same process')
  const after = fx.statusJson(proj)
  assert.equal(after.sessions.find(s => s.name === 's-two').rulesChanged, false, 'the restarted sibling still sees a change')
  assert.equal(after.sessions.find(s => s.name === 's-three').rulesChanged, true, 'the unrestarted sibling lost its rulesChanged')

  // No-argument restart in a project with several running sessions names them all.
  const ambiguous = fx.vajraSync(['restart'], proj)
  assert.equal(ambiguous.status, 1)
  assert.match(ambiguous.stderr, /more than one running session in this project/)
  for (const view of after.sessions) assert.ok(ambiguous.stderr.includes(view.id), `restart named only: ${ambiguous.stderr}`)
})

const ASKER = `
import net from 'node:net'
import { writeFileSync, appendFileSync } from 'node:fs'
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
for (;;) { writeFileSync('src/last', await ask()); appendFileSync('src/runs', 'x\\n'); await new Promise(r => setTimeout(r, 200)) }
`

test('4. Allow now on the dashboard changes only that session\'s allowlist, not its sibling project\'s', { skip: skipNet }, async t => {
  const fx = fixture(t)
  const policy = { version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }
  const projA = fx.project('project-a', policy)
  const projB = fx.project('project-b', policy)
  for (const proj of [projA, projB]) writeFileSync(join(proj, 'asker.mjs'), ASKER)
  const a = fx.startSession(projA, 'node asker.mjs')
  const b = fx.startSession(projB, 'node asker.mjs')
  const ctx = () => `A:\n${a.stderr}\n--- B:\n${b.stderr}`
  const last = proj => (existsSync(join(proj, 'src', 'last')) ? readFileSync(join(proj, 'src', 'last'), 'utf-8') : '')
  const runs = proj => (existsSync(join(proj, 'src', 'runs')) ? readFileSync(join(proj, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  await until(() => last(projA).startsWith('HTTP/1.1 403') && last(projB).startsWith('HTTP/1.1 403'), 'both proxies refusing', 60_000, ctx)

  const ui = fx.startUi(projA)
  await until(async () => {
    const res = await ui.api('/api/sessions')
    return res.body.sessions.length === 2 ? res.body : null
  }, 'the dashboard to list both sessions', 30_000, () => ui.text())
  const dash = await ui.api('/api/sessions')
  const viewA = dash.body.sessions.find(s => s.project === projA)
  const viewB = dash.body.sessions.find(s => s.project === projB)
  assert.ok(viewA && viewB, JSON.stringify(dash.body.sessions))

  const allowed = await ui.api(`/api/sessions/${viewA.id}/control/allow`, { host: 'later.test:443' })
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  assert.equal(allowed.body.live, true)

  await until(() => last(projA).startsWith('HTTP/1.1 502'), 'session A to be let through', 30_000, () => `A last: ${last(projA)}\n${ctx()}`)
  // B keeps asking and keeps being refused, and its policy file is unchanged.
  const bRuns = runs(projB)
  await until(() => runs(projB) > bRuns, 'session B to ask again', 15_000, ctx)
  assert.ok(last(projB).startsWith('HTTP/1.1 403'), `session B was let through too: ${last(projB)}`)
  assert.deepEqual(JSON.parse(readFileSync(join(projB, '.vajra.json'), 'utf-8')).network.allow, ['first.example:443'])
  assert.deepEqual(JSON.parse(readFileSync(join(projA, '.vajra.json'), 'utf-8')).network.allow, ['first.example:443', 'later.test:443'])
  ui.child.kill('SIGTERM')
  await ui.exited
})

test('5. stop all while sessions are starting and ending: no hang, no wrong signal, no stale sockets', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project', { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  const bystander = fx.track(spawn('sleep', ['60'], { env: fx.env, stdio: 'ignore' }))
  const long1 = fx.startSession(proj, 'touch src/ready-1; sleep 60')
  const long2 = fx.startSession(proj, 'touch src/ready-2; sleep 60')
  const short = fx.startSession(proj, 'touch src/ready-short; sleep 2')
  await until(() => ['ready-1', 'ready-2', 'ready-short'].every(name => existsSync(join(proj, 'src', name))), 'the three sessions to be running', 30_000)
  // A fourth session is starting at the same moment stop-all runs.
  const starting = fx.startSession(proj, 'touch src/ready-4; sleep 60')
  const began = Date.now()
  const stopped = fx.vajraSync(['stop', 'all'], proj)
  assert.ok(Date.now() - began < 60_000, 'stop all hung')
  assert.ok([0, 1].includes(stopped.status), `stop all exit code ${stopped.status}: ${stopped.stdout} ${stopped.stderr}`)
  const reported = [...stopped.stdout.matchAll(/session (\S+) \(process (\d+)\)/g)].map(m => ({ id: m[1], pid: Number(m[2]) }))
  for (const session of [long1, long2, short, starting]) {
    if (reported.some(r => r.pid === session.pid)) {
      assert.ok(await until(() => processGone(session.pid), `reported session ${session.pid} to be gone`, 15_000), 'a session stop-all claimed to stop is still there')
    }
  }
  assert.equal(processGone(bystander.pid), false, 'stop all signalled a process that is not a session')
  // Whatever is left running is ours and recorded; stop it by name and confirm the sweep.
  await short.exited.catch(() => {})
  const remaining = fx.statusJson(proj).sessions.filter(s => s.state === 'running')
  for (const view of remaining) {
    const one = fx.vajraSync(['stop', view.id], proj)
    assert.equal(one.status, 0, `${one.stdout}\n${one.stderr}`)
  }
  if (starting.child.exitCode === null && !processGone(starting.pid)) starting.child.kill('SIGKILL')
  await delay(300)
  // A fresh session's start sweeps the control directory.
  const fresh = fx.startSession(proj, 'touch src/ready-fresh; sleep 60')
  await until(() => existsSync(join(proj, 'src', 'ready-fresh')), 'the fresh session to run', 30_000, () => fresh.stderr)
  for (const session of [long1, long2, short, starting]) {
    assert.equal(existsSync(join(fx.controlDir, `${session.pid}.sock`)), false, `stale control socket left for pid ${session.pid}`)
  }
  assert.equal(processGone(bystander.pid), false, 'the bystander was signalled at some point')
  fresh.child.kill('SIGTERM')
  await fresh.exited
})

test('6. SIGKILLed sessions stay stale, their sockets are swept, and prune never removes a running session', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project', { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  const victim1 = fx.startSession(proj, 'touch src/ready-1; sleep 60')
  const victim2 = fx.startSession(proj, 'touch src/ready-2; sleep 60')
  const survivor = fx.startSession(proj, 'touch src/ready-3; sleep 60')
  await until(() => ['ready-1', 'ready-2', 'ready-3'].every(name => existsSync(join(proj, 'src', name))), 'all three sessions running', 30_000)
  const listed = fx.statusJson(proj)
  const idOf = pid => listed.sessions.find(s => s.pid === pid)?.id
  victim1.child.kill('SIGKILL')
  victim2.child.kill('SIGKILL')
  await Promise.all([victim1.exited, victim2.exited])
  await until(() => processGone(victim1.pid) && processGone(victim2.pid), 'the killed outer processes to be gone', 15_000)

  // A record naming a live process with the wrong start time (a reused pid) is not that session running.
  const sleeper = fx.track(spawn('sleep', ['60'], { env: fx.env, stdio: 'ignore' }))
  fakeRecord(fx, '20260101-000000-abcd', { pid: sleeper.pid, procStartTime: '1', project: proj })

  const view = fx.statusJson(proj)
  for (const pid of [victim1.pid, victim2.pid]) {
    assert.equal(view.sessions.find(s => s.pid === pid)?.state, 'stale', `killed session ${pid} is not stale`)
  }
  assert.equal(view.sessions.find(s => s.id === '20260101-000000-abcd')?.state, 'stale', 'a reused pid was shown as running')
  assert.equal(view.sessions.find(s => s.pid === survivor.pid)?.state, 'running')

  const stopped = fx.vajraSync(['stop', idOf(victim1.pid)], proj)
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /stale/)

  const ui = fx.startUi(proj)
  await until(async () => {
    const res = await ui.api('/api/sessions')
    const byId = Object.fromEntries(res.body.sessions.map(s => [s.id, s]))
    return byId[idOf(victim1.pid)]?.state === 'stale' && byId[idOf(victim2.pid)]?.state === 'stale' && byId[idOf(survivor.pid)]?.state === 'running' ? byId : null
  }, 'the dashboard to mark the killed sessions stale', 30_000, () => ui.text())
  ui.child.kill('SIGTERM')
  await ui.exited

  // Retention keeps the running session even at keep 0.
  const pruned = fx.vajraSync(['activity', 'prune', '--keep', '0'], proj)
  assert.equal(pruned.status, 0, `${pruned.stdout}\n${pruned.stderr}`)
  const survivorId = idOf(survivor.pid)
  assert.ok(existsSync(join(fx.activityDir, survivorId, 'meta.json')), 'prune removed a running session')

  // The next session's start sweeps the dead sessions' sockets.
  const fresh = fx.startSession(proj, 'touch src/ready-fresh; sleep 60')
  await until(() => existsSync(join(proj, 'src', 'ready-fresh')), 'the fresh session to run', 30_000, () => fresh.stderr)
  for (const pid of [victim1.pid, victim2.pid]) {
    assert.equal(existsSync(join(fx.controlDir, `${pid}.sock`)), false, `socket of killed session ${pid} was not swept`)
  }
  survivor.child.kill('SIGTERM')
  fresh.child.kill('SIGTERM')
  await Promise.all([survivor.exited, fresh.exited])
})

test('7. overload guard with three trees: only the main cause is acted on', async t => {
  // A fake /proc with three session trees. The host load is enormous; only tree A burns CPU.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-many-proc-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const line = (pid, name, ppid, { utime = 0, start = 1000, rssPages = 100 } = {}) =>
    `${pid} (${name}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${utime} 0 0 0 20 0 1 0 ${start} 1000000 ${rssPages} 0 0 0`
  const writeProc = (pid, name, ppid, opts) => {
    mkdirSync(join(root, String(pid)), { recursive: true })
    writeFileSync(join(root, String(pid), 'stat'), line(pid, name, ppid, opts))
    writeFileSync(join(root, String(pid), 'cmdline'), `${name}\0`)
  }
  const chain = (base, hogTicks) => {
    writeProc(base, 'bwrap', 1, {})
    writeProc(base + 1, 'node', base, {})
    writeProc(base + 2, 'sh', base + 1, {})
    writeProc(base + 3, 'agent', base + 2, {})
    writeProc(base + 4, 'hog', base + 3, { utime: hogTicks })
    return { rootPid: base, hogPid: base + 4, protectedSet: new Set([base, base + 1, base + 2, base + 3]) }
  }
  const trees = [chain(100, 0), chain(200, 0), chain(300, 0)]
  writeFileSync(join(root, 'loadavg'), '999.00 900.00 800.00 1/200 999')
  writeFileSync(join(root, 'meminfo'), 'MemTotal:       16000000 kB\nMemAvailable:    14000000 kB\n')

  const guards = trees.map(tree => {
    const record = { events: [], kills: [], stops: [] }
    const stop = startOverloadGuard({
      rootPid: tree.rootPid, procRoot: root, intervalMs: 10,
      limits: { loadWarn: 0.1, loadHard: 1, graceMs: 60, contributionMin: 0.25 },
      protectedPids: () => tree.protectedSet,
      onEvent: (event, text) => record.events.push({ event, text }),
      onStop: reason => record.stops.push(reason),
      kill: (pid, signal) => record.kills.push([pid, signal]),
    })
    t.after(stop)
    return { tree, record }
  })

  // Tree A's hog burns CPU: its ticks climb every few milliseconds.
  let ticks = 0
  const burner = setInterval(() => {
    ticks += 30
    writeFileSync(join(root, String(trees[0].hogPid), 'stat'), line(trees[0].hogPid, 'hog', trees[0].rootPid + 3, { utime: ticks }))
  }, 5)
  t.after(() => clearInterval(burner))

  await until(() => guards[0].record.events.some(x => x.event.type === 'act'), 'tree A to be acted on', 15_000)
  await delay(400)

  const a = guards[0].record
  const acted = a.events.find(x => x.event.type === 'act')
  assert.ok(acted, 'tree A was never acted on')
  assert.equal(acted.event.victim.pid, trees[0].hogPid, `wrong victim in A: ${JSON.stringify(acted.event.victim)}`)
  assert.ok(a.kills.length > 0 && a.kills.every(([pid]) => pid === trees[0].hogPid || pid >= trees[0].rootPid && pid < trees[0].rootPid + 10), 'A signalled outside its tree')
  for (const pid of trees[0].protectedSet) assert.ok(!a.kills.some(([k]) => k === pid), `A signalled a protected pid ${pid}`)

  for (const { record } of guards.slice(1)) {
    assert.deepEqual(record.kills, [], 'an innocent session was signalled')
    assert.deepEqual(record.stops, [], 'an innocent session was stopped')
    assert.ok(!record.events.some(x => x.event.type === 'act' || x.event.type === 'stop'), 'an innocent session was acted on')
    assert.ok(record.events.some(x => x.event.type === 'warn'), 'an innocent session was not even warned')
  }
})

test('8. the dashboard over a hundred records answers fast, and corrupt records are skipped, not 500s', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const proj = fx.project('project')
  const stamp = (n) => `20260101-0000${String(n).padStart(2, '0')}-00${n.toString(16).padStart(2, '0')}`
  for (let i = 0; i < 100; i++) {
    fakeRecord(fx, stamp(i), {
      pid: 999999, project: proj, startedAt: Date.now() - (100 - i) * 1000,
      endedAt: Date.now() - (100 - i) * 1000 + 500, exitCode: 0,
      sources: { net: true, exec: true, files: true, changes: true },
    })
  }
  // One corrupt meta, and one half-written events file on an otherwise valid record.
  const corruptDir = join(fx.activityDir, '20260101-000100-fffe')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'meta.json'), '{"version":1,"id":"20260101-000100-fffe",')
  writeFileSync(join(corruptDir, 'events.jsonl'), '')
  const tornId = stamp(99)
  writeFileSync(join(fx.activityDir, tornId, 'events.jsonl'),
    '{"kind":"note","t":1,"text":"kept"}\n{"kind":"net","t":2,"host":"x.test","port":443,"outcome":"denied"}\n{"kind":"exec","t":3,"argv":["sleep"')
  writeFileSync(join(fx.activityDir, tornId, 'baseline.json'), 'not json{')

  const ui = fx.startUi(proj)
  const creds = await ui.ready
  const began = Date.now()
  const res = await ui.api('/api/sessions', undefined, creds)
  const elapsed = Date.now() - began
  assert.equal(res.status, 200, JSON.stringify(res.body))
  // 10 s, not 1 s: the bound catches a pathological listing (per-record
  // process spawns and the like), but a loaded machine can spend a second
  // merely scheduling this request, and that says nothing about the listing.
  assert.ok(elapsed < 10_000, `GET /api/sessions took ${elapsed} ms over 100 records`)
  assert.equal(res.body.sessions.length, 100, 'the listing is not capped at 100')
  assert.equal(res.body.truncated, false, 'exactly 100 valid records is not truncated (the corrupt one is skipped)')
  assert.ok(!res.body.sessions.some(s => s.id === '20260101-000100-fffe'), 'the corrupt record was listed')

  const detail = await ui.api(`/api/sessions/${tornId}`, undefined, creds)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.ok(detail.body.notes.includes('kept'), 'the valid events before the tear were lost')
  const corrupt = await ui.api('/api/sessions/20260101-000100-fffe', undefined, creds)
  assert.equal(corrupt.status, 404, 'a corrupt-meta session answered as if it existed')
  ui.child.kill('SIGTERM')
  await ui.exited
})

test('9. two dashboards started at the same instant: exactly one wins and the record stays intact', async t => {
  for (let round = 0; round < 3; round++) {
    const fx = fixture(t)
    const proj = fx.project('project')
    const uiFile = join(fx.state, 'vajra', 'ui.json')
    const spawnUi = () => {
      const child = fx.track(spawn(process.execPath, [cli, 'ui'], { cwd: proj, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] }))
      const record = { child, text: '', exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) }
      child.stdout.on('data', chunk => { record.text += chunk })
      child.stderr.on('data', chunk => { record.text += chunk })
      return record
    }
    const pair = [spawnUi(), spawnUi()]
    const winner = await until(() => {
      const started = pair.filter(u => /vajra: dashboard: http:\/\/127\.0\.0\.1:\d+\/#/.test(u.text))
      const reported = pair.filter(u => /already running/.test(u.text))
      return started.length === 1 && reported.length === 1 ? { started, reported } : null
    }, `round ${round}: one dashboard to win and the other to report it`, 20_000, () => pair.map(u => u.text).join('\n---\n'))
    const loserExit = await Promise.race([winner.reported[0].exited, delay(10_000).then(() => null)])
    assert.ok(loserExit !== null, 'the losing dashboard did not exit')
    assert.equal(loserExit.code, 0, `the losing dashboard exited ${loserExit.code}: ${winner.reported[0].text}`)
    const record = JSON.parse(readFileSync(uiFile, 'utf-8'))
    assert.equal(record.pid, winner.started[0].child.pid, 'ui.json does not name the winner')
    assert.equal(record.procStartTime, procStartTime(record.pid))
    const page = await fetch(`http://127.0.0.1:${record.port}/`)
    assert.equal(page.status, 200)
    await page.text()
    assert.deepEqual(fx.tempFilesUnder(fx.state), [], 'dashboard staging files were left behind')
    winner.started[0].child.kill('SIGTERM')
    await winner.started[0].exited
    assert.equal(existsSync(uiFile), false, 'ui.json was left behind by the winner')
    assert.ok(statSync(fx.state).isDirectory())
  }
})
