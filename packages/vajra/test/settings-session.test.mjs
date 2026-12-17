import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap, probeNetworkNamespace } = await load('view/launch.js')
const { controlSocketPath } = await load('session/control.js')
const view = probeBubblewrap()
const netns = view.path === null ? { works: false } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `no bubblewrap or network namespace here: ${view.detail}`

// Real sessions: the layers decide what a shell is built from, the record says which layer decided each setting, the stores are out of the shell's reach, and a change made through a running session's own socket becomes a revision when the restart applies it.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-settings-e2e-')))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '', MY_API_TOKEN: 'sekret-value' }
  delete env.VAJRA_HEADLESS
  const children = []
  t.after(async () => {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && children.some(child => child.exitCode === null && child.signalCode === null)) await delay(25)
    await removeTree(root)
  })
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 90_000 })
  const run = (flags, script) => vajra(['run', '--no-browser', '--headless', '--agent', 'none', ...flags, '--', 'sh', '-c', script])
  const record = selector => JSON.parse(vajra(['session', 'permissions', selector, '--json']).stdout).permissions
  return { root, home, project, env, children, vajra, run, record, db: join(root, 'state', 'vajra', 'vajra.db'), configFile: join(root, 'config', 'vajra', 'config.json') }
}

test('the layers decide what a real shell is built from: built-in, then global, then project, with the record naming the layer', { skip }, t => {
  const fx = fixture(t)
  const sees = (flags = []) => fx.run(flags, 'echo "[$MY_API_TOKEN]"').stdout.trim()
  const settingOf = name => fx.record('last').at(-1).record.settings[name]

  assert.equal(sees(), '[]', 'built-in: the balanced default filters a secret-looking variable')
  assert.deepEqual(settingOf('env'), { value: 'filtered', source: 'builtIn' })

  assert.equal(fx.vajra(['config', 'set', 'default', 'env.mode', 'passthrough']).status, 0)
  assert.equal(sees(), '[sekret-value]', 'a global default applies to a new session')
  assert.deepEqual(settingOf('env'), { value: 'passthrough', source: 'global' })

  assert.equal(fx.vajra(['settings', 'set', 'env', 'filtered']).status, 0)
  assert.equal(sees(), '[]', 'the project default beats the global one')
  assert.deepEqual(settingOf('env'), { value: 'filtered', source: 'project' })

  assert.equal(fx.vajra(['settings', 'clear', 'env']).status, 0)
  assert.equal(sees(), '[sekret-value]', 'clearing the project default falls back to the global one')
  assert.deepEqual(settingOf('env'), { value: 'passthrough', source: 'global' })

  assert.equal(fx.vajra(['config', 'unset', 'default', 'env.mode']).status, 0)
  assert.equal(sees(), '[]')
  assert.match(fx.vajra(['session', 'permissions', 'last']).stdout, /settings: all built-in/)
  assert.equal(fx.vajra(['settings', 'set', 'tracing', 'off']).status, 0)
  assert.equal(fx.run([], 'true').status, 0)
  assert.match(fx.vajra(['session', 'permissions', 'last']).stdout, /settings: tracing off \(project default\)/)
})

test('a flag typed for the run beats the stored defaults, and the project default of one project never reaches another', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.vajra(['settings', 'set', 'network', 'restricted']).status, 0)
  assert.equal(fx.vajra(['settings', 'set', 'network', 'open', '--global']).status, 0)
  const open = fx.run([], 'true')
  assert.equal(open.status, 0, open.stderr)
  assert.deepEqual(fx.record('last').at(-1).record.settings.network, { value: 'restricted', source: 'project' })
  const flagged = fx.run(['--network', 'open'], 'true')
  assert.equal(flagged.status, 0, flagged.stderr)
  assert.deepEqual(fx.record('last').at(-1).record.settings.network, { value: 'open', source: 'cli' })
  assert.match(flagged.stderr, /--network open/)

  const other = join(fx.root, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'package.json'), '{}\n')
  const elsewhere = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'true'], { cwd: other, env: fx.env, encoding: 'utf-8' })
  assert.equal(elsewhere.status, 0, elsewhere.stderr)
  assert.deepEqual(fx.record('last').at(-1).record.settings.network, { value: 'open', source: 'global' })
  assert.match(elsewhere.stderr, /network is open, set by the global default/, 'a default that loosens is said at the start, with where it came from')
})

