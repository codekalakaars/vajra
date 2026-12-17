import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { readProjectDefaults, writeProjectDefault, projectDefaultHistory } = await load('session/settings-db.js')
const { permissionsDbPath, recordPermissions, readPermissions } = await load('session/permissions-db.js')
const { parseUserConfig } = await load('guard/user-config.js')
const { setGlobalDefault } = await load('guard/user-config-write.js')
const { SettingsError } = await load('settings/registry.js')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-settings-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const activity = join(root, 'state', 'vajra', 'activity')
  const home = join(root, 'home')
  const config = join(root, 'config')
  const project = join(root, 'project')
  for (const dir of [home, project]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  return { root, activity, project, config, configFile: join(config, 'vajra', 'config.json'), env, vajra, db: permissionsDbPath(activity) }
}

test('project defaults are stored per project, read back as the latest value, and a cleared default is gone', t => {
  const fx = fixture(t)
  assert.deepEqual(readProjectDefaults(fx.activity, '/p/a'), { values: {}, ignored: [] }, 'no database yet is no defaults, and reading creates none')
  assert.equal(existsSync(fx.db), false)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'off')
  writeProjectDefault(fx.activity, '/p/a', 'clipboardImages', false)
  writeProjectDefault(fx.activity, '/p/b', 'tracing', 'full')
  assert.deepEqual(readProjectDefaults(fx.activity, '/p/a').values, { tracing: 'off', clipboardImages: false })
  assert.deepEqual(readProjectDefaults(fx.activity, '/p/b').values, { tracing: 'full' }, 'another project has its own')
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'reads')
  assert.equal(readProjectDefaults(fx.activity, '/p/a').values.tracing, 'reads')
  writeProjectDefault(fx.activity, '/p/a', 'tracing', null)
  assert.deepEqual(readProjectDefaults(fx.activity, '/p/a').values, { clipboardImages: false })
  assert.equal(statSync(fx.db).mode & 0o777, 0o600)
})

test('every change is a new row: the history keeps what was set and cleared, and clearing what is not set adds nothing', t => {
  const fx = fixture(t)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'off', 1000)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'full', 2000)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', null, 3000)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', null, 4000)
  writeProjectDefault(fx.activity, '/p/a', 'env', null, 5000)
  assert.deepEqual(projectDefaultHistory(fx.activity, '/p/a').map(row => [row.name, row.value, row.recordedAt]), [['tracing', 'off', 1000], ['tracing', 'full', 2000], ['tracing', null, 3000]])
})

test('a write the launch would ignore is refused up front: unknown names, bad values, and Git commit mode as a default', t => {
  const fx = fixture(t)
  assert.throws(() => writeProjectDefault(fx.activity, '/p/a', 'nonsense', 'on'), SettingsError)
  assert.throws(() => writeProjectDefault(fx.activity, '/p/a', 'tracing', 'loud'), /off, exec, full, reads/)
  assert.throws(() => writeProjectDefault(fx.activity, '/p/a', 'git', 'commit'), /never stored as a default/)
  assert.throws(() => writeProjectDefault(fx.activity, '', 'tracing', 'off'), SettingsError)
  writeProjectDefault(fx.activity, '/p/a', 'git', 'read-only')
  assert.equal(readProjectDefaults(fx.activity, '/p/a').values.git, 'read-only')
})

test('a stored row the registry would refuse (a newer or hand-edited database) is ignored and reported, never applied', async t => {
  const fx = fixture(t)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'off')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(fx.db)
  const add = (name, value) => db.prepare('INSERT INTO project_settings (project, name, value, recorded_at) VALUES (?, ?, ?, 1)').run('/p/a', name, value)
  add('git', JSON.stringify('commit'))
  add('futureSetting', JSON.stringify('x'))
  add('network', '{not json')
  add('env', JSON.stringify('banana'))
  db.close()
  const read = readProjectDefaults(fx.activity, '/p/a')
  assert.deepEqual(read.values, { tracing: 'off' })
  assert.equal(read.ignored.length, 4)
  assert.ok(read.ignored.some(line => /git: commit mode is chosen for one session/.test(line)))
  assert.ok(read.ignored.some(line => /futureSetting/.test(line)))
})

test('project defaults share the permissions database without disturbing the records in it', t => {
  const fx = fixture(t)
  const record = { project: '/p/a', name: null, agent: null, command: null, policySource: 'balanced', overrides: { allowWrite: [], allowDelete: [], denyRead: [], from: null, network: null, git: null }, rules: {}, network: { mode: 'restricted', hosts: [] }, env: { mode: 'filtered', allow: [], deny: [] }, git: 'read-only', view: { writable: [], creatable: [], hidden: [] }, kernel: { project: null, readOnly: [], readWrite: [], cache: '', tmp: '' }, ignored: [], consent: { trusted: false, fileHash: null, looser: [] }, settings: { tracing: { value: 'off', source: 'project' } } }
  recordPermissions(fx.activity, 's1', record)
  writeProjectDefault(fx.activity, '/p/a', 'tracing', 'off')
  recordPermissions(fx.activity, 's1', record)
  assert.deepEqual(readPermissions(fx.activity, 's1').map(row => row.revision), [1, 2])
  assert.deepEqual(readPermissions(fx.activity, 's1')[0].record.settings, { tracing: { value: 'off', source: 'project' } })
})

