import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * The control page's first edit writes `.vajra.json` from the session that is running. A one-run `--network open` is not a
 * setting: the file the page writes must carry the network the project would get without the flag, or one run's choice
 * becomes the project's, for every later run and for the next clone of it.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { loadLaunchPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { saveGitMode, setPanelBaseNetwork } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panelnet-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const config = join(root, 'config')
  for (const dir of [project, home, config]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state') })
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }; setPanelBaseNetwork(null) })
  const firstEdit = options => {
    const resolution = loadLaunchPolicy(project, options)
    setPanelBaseNetwork(resolution.standingNetwork)
    saveGitMode(project, 'read-only')
    return JSON.parse(readFileSync(join(project, '.vajra.json'), 'utf-8')).network
  }
  // The developer's consent to the project's file as it is now (guard/project-trust.ts), in the state directory the resolution reads.
  const trust = () => trustPolicyFile(project, { ...process.env })
  return { project, config, firstEdit, trust }
}

test('a first edit on the control page after --network open writes the standing default, not the open network of this run', t => {
  const fx = fixture(t)
  const written = fx.firstEdit({ command: ['claude'], agent: 'claude', networkMode: 'open' })
  assert.equal(written.mode, 'restricted')
  assert.deepEqual(written.presets, ['anthropic', 'npm'])
})

test('with no --network the first edit writes exactly the running network', t => {
  const fx = fixture(t)
  assert.deepEqual(fx.firstEdit({ command: ['claude'], agent: 'claude' }), { mode: 'restricted', presets: ['anthropic', 'npm'] })
})

test('--network restricted does not make the page write the default over a project that chose open in its own file', t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' } }))
  fx.trust()
  const resolution = loadLaunchPolicy(fx.project, { command: ['claude'], agent: 'claude', networkMode: 'restricted' })
  assert.equal(resolution.policy.network.mode, 'restricted', 'this run is closed')
  assert.equal(resolution.standingNetwork.mode, 'open', 'the file still says what it said')
})

test('the user\'s standing network is what a flag-free first edit starts from', t => {
  const fx = fixture(t)
  mkdirSync(join(fx.config, 'vajra'), { recursive: true, mode: 0o700 })
  writeFileSync(join(fx.config, 'vajra', 'config.json'), JSON.stringify({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['mine.example:443'] } } } }), { mode: 0o600 })
  // Changed expectation, deliberately: the user's allow-only standing network now resolves to the
  // built-in default presets plus the added host, and that effective list is the standing network
  // a first page edit writes.
  assert.deepEqual(fx.firstEdit({ command: ['claude'], agent: 'claude', networkMode: 'open' }), { mode: 'restricted', presets: ['anthropic', 'npm'], allow: ['mine.example:443'] })
  assert.ok(existsSync(join(fx.project, '.vajra.json')))
})

test('--network open replaces the user\'s restricted setting for this run, with or without a project file, as documented', t => {
  const fx = fixture(t)
  mkdirSync(join(fx.config, 'vajra'), { recursive: true, mode: 0o700 })
  writeFileSync(join(fx.config, 'vajra', 'config.json'), JSON.stringify({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['mine.example:443'] } } } }), { mode: 0o600 })
  const run = () => loadLaunchPolicy(fx.project, { command: ['claude'], agent: 'claude', networkMode: 'open' })
  assert.equal(run().policy.network.mode, 'open', 'no project file')
  assert.deepEqual(run().floorLines, [])
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  assert.equal(run().policy.network.mode, 'open', 'a project file with no network key')
  // Filtered env, so the file asks for nothing else that is looser than the floor and the only line that could appear is about the network.
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, env: { mode: 'filtered' }, network: { mode: 'open' } }))
  assert.equal(run().policy.network.mode, 'open', 'a project file that says open')
  assert.deepEqual(run().floorLines, [], 'and no line claims the project\'s network was ignored, since the flag decided')
  // Without the flag the user's setting still floors the project.
  assert.equal(loadLaunchPolicy(fx.project, { command: ['claude'], agent: 'claude' }).policy.network.mode, 'restricted')
})

test('on a project file with no network key, the page adds a host to the network the shell is really running, not to an empty list', async t => {
  const { saveNetworkAllow, saveNetworkMode, modeConfirmation } = await import(pathToFileURL(join(dist, 'panel', 'network.js')).href)
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  setPanelBaseNetwork(loadLaunchPolicy(fx.project, { command: ['claude'], agent: 'claude' }).standingNetwork)
  saveNetworkAllow(fx.project, 'extra.example:443')
  const written = JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8')).network
  assert.deepEqual(written, { mode: 'restricted', presets: ['anthropic', 'npm'], allow: ['extra.example:443'] }, 'the default presets are kept, so the agent keeps its model API')
  // Switching to restricted on a keyless file keeps the running list too, rather than writing an empty allowlist.
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  saveNetworkMode(fx.project, 'restricted', modeConfirmation('restricted'))
  assert.deepEqual(JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8')).network, { mode: 'restricted', presets: ['anthropic', 'npm'] })
})
