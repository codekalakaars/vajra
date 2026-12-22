import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { loadLaunchPolicy, readSessionPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, files = { 'package.json': '{}\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-config-netallow-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const config = join(root, 'config')
  for (const dir of [project, home, config]) mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const full = join(project, name)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete env[name]
  const resolve = (options = {}) => {
    const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
    process.env.HOME = home
    process.env.XDG_CONFIG_HOME = config
    try { return loadLaunchPolicy(project, options) } finally {
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME
      if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME
    }
  }
  const cliRun = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  const run = (args, extra = {}) => cliRun(['run', '--no-browser', '--headless', ...args], extra)
  const writeConfig = object => {
    mkdirSync(join(config, 'vajra'), { recursive: true, mode: 0o700 })
    chmodSync(join(config, 'vajra'), 0o700)
    writeFileSync(join(config, 'vajra', 'config.json'), JSON.stringify(object), { mode: 0o600 })
    chmodSync(join(config, 'vajra', 'config.json'), 0o600)
  }
  const writeProject = object => writeFileSync(join(project, '.vajra.json'), JSON.stringify(object))
  // Only an explicitly named file is read for a session; the helpers pass the snapshot the same way the CLI does.
  const imported = object => {
    writeProject(object)
    return { sessionPolicy: readSessionPolicy(join(project, '.vajra.json')), sessionPolicySource: 'imported' }
  }
  return { root, project, home, config, env, resolve, run, cliRun, writeConfig, writeProject, imported }
}

test('config set network.allow alone adds to the built-in default (loadLaunchPolicy and a real run)', { skip }, t => {
  const fx = fixture(t)
  const set = fx.cliRun(['config', 'set', 'claude', 'network.allow', 'example.test:443'])
  assert.equal(set.status, 0, set.stderr)

  const resolved = fx.resolve({ command: ['claude'], agent: 'claude' })
  assert.equal(resolved.policy.network.mode, 'restricted')
  for (const host of ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443', 'example.test:443']) {
    assert.ok(resolved.policy.network.effective.includes(host), `${host} in ${resolved.policy.network.effective.join(', ')}`)
  }

  const result = fx.run(['--agent', 'claude', '--', 'sh', '-c', 'echo ran'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ran/)
  for (const host of ['api.anthropic.com:443', 'platform.claude.com:443', 'example.test:443']) {
    assert.ok(result.stderr.includes(host), `${host} in status line: ${result.stderr}`)
  }
  assert.match(result.stderr, /network: restricted to /)
})

test('an explicit user network.presets still defines the base, to which allow entries are added', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', presets: ['npm'], allow: ['example.test:443'] } } } })
  const net = fx.resolve({ command: ['claude'], agent: 'claude' }).policy.network
  assert.deepEqual(net.effective, ['example.test:443', 'registry.npmjs.org:443'])
})

test('an explicit user network.mode open still opens', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'open' } } } })
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).policy.network.mode, 'open')
})

test('a checkout .vajra.json is never read for network; an imported policy states its complete list as given', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['example.test:443'] } } } })

  // The file in the checkout asks for an open network, but a launch that does not name it gets the user configuration's restricted list.
  fx.writeProject({ version: 1, network: { mode: 'open' } })
  const ignored = fx.resolve({ command: ['claude'], agent: 'claude' })
  assert.equal(ignored.policySource, 'default')
  assert.equal(ignored.policy.network.mode, 'restricted')
  for (const host of ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443', 'example.test:443']) {
    assert.ok(ignored.policy.network.effective.includes(host), `${host} in ${ignored.policy.network.effective.join(', ')}`)
  }
  assert.deepEqual(ignored.floorLines, [], 'an ignored file is never reported on')

  // An imported policy that omits network takes the configuration's effective network.
  const omitted = fx.resolve({ command: ['claude'], agent: 'claude', ...fx.imported({ version: 1 }) })
  assert.equal(omitted.policySource, 'imported')
  for (const host of ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443', 'example.test:443']) {
    assert.ok(omitted.policy.network.effective.includes(host), `${host} in ${omitted.policy.network.effective.join(', ')}`)
  }

  // A stated network is applied as given: not floored by the user's list, and the policy's own allow entry is kept.
  const stated = fx.resolve({ command: ['claude'], agent: 'claude', ...fx.imported({ version: 1, network: { mode: 'restricted', presets: ['anthropic'], allow: ['project.example:443'] } }) })
  assert.deepEqual(stated.policy.network.effective, ['api.anthropic.com:443', 'platform.claude.com:443', 'project.example:443'])
  assert.deepEqual(stated.floorLines, [], 'a named policy is applied as given, not floored')

  // An imported open network stays open for that run.
  const opened = fx.resolve({ command: ['claude'], agent: 'claude', ...fx.imported({ version: 1, network: { mode: 'open' } }) })
  assert.equal(opened.policy.network.mode, 'open')
  assert.deepEqual(opened.floorLines, [])
})

