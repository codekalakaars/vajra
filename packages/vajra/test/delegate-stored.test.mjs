import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { parseHelperPolicy, widening, wideningSentence, withinSession } = await load('delegate/stored.js')
const { parseCeiling, checkRequest, DelegateError } = await load('delegate/ceiling.js')
const { readProjectDefaults, writeProjectDefault, projectDefaultHistory, readProjectHelpers, writeProjectHelpers } = await load('session/settings-db.js')
const { permissionsDbPath } = await load('session/permissions-db.js')
const { parseUserConfig } = await load('guard/user-config.js')
const { setGlobalHelpers } = await load('guard/user-config-write.js')

const baseValue = (over = {}) => ({
  enabled: true,
  helpers: { codex: ['gpt-6-luna'] },
  read: ['./'],
  write: ['src/'],
  hide: [],
  hosts: [],
  maxMinutes: 20,
  maxRuns: 10,
  maxRunsPerDay: 30,
  maxMinutesPerDay: 300,
  ...over,
})
const saved = (over = {}, main = 'claude') => parseHelperPolicy(baseValue(over), main)
const ceiling = (over = {}) => parseCeiling({
  version: 1,
  helpers: { opencode: ['m'] },
  read: ['src/'],
  write: ['src/'],
  hide: [],
  hosts: [],
  maxMinutes: 10,
  maxRuns: 5,
  ...over,
}, { saved: true })
const request = (over = {}) => ({ task: 'do it', agent: 'opencode', model: 'm', read: ['src/a.txt'], write: [], hosts: [], minutes: 1, ...over })

