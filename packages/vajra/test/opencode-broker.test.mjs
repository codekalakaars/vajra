import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'

/**
 * `vajra opencode-broker`: routing by directory to confined per-directory
 * `opencode serve` children (docs/t3-opencode-per-thread.md). Children are
 * a fake `opencode` on a throwaway PATH that records its cwd/args and
 * implements just the endpoints the broker routes; the confinement itself
 * is real bubblewrap, so view-dependent tests skip the way the other view
 * tests do. Everything runs in a throwaway HOME on own loopback ports.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipView = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const brokerProxy = await import(pathToFileURL(join(dist, 'cli', 'opencode-broker-proxy.js')).href)

const BROKER_PASSWORD = 'broker-secret-for-test-123'

const FAKE_OPENCODE = `#!/usr/bin/env node
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const crypto = require('node:crypto')
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const dataHome = process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local/share')
const stateDir = path.join(dataHome, 'opencode')
fs.mkdirSync(stateDir, { recursive: true })
const logFile = path.join(stateDir, 'fake-opencode-log.jsonl')
const sessionsFile = path.join(stateDir, 'fake-sessions.json')
const shellFile = path.join(stateDir, 'fake-shell.json')
const ptysFile = path.join(stateDir, 'fake-ptys.json')
function log(obj) { try { fs.appendFileSync(logFile, JSON.stringify(obj) + '\\n') } catch {} }
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback } }
function writeJson(file, value) {
  // Write to a per-process temp file and rename, so a reader in the other
  // fake child never observes a truncated file while this one is writing.
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}
// The session/shell/pty state files are shared by every fake child the
// broker starts, and each update is a read-modify-write: without a lock two
// children whose requests happen to overlap lose one another's updates. The
// failures that causes are timing-dependent, so they look like flakes.
function updateJson(file, fallback, mutate) {
  const lockDir = file + '.lock'
  let locked = false
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try { fs.mkdirSync(lockDir); locked = true; break } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) }
  }
  try {
    const value = readJson(file, fallback)
    mutate(value)
    writeJson(file, value)
    return value
  } finally {
    if (locked) { try { fs.rmdirSync(lockDir) } catch {} }
  }
}
const mySessions = new Map()
const sseClients = new Set()
let counter = 0
function emit(obj) { for (const res of sseClients) { try { res.write('data: ' + JSON.stringify(obj) + '\\n\\n') } catch {} } }
log({ type: 'spawn', port, pid: process.pid, cwd: process.cwd(), argv: args, passwordSet: Boolean(process.env.OPENCODE_PASSWORD), displaySet: Boolean(process.env.DISPLAY) })
process.on('SIGTERM', () => { log({ type: 'exit', port, signal: 'SIGTERM' }); process.exit(0) })
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}
function authed(req) {
  const h = req.headers.authorization || ''
  if (!/^Basic /i.test(h)) return false
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf-8')
  return decoded === 'opencode:' + (process.env.OPENCODE_PASSWORD || '')
}
function locationOf(req, url) {
  return url.searchParams.get('location[directory]') || (req.headers['x-opencode-directory'] ? decodeURIComponent(req.headers['x-opencode-directory']) : null) || process.cwd()
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  log({ type: 'request', port, cwd: process.cwd(), method: req.method, url: req.url })
  if (!authed(req)) return sendJson(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' })
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf-8')
    let body = {}
    try { body = text ? JSON.parse(text) : {} } catch {}
    const send = () => {
      if (url.pathname === '/__fake/exit') { sendJson(res, 200, { ok: true }); setTimeout(() => process.exit(3), 20); return }
      if (url.pathname === '/api/info') return sendJson(res, 200, { version: '2.5.1', pid: process.pid, hostname: 'fake', urls: ['http://127.0.0.1:' + port] })
      if (url.pathname === '/api/event') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write('data: ' + JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: {}, port }) + '\\n\\n')
        sseClients.add(res)
        const timer = setInterval(() => { try { res.write(': heartbeat\\n\\n') } catch {} }, 200)
        res.on('close', () => { clearInterval(timer); sseClients.delete(res) })
        return
      }
      if (url.pathname === '/api/session/active') {
        const data = {}
        for (const id of mySessions.keys()) data[id] = { status: 'running' }
        return sendJson(res, 200, { data })
      }
      if (url.pathname === '/api/location') {
        const directory = locationOf(req, url)
        return sendJson(res, 200, { directory, project: { id: 'proj', directory, canonical: directory } })
      }
      if (['/api/provider', '/api/model', '/api/agent', '/api/skill', '/api/command'].includes(url.pathname)) {
        return sendJson(res, 200, { location: { directory: locationOf(req, url) }, data: [] })
      }
      if (url.pathname === '/api/session' && req.method === 'POST') {
        const directory = (body.location && body.location.directory) || process.cwd()
        const id = 'ses_fake' + port + '_' + (++counter)
        const sessions = updateJson(sessionsFile, {}, all => { all[id] = { id, location: { directory } } })
        mySessions.set(id, sessions[id])
        log({ type: 'session-create', port, cwd: process.cwd(), location: directory, id })
        emit({ id: 'evt_' + id, type: 'session.created', data: { sessionID: id }, port, location: { directory } })
        return sendJson(res, 200, { data: sessions[id] })
      }
      if (url.pathname === '/api/session' && req.method === 'GET') {
        const sessions = readJson(sessionsFile, {})
        let all = Object.values(sessions)
        const dir = url.searchParams.get('directory')
        if (dir) all = all.filter(s => s.location.directory === dir)
        return sendJson(res, 200, { data: all, cursor: {} })
      }
      const sessionMatch = /^\\/api\\/session\\/([^/]+)(\\/.*)?$/.exec(url.pathname)
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1])
        const sessions = readJson(sessionsFile, {})
        const sub = sessionMatch[2] || ''
        if (sub === '/prompt' && req.method === 'POST') {
          log({ type: 'prompt', port, cwd: process.cwd(), sessionID: id })
          if (!sessions[id]) return sendJson(res, 404, { message: 'no session' })
          return sendJson(res, 200, { data: { id: 'msg_fake', sessionID: id } })
        }
        if (sub === '/move' && req.method === 'POST') {
          if (!sessions[id]) return sendJson(res, 404, { message: 'no session' })
          updateJson(sessionsFile, {}, all => { if (all[id]) all[id].location.directory = body.directory })
          log({ type: 'session-move', port, cwd: process.cwd(), sessionID: id, directory: body.directory })
          res.writeHead(204); return res.end()
        }
        if (sub === '' && req.method === 'GET') {
          if (!sessions[id]) return sendJson(res, 404, { _tag: 'SessionNotFoundError', message: 'not found' })
          return sendJson(res, 200, { data: sessions[id] })
        }
        if (sub === '' && req.method === 'PATCH') {
          if (!sessions[id]) return sendJson(res, 404, { message: 'no session' })
          if (body.title) updateJson(sessionsFile, {}, all => { if (all[id] && body.title) all[id].title = body.title })
          res.writeHead(204); return res.end()
        }
        if (sub === '' && req.method === 'DELETE') {
          updateJson(sessionsFile, {}, all => { delete all[id] }); mySessions.delete(id)
          res.writeHead(204); return res.end()
        }
        if (!sessions[id]) return sendJson(res, 404, { message: 'no session' })
        return sendJson(res, 200, { data: [] })
      }
      if (url.pathname === '/api/shell' && req.method === 'POST') {
        const directory = locationOf(req, url)
        let output = ''
        try {
          output = cp.execFileSync('/bin/bash', ['-c', String(body.command || '')], { cwd: body.cwd || directory, timeout: 5000, encoding: 'utf8' })
        } catch (e) { output = String(e.stdout || '') + String(e.stderr || '') }
        const id = 'sh_fake' + port + '_' + (++counter)
        updateJson(shellFile, {}, all => { all[id] = { output, location: directory } })
        log({ type: 'shell', port, cwd: process.cwd(), command: String(body.command || '') })
        return sendJson(res, 200, { location: { directory }, data: { id, status: 'completed', command: body.command, cwd: body.cwd || directory } })
      }
      const shellOut = /^\\/api\\/shell\\/([^/]+)\\/output$/.exec(url.pathname)
      if (shellOut && req.method === 'GET') {
        const shells = readJson(shellFile, {})
        const entry = shells[decodeURIComponent(shellOut[1])] || { output: '', location: process.cwd() }
        return sendJson(res, 200, { location: { directory: entry.location }, data: { output: entry.output, cursor: entry.output.length, size: entry.output.length, truncated: false } })
      }
      if (url.pathname === '/api/pty' && req.method === 'POST') {
        const directory = locationOf(req, url)
        const id = 'pty_fake' + port + '_' + (++counter)
        const ptys = updateJson(ptysFile, {}, all => { all[id] = { id, location: { directory } } })
        return sendJson(res, 200, { location: { directory }, data: ptys[id] })
      }
      return sendJson(res, 404, { message: 'fake: unhandled ' + req.method + ' ' + url.pathname })
    }
    send()
  })
})
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'] || 'dGhlIHNhbXBsZSBub25jZQ=='
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
  log({ type: 'upgrade', port, cwd: process.cwd(), url: req.url })
  socket.on('data', d => socket.write(d))
})
server.listen(port, '127.0.0.1')
`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-opencode-broker-')))
  // One cleanup hook for the whole fixture, registered once, here. Hooks run
  // in registration order and a hook that throws skips every later hook, so
  // the old shape (an rmSync hook registered first, broker stops registered
  // as each broker started) removed the tree while the broker tree was still
  // alive writing into it: rmSync threw ENOTEMPTY, the stop hooks never ran,
  // and the leaked broker kept this file's process alive at 0% CPU forever
  // (the per-test timeout cannot cover a file whose tests are done but whose
  // leaked handles keep the event loop open; the runner then waits on the
  // file process with no deadline). This hook instead destroys tracked
  // sockets, stops every broker this fixture started, closes tracked
  // servers, and only then removes the tree with retries — and it attempts
  // every step even when an earlier one failed, reporting them together.
  const liveHandles = new Set()
  const disposables = []
  const brokers = new Set()
  const trackSocket = handle => {
    liveHandles.add(handle)
    handle.once?.('close', () => liveHandles.delete(handle))
    return handle
  }
  const trackDisposable = fn => { disposables.push(fn) }
  let cleanupPromise = null
  const cleanup = () => cleanupPromise ??= (async () => {
    const errors = []
    const step = async (name, fn) => {
      try { await fn() } catch (e) { errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`) }
    }
    await step('closing client sockets', async () => {
      for (const handle of liveHandles) { try { handle.destroy() } catch { /* already gone */ } }
      liveHandles.clear()
    })
    await step('stopping brokers', async () => {
      const results = await Promise.allSettled([...brokers].map(broker => broker.stop()))
      const failed = results.filter(r => r.status === 'rejected')
      if (failed.length > 0) throw new Error(failed.map(r => r.reason.message).join('; '))
    })
    for (const fn of disposables.splice(0)) await step('closing a fixture server', fn)
    await step('removing the fixture tree', () => removeTree(root))
    if (errors.length > 0) throw new Error(`fixture cleanup failed: ${errors.join('; ')}`)
  })()
  t.after(cleanup)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  const projects = join(root, 'projects')
  const projA = join(projects, 'projA')
  const projB = join(projects, 'projB')
  for (const dir of [
    home, bin, temp, projA, projB,
    join(home, '.config', 'opencode'), join(home, '.local', 'share', 'opencode'),
    join(home, '.local', 'state', 'opencode'), join(home, '.cache', 'opencode'),
  ]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(projA, 'sentinelA.txt'), 'SECRET_A\n')
  writeFileSync(join(projB, 'sentinelB.txt'), 'SECRET_B\n')
  const fake = join(bin, 'opencode')
  writeFileSync(fake, FAKE_OPENCODE)
  chmodSync(fake, 0o755)

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    [ 'VAJRA_BROKER_TEST_PW' ]: BROKER_PASSWORD,
  }
  delete env.OPENCODE_PASSWORD
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.VAJRA_HEADLESS
  // Unset, not emptied: a process started by a test must never inherit a
  // display from the developer's session, and an empty string would still
  // be a present variable for anything that checks presence rather than truthiness.
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY

  const fakeLogFile = join(home, '.local', 'share', 'opencode', 'fake-opencode-log.jsonl')
  const fakeLog = () => {
    if (!existsSync(fakeLogFile)) return []
    // Every fake child appends to this one file, so a reader can observe a
    // partially written last line. Skipping an unparseable line treats it as
    // not written yet; the polling waits re-read until it is complete.
    return readFileSync(fakeLogFile, 'utf-8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  }

  const api = (port, path, { method = 'GET', auth = true, headers = {}, body = undefined } = {}) => new Promise((resolveCall, rejectCall) => {
    const h = { ...headers }
    if (auth) h.authorization = `Basic ${Buffer.from(`opencode:${BROKER_PASSWORD}`).toString('base64')}`
    let payload
    if (body !== undefined) {
      payload = JSON.stringify(body)
      h['content-type'] = 'application/json'
      h['content-length'] = Buffer.byteLength(payload)
    }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: h, timeout: 15000 }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolveCall({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf-8') }))
      // Without this a response stream that errors mid-body leaves the
      // promise unsettled until the socket timeout happens to fire.
      res.on('error', rejectCall)
    })
    req.on('error', rejectCall)
    req.on('timeout', () => req.destroy(new Error(`broker request timed out after 15s: ${method} ${path} (port ${port})`)))
    if (payload) req.write(payload)
    req.end()
  })

  // One process from /proc, or null when it is gone or a zombie (a zombie
  // has nothing left to kill). `start` is the field-22 start time: pid plus
  // start time identifies one process for its whole life, so a recycled pid
  // is never mistaken for the process we recorded.
  function procInfo(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (rest[0] === 'Z' || rest[0] === 'X') return null
      return { pid, state: rest[0], ppid: Number(rest[1]), pgrp: Number(rest[2]), start: rest[19] }
    } catch { return null }
  }

  async function startBroker({ idleTimeout = 300, extraArgs = [] } = {}) {
    // detached: the broker leads its own process group (pgid == its pid), so
    // teardown can signal exactly the group this fixture started — the
    // broker, its `vajra run` children, bubblewrap and the fake — and never
    // this test file's group, the machine's real `opencode serve`, or a T3
    // app, which all live in other groups. Pids are additionally only ever
    // signalled after a fresh /proc read matches pid + start time.
    const child = spawn(process.execPath, [
      cli, 'opencode-broker', '--listen', '127.0.0.1:0',
      '--root', projects, '--password-env', 'VAJRA_BROKER_TEST_PW',
      '--idle-timeout', String(idleTimeout), ...extraArgs,
    ], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let output = ''
    child.stdout.on('data', c => { output += c.toString() })
    child.stderr.on('data', c => { output += c.toString() })
    let spawnError = null
    child.once('error', e => { spawnError = e })
    const exitPromise = new Promise(r => {
      child.once('exit', () => r())
      child.once('error', () => r())
    })
    // Every descendant pid seen under this broker, with its start time. The
    // broker's children are `vajra run` processes whose own children must
    // all be gone before the fixture directory is removed, or they outlive
    // the test holding ports. Recording across scans matters: once an
    // intermediate parent dies its children are reparented and a later tree
    // scan cannot see them, but the recorded pid + start time still can.
    const seen = new Map()
    let groupVerified = false
    const recordDescendants = () => {
      if (child.pid === undefined) return []
      const leader = procInfo(child.pid)
      if (leader !== null && leader.pgrp === child.pid) groupVerified = true
      const childrenOf = new Map()
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue
        const info = procInfo(Number(entry))
        if (info === null) continue
        const siblings = childrenOf.get(info.ppid) ?? []
        siblings.push(info)
        childrenOf.set(info.ppid, siblings)
      }
      const found = []
      const queue = [child.pid]
      while (queue.length > 0) {
        for (const info of childrenOf.get(queue.shift()) ?? []) {
          if (info.pid === child.pid) continue
          found.push(info)
          seen.set(info.pid, { pid: info.pid, start: info.start })
          queue.push(info.pid)
        }
      }
      return found
    }
    const aliveEntries = () => [...seen.values()].filter(entry => procInfo(entry.pid)?.start === entry.start)
    const anythingAlive = () => {
      if (spawnError !== null) return false
      const brokerAlive = child.pid !== undefined && child.exitCode === null && child.signalCode === null
      return brokerAlive || recordDescendants().length > 0 || aliveEntries().length > 0
    }
    const signalEntry = (entry, signal) => {
      // Re-read before signalling: only the exact process recorded (same
      // pid, same start time) is ever signalled.
      if (procInfo(entry.pid)?.start !== entry.start) return
      try { process.kill(entry.pid, signal) } catch { /* already gone */ }
    }
    const signalGroup = signal => {
      // The group is signalled only after /proc showed the broker leading
      // it (pgrp == pid, from the detached spawn above). -pid can then only
      // name this broker's own group, whose members keep the pgid even
      // after the leader dies and they are reparented.
      if (!groupVerified) return
      try { process.kill(-child.pid, signal) } catch { /* group already gone */ }
    }
    // Idempotent and memoized: the fixture cleanup, an explicit test call
    // and a failed startup may all ask, concurrently or in sequence.
    let stopPromise = null
    const stop = () => stopPromise ??= (async () => {
      if (child.pid === undefined || spawnError !== null) return
      const pid = child.pid
      if (!anythingAlive()) return
      // Poll /proc until nothing we started is left, re-scanning and
      // re-signalling each pass so a child spawned or reparented mid-stop
      // is caught too. Every wait is a ref'd poll on an observable
      // condition (what is alive in /proc), bounded by one overall
      // deadline — never a race against an unref'd timer that a quiet
      // event loop can simply drop.
      const sweep = signal => {
        recordDescendants()
        signalGroup(signal)
        if (!groupVerified) { try { child.kill(signal) } catch { /* already gone */ } }
        for (const entry of aliveEntries()) signalEntry(entry, signal)
      }
      const runPhase = async (signal, phaseDeadline) => {
        sweep(signal)
        while (Date.now() < phaseDeadline && anythingAlive()) {
          await delay(50)
          sweep(signal)
        }
      }
      // Teardown must be fast and leave nothing behind. A graceful SIGTERM
      // to the broker alone costs its full 3 s child-stop grace on every
      // test, because a `vajra run` child does not exit promptly after the
      // confined fake does; that graceful path is asserted by the dedicated
      // SIGTERM test. Here the whole group gets SIGTERM (broker, vajra run,
      // bubblewrap, fake each hear it directly), with a short grace for a
      // clean close before escalating to SIGKILL on the same group and on
      // every recorded pid.
      const deadline = Date.now() + 20_000
      await runPhase('SIGTERM', Math.min(deadline, Date.now() + 1500))
      if (anythingAlive()) await runPhase('SIGKILL', deadline)
      if (anythingAlive()) {
        const survivors = [...recordDescendants(), ...aliveEntries()]
        throw new Error(
          `broker ${pid} did not stop within 20s; survivors: ` +
          survivors.map(entry => entry.pid).join(', ') + `\nbroker output tail: ${output.slice(-2000)}`,
        )
      }
      await Promise.race([exitPromise, delay(1000)])
    })()
    // Registered with the fixture before the port is awaited: if startup
    // fails, the broker is still stopped (by the fixture's one cleanup
    // hook) instead of leaking into the rest of the suite.
    brokers.add({ child, stop })
    const port = await new Promise((resolvePort, rejectPort) => {
      const timer = setTimeout(() => {
        rejectPort(new Error(`broker did not start within 30s; output so far: ${output.trim() || '(none)'}`))
      }, 30000)
      const check = () => {
        const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)
        if (match) { clearTimeout(timer); resolvePort(Number(match[1])) }
      }
      child.stderr.on('data', check)
      child.stdout.on('data', check)
      exitPromise.then(() => {
        if (!/listening on/.test(output)) {
          clearTimeout(timer)
          rejectPort(new Error(`broker exited early (code ${child.exitCode}, signal ${child.signalCode}${spawnError ? `, spawn error: ${spawnError.message}` : ''}); output: ${output.trim() || '(none)'}`))
        }
      })
    }).catch(async error => {
      await stop()
      throw error
    })
    return { child, port, output: () => output, stop, exitPromise }
  }

  return { root, home, bin, projects, projA, projB, env, api, fakeLog, startBroker, trackSocket, trackDisposable }
}