test('config show prints the effective mode and hosts, built-in separately from added', t => {
  const fx = fixture(t)
  let show = fx.cliRun(['config', 'show', '--agent', 'claude'])
  assert.equal(show.status, 0, show.stderr)
  assert.match(show.stdout, /restricted \(built-in default\)/)
  assert.doesNotMatch(show.stdout, /network\.mode: open \(source: built-in\)/)
  assert.match(show.stdout, /api\.anthropic\.com:443/)
  assert.match(show.stdout, /platform\.claude\.com:443/)

  assert.equal(fx.cliRun(['config', 'set', 'claude', 'network.allow', 'example.test:443']).status, 0)
  show = fx.cliRun(['config', 'show', '--agent', 'claude'])
  assert.equal(show.status, 0, show.stderr)
  assert.match(show.stdout, /network\.mode: restricted/)
  assert.match(show.stdout, /network\.allow: example\.test:443/)
  assert.match(show.stdout, /built-in.*api\.anthropic\.com:443/)
  assert.match(show.stdout, /example\.test:443/)
})

test('config unset removes a single network.allow entry', t => {
  const fx = fixture(t)
  assert.equal(fx.cliRun(['config', 'set', 'claude', 'network.allow', 'example.test:443']).status, 0)
  assert.equal(fx.cliRun(['config', 'set', 'claude', 'network.allow', 'other.example:443']).status, 0)
  const unset = fx.cliRun(['config', 'unset', 'claude', 'network.allow', 'example.test:443'])
  assert.equal(unset.status, 0, unset.stderr)
  const saved = JSON.parse(readFileSync(join(fx.config, 'vajra', 'config.json'), 'utf-8'))
  assert.deepEqual(saved.agents.claude.network.allow, ['other.example:443'])
  const before = readFileSync(join(fx.config, 'vajra', 'config.json'), 'utf-8')
  assert.equal(fx.cliRun(['config', 'unset', 'claude', 'network.allow', 'example.test:443']).status, 125)
  assert.equal(readFileSync(join(fx.config, 'vajra', 'config.json'), 'utf-8'), before)
})

test('why names a user-added host as added by your configuration (network.allow)', t => {
  const fx = fixture(t, { 'a.txt': 'x\n' })
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['example.test:443'] } } } })
  const added = fx.cliRun(['why', '--agent', 'claude', 'example.test:443'])
  assert.equal(added.status, 0, `${added.stdout}\n${added.stderr}`)
  assert.match(added.stdout, /example\.test:443: allowed/)
  assert.match(added.stdout, /added by your configuration \(network\.allow\)/)
  const builtin = fx.cliRun(['why', '--agent', 'claude', 'api.anthropic.com:443'])
  assert.equal(builtin.status, 0, `${builtin.stdout}\n${builtin.stderr}`)
  assert.match(builtin.stdout, /allowed/)
  const refused = fx.cliRun(['why', '--agent', 'claude', 'refused.example:443'])
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /vajra config set claude network\.allow refused\.example:443/)
  assert.match(refused.stdout, /adds/)
})
