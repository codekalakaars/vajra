import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * A real session with its control page, end to end: an Allow after a denial reaches the running proxy with no restart,
 * a rights change needs one and says what it will do, and Apply restarts only then.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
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
  // The policy names a host beyond the default list, which applies only for a file the developer trusted; this test is about
  // the live session, so the consent is recorded the way `vajra trust --yes` records it.
  trustPolicyFile(project, env)
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--', 'sh', '-c', script], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    child.kill('SIGKILL')
    await delay(200)
    rmSync(root, { recursive: true, force: true })
  })
  // Startup prints no token address any more: the address is on demand from
  // `vajra status`, which is also what a developer in another terminal runs.
  let address = null
  const deadline = Date.now() + 30_000
  while (address === null && Date.now() < deadline) {
    assert.doesNotMatch(stderr, /#token=/, 'no token URL was printed at startup')
    const listed = spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: project, env, encoding: 'utf-8', timeout: 15_000 })
    try {
      const views = JSON.parse(listed.stdout).sessions ?? []
      const page = views.find(view => typeof view.controlPage === 'string')?.controlPage
      const match = page === undefined ? null : /127\.0\.0\.1:(\d+)\/#token=([A-Za-z0-9_-]+)/.exec(page)
      if (match !== null) address = match
    } catch { /* status not ready yet */ }
    if (address === null) await delay(200)
  }
  assert.ok(address, `no control page address from vajra status:\n${stderr}`)
  const base = `http://127.0.0.1:${address[1]}`
  const call = async (path, body) => {
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${address[2]}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() }
  }
  const safeCall = async (path, body) => { try { return await call(path, body) } catch (error) { throw new Error(`${path} failed: ${error.cause?.code ?? error.message}\n--- session stderr ---\n${stderr}`) } }
  return { project, call: safeCall, child, stderr: () => stderr, file: join(project, '.vajra.json') }
}

test('an Allow is applied to the running session with no restart; a rights change needs one and says what ends', { skip }, async t => {
  const s = await session(t)

  // The page address is printed before the shell starts; wait for the command to be running.
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'ready')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'ready')), s.stderr())

  // Nothing pending at the start.
  let status = (await s.call('/api/status')).body
  assert.equal(status.change.kind, 'none', JSON.stringify(status))

  // One typed Allow: live, and the session is still the same process.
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

  // The record notes the live change, so `vajra activity` shows it.
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf-8')).network.allow, ['first.example:443', 'second.example:443'])

  // A rights change is not live: pending, with a reason and a preview naming what would end.
  const saved = await s.call('/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false })
  if (saved.status !== 200) { // docs/ does not exist in this fixture; use src/ rules instead
    mkdirSync(join(s.project, 'docs'))
  }
  const rights = await s.call('/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false })
  assert.equal(rights.status, 200, JSON.stringify(rights.body))
  status = (await s.call('/api/status')).body
  assert.equal(status.change.kind, 'restart')
  assert.match(status.change.reasons.join(' '), /rights changed/)
  assert.ok(status.preview, 'a restart comes with a preview')
  // The page address is printed before the shell starts, so give the sleeps a moment to exist.
  for (let i = 0; i < 100 && !status.preview.others.some(name => name.startsWith('sleep')); i++) {
    await delay(50)
    status = (await s.call('/api/status')).body
  }
  assert.deepEqual(status.preview.others, ['sleep ×2'], `the sleeps are named, and the guard's own helper is not: ${JSON.stringify(status.preview)}`)

  // A further Allow while a restart is pending is saved, but not applied alone: it waits with the rest.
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
  // Inside the shell: wait until the notice file lists the host, then leave a marker. The file is the one the agent launchers read.
  const s = await session(t, 'touch src/ready; i=0; while ! grep -q second.example "$VAJRA_NOTICE_FILE" && [ $i -lt 600 ]; do i=$((i+1)); sleep 0.1; done; if grep -q second.example "$VAJRA_NOTICE_FILE"; then touch src/seen; fi; sleep 30')
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'ready')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'ready')), s.stderr())
  assert.doesNotMatch(readFileSync(join(s.project, '.vajra.json'), 'utf-8'), /second\.example/)
  const allowed = (await s.call('/api/network/allow', { host: 'second.example:443' })).body
  assert.equal(allowed.live, true, JSON.stringify(allowed))
  for (let i = 0; i < 200 && !existsSync(join(s.project, 'src', 'seen')); i++) await delay(50)
  assert.ok(existsSync(join(s.project, 'src', 'seen')), 'the notice inside the shell now lists second.example:443')
})
