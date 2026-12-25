import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { SETTINGS, SETTING_NAMES, resolveSettings, parseSettingValue, checkSettingName, settingDef, SettingsError, SOURCE_TEXT } = await load('settings/registry.js')
const { createSessionSettings } = await load('session/settings-state.js')
const { settingsView } = await load('panel/settings.js')
const { cliSettingValues, globalSettingValues } = await load('settings/layers.js')

test('every registered setting has a built-in value its own type accepts, and the registry names each layer\'s storage', () => {
  assert.deepEqual(SETTINGS.map(def => def.name), [...SETTING_NAMES])
  for (const def of SETTINGS) {
    assert.equal(parseSettingValue(def.name, def.builtIn), def.builtIn, def.name)
    assert.ok(def.storage.global && def.storage.project, def.name)
    for (const value of def.values) assert.equal(parseSettingValue(def.name, value), value)
  }
})

test('values are checked against the registry, never rounded: a name or value outside it is refused with what is accepted', () => {
  assert.throws(() => checkSettingName('nonsense'), error => error instanceof SettingsError && /unknown setting "nonsense"/.test(error.message) && /network, git, env/.test(error.message))
  assert.throws(() => checkSettingName(42), SettingsError)
  assert.throws(() => checkSettingName('__proto__'), SettingsError)
  assert.throws(() => parseSettingValue('git', 'Commit'), /read-only, commit/)
  assert.throws(() => parseSettingValue('git', true), SettingsError)
  assert.throws(() => parseSettingValue('clipboardImages', 'maybe'), /on or off/)
  assert.throws(() => parseSettingValue('tracing', ['off']), SettingsError)
  assert.equal(parseSettingValue('clipboardImages', 'off'), false)
  assert.equal(parseSettingValue('overloadGuard', 'true'), true)
})

test('precedence is built-in, global, project, flags typed for the run, then this session', () => {
  const none = resolveSettings({})
  assert.equal(none.tracing.value, 'exec')
  assert.equal(none.tracing.source, 'builtIn')

  const global = resolveSettings({ global: { tracing: 'full' }, globalFrom: { tracing: 'agents.claude' } })
  assert.equal(global.tracing.value, 'full')
  assert.equal(global.tracing.source, 'global')
  assert.equal(global.tracing.globalFrom, 'agents.claude')

  const project = resolveSettings({ global: { tracing: 'full' }, project: { tracing: 'off' } })
  assert.deepEqual([project.tracing.value, project.tracing.source], ['off', 'project'])

  const cli = resolveSettings({ global: { tracing: 'full' }, project: { tracing: 'off' }, cli: { tracing: 'reads' } })
  assert.deepEqual([cli.tracing.value, cli.tracing.source], ['reads', 'cli'])

  const session = resolveSettings({ global: { tracing: 'full' }, project: { tracing: 'off' }, cli: { tracing: 'reads' }, session: { tracing: 'exec' } })
  assert.deepEqual([session.tracing.value, session.tracing.source], ['exec', 'session'])
  assert.deepEqual(session.tracing.layers, { builtIn: 'exec', global: 'full', project: 'off', cli: 'reads', session: 'exec' })
})

test('each setting resolves on its own: one setting\'s layers never leak into another', () => {
  const resolved = resolveSettings({ global: { network: 'open' }, project: { env: 'passthrough' }, session: { overloadGuard: false } })
  assert.deepEqual(['network', 'git', 'env', 'tracing', 'overloadGuard', 'clipboardImages'].map(name => resolved[name].source), ['global', 'builtIn', 'project', 'builtIn', 'session', 'builtIn'])
})

test('clearing the session\'s choice falls back to the layer below it, and the row says which', () => {
  const overridden = resolveSettings({ global: { git: 'read-only' }, project: { network: 'open' }, cli: { network: 'restricted' }, session: { network: 'open' } })
  assert.equal(overridden.network.value, 'open')
  assert.equal(overridden.network.source, 'session')
  assert.equal(overridden.network.fallback, 'restricted')
  assert.equal(overridden.network.fallbackSource, 'cli')
  const cleared = resolveSettings({ project: { network: 'open' }, cli: { network: 'restricted' } })
  assert.equal(cleared.network.value, overridden.network.fallback)
  assert.equal(cleared.network.source, overridden.network.fallbackSource)
})

test('a value that came from a handed-in policy is named as the policy, and the session\'s own choice still beats it', () => {
  const fromPolicy = resolveSettings({ project: { git: 'read-only' }, actual: { git: 'commit', network: 'restricted', env: 'filtered' } })
  assert.deepEqual([fromPolicy.git.value, fromPolicy.git.source], ['commit', 'policy'])
  assert.equal(fromPolicy.network.source, 'builtIn', 'a launch value the layers agree with is not relabelled')
  const overridden = resolveSettings({ session: { git: 'read-only' }, actual: { git: 'read-only' } })
  assert.deepEqual([overridden.git.value, overridden.git.source], ['read-only', 'session'])
})

test('built-in values that depend on how the session runs can be supplied (a headless run records nothing unless asked)', () => {
  assert.equal(resolveSettings({ builtIn: { tracing: 'off' } }).tracing.value, 'off')
  assert.equal(resolveSettings({ builtIn: { tracing: 'off' }, project: { tracing: 'full' } }).tracing.value, 'full')
})