test('the confined shell can neither read nor change the defaults: the state directory and the configuration are not in its view', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.vajra(['settings', 'set', 'tracing', 'off']).status, 0)
  assert.equal(fx.vajra(['settings', 'set', 'clipboardImages', 'off', '--global']).status, 0)
  const before = { db: readFileSync(fx.db), config: readFileSync(fx.configFile) }
  const script = [`cat '${fx.db}' 2>/dev/null && echo DB-READ`, `cat '${fx.configFile}' 2>/dev/null && echo CONFIG-READ`, `echo x >> '${fx.db}' 2>/dev/null && echo DB-WRITTEN`, `echo x >> '${fx.configFile}' 2>/dev/null && echo CONFIG-WRITTEN`, `rm -f '${fx.db}' '${fx.configFile}' 2>/dev/null`, `ls '${join(fx.root, 'state')}' '${join(fx.root, 'config')}' 2>/dev/null`, 'echo DONE'].join('; ')
  const result = fx.run([], script)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'DONE', `the shell saw or changed something: ${result.stdout}`)
  assert.ok(existsSync(fx.db) && existsSync(fx.configFile), 'neither store was removed')
  assert.deepEqual(readFileSync(fx.configFile), before.config)
  assert.equal(JSON.parse(fx.vajra(['settings', 'list', '--json']).stdout).settings.find(entry => entry.name === 'tracing').value, 'off')
})

