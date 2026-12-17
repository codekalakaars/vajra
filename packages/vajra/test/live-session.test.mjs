import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { controlSocketPath } = await import(pathToFileURL(join(dist, 'session', 'control.js')).href)
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`

async function session(t, script = 'touch src/ready; sleep 60 & sleep 61 & wait') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-live-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }))
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  const child = spawn(process.execPath, [cli, 'run', '--policy', '.vajra.json', '--agent', 'none', '--', 'sh', '-c', script], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    child.kill('SIGKILL')
    await delay(200)
    rmSync(root, { recursive: true, force: true })
  })
  const socket = controlSocketPath(child.pid, env)
  assert.ok(socket !== null, `no control socket path for the session:\n${stderr}`)
  const deadline = Date.now() + 30_000
  while (!existsSync(socket) && Date.now() < deadline) {
    assert.doesNotMatch(stderr, /#token=/, 'no token URL was printed at startup')
    await delay(200)
  }
  assert.ok(existsSync(socket), `no control socket for the session:\n${stderr}`)
  // No session opens a TCP listener for control any more: the session process owns no listening
  // TCP socket at all (its proxy and control both speak over Unix sockets).
  {
    const inodes = new Set()
    for (const fd of readdirSync(`/proc/${child.pid}/fd`)) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${child.pid}/fd/${fd}`).trim())
        if (match) inodes.add(match[1])
      } catch {}
    }
    const listening = new Set()
    for (const line of readFileSync('/proc/net/tcp', 'utf-8').split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (fields[3] === '0A' && fields[9]) listening.add(fields[9])
    }
    assert.deepEqual([...inodes].filter(inode => listening.has(inode)), [], 'the running session owns a TCP listening socket')
  }
  const call = async (path, body) => {
    const res = await controlCall(socket, path, body === undefined ? {} : { method: 'POST', body })
    return { status: res.status, body: await res.json() }
  }
  const safeCall = async (path, body) => { try { return await call(path, body) } catch (error) { throw new Error(`${path} failed: ${error.cause?.code ?? error.message}\n--- session stderr ---\n${stderr}`) } }
  // The recorded permissions (SQLite) are where a dashboard edit is kept; the policy file the session was started from is never rewritten.
  const recorded = () => JSON.parse(spawnSync(process.execPath, [cli, 'session', 'permissions', 'last', '--json'], { cwd: project, env, encoding: 'utf-8' }).stdout)
  return { project, call: safeCall, recorded, child, stderr: () => stderr, file: join(project, '.vajra.json') }
}

test('an Allow is applied to the running session with no restart; a rights change needs one and says what ends', { skip }, async t => {
  const s = await session(t)

  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'ready')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'ready')), s.stderr())

  let status = (await s.call('/api/status')).body
  assert.equal(status.change.kind, 'none', JSON.stringify(status))

  const allowed = (await s.call('/api/network/allow', { host: 'second.example:443' })).body
  assert.equal(allowed.ok, true)
  assert.equal(allowed.live, true, JSON.stringify(allowed))
  status = (await s.call('/api/status')).body
  assert.equal(status.change.kind, 'none', 'after a live apply the file and the session agree')
  const network = (await s.call('/api/network')).body
  assert.ok(network.applied.effective.includes('second.example:443'), 'the running list now has it')
  assert.ok(network.applied.effective.includes('first.example:443'))
  assert.equal(s.child.exitCode, null, 'no restart happened')
  assert.match(s.stderr(), /^(?![\s\S]*rules changed, restarting)/)

  // A dashboard edit changes this session only: the policy file the session was started from is not rewritten, and the edit is recorded with the session.
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf-8')).network.allow, ['first.example:443'])
  const revisions = s.recorded().permissions
  const hosts = revisions.at(-1).record.network.hosts
  assert.ok(hosts.includes('first.example:443') && hosts.includes('second.example:443'), JSON.stringify(revisions.map(row => row.record.network)))

  const saved = await s.call('/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false })
  if (saved.status !== 200) {
    mkdirSync(join(s.project, 'docs'))
  }
  const rights = await s.call('/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false })
  assert.equal(rights.status, 200, JSON.stringify(rights.body))
  status = (await s.call('/api/status')).body
  assert.equal(status.change.kind, 'restart')
  assert.match(status.change.reasons.join(' '), /rights changed/)
  assert.ok(status.preview, 'a restart comes with a preview')
  for (let i = 0; i < 100 && !status.preview.others.some(name => name.startsWith('sleep')); i++) {
    await delay(50)
    status = (await s.call('/api/status')).body
  }
  assert.deepEqual(status.preview.others, ['sleep ×2'], `the sleeps are named, and the guard's own helper is not: ${JSON.stringify(status.preview)}`)

  const waiting = (await s.call('/api/network/allow', { host: 'third.example:443' })).body
  assert.equal(waiting.ok, true)
  assert.equal(waiting.live, false)
  const stillPending = (await s.call('/api/status')).body
  assert.equal(stillPending.change.kind, 'restart')
  assert.deepEqual(stillPending.change.added, ['third.example:443'])
})

test('Apply restarts only when a restart is needed', { skip }, async t => {
  const s = await session(t)
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'ready')); i++) await delay(50)
  const none = await s.call('/api/apply', {})
  assert.equal(none.status, 200)
  assert.equal(none.body.restarted, false)
  assert.equal(s.child.exitCode, null)
  assert.ok(existsSync(s.file))
})

test('after a live Allow the notice the shell reads names the new host, so an agent started later is told the truth', { skip }, async t => {
  const s = await session(t, 'touch src/ready; i=0; while ! grep -q second.example "$VAJRA_NOTICE_FILE" && [ $i -lt 600 ]; do i=$((i+1)); sleep 0.1; done; if grep -q second.example "$VAJRA_NOTICE_FILE"; then touch src/seen; fi; sleep 30')
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'ready')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'ready')), s.stderr())
  assert.doesNotMatch(readFileSync(join(s.project, '.vajra.json'), 'utf-8'), /second\.example/)
  const allowed = (await s.call('/api/network/allow', { host: 'second.example:443' })).body
  assert.equal(allowed.live, true, JSON.stringify(allowed))
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'seen')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'seen')), 'the notice inside the shell now lists second.example:443')
})
