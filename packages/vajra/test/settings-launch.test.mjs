import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { loadLaunchPolicy } = await load('cli/session-launch.js')
const { writeProjectDefault } = await load('session/settings-db.js')
const { activityRoot } = await load('activity/log.js')

// The launch is resolved in this process, so the home, state and configuration folders are this test's own, restored after.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-settings-launch-')))
const saved = {}
for (const [key, value] of Object.entries({ HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache') })) {
  saved[key] = process.env[key]
  process.env[key] = value
  mkdirSync(value, { recursive: true })
}
process.on('exit', () => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  rmSync(root, { recursive: true, force: true })
})

let counter = 0
function project() {
  const dir = join(root, `project-${counter++}`)
  // Commit mode needs a real .git folder, so every project has one.
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{}\n')
  return dir
}
function config(value) {
  const dir = join(root, 'config', 'vajra')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(value), { mode: 0o600 })
}
const noConfig = () => rmSync(join(root, 'config', 'vajra'), { recursive: true, force: true })
const pick = (resolution, name) => [resolution.settings[name].value, resolution.settings[name].source]

test('with nothing set, every setting is its built-in value and the policy agrees', () => {
  noConfig()
  const r = loadLaunchPolicy(project(), { settings: { project: {} } })
  assert.deepEqual(['network', 'git', 'env', 'tracing', 'overloadGuard', 'clipboardImages'].map(name => pick(r, name)), [['restricted', 'builtIn'], ['read-only', 'builtIn'], ['filtered', 'builtIn'], ['exec', 'builtIn'], [true, 'builtIn'], [false, 'builtIn']])
  assert.deepEqual([r.policy.network.mode, r.policy.git, r.policy.env.mode], ['restricted', 'read-only', 'filtered'])
})

test('a global default applies to a new session, and says which section of the configuration it came from', () => {
  config({ version: 1, default: { network: { mode: 'open' }, env: { mode: 'passthrough' }, tracing: 'off', clipboardImages: false }, agents: { claude: { tracing: 'full' } } })
  const r = loadLaunchPolicy(project(), { settings: { project: {} } })
  assert.deepEqual([pick(r, 'network'), pick(r, 'env'), pick(r, 'tracing'), pick(r, 'clipboardImages')], [['open', 'global'], ['passthrough', 'global'], ['off', 'global'], [false, 'global']])
  assert.deepEqual([r.policy.network.mode, r.policy.env.mode], ['open', 'passthrough'])
  assert.equal(r.settings.tracing.globalFrom, 'default')
  const agent = loadLaunchPolicy(project(), { command: ['claude'], agent: 'claude', settings: { project: {} } })
  assert.equal(agent.settings.tracing.value, 'full')
  assert.equal(agent.settings.tracing.globalFrom, 'default+agents.claude')
})

test('a project default beats the global default, in both directions', () => {
  config({ version: 1, default: { network: { mode: 'open' }, env: { mode: 'filtered' } } })
  const dir = project()
  const r = loadLaunchPolicy(dir, { settings: { project: { network: 'restricted', env: 'passthrough' } } })
  assert.deepEqual([pick(r, 'network'), pick(r, 'env')], [['restricted', 'project'], ['passthrough', 'project']])
  assert.deepEqual([r.policy.network.mode, r.policy.env.mode], ['restricted', 'passthrough'], 'the policy the shell is built from follows the setting')
  assert.deepEqual(r.standingPolicy.network.mode, 'restricted')
  noConfig()
  const open = loadLaunchPolicy(project(), { settings: { project: { network: 'open' } } })
  assert.deepEqual([pick(open, 'network'), open.policy.network.mode], [['open', 'project'], 'open'])
})

test('a project default of read-only Git beats a global commit written by hand, and a project default can be read from the state directory', () => {
  config({ version: 1, default: { git: 'commit' } })
  const dir = project()
  assert.deepEqual([pick(loadLaunchPolicy(dir, { settings: { project: {} } }), 'git'), loadLaunchPolicy(dir, { settings: { project: {} } }).policy.git], [['commit', 'global'], 'commit'])
  writeProjectDefault(activityRoot(), dir, 'git', 'read-only')
  const stored = loadLaunchPolicy(dir)
  assert.deepEqual([pick(stored, 'git'), stored.policy.git], [['read-only', 'project'], 'read-only'], 'read with no test hook: from vajra.db, keyed by the project')
  assert.deepEqual(pick(loadLaunchPolicy(project()), 'git'), ['commit', 'global'], 'another project does not see it')
})

test('flags typed for the run beat every default', () => {
  config({ version: 1, default: { network: { mode: 'open' } } })
  const dir = project()
  const flagged = loadLaunchPolicy(dir, { networkMode: 'restricted', gitCommit: true, settings: { project: { network: 'open' }, cli: { traceReads: true, overloadEnabled: false } } })
  assert.deepEqual([pick(flagged, 'network'), pick(flagged, 'git'), pick(flagged, 'tracing'), pick(flagged, 'overloadGuard')], [['restricted', 'cli'], ['commit', 'cli'], ['reads', 'cli'], [false, 'cli']])
  assert.deepEqual([flagged.policy.network.mode, flagged.policy.git], ['restricted', 'commit'])
})