test('a setting changed through a running session\'s own socket waits for the restart, and the restart adds a revision naming the session as the source', { skip, timeout: 120_000 }, async t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'out'))
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--allow-write', 'out', '--', 'sh', '-c', 'echo x >> out/runs; sleep 60'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'ignore', 'pipe'] })
  let childErrors = ''
  child.stderr.on('data', chunk => { childErrors += chunk })
  fx.children.push(child)
  const runs = () => (existsSync(join(fx.project, 'out', 'runs')) ? readFileSync(join(fx.project, 'out', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  const until = async (predicate, what) => { for (let i = 0; i < 400; i++) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}; the session said:\n${childErrors}`) }
  const listed = () => JSON.parse(fx.vajra(['status', '--json']).stdout).sessions.find(session => session.project === fx.project)
  await until(() => runs() === 1 && listed()?.state === 'running', 'the session to start')
  const session = listed()
  const audit = () => JSON.parse(fx.vajra(['session', 'permissions', session.id, '--json']).stdout).permissions
  const socket = controlSocketPath(session.pid, fx.env)
  await until(() => existsSync(socket), 'the control socket')
  const api = (path, body) => controlCall(socket, path, body === undefined ? {} : { method: 'POST', body })
  const rows = async () => Object.fromEntries((await (await api('/api/settings')).json()).settings.map(row => [row.name, row]))
  const first = audit()
  assert.equal(first.length, 1)
  assert.deepEqual(first[0].record.settings.tracing, { value: 'exec', source: 'builtIn' })

  // Refusals change nothing and cost no revision.
  for (const body of [{ name: 'nonsense', value: 'on' }, { name: 'tracing', value: 'loud' }, { name: 'network', value: 'open' }, { name: 'git', value: 'commit', confirm: 'yes' }]) {
    assert.equal((await api('/api/settings', body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await rows()).network.source, 'builtIn')
  assert.equal(audit().length, 1)

  const set = await api('/api/settings', { name: 'tracing', value: 'off' })
  assert.equal(set.status, 200)
  const pending = (await rows()).tracing
  assert.deepEqual([pending.value, pending.source, pending.applied, pending.pendingRestart], ['off', 'session', 'exec', true])
  const status = await (await api('/api/status')).json()
  assert.equal(status.change.kind, 'restart')
  assert.ok(status.change.reasons.some(reason => /recording changed \(exec to off\)/.test(reason)), JSON.stringify(status.change))
  assert.equal(audit().length, 1, 'a change that needs a restart is recorded when the restart applies it, because the record says what was in force')
  assert.equal(runs(), 1)

  // A choice the next start would refuse is refused now and not kept: Git commit mode needs a real .git folder.
  const commit = 'Allow Git commits: the agent can write commits and move any branch of this repository.'
  const refusedGit = await api('/api/settings', { name: 'git', value: 'commit', confirm: commit })
  assert.equal(refusedGit.status, 400)
  assert.match((await refusedGit.json()).error, /needs the project's \.git to be a real directory/)
  assert.equal((await rows()).git.overridden, false, 'the refused choice was not kept')
  assert.equal((await api('/api/status')).status, 200, 'and the session can still resolve its own rules')

  // The older Git control is refused while this session holds its own Git choice; clearing hands it back.
  mkdirSync(join(fx.project, '.git'))
  const gitSet = await api('/api/settings', { name: 'git', value: 'commit', confirm: commit })
  assert.equal(gitSet.status, 200, await gitSet.text())
  assert.equal((await api('/api/git', { git: 'read-only' })).status, 400)
  assert.equal((await api('/api/settings', { name: 'git', value: null })).status, 200)
  assert.equal((await rows()).git.overridden, false)

  assert.equal((await api('/api/apply', {})).status, 202)
  await until(() => runs() === 2, 'the restart')
  await until(() => audit().length === 2, 'the revision the restart recorded')
  const second = audit()[1].record
  assert.deepEqual(second.settings.tracing, { value: 'off', source: 'session' })
  assert.deepEqual(second.settings.git, { value: 'read-only', source: 'builtIn' })
  await until(async () => (await rows()).tracing?.pendingRestart === false, 'the control socket after the restart')
  assert.equal((await rows()).tracing.applied, 'off')
  assert.equal((await (await api('/api/status')).json()).change.kind, 'none')

  // Clearing the session's choice falls back, and the next restart records that.
  assert.equal((await api('/api/settings', { name: 'tracing', value: null })).status, 200)
  const cleared = (await rows()).tracing
  assert.deepEqual([cleared.value, cleared.source, cleared.pendingRestart], ['exec', 'builtIn', true])
})

test('this session\'s choice beats a flag typed for the run, and a restart that records more widens what the activity record says it recorded', { skip, timeout: 120_000 }, async t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'out'))
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--no-trace', '--allow-write', 'out', '--', 'sh', '-c', 'echo x >> out/runs; sleep 60'], { cwd: fx.project, env: fx.env, stdio: 'ignore' })
  fx.children.push(child)
  const runs = () => (existsSync(join(fx.project, 'out', 'runs')) ? readFileSync(join(fx.project, 'out', 'runs'), 'utf-8').split('\n').filter(Boolean).length : 0)
  const until = async (predicate, what) => { for (let i = 0; i < 400; i++) { if (await predicate()) return; await delay(50) } assert.fail(`timed out waiting for ${what}`) }
  const listed = () => JSON.parse(fx.vajra(['status', '--json']).stdout).sessions.find(session => session.project === fx.project)
  await until(() => runs() === 1 && listed()?.state === 'running', 'the session to start')
  const session = listed()
  const socket = controlSocketPath(session.pid, fx.env)
  await until(() => existsSync(socket), 'the control socket')
  const api = (path, body) => controlCall(socket, path, body === undefined ? {} : { method: 'POST', body })
  const rows = async () => Object.fromEntries((await (await api('/api/settings')).json()).settings.map(row => [row.name, row]))
  const meta = () => JSON.parse(readFileSync(join(fx.root, 'state', 'vajra', 'activity', session.id, 'meta.json'), 'utf-8'))

  const flagged = (await rows()).tracing
  assert.deepEqual([flagged.value, flagged.source], ['off', 'cli'])
  assert.equal(meta().sources.exec, false)

  assert.equal((await api('/api/settings', { name: 'tracing', value: 'full' })).status, 200)
  const overridden = (await rows()).tracing
  assert.deepEqual([overridden.value, overridden.source, overridden.fallback, overridden.fallbackSource], ['full', 'session', 'off', 'cli'])
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(() => runs() === 2, 'the restart')
  await until(() => JSON.parse(fx.vajra(['session', 'permissions', session.id, '--json']).stdout).permissions.length === 2, 'the revision')
  const record = JSON.parse(fx.vajra(['session', 'permissions', session.id, '--json']).stdout).permissions
  assert.deepEqual(record[0].record.settings.tracing, { value: 'off', source: 'cli' })
  assert.deepEqual(record[1].record.settings.tracing, { value: 'full', source: 'session' })
  assert.equal(meta().sources.exec, true)
  assert.equal(meta().sources.files, true)
})

test('clipboard images follow the setting: on by built-in, and a project default of off (or the flag) leaves the session without a broker', { skip, timeout: 120_000 }, async t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'out'))
  const start = async (flags, expected) => {
    const marker = join(fx.project, 'out', `runs-${expected}`)
    const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', ...flags, '--allow-write', 'out', '--', 'sh', '-c', `echo x >> out/runs-${expected}; sleep 60`], { cwd: fx.project, env: fx.env, stdio: 'ignore' })
    fx.children.push(child)
    for (let i = 0; i < 400 && !existsSync(marker); i++) await delay(50)
    assert.ok(existsSync(marker), 'the session started')
    child.kill('SIGTERM')
    for (let i = 0; i < 200 && child.exitCode === null && child.signalCode === null; i++) await delay(50)
    return fx.record('last').at(-1).record
  }
  const built = await start([], 'a')
  assert.deepEqual([built.clipboard.images, built.settings.clipboardImages], [true, { value: true, source: 'builtIn' }])
  assert.equal(fx.vajra(['settings', 'set', 'clipboardImages', 'off']).status, 0)
  const stored = await start([], 'b')
  assert.deepEqual([stored.clipboard.images, stored.settings.clipboardImages], [false, { value: false, source: 'project' }])
  assert.equal(fx.vajra(['settings', 'clear', 'clipboardImages']).status, 0)
  const flagged = await start(['--no-clipboard-images'], 'c')
  assert.deepEqual([flagged.clipboard.images, flagged.settings.clipboardImages], [false, { value: false, source: 'cli' }])
})
