import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeTree } from './support/remove-tree.mjs'

/**
 * Whether the rules on disk differ from the ones a running session started with. Each session records a hash of its
 * policy file (or "none" when it started with no file); status and the dashboard compare it to the file now. The
 * comparison only reads: it never moves, rewrites or trusts a file, because the policy-trust check is the only code that
 * may move one aside.
 */

const { policyHash, policyDriftOf, NO_POLICY } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'drift.js')).href)

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-drift-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const meta = (root, hash) => ({ project: root, ...(hash === undefined ? {} : { policyHash: hash }) })

test('the hash is of the text, the same text always hashes the same, and no file is its own marker', () => {
  assert.equal(policyHash('{"version":1}'), policyHash('{"version":1}'))
  assert.notEqual(policyHash('{"version":1}'), policyHash('{"version":2}'))
  assert.equal(policyHash(''), NO_POLICY)
})

test('unchanged is false, edited is true, and a record without a hash is unknown', t => {
  const root = project(t)
  writeFileSync(join(root, '.vajra.json'), '{"version":1}')
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), false)
  writeFileSync(join(root, '.vajra.json'), '{"version":1,"git":"commit"}')
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), true)
  assert.equal(policyDriftOf(meta(root)), null, 'an older record cannot say')
})

test('a session that started with no file drifts when one appears, and not while there is still none', t => {
  const root = project(t)
  assert.equal(policyDriftOf(meta(root, NO_POLICY)), false)
  writeFileSync(join(root, '.vajra.json'), '{"version":1}')
  assert.equal(policyDriftOf(meta(root, NO_POLICY)), true)
})

test('a file that was removed counts as a change', t => {
  const root = project(t)
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), true)
})

test('only a small regular file is read: a link, a folder or a huge file is a change, never a read or a hang', t => {
  const root = project(t)
  mkdirSync(join(root, 'real'))
  writeFileSync(join(root, 'real', 'p.json'), '{"version":1}')
  symlinkSync('real/p.json', join(root, '.vajra.json'))
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), true, 'a link is not the file the session started from')
  rmSync(join(root, '.vajra.json'))
  mkdirSync(join(root, '.vajra.json'))
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), true)
  rmSync(join(root, '.vajra.json'), { recursive: true })
  writeFileSync(join(root, '.vajra.json'), 'x'.repeat(2 * 1024 * 1024))
  assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), true)
})

test('an unreadable project or a malformed record is unknown, never a throw', t => {
  const root = project(t)
  writeFileSync(join(root, '.vajra.json'), '{"version":1}')
  chmodSync(join(root, '.vajra.json'), 0)
  if (process.getuid?.() !== 0) assert.equal(policyDriftOf(meta(root, policyHash('{"version":1}'))), null)
  chmodSync(join(root, '.vajra.json'), 0o600)
  assert.equal(policyDriftOf({ project: 42, policyHash: 'x' }), null)
  assert.equal(policyDriftOf({}), null)
})

// ---- the record, status and the dashboard, end to end ----------------------------------------------------------------

test('a real session records its rules; status and the dashboard say when the file moves on, and restart clears it', async t => {
  const { spawn, spawnSync } = await import('node:child_process')
  const { existsSync, readFileSync, realpathSync: real } = await import('node:fs')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
  const view = probeBubblewrap()
  const netns = view.path === null ? { works: false } : probeNetworkNamespace(view.path)
  if (!(view.works && netns.works)) return t.skip('no bubblewrap or network namespace here')
  const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')
  const root = real(mkdtempSync(join(tmpdir(), 'vajra-drift-real-')))
  const projectDir = join(root, 'project')
  mkdirSync(join(projectDir, 'src'), { recursive: true })
  mkdirSync(join(projectDir, 'docs'))
  writeFileSync(join(projectDir, 'package.json'), '{}\n')
  const policy = { version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }
  writeFileSync(join(projectDir, '.vajra.json'), JSON.stringify(policy))
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  mkdirSync(env.HOME, { recursive: true })
  delete env.VAJRA_HEADLESS
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--', 'sh', '-c', 'echo x >> src/runs; sleep 60'], { cwd: projectDir, env, stdio: 'ignore' })
  t.after(async () => {
    try { child.kill('SIGKILL') } catch { /* gone */ }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) await delay(25)
    await removeTree(root)
  })
  const vajra = args => spawnSync(process.execPath, [cli, ...args], { cwd: projectDir, env, encoding: 'utf-8', timeout: 60_000 })
  const runs = () => (existsSync(join(projectDir, 'src', 'runs')) ? readFileSync(join(projectDir, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  const until = async (predicate, what) => { for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }
  const status = () => JSON.parse(vajra(['status', '--json']).stdout).sessions[0]

  await until(() => runs() === 1, 'the first start')
  await until(() => status()?.rulesChanged === false, 'the session to record its rules')

  // Edit by hand: the running session has not moved, and now says so.
  writeFileSync(join(projectDir, '.vajra.json'), JSON.stringify({ ...policy, paths: { ...policy.paths, 'docs/': { write: true } } }))
  assert.equal(status().rulesChanged, true)
  assert.match(vajra(['status']).stdout, /RULES/)
  assert.match(vajra(['status']).stdout, /changed/)

  // The dashboard's list says the same, and its restart button asks for the restart `vajra restart` makes.
  const ui = spawn(process.execPath, [cli, 'ui'], { cwd: projectDir, env, stdio: ['ignore', 'ignore', 'pipe'] })
  t.after(() => ui.kill('SIGKILL'))
  let uiErr = ''
  ui.stderr.on('data', chunk => { uiErr += chunk })
  await until(() => /vajra: dashboard: http:\/\/127\.0\.0\.1:\d+\/#/.test(uiErr), 'the dashboard address')
  const [, port, token] = /vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/.exec(uiErr)
  const api = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() }
  }
  const listed = (await api('/api/sessions')).body.sessions[0]
  assert.equal(listed.rulesChanged, true, 'the dashboard list says the rules changed')
  const restarted = await api(`/api/sessions/${encodeURIComponent(listed.id)}/restart`, {})
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body))
  await until(() => runs() === 2, 'the restart asked for from the dashboard')
  await until(async () => (await api('/api/sessions')).body.sessions[0]?.rulesChanged === false, 'the dashboard to show the rules current again')
  assert.equal((await api('/api/sessions/no-such-session/restart', {})).status, 404)

  // The same through the command line, after another edit.
  writeFileSync(join(projectDir, '.vajra.json'), JSON.stringify({ ...policy, paths: { ...policy.paths, 'docs/': { write: true, delete: true } } }))
  assert.equal(status().rulesChanged, true)
  // Restart: the new start runs the new rules, and the record catches up.
  assert.equal(vajra(['restart']).status, 0)
  await until(() => runs() === 3, 'the restarted command')
  await until(() => status()?.rulesChanged === false, 'the record to catch up after the restart')
})