test('the user configuration accepts the two new keys, with the same values the registry accepts everywhere', () => {
  const home = tmpdir()
  const ok = parseUserConfig({ version: 1, default: { tracing: 'off', clipboardImages: false }, agents: { claude: { tracing: 'full' } } }, '/x/config.json', { HOME: home })
  assert.equal(ok.default.tracing, 'off')
  assert.equal(ok.default.clipboardImages, false)
  assert.equal(ok.agents.claude.tracing, 'full')
  assert.throws(() => parseUserConfig({ version: 1, default: { tracing: 'loud' } }, '/x/config.json', { HOME: home }), /default.*tracing.*off, exec, full, reads/)
  assert.throws(() => parseUserConfig({ version: 1, default: { clipboardImages: 'off' } }, '/x/config.json', { HOME: home }), /clipboardImages must be true or false/)
})

test('a global default is written to the configuration file atomically, validated, and never as Git commit mode', t => {
  const fx = fixture(t)
  setGlobalDefault('tracing', 'off', fx.configFile)
  setGlobalDefault('network', 'open', fx.configFile)
  setGlobalDefault('overloadGuard', false, fx.configFile)
  setGlobalDefault('clipboardImages', false, fx.configFile)
  setGlobalDefault('git', 'read-only', fx.configFile)
  assert.deepEqual(JSON.parse(readFileSync(fx.configFile, 'utf-8')), { version: 1, default: { tracing: 'off', network: { mode: 'open' }, overload: { enabled: false }, clipboardImages: false, git: 'read-only' } })
  assert.equal(statSync(fx.configFile).mode & 0o777, 0o600)
  assert.throws(() => setGlobalDefault('git', 'commit', fx.configFile), /never stored as a default/)
  assert.throws(() => setGlobalDefault('tracing', 'loud', fx.configFile), SettingsError)
  setGlobalDefault('tracing', null, fx.configFile)
  setGlobalDefault('network', null, fx.configFile)
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).default.tracing, undefined)
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).default.network, undefined, 'an emptied section is pruned')
  assert.throws(() => setGlobalDefault('tracing', null, fx.configFile), /not set/)
  chmodSync(fx.configFile, 0o666)
  assert.throws(() => setGlobalDefault('tracing', 'off', fx.configFile), /writable by group or other/, 'a configuration anyone can change is refused, as at startup')
})

test('vajra settings: set, list with sources, clear and history, for a project and for every project', t => {
  const fx = fixture(t)
  const set = fx.vajra(['settings', 'set', 'tracing', 'off'])
  assert.equal(set.status, 0, set.stderr)
  assert.match(set.stdout, /start with tracing off/)
  assert.equal(fx.vajra(['settings', 'set', 'network', 'open', '--global']).status, 0)
  const warned = fx.vajra(['settings', 'set', 'env', 'passthrough'])
  assert.match(warned.stderr, /every variable you exported/)

  const list = JSON.parse(fx.vajra(['settings', 'list', '--json']).stdout)
  const row = name => list.settings.find(entry => entry.name === name)
  assert.deepEqual([row('tracing').value, row('tracing').source], ['off', 'project'])
  assert.deepEqual([row('network').value, row('network').source], ['open', 'global'])
  assert.deepEqual([row('env').value, row('env').source], ['passthrough', 'project'])
  assert.deepEqual([row('git').value, row('git').source], ['read-only', 'builtIn'])
  assert.equal(row('clipboardImages').wired, false)
  assert.match(fx.vajra(['settings', 'list']).stdout, /tracing: off {2}\[project default; applies on restart\]/)
  assert.match(fx.vajra(['config', 'show']).stdout, /network\.mode: open \(source: default\)/, 'vajra config shows the same global value')

  const other = join(fx.root, 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'package.json'), '{}\n')
  const elsewhere = JSON.parse(fx.vajra(['settings', 'list', '--json'], other).stdout)
  assert.equal(elsewhere.settings.find(entry => entry.name === 'tracing').source, 'builtIn', 'a project default stays in its project')
  assert.equal(elsewhere.settings.find(entry => entry.name === 'network').source, 'global')

  assert.equal(fx.vajra(['settings', 'clear', 'tracing']).status, 0)
  assert.match(fx.vajra(['settings', 'history']).stdout, /tracing off[\s\S]*env passthrough[\s\S]*tracing cleared/)
  assert.equal(fx.vajra(['settings', 'clear', 'network', '--global']).status, 0)
  assert.equal(JSON.parse(fx.vajra(['settings', 'list', '--json']).stdout).settings.find(entry => entry.name === 'network').source, 'builtIn')
})

test('vajra settings and vajra config refuse unknown names, bad values, Git commit as a default, and mixed scopes', t => {
  const fx = fixture(t)
  for (const args of [['settings', 'set', 'nonsense', 'on'], ['settings', 'set', 'tracing', 'loud'], ['settings', 'set', 'git', 'commit'], ['settings', 'set', 'git', 'commit', '--global'], ['settings', 'set', 'tracing', 'off', '--global', '--project', fx.project], ['settings', 'clear', 'nonsense'], ['config', 'set', 'default', 'git', 'commit'], ['config', 'set', 'default', 'tracing', 'loud'], ['config', 'set', 'default', 'clipboardImages', 'maybe']]) {
    const result = fx.vajra(args)
    assert.equal(result.status, 125, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /^vajra: /)
  }
  assert.equal(fx.vajra(['config', 'set', 'default', 'tracing', 'full']).status, 0)
  assert.equal(fx.vajra(['config', 'set', 'default', 'clipboardImages', 'off']).status, 0)
  assert.equal(fx.vajra(['config', 'set', 'default', 'git', 'read-only']).status, 0)
  assert.equal(fx.vajra(['config', 'validate']).status, 0)
  assert.equal(fx.vajra(['config', 'unset', 'default', 'tracing']).status, 0)
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).default.tracing, undefined)
  assert.equal(readProjectDefaults(fx.activity, fx.project).values.git, undefined, 'nothing was stored by the refused writes')
})