async function waitFor(predicate, what, timeoutMs = 15000, context = undefined) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    // A predicate that throws (a half-read log line, a file that does not
    // exist yet) means "not yet", not failure: only the deadline decides.
    try {
      const value = predicate()
      if (value) return value
    } catch (e) {
      lastError = e
    }
    await delay(100)
  }
  assert.fail(
    `timed out after ${timeoutMs}ms waiting for ${what}` +
    (lastError ? ` (last predicate error: ${lastError.message})` : '') +
    (context ? `\n${context()}` : ''),
  )
}

/** Wait until nothing answers on a loopback port: the listening process is gone. */
async function waitForPortClosed(port, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const closed = await new Promise(resolve => {
      const socket = netConnect(port, '127.0.0.1', () => { socket.destroy(); resolve(false) })
      socket.on('error', () => resolve(true))
      socket.setTimeout(1000, () => { socket.destroy(); resolve(false) })
    })
    if (closed) return
    await delay(100)
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for ${what} (port ${port} still accepts connections)`)
}

test('broker proxy: auth comparison is exact and user is pinned', () => {
  const header = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
  assert.equal(brokerProxy.basicAuthOk(header('opencode', 's3cret'), 's3cret'), true)
  assert.equal(brokerProxy.basicAuthOk(header('opencode', 'wrong'), 's3cret'), false)
  assert.equal(brokerProxy.basicAuthOk(header('other', 's3cret'), 's3cret'), false)
  assert.equal(brokerProxy.basicAuthOk(header('', 's3cret'), 's3cret'), false)
  assert.equal(brokerProxy.basicAuthOk(undefined, 's3cret'), false)
  assert.equal(brokerProxy.basicAuthOk('Bearer abc', 's3cret'), false)
  assert.equal(brokerProxy.basicAuthOk(header('opencode', 's3cret-longer-guess'), 's3cret'), false)
})

test('broker proxy: directory validation refuses home, root, system, outside, and symlink escapes', (t) => {
  const f = fixture(t)
  const { validateBrokerDirectory } = brokerProxy
  assert.equal(validateBrokerDirectory(f.projA, [f.projects], f.env), f.projA)
  assert.equal(validateBrokerDirectory(f.projects, [f.projects], f.env), f.projects)
  for (const bad of [f.home, '/', '/usr', '/etc', join(f.root, 'elsewhere')]) {
    mkdirSync(join(f.root, 'elsewhere'), { recursive: true })
    assert.throws(() => validateBrokerDirectory(bad, [f.projects], f.env), /refusing|outside/, `${bad} must be refused`)
  }
  // A symlink inside the root pointing outside must not escape it.
  const outside = join(f.root, 'elsewhere')
  const link = join(f.projects, 'escape-link')
  symlinkSync(outside, link)
  assert.throws(() => validateBrokerDirectory(link, [f.projects], f.env), /outside/)
  assert.throws(() => validateBrokerDirectory(join(f.projects, 'nope'), [f.projects], f.env), /does not exist/)
})

test('broker cli: non-loopback listen, missing root, and missing password are refused before anything starts', (t) => {
  const f = fixture(t)
  const runBroker = (args, envExtra = {}) => spawnSync(process.execPath, [cli, 'opencode-broker', ...args], {
    cwd: f.root, env: { ...f.env, ...envExtra }, encoding: 'utf-8', timeout: 30000,
  })
  const nonLoopback = runBroker(['--listen', '0.0.0.0:4096', '--root', f.projects])
  assert.equal(nonLoopback.status, 125)
  assert.match(nonLoopback.stderr, /non-loopback/)

  const noRoot = runBroker(['--root', f.projects].slice(0, 0).concat(['--listen', '127.0.0.1:0']))
  assert.equal(noRoot.status, 125)
  assert.match(noRoot.stderr, /at least one --root/)

  const envNoPw = { ...f.env }
  delete envNoPw.VAJRA_BROKER_TEST_PW
  const noPw = spawnSync(process.execPath, [cli, 'opencode-broker', '--listen', '127.0.0.1:0', '--root', f.projects, '--password-env', 'VAJRA_BROKER_TEST_PW'], {
    cwd: f.root, env: envNoPw, encoding: 'utf-8', timeout: 30000,
  })
  assert.equal(noPw.status, 125)
  assert.match(noPw.stderr, /not set or is empty/)
  assert.doesNotMatch(`${noPw.stdout}${noPw.stderr}`, /broker-secret/)
})

test('broker: routing by body, query, header, and session id; merged events and active; root guard', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const broker = await f.startBroker()

  // Auth is required, with the pinned user name.
  assert.equal((await f.api(broker.port, '/api/info', { auth: false })).status, 401)
  assert.equal((await f.api(broker.port, '/api/info', { headers: { authorization: `Basic ${Buffer.from('opencode:nope').toString('base64')}` }, auth: false })).status, 401)
  const info = await f.api(broker.port, '/api/info')
  assert.equal(info.status, 200)
  assert.equal(JSON.parse(info.text).version, '2.5.1')

  // Create sessions: the directory travels in the body for create.
  const createA = await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  assert.equal(createA.status, 200, createA.text)
  const sessionA = JSON.parse(createA.text).data
  assert.equal(sessionA.location.directory, f.projA)
  const createB = await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projB } } })
  const sessionB = JSON.parse(createB.text).data
  assert.equal(sessionB.location.directory, f.projB)

  const creates = f.fakeLog().filter(e => e.type === 'session-create')
  const portA = creates.find(e => e.id === sessionA.id)?.port
  const portB = creates.find(e => e.id === sessionB.id)?.port
  assert.ok(portA && portB && portA !== portB, `two directory children expected: ${JSON.stringify(creates)}`)
  assert.equal(creates.find(e => e.id === sessionA.id).cwd, f.projA)
  assert.equal(creates.find(e => e.id === sessionB.id).cwd, f.projB)

  // Session-scoped calls carry only the id: they must land on the owning child.
  const before = f.fakeLog().length
  const prompt = await f.api(broker.port, `/api/session/${sessionA.id}/prompt`, { method: 'POST', body: { text: 'hi' } })
  assert.equal(prompt.status, 200, prompt.text)
  const promptLog = f.fakeLog().slice(before).find(e => e.type === 'prompt')
  assert.equal(promptLog.port, portA)
  assert.equal(promptLog.cwd, f.projA)

  const gotB = await f.api(broker.port, `/api/session/${sessionB.id}`)
  assert.equal(gotB.status, 200)
  assert.equal(JSON.parse(gotB.text).data.location.directory, f.projB)

  // Directory query and header routing.
  const providerB = await f.api(broker.port, `/api/provider?location%5Bdirectory%5D=${encodeURIComponent(f.projB)}`)
  assert.equal(JSON.parse(providerB.text).location.directory, f.projB)
  const agentA = await f.api(broker.port, '/api/agent', { headers: { 'x-opencode-directory': encodeURIComponent(f.projA) } })
  assert.equal(JSON.parse(agentA.text).location.directory, f.projA)
  const listB = await f.api(broker.port, `/api/session?directory=${encodeURIComponent(f.projB)}`)
  assert.deepEqual(JSON.parse(listB.text).data.map(s => s.id), [sessionB.id])

  // Confined children cannot read each other's project files.
  const shellOwn = await f.api(broker.port, `/api/shell?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`, { method: 'POST', body: { command: 'cat sentinelA.txt' } })
  const shellOwnId = JSON.parse(shellOwn.text).data.id
  const ownOut = await f.api(broker.port, `/api/shell/${shellOwnId}/output?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  assert.match(JSON.parse(ownOut.text).data.output, /SECRET_A/)
  const shellOther = await f.api(broker.port, `/api/shell?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`, { method: 'POST', body: { command: `cat ${f.projB}/sentinelB.txt` } })
  const shellOtherId = JSON.parse(shellOther.text).data.id
  const otherOut = await f.api(broker.port, `/api/shell/${shellOtherId}/output?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  assert.match(JSON.parse(otherOut.text).data.output, /No such file or directory/)

  // /api/session/active is per-process on the server, so the broker merges.
  const active = await f.api(broker.port, '/api/session/active')
  const activeIds = Object.keys(JSON.parse(active.text).data)
  assert.ok(activeIds.includes(sessionA.id) && activeIds.includes(sessionB.id), `merged active: ${activeIds}`)

  // SSE: one downstream stream receives a child's event unbuffered.
  const sse = await new Promise((resolveSse, rejectSse) => {
    // Every failure path destroys the request: an open event stream is a
    // ref'd handle that would otherwise keep this file's process alive
    // after the test has failed (the fixture cleanup also destroys tracked
    // handles, but the failure should not have to wait for it).
    const fail = e => { req.destroy(); rejectSse(e) }
    const overall = setTimeout(() => fail(new Error('SSE subscription timed out')), 10000)
    const req = httpRequest({
      host: '127.0.0.1', port: broker.port, method: 'GET', path: '/api/event',
      headers: { authorization: `Basic ${Buffer.from(`opencode:${BROKER_PASSWORD}`).toString('base64')}`, accept: 'text/event-stream' },
      timeout: 10000,
    }, res => {
      f.trackSocket(req)
      let text = ''
      res.on('data', c => {
        text += c.toString()
        if (text.includes('server.connected')) { clearTimeout(overall); resolveSse({ req, res, text: () => text }) }
      })
      res.on('error', fail)
    })
    req.on('error', fail)
    req.end()
  })
  try {
    const createEvent = await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projB } } })
    assert.equal(createEvent.status, 200)
    await waitFor(() => (sse.text().includes('"type":"session.created"') ? sse.text() : null), 'merged session.created event')
  } finally {
    sse.req.destroy()
  }

  // Move: routed by the session's current child, then re-mapped.
  const moveRes = await f.api(broker.port, `/api/session/${sessionB.id}/move`, { method: 'POST', body: { directory: f.projA } })
  assert.equal(moveRes.status, 204, moveRes.text)
  const beforeMove = f.fakeLog().length
  await f.api(broker.port, `/api/session/${sessionB.id}/prompt`, { method: 'POST', body: {} })
  const movedPrompt = f.fakeLog().slice(beforeMove).find(e => e.type === 'prompt')
  assert.equal(movedPrompt.port, portA)

  // The root guard refuses home, /, system and outside directories with 403.
  const spawnsBefore = f.fakeLog().filter(e => e.type === 'spawn').length
  for (const bad of [f.home, '/', '/usr', f.root]) {
    const refused = await f.api(broker.port, `/api/provider?location%5Bdirectory%5D=${encodeURIComponent(bad)}`)
    assert.equal(refused.status, 403, `${bad}: ${refused.text}`)
  }
  assert.equal(f.fakeLog().filter(e => e.type === 'spawn').length, spawnsBefore, 'no child starts for a refused directory')

  // The broker password never reaches its own output or the children's logs.
  assert.doesNotMatch(broker.output(), new RegExp(BROKER_PASSWORD))
  assert.doesNotMatch(readFileSync(join(f.home, '.local', 'share', 'opencode', 'fake-opencode-log.jsonl'), 'utf-8'), new RegExp(BROKER_PASSWORD))
  for (const spawnEntry of f.fakeLog().filter(e => e.type === 'spawn')) {
    assert.equal(spawnEntry.passwordSet, true)
    assert.equal(spawnEntry.displaySet, false)
  }
})

test('broker: a child that dies is restarted on the next request', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const broker = await f.startBroker()
  const created = await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  assert.equal(created.status, 200, created.text)
  const firstSpawn = f.fakeLog().filter(e => e.type === 'spawn' && e.cwd === f.projA).at(-1)
  assert.ok(firstSpawn)

  const killed = await f.api(broker.port, `/__fake/exit?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`, { method: 'POST', body: {} })
  assert.equal(killed.status, 200)
  // Wait for the death itself, not a fixed 500 ms: the restart assertion
  // below only means something once the first child is actually gone. The
  // fake exits via process.exit(3) here, which writes no exit log line, so
  // the observable condition is its port no longer accepting connections.
  await waitForPortClosed(firstSpawn.port, 'the projA child to stop listening')

  const after = await f.api(broker.port, `/api/provider?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  assert.equal(after.status, 200, after.text)
  const spawns = f.fakeLog().filter(e => e.type === 'spawn' && e.cwd === f.projA)
  assert.ok(spawns.length >= 2, `expected a restart spawn: ${JSON.stringify(spawns)}`)
  assert.notEqual(spawns.at(-1).port, firstSpawn.port)
})