function tempDir(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function configFixture(t) {
  const root = tempDir(t, 'vajra-helper-config-')
  const configDir = join(root, 'config', 'vajra')
  const configFile = join(configDir, 'config.json')
  const writeConfig = value => {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    chmodSync(configDir, 0o700)
    writeFileSync(configFile, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    chmodSync(configFile, 0o600)
  }
  return { root, configFile, writeConfig }
}

function projectFixture(t) {
  const root = tempDir(t, 'vajra-helper-project-')
  return { root, activity: join(root, 'state', 'vajra', 'activity') }
}

test('a saved value with enabled false alone is accepted and has no ceiling', () => {
  assert.deepEqual(parseHelperPolicy({ enabled: false }, 'claude'), { ceiling: null, kept: { enabled: false } })
})

test('a full saved value switched off has no ceiling but keeps every choice', () => {
  const value = baseValue({ enabled: false })
  const policy = parseHelperPolicy(value, 'claude')
  assert.equal(policy.ceiling, null)
  assert.deepEqual(policy.kept, value)
})

test('a wrong value is refused while helpers are switched off', () => {
  for (const bad of [
    baseValue({ enabled: false, maxMinutes: 0 }),
    baseValue({ enabled: false, helpers: { codex: [] } }),
    baseValue({ enabled: false, helpers: { gemini: ['m'] } }),
    baseValue({ enabled: false, read: ['../x'] }),
  ]) assert.throws(() => parseHelperPolicy(bad, 'claude'), DelegateError, JSON.stringify(bad))
})

test('enabled must be true or false, and unknown keys and version are refused', () => {
  const { enabled, ...missingEnabled } = baseValue()
  assert.throws(() => parseHelperPolicy(missingEnabled, 'claude'), DelegateError)
  for (const value of ['true', 1, null, undefined]) assert.throws(() => parseHelperPolicy(baseValue({ enabled: value }), 'claude'), DelegateError, String(value))
  assert.throws(() => parseHelperPolicy(baseValue({ extra: true }), 'claude'), /unknown key "extra"/)
  assert.throws(() => parseHelperPolicy(baseValue({ version: 1 }), 'claude'), /unknown key "version"/)
  assert.throws(() => parseHelperPolicy(null, 'claude'), DelegateError)
  assert.throws(() => parseHelperPolicy([], 'claude'), DelegateError)
})

test('any agent may help another, and itself only when its helpers get a folder of their own', () => {
  const withHelper = agent => baseValue({ helpers: { [agent]: ['m'] } })
  assert.doesNotThrow(() => parseHelperPolicy(withHelper('opencode'), 'claude'))
  assert.doesNotThrow(() => parseHelperPolicy(withHelper('codex'), 'claude'))
  assert.doesNotThrow(() => parseHelperPolicy(withHelper('codex'), 'opencode'))
  assert.doesNotThrow(() => parseHelperPolicy(withHelper('claude'), 'claude'))
  assert.doesNotThrow(() => parseHelperPolicy(withHelper('claude'), 'opencode'))
  assert.throws(() => parseHelperPolicy(withHelper('opencode'), 'opencode'), DelegateError)
})

test('a saved value may name the whole project and may read nothing, but a delegate file and a request may not', () => {
  const whole = saved({ read: ['./'], write: ['./'] }).ceiling
  assert.deepEqual(whole.read, ['./'])
  assert.deepEqual(whole.write, ['./'])
  assert.deepEqual(saved({ read: [], write: [] }).ceiling.read, [])
  assert.throws(() => parseCeiling({ version: 1, helpers: { codex: ['m'] }, read: ['./'], write: [], maxMinutes: 10, maxRuns: 1 }), DelegateError)
  assert.throws(() => parseCeiling({ version: 1, helpers: { codex: ['m'] }, read: ['src/'], write: ['./'], maxMinutes: 10, maxRuns: 1 }), DelegateError)
  assert.throws(() => parseCeiling({ version: 1, helpers: { codex: ['m'] }, read: [], write: [], maxMinutes: 10, maxRuns: 1 }), DelegateError)
  assert.equal(checkRequest(whole, request({ read: ['./'] }), 0).kind, 'never')
  assert.equal(checkRequest(whole, request({ read: ['src/'], write: ['./'] }), 0).kind, 'never')
})

test('reading the whole project fits any plain path, but a hidden path is refused and never offered for approval', () => {
  const policy = saved({ helpers: { opencode: ['m'] }, read: ['./'], write: [], hide: ['secret/'] }).ceiling
  for (const read of [['src/a.txt'], ['docs/'], ['docs/deep/a.md']]) assert.equal(checkRequest(policy, request({ read }), 0).kind, 'fits', read.join())
  assert.equal(checkRequest(policy, request({ read: ['secret/a.txt'] }), 0).kind, 'never')
  assert.equal(checkRequest(policy, request({ read: ['src/'], write: ['src/'] }), 0).kind, 'beyond')
})

test('widening names every new agent, model, path, host, shown hidden path and each raised limit', () => {
  const before = ceiling({
    helpers: { opencode: ['m'] },
    read: ['src/'],
    write: ['src/'],
    hide: ['src/keys/'],
    hosts: ['registry.npmjs.org:443'],
    maxMinutes: 10,
    maxRuns: 5,
    maxRunsPerDay: 5,
    maxMinutesPerDay: 50,
  })
  const after = ceiling({
    helpers: { opencode: ['m', 'm2'], codex: ['c'] },
    read: ['src/', 'docs/'],
    write: ['src/', 'docs/gen/'],
    hide: [],
    hosts: ['registry.npmjs.org:443', 'example.com:443'],
    maxMinutes: 20,
    maxRuns: 8,
    maxRunsPerDay: 9,
    maxMinutesPerDay: 90,
  })
  assert.deepEqual(widening(before, after), [
    'opencode may help with m2',
    'codex may help with c',
    'helpers may read "docs/"',
    'helpers may propose changes to "docs/gen/"',
    'no longer hidden: "src/keys/"',
    'helpers may reach example.com:443',
    'up to 20 minutes for each run',
    'up to 8 runs in a session',
    'up to 9 runs a day',
    'up to 90 minutes a day',
  ])
})

test('widening names each of the four limits removed as no limit', () => {
  const before = ceiling({ maxMinutes: 20, maxRuns: 8, maxRunsPerDay: 30, maxMinutesPerDay: 300 })
  const removedDaily = ceiling({ maxMinutes: 20, maxRuns: 8 })
  assert.deepEqual(widening(before, removedDaily), ['no limit on runs a day', 'no limit on minutes a day'])
  const none = { ...before, maxMinutes: undefined, maxRuns: undefined, maxRunsPerDay: undefined, maxMinutesPerDay: undefined }
  assert.deepEqual(widening(before, none), [
    'no limit on minutes for each run',
    'no limit on runs in a session',
    'no limit on runs a day',
    'no limit on minutes a day',
  ])
})

test('widening is empty when a change only takes away, changes nothing, or switches helpers off', () => {
  const before = ceiling({
    helpers: { opencode: ['m', 'm2'], codex: ['c'] },
    read: ['src/', 'docs/'],
    write: ['src/', 'docs/'],
    hide: ['src/keys/'],
    hosts: ['registry.npmjs.org:443', 'example.com:443'],
    maxMinutes: 20,
    maxRuns: 8,
  })
  const smaller = ceiling({
    helpers: { opencode: ['m'] },
    read: ['src/'],
    write: ['src/'],
    hide: ['src/keys/', 'docs/private/'],
    hosts: ['registry.npmjs.org:443'],
    maxMinutes: 10,
    maxRuns: 5,
    maxRunsPerDay: 3,
    maxMinutesPerDay: 30,
  })
  assert.deepEqual(widening(before, smaller), [])
  assert.deepEqual(widening(before, before), [])
  assert.deepEqual(widening(before, ceiling({
    helpers: { opencode: ['m', 'm2'], codex: ['c'] },
    read: ['src/', 'docs/'],
    write: ['src/', 'docs/'],
    hide: ['src/keys/'],
    hosts: ['registry.npmjs.org:443', 'example.com:443'],
    maxMinutes: 20,
    maxRuns: 8,
  })), [])
  assert.deepEqual(widening(before, null), [])
})

test('a narrower path under one already allowed is not widening', () => {
  const before = ceiling({ read: ['src/'], write: ['src/'] })
  const after = ceiling({ read: ['src/', 'src/auth/'], write: ['src/auth/'] })
  assert.deepEqual(widening(before, after), [])
})

test('hiding the same path without a trailing slash does not show it again', () => {
  const before = ceiling({ hide: ['src/keys/'] })
  const after = ceiling({ hide: ['src/keys'] })
  assert.deepEqual(widening(before, after), [])
})

test('going from helpers off to on lists everything', () => {
  const after = ceiling({
    helpers: { opencode: ['m'], codex: ['c'] },
    read: ['./'],
    write: ['src/'],
    hide: ['secret/'],
    hosts: ['example.com:443'],
    maxMinutes: 20,
    maxRuns: 10,
    maxRunsPerDay: 30,
    maxMinutesPerDay: 300,
  })
  assert.deepEqual(widening(null, after), [
    'opencode may help with m',
    'codex may help with c',
    'helpers may read the whole project',
    'helpers may propose changes to "src/"',
    'helpers may reach example.com:443',
    'up to 20 minutes for each run',
    'up to 10 runs in a session',
    'up to 30 runs a day',
    'up to 300 minutes a day',
  ])
})

test('wideningSentence is null exactly when widening is empty', () => {
  const before = ceiling({ hosts: [] })
  const after = ceiling({ hosts: ['example.com:443'] })
  const none = ceiling({ hosts: [] })
  for (const [a, b] of [[before, before], [after, before], [before, none], [before, null]]) {
    assert.deepEqual(widening(a, b), [])
    assert.equal(wideningSentence('claude', null, a, b), null)
  }
  const parts = widening(before, after)
  assert.deepEqual(parts, ['helpers may reach example.com:443'])
  assert.equal(wideningSentence('claude', null, before, after), `Allow helpers for claude in every project: ${parts.join('; ')}. What a helper reads goes to its model's provider and can come back to claude, its own login and saved conversations included.`)
})

test('the confirmation names the project, and tells different choices apart', () => {
  const on = over => ceiling(over)
  const say = (project, over) => wideningSentence('claude', project, null, on(over))
  const all = [say(null, {}), say('/a', {}), say('/b', {}), say(null, { read: ['./'], write: [] }), say(null, { read: ['the whole project'], write: [] }), say(null, { read: ['a, b'], write: [] }), say(null, { read: ['a', 'b'], write: [] }), say(null, { hide: ['src/private/'] })]
  assert.equal(new Set(all).size, all.length)
  assert.match(all[1], /for claude in the project "\/a":/)
})

test('withinSession hides every path the session may not read, and is null when the session reads nothing by default', () => {
  const made = ceiling({ hide: ['secret/'] })
  const own = {
    default: { read: true, write: false },
    files: {
      'src/private/': { read: false, write: false },
      'src/': { read: true, write: false },
      'docs/': { read: false, write: true },
    },
  }
  const fitted = withinSession(made, own)
  assert.deepEqual(fitted.hide, ['secret/', 'src/private/', 'docs/'])
  assert.deepEqual(made.hide, ['secret/'])
  assert.equal(fitted.helpers, made.helpers)
  assert.equal(withinSession(made, { default: { read: false, write: false }, files: {} }), null)
})

test('setGlobalHelpers writes under that main agent and leaves every other key unchanged', t => {
  const fx = configFixture(t)
  fx.writeConfig({
    version: 1,
    default: { tracing: 'off' },
    agents: { claude: { preset: 'balanced' }, opencode: { helpers: { enabled: false } } },
  })
  const value = baseValue()
  setGlobalHelpers('claude', value, fx.configFile)
  const after = JSON.parse(readFileSync(fx.configFile, 'utf-8'))
  assert.deepEqual(after.agents.claude.helpers, value)
  assert.equal(after.agents.claude.preset, 'balanced')
  assert.deepEqual(after.default, { tracing: 'off' })
  assert.deepEqual(after.agents.opencode, { helpers: { enabled: false } })
  const opencodeValue = baseValue({ enabled: false })
  setGlobalHelpers('opencode', opencodeValue, fx.configFile)
  const next = JSON.parse(readFileSync(fx.configFile, 'utf-8'))
  assert.deepEqual(next.agents.opencode.helpers, opencodeValue)
  assert.deepEqual(next.agents.claude.helpers, value)
})

test('setGlobalHelpers removes the choice with null and keeps the rest of the section', t => {
  const fx = configFixture(t)
  fx.writeConfig({ version: 1, default: { tracing: 'off' }, agents: { claude: { preset: 'balanced', helpers: baseValue() } } })
  setGlobalHelpers('claude', null, fx.configFile)
  assert.deepEqual(JSON.parse(readFileSync(fx.configFile, 'utf-8')), { version: 1, default: { tracing: 'off' }, agents: { claude: { preset: 'balanced' } } })
  fx.writeConfig({ version: 1, agents: { opencode: { helpers: { enabled: false } } } })
  setGlobalHelpers('opencode', null, fx.configFile)
  assert.deepEqual(JSON.parse(readFileSync(fx.configFile, 'utf-8')), { version: 1 })
})

test('setGlobalHelpers writes nothing when the value is refused', t => {
  const fx = configFixture(t)
  assert.throws(() => setGlobalHelpers('claude', baseValue({ maxMinutes: 0 }), fx.configFile), /maxMinutes/)
  assert.equal(existsSync(fx.configFile), false)
  fx.writeConfig({ version: 1, default: { tracing: 'off' } })
  const before = readFileSync(fx.configFile, 'utf-8')
  assert.throws(() => setGlobalHelpers('opencode', baseValue({ helpers: { opencode: ['m'] } }), fx.configFile), /cannot help opencode/)
  assert.equal(readFileSync(fx.configFile, 'utf-8'), before)
})

test('helpers under default or agents.codex makes the user configuration invalid', t => {
  const root = tempDir(t, 'vajra-helper-invalid-')
  const env = { HOME: root }
  for (const section of [{ default: { helpers: { enabled: false } } }, { agents: { codex: { helpers: { enabled: false } } } }]) {
    assert.throws(() => parseUserConfig({ version: 1, ...section }, join(root, 'config.json'), env), /only "agents\.claude" and "agents\.opencode" can have helpers/)
  }
  assert.doesNotThrow(() => parseUserConfig({ version: 1, agents: { claude: { helpers: baseValue() } } }, join(root, 'config.json'), env))
  assert.doesNotThrow(() => parseUserConfig({ version: 1, agents: { opencode: { helpers: baseValue() } } }, join(root, 'config.json'), env))
})

test('a project helper choice is read back only for its project and its main agent', t => {
  const { activity } = projectFixture(t)
  assert.equal(readProjectHelpers(activity, '/p/a', 'claude'), null)
  writeProjectHelpers(activity, '/p/a', 'claude', baseValue())
  writeProjectHelpers(activity, '/p/b', 'claude', baseValue({ helpers: { codex: ['other'] } }))
  writeProjectHelpers(activity, '/p/a', 'opencode', { enabled: false })
  const a = readProjectHelpers(activity, '/p/a', 'claude')
  assert.deepEqual(a.kept, baseValue())
  assert.deepEqual(a.ceiling.helpers.get('codex'), ['gpt-6-luna'])
  assert.deepEqual(readProjectHelpers(activity, '/p/b', 'claude').ceiling.helpers.get('codex'), ['other'])
  assert.deepEqual(readProjectHelpers(activity, '/p/a', 'opencode'), { ceiling: null, kept: { enabled: false } })
  assert.equal(readProjectHelpers(activity, '/p/c', 'claude'), null)
  assert.equal(readProjectHelpers(activity, '/p/b', 'opencode'), null)
})

test('a project choice is cleared with null, and the latest write wins', t => {
  const { activity } = projectFixture(t)
  writeProjectHelpers(activity, '/p/a', 'claude', baseValue({ maxRuns: 5 }))
  writeProjectHelpers(activity, '/p/a', 'claude', baseValue({ maxRuns: 8 }))
  assert.equal(readProjectHelpers(activity, '/p/a', 'claude').ceiling.maxRuns, 8)
  const off = baseValue({ enabled: false })
  writeProjectHelpers(activity, '/p/a', 'claude', off)
  assert.deepEqual(readProjectHelpers(activity, '/p/a', 'claude'), { ceiling: null, kept: off })
  writeProjectHelpers(activity, '/p/a', 'claude', null)
  assert.equal(readProjectHelpers(activity, '/p/a', 'claude'), null)
})

test('an unreadable stored project choice throws and is not skipped', async t => {
  const { activity } = projectFixture(t)
  writeProjectHelpers(activity, '/p/a', 'claude', baseValue())
  writeProjectHelpers(activity, '/p/b', 'claude', baseValue())
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(permissionsDbPath(activity))
  const add = (project, value) => db.prepare('INSERT INTO project_settings (project, name, value, recorded_at) VALUES (?, ?, ?, 1)').run(project, 'helpers.claude', value)
  add('/p/a', '{not json')
  add('/p/b', JSON.stringify(baseValue({ maxMinutes: 0 })))
  db.close()
  assert.throws(() => readProjectHelpers(activity, '/p/a', 'claude'))
  assert.throws(() => readProjectHelpers(activity, '/p/b', 'claude'), DelegateError)
})

test('project helper rows do not appear in project defaults or their history', async t => {
  const { activity } = projectFixture(t)
  writeProjectHelpers(activity, '/p/a', 'claude', baseValue())
  writeProjectHelpers(activity, '/p/a', 'opencode', { enabled: false })
  writeProjectDefault(activity, '/p/a', 'tracing', 'off')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(permissionsDbPath(activity))
  db.prepare('INSERT INTO project_settings (project, name, value, recorded_at) VALUES (?, ?, ?, 1)').run('/p/a', 'helpers.claude', '{not json')
  db.close()
  assert.deepEqual(readProjectDefaults(activity, '/p/a'), { values: { tracing: 'off' }, ignored: [] })
  assert.deepEqual(projectDefaultHistory(activity, '/p/a').map(row => row.name), ['tracing'])
})

test('more helpers at once has to be confirmed, and leaving it out means one', () => {
  assert.deepEqual(widening(ceiling({}), ceiling({ maxAtOnce: 3 })), ['up to 3 helpers at once'])
  assert.deepEqual(widening(ceiling({ maxAtOnce: 2 }), ceiling({ maxAtOnce: 3 })), ['up to 3 helpers at once'])
  for (const less of [{}, { maxAtOnce: 1 }, { maxAtOnce: 3 }]) assert.deepEqual(widening(ceiling({ maxAtOnce: 3 }), ceiling(less)), [])
  assert.ok(!widening(null, ceiling({ maxAtOnce: 1 })).some(part => part.includes('at once')))
})
