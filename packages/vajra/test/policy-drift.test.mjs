import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeTree } from './support/remove-tree.mjs'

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

test('a .vajra.json edited on disk changes nothing for a running session; a change through one session\'s own control socket adds a permissions revision to that session only', async t => {
  const { spawn, spawnSync } = await import('node:child_process')
  const { existsSync, readFileSync, realpathSync: real } = await import('node:fs')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
  const { controlSocketPath } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'control.js')).href)
  const { controlCall } = await import('./support/control-socket.mjs')
  const view = probeBubblewrap()
  const netns = view.path === null ? { works: false } : probeNetworkNamespace(view.path)
  if (!(view.works && netns.works)) return t.skip('no bubblewrap or network namespace here')
  const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')
  const root = real(mkdtempSync(join(tmpdir(), 'vajra-drift-real-')))
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  mkdirSync(env.HOME, { recursive: true })
  delete env.VAJRA_HEADLESS
  const children = []
  const sessions = ['a', 'b'].map(name => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'package.json'), '{}\n')
    // A legacy file beside the project: a normal launch never reads it.
    writeFileSync(join(dir, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'docs/': { write: true } } }))
    children.push(spawn(process.execPath, [cli, 'run', '--agent', 'none', '--allow-write', 'src', '--', 'sh', '-c', 'echo x >> src/runs; sleep 60'], { cwd: dir, env, stdio: 'ignore' }))
    return { name, dir }
  })
  t.after(async () => {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && children.some(child => child.exitCode === null && child.signalCode === null)) await delay(25)
    await removeTree(root)
  })
  const vajra = (args, cwd = root) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  const runs = dir => (existsSync(join(dir, 'src', 'runs')) ? readFileSync(join(dir, 'src', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  const until = async (predicate, what) => { for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }
  const listed = dir => JSON.parse(vajra(['status', '--json']).stdout).sessions.find(session => session.project === dir)
  const audit = id => JSON.parse(vajra(['session', 'permissions', id, '--json']).stdout).permissions
  const revisions = id => audit(id).length

  for (const { dir } of sessions) await until(() => runs(dir) === 1 && listed(dir)?.state === 'running', `the session in ${dir} to start`)
  const [a, b] = sessions.map(({ dir }) => ({ dir, ...listed(dir) }))
  assert.notEqual(a.id, b.id)
  const before = { a: revisions(a.id), b: revisions(b.id) }
  assert.ok(before.a >= 1 && before.b >= 1, 'every session recorded its permissions at start')

  // Editing the file on disk is not a way to change a running session, and nothing flags it as pending.
  writeFileSync(join(a.dir, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'docs/': { write: true, delete: true } } }))
  assert.notEqual(listed(a.dir).rulesChanged, true, 'a file edit is not a rules change for the session')
  assert.equal(revisions(a.id), before.a)
  assert.equal(revisions(b.id), before.b)

  const socket = controlSocketPath(a.pid, env)
  await until(() => existsSync(socket), 'the control socket of the first session')
  const api = (path, body) => controlCall(socket, path, body ? { method: 'POST', body } : {})
  const allowed = await api('/api/network/allow', { host: 'new.example:443' })
  assert.equal(allowed.status, 200)
  assert.equal((await allowed.json()).live, true)
  assert.equal(runs(a.dir), 1, 'a live host addition does not restart the command')
  assert.equal(revisions(a.id), before.a + 1)
  assert.ok(audit(a.id).at(-1).record.network.hosts.includes('new.example:443'))
  assert.equal(revisions(b.id), before.b)

  assert.equal((await api('/api/rights', { path: 'docs/', isDir: true, read: true, write: true, delete: false })).status, 200)
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(() => runs(a.dir) === 2, 'the restart of the targeted session')
  await until(() => revisions(a.id) === before.a + 2, 'the targeted session to record a revision')
  assert.ok(audit(a.id).at(-1).record.view.writable.includes('docs'))
  assert.equal(revisions(b.id), before.b, 'the other session\'s record is untouched')
  assert.equal(runs(b.dir), 1, 'and the other session was not restarted')
})