test('broker: an idle child is reaped and restarted on demand', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const broker = await f.startBroker({ idleTimeout: 1 })
  const created = await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  assert.equal(created.status, 200, created.text)
  const firstSpawn = f.fakeLog().filter(e => e.type === 'spawn' && e.cwd === f.projA).at(-1)
  await waitFor(() => {
    const exit = f.fakeLog().find(e => e.type === 'exit' && e.port === firstSpawn.port)
    return exit ?? null
  }, 'idle reaping of the projA child', 20000)
  const after = await f.api(broker.port, `/api/provider?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  assert.equal(after.status, 200, after.text)
  const spawns = f.fakeLog().filter(e => e.type === 'spawn' && e.cwd === f.projA)
  assert.ok(spawns.length >= 2)
})

test('broker: SIGTERM leaves no orphan children', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const broker = await f.startBroker()
  await f.api(broker.port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  const spawnPorts = f.fakeLog().filter(e => e.type === 'spawn').map(e => e.port)
  assert.ok(spawnPorts.length >= 2, `neutral + projA children: ${spawnPorts}`)
  broker.child.kill('SIGTERM')
  // One bounded wait for the whole condition (broker gone AND every child
  // logged its exit). The previous shape raced a 15 s exit wait and then a
  // separate 20 s child wait, so a failure burned 35 s and reported neither
  // the broker's output nor which ports were still missing.
  await waitFor(() => {
    if (broker.child.exitCode === null && broker.child.signalCode === null) return null
    const exits = new Set(f.fakeLog().filter(e => e.type === 'exit').map(e => e.port))
    return spawnPorts.every(p => exits.has(p)) ? true : null
  }, 'the broker to exit and every child to log its exit after SIGTERM', 15000, () => {
    const exits = f.fakeLog().filter(e => e.type === 'exit').map(e => e.port)
    return `broker exitCode=${broker.child.exitCode} signalCode=${broker.child.signalCode}; ` +
      `child ports expected to have exited: ${JSON.stringify(spawnPorts)}; logged exits: ${JSON.stringify(exits)}\n` +
      `broker output tail: ${broker.output().slice(-2000)}`
  })
})

test('broker: a fresh broker recovers a session directory by probing the shared state', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const first = await f.startBroker()
  const created = await f.api(first.port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  const session = JSON.parse(created.text).data
  await first.stop()

  const second = await f.startBroker()
  const before = f.fakeLog().length
  const prompt = await f.api(second.port, `/api/session/${session.id}/prompt`, { method: 'POST', body: {} })
  assert.equal(prompt.status, 200, prompt.text)
  const promptLog = f.fakeLog().slice(before).find(e => e.type === 'prompt')
  assert.equal(promptLog.cwd, f.projA)
})

test('broker: websocket upgrade is proxied by location, with ticket auth accepted and none refused', { skip: skipView }, async (t) => {
  const f = fixture(t)
  const broker = await f.startBroker()
  const created = await f.api(broker.port, `/api/pty?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`, { method: 'POST', body: {} })
  assert.equal(created.status, 200, created.text)
  const ptyId = JSON.parse(created.text).data.id

  // Bounded connect, resolved on connect (not immediately): a socket that
  // never connects rejects within 10 s instead of hanging the promise, and
  // every socket is tracked by the fixture and destroyed by the caller even
  // when a wait fails — an untracked open socket is a ref'd handle that
  // keeps this file's process alive after its tests are done.
  const upgrade = (path, headers = {}) => new Promise((resolveUp, rejectUp) => {
    let buf = ''
    let settled = false
    const socket = netConnect(broker.port, '127.0.0.1', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${broker.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '', '',
      ].join('\r\n'))
    })
    f.trackSocket(socket)
    const timer = setTimeout(() => {
      socket.destroy(new Error(`websocket connect to the broker timed out after 10s: ${path}`))
    }, 10000)
    socket.on('data', c => { buf += c.toString('utf-8') })
    socket.on('error', e => {
      clearTimeout(timer)
      if (!settled) { settled = true; rejectUp(e) }
    })
    socket.once('connect', () => {
      clearTimeout(timer)
      settled = true
      resolveUp({ socket, buf: () => buf })
    })
  })
  const authed = await upgrade(`/api/pty/${ptyId}/connect?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}&ticket=one-time`, {})
  try {
    await waitFor(() => (authed.buf().includes('101') ? authed.buf() : null), 'websocket 101 through the broker')
    authed.socket.write('hello-ws')
    await waitFor(() => (authed.buf().includes('hello-ws') ? authed.buf() : null), 'websocket echo through the broker')
  } finally {
    authed.socket.destroy()
  }

  const refused = await upgrade(`/api/pty/${ptyId}/connect?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  try {
    await waitFor(() => (refused.buf().includes('401') ? refused.buf() : null), 'unauthenticated upgrade refusal')
  } finally {
    refused.socket.destroy()
  }
})