test('loosening values carry a confirmation sentence, and Git commit mode cannot be a stored default', () => {
  assert.match(settingDef('network').loosens('open'), /open networking/)
  assert.equal(settingDef('network').loosens('restricted'), null)
  assert.match(settingDef('git').loosens('commit'), /commits/)
  assert.match(settingDef('env').loosens('passthrough'), /every variable/)
  assert.match(settingDef('overloadGuard').loosens(false), /overload protection off/)
  assert.equal(settingDef('tracing').loosens('off'), null)
  assert.match(settingDef('git').notDefault('commit'), /never stored as a default/)
  assert.equal(settingDef('git').notDefault('read-only'), null)
  assert.equal(settingDef('network').notDefault('open'), null)
})

test('flags typed for the run become the cli layer, in the order they always had', () => {
  assert.deepEqual(cliSettingValues({}), {})
  assert.deepEqual(cliSettingValues({ networkMode: 'open', gitCommit: true }), { network: 'open', git: 'commit' })
  assert.equal(cliSettingValues({ trace: true, traceExecOnly: true }).tracing, 'full')
  assert.equal(cliSettingValues({ traceReads: true, trace: false }).tracing, 'reads')
  assert.equal(cliSettingValues({ traceExecOnly: true }).tracing, 'exec')
  assert.equal(cliSettingValues({ trace: false }).tracing, 'off')
  assert.deepEqual(cliSettingValues({ overloadEnabled: false }), { overloadGuard: false })
  assert.deepEqual(cliSettingValues({ overloadEnabled: true }), {})
})

test('the global layer is read from the user configuration merge, with the section that wrote each value', () => {
  assert.deepEqual(globalSettingValues(null), { values: {}, from: {} })
  const effective = {
    git: 'read-only', gitSource: 'default',
    network: { mode: 'open' }, networkModeSource: 'agents.claude',
    env: { mode: 'passthrough' },
    tracing: 'off', tracingSource: 'default+agents.codex',
    overload: { enabled: false }, overloadSources: { enabled: 'default' },
    clipboardImages: false, clipboardImagesSource: 'default',
  }
  const { values, from } = globalSettingValues(effective)
  assert.deepEqual(values, { git: 'read-only', network: 'open', tracing: 'off', overloadGuard: false, clipboardImages: false })
  assert.equal(from.network, 'agents.claude')
  assert.equal('env' in values, false, 'an env section with no mode of its own is not a value for the env mode')
})

test('the session\'s settings are checked again on the way in, survive for the run, and a live handler is used only when one is registered', () => {
  const state = createSessionSettings()
  assert.deepEqual(state.values(), {})
  state.set('tracing', 'off')
  assert.equal(state.has('tracing'), true)
  assert.deepEqual(state.values(), { tracing: 'off' })
  assert.throws(() => state.set('tracing', 'loud'), SettingsError)
  assert.throws(() => state.set('nonsense', 'x'), SettingsError)
  state.clear('tracing')
  assert.equal(state.has('tracing'), false)

  assert.equal(state.tryLive('clipboardImages', false), false, 'no handler: the change waits for a restart')
  assert.equal(settingDef('clipboardImages').apply, 'live')
  assert.equal(settingDef('overloadGuard').apply, 'live')
  assert.deepEqual(SETTINGS.filter(def => def.apply === 'live').map(def => def.name), ['overloadGuard', 'clipboardImages'], 'the rest are fixed as the shell starts')
  assert.ok(settingDef('clipboardImages').liveNote && settingDef('overloadGuard').liveNote)
  assert.throws(() => state.onLive('tracing', () => true), /not a live setting/)
  // Only a setting declared live can take a handler.
  const seen = []
  state.onLive('clipboardImages', value => { seen.push(value); return true })
  assert.equal(state.tryLive('clipboardImages', false), true)
  assert.deepEqual(seen, [false])
  state.onLive('clipboardImages', () => { throw new Error('boom') })
  assert.equal(state.tryLive('clipboardImages', true), false, 'a handler that throws never counts as applied')
})

test('the Settings answer says what is pending a restart, skips settings nothing acts on, and gives each choice its confirmation', () => {
  const applied = resolveSettings({})
  const next = resolveSettings({ session: { network: 'open', clipboardImages: true } })
  const view = settingsView(next, applied, name => name === 'network' || name === 'clipboardImages')
  const row = name => view.settings.find(entry => entry.name === name)
  assert.equal(view.pendingRestart, true)
  assert.equal(row('network').pendingRestart, true)
  assert.equal(row('network').overridden, true)
  assert.equal(row('network').sourceText, SOURCE_TEXT.session)
  assert.equal(row('network').fallback, 'restricted')
  assert.match(row('network').choices.find(choice => choice.value === 'open').confirm, /open networking/)
  assert.equal(row('network').choices.find(choice => choice.value === 'restricted').confirm, null)
  assert.equal(row('git').choices.find(choice => choice.value === 'commit').notDefault !== null, true)
  assert.equal(row('clipboardImages').wired, true)
  assert.match(row('clipboardImages').choices.find(choice => choice.value === true).confirm, /read any image you copy, even while you are away/)
  assert.equal(row('clipboardImages').choices.find(choice => choice.value === false).confirm, null)
  assert.equal(row('clipboardImages').pendingRestart, true, 'the broker is made as the launch is built, so a change waits for the restart')
  assert.equal(settingsView(applied, applied, () => false).pendingRestart, false)
  // A setting nothing acts on yet is stored and shown, and never asks for a restart.
  const def = settingDef('clipboardImages')
  def.wired = false
  def.placeholderNote = 'not acted on yet'
  try {
    const placeholder = settingsView(next, applied, () => true).settings.find(entry => entry.name === 'clipboardImages')
    assert.equal(placeholder.pendingRestart, false)
    assert.equal(placeholder.note, 'not acted on yet')
  } finally {
    def.wired = true
    delete def.placeholderNote
  }
})