test('this session\'s own choice beats the flags typed for the run, and clearing it falls back to them', () => {
  noConfig()
  const dir = project()
  const base = { networkMode: 'open', gitCommit: true, settings: { project: { env: 'passthrough' }, cli: { trace: false } } }
  const flagged = loadLaunchPolicy(dir, base)
  assert.deepEqual([pick(flagged, 'network'), pick(flagged, 'git'), flagged.policy.network.mode, flagged.policy.git], [['open', 'cli'], ['commit', 'cli'], 'open', 'commit'])

  const overridden = loadLaunchPolicy(dir, { ...base, settings: { ...base.settings, session: { network: 'restricted', git: 'read-only', env: 'filtered', tracing: 'reads' } } })
  assert.deepEqual([pick(overridden, 'network'), pick(overridden, 'git'), pick(overridden, 'env'), pick(overridden, 'tracing')], [['restricted', 'session'], ['read-only', 'session'], ['filtered', 'session'], ['reads', 'session']])
  assert.deepEqual([overridden.policy.network.mode, overridden.policy.git, overridden.policy.env.mode], ['restricted', 'read-only', 'filtered'], 'the shell is built from the session\'s choice')
  assert.equal(overridden.settings.network.fallback, 'open')
  assert.equal(overridden.settings.network.fallbackSource, 'cli')
  assert.equal(overridden.settings.env.fallback, 'passthrough')
  assert.equal(overridden.settings.env.fallbackSource, 'project')

  // Clearing is simply asking again without the session's choice: the layers below answer.
  const cleared = loadLaunchPolicy(dir, base)
  assert.deepEqual([pick(cleared, 'network'), cleared.policy.network.mode], [[overridden.settings.network.fallback, overridden.settings.network.fallbackSource], 'open'])
})

test('a session\'s choice of the network or the environment keeps the rest of that policy: hosts it was allowed and the variables it hides', () => {
  noConfig()
  const dir = project()
  const policy = { version: 1, network: { mode: 'restricted', allow: ['api.example:443'] }, env: { mode: 'filtered', allow: ['KEEP_*'], deny: ['SECRET_*'] } }
  const same = loadLaunchPolicy(dir, { sessionPolicy: policy, sessionPolicySource: 'dashboard', settings: { project: {}, session: { network: 'restricted' } } })
  assert.ok(same.policy.network.effective.includes('api.example:443'), 'restricted over restricted changes nothing')
  const open = loadLaunchPolicy(dir, { sessionPolicy: policy, sessionPolicySource: 'dashboard', settings: { project: {}, session: { network: 'open', env: 'passthrough' } } })
  assert.equal(open.policy.network.mode, 'open')
  assert.deepEqual([open.policy.env.mode, open.policy.env.allow, open.policy.env.deny], ['passthrough', [], ['SECRET_*']], 'the allow list cannot sit beside passthrough; the deny list stays')
})

test('a value a handed-in policy states is named as the policy, and defaults do not rewrite it', () => {
  noConfig()
  const dir = project()
  const imported = { version: 1, git: 'commit', network: { mode: 'open' }, env: { mode: 'passthrough' } }
  const r = loadLaunchPolicy(dir, { sessionPolicy: imported, sessionPolicySource: 'imported', settings: { project: { network: 'restricted', env: 'filtered' } } })
  assert.deepEqual([pick(r, 'git'), pick(r, 'network'), pick(r, 'env')], [['commit', 'policy'], ['open', 'policy'], ['passthrough', 'policy']])
  assert.deepEqual([r.policy.git, r.policy.network.mode, r.policy.env.mode], ['commit', 'open', 'passthrough'], 'the policy states what it states')
  const beaten = loadLaunchPolicy(dir, { sessionPolicy: imported, sessionPolicySource: 'imported', settings: { project: {}, session: { git: 'read-only', network: 'restricted' } } })
  assert.deepEqual([pick(beaten, 'git'), pick(beaten, 'network'), beaten.policy.git, beaten.policy.network.mode], [['read-only', 'session'], ['restricted', 'session'], 'read-only', 'restricted'])
})

test('a headless run records nothing unless asked, the review preset passes the environment through, and an unusable stored default is reported', () => {
  noConfig()
  const dir = project()
  assert.deepEqual(pick(loadLaunchPolicy(dir, { settings: { project: {}, headless: true } }), 'tracing'), ['off', 'builtIn'])
  assert.deepEqual(pick(loadLaunchPolicy(dir, { settings: { project: { tracing: 'full' }, headless: true } }), 'tracing'), ['full', 'project'])
  const review = loadLaunchPolicy(dir, { preset: 'review', settings: { project: {} } })
  assert.deepEqual([pick(review, 'env'), review.policy.env.mode], [['passthrough', 'builtIn'], 'passthrough'])

  writeProjectDefault(activityRoot(), dir, 'tracing', 'off')
  const stored = loadLaunchPolicy(dir)
  assert.deepEqual(pick(stored, 'tracing'), ['off', 'project'])
  assert.deepEqual(stored.settingsNotes, [])
})

test('what a resolution carries is what the permissions record will say: every setting, its value and the layer that decided it', () => {
  noConfig()
  const dir = project()
  const r = loadLaunchPolicy(dir, { settings: { project: { tracing: 'off' }, session: { overloadGuard: false } } })
  const recorded = Object.fromEntries(Object.entries(r.settings).map(([name, row]) => [name, { value: row.value, source: row.source }]))
  assert.deepEqual(recorded.tracing, { value: 'off', source: 'project' })
  assert.deepEqual(recorded.overloadGuard, { value: false, source: 'session' })
  assert.deepEqual(Object.keys(recorded), ['network', 'git', 'env', 'tracing', 'overloadGuard', 'clipboardImages'])
})