// Found by the end-to-end T3 check: the broker's restricted children could not reach T3's own MCP
// endpoint, so a confined OpenCode thread lost every `t3-code` tool. T3's port is not an ancestor of
// the children, so `--allow-parent-loopback` cannot find it; the operator names it.
test('broker: --allow-loopback lets every child reach exactly that host port and no other, and is refused for a bad port', { skip: skipView }, async (t) => {
  const open = await import('node:net')
  // Bounded bind (error and timeout both reject), and the close is owned by
  // the fixture's single cleanup hook: connections are destroyed first and
  // the close itself is awaited with a deadline, so a half-open shell
  // connection cannot keep this file's process alive after the test.
  const withFlag = fixture(t)
  const listen = () => new Promise((resolveListen, rejectListen) => {
    const server = open.createServer(socket => socket.end('hi\n'))
    const connections = new Set()
    server.on('connection', socket => {
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
    })
    const timer = setTimeout(() => rejectListen(new Error('loopback listener did not bind within 10s')), 10000)
    server.once('error', e => { clearTimeout(timer); rejectListen(e) })
    server.listen(0, '127.0.0.1', () => { clearTimeout(timer); resolveListen(server) })
    withFlag.trackDisposable(async () => {
      for (const socket of connections) socket.destroy()
      await new Promise(resolveClose => {
        const grace = setTimeout(resolveClose, 2000)
        server.close(() => { clearTimeout(grace); resolveClose() })
      })
    })
  })
  const named = await listen()
  const other = await listen()
  const reach = (port) => `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port} && echo reached-${port}' 2>&1 || echo refused-${port}`
  const runShell = async (f, brokerPort, command) => {
    const created = await f.api(brokerPort, '/api/shell?location%5Bdirectory%5D=' + encodeURIComponent(f.projA), { method: 'POST', body: { command } })
    const id = JSON.parse(created.text).data.id
    return JSON.parse((await f.api(brokerPort, `/api/shell/${id}/output?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)).text).data.output
  }

  const brokerWith = await withFlag.startBroker({ extraArgs: ['--allow-loopback', String(named.address().port)] })
  const outWith = await runShell(withFlag, brokerWith.port, `${reach(named.address().port)}; ${reach(other.address().port)}`)
  assert.match(outWith, new RegExp(`reached-${named.address().port}`), outWith)
  assert.match(outWith, new RegExp(`refused-${other.address().port}`), `another host port must stay unreachable:\n${outWith}`)

  const without = fixture(t)
  const brokerWithout = await without.startBroker()
  const outWithout = await runShell(without, brokerWithout.port, reach(named.address().port))
  assert.match(outWithout, new RegExp(`refused-${named.address().port}`), `without the flag the restricted child has no route:\n${outWithout}`)

  for (const bad of ['0', '70000', 'abc', '80.5']) {
    const run = spawnSync(process.execPath, [cli, 'opencode-broker', '--listen', '127.0.0.1:0', '--root', withFlag.projects, '--password-env', 'VAJRA_BROKER_TEST_PW', '--allow-loopback', bad], { cwd: withFlag.root, env: withFlag.env, encoding: 'utf-8', timeout: 30000 })
    assert.equal(run.status, 125, `--allow-loopback ${bad}: ${run.stderr}`)
    assert.match(run.stderr, /--allow-loopback/)
  }
})
