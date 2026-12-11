import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `network.allow` in the *user* config adds to the built-in default allowlist
 * (the agent's presets plus the detected ecosystems' registries); it must not
 * replace it. An explicit user `network.mode: open` still opens, and an
 * explicit user `network.presets` still defines the base to which allow
 * entries are added. A project's own `.vajra.json` network is different: it
 * states the project's complete list, subject to the user-config floor
 * computed on the resulting effective list.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { loadLaunchPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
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
  return { root, project, home, config, env, resolve, run, cliRun, writeConfig, writeProject }
}

test('config set network.allow alone adds to the built-in default (loadLaunchPolicy and a real run)', { skip }, t => {
  const fx = fixture(t)
  // The exact trap: the one suggested command on its own.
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

test('a project file with its own network states its complete list, floored by the resulting user effective list', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['example.test:443'] } } } })

  // A project file that says nothing about the network gets default + user addition.
  fx.writeProject({ version: 1 })
  let net = fx.resolve({ command: ['claude'], agent: 'claude' }).policy.network
  for (const host of ['api.anthropic.com:443', 'platform.claude.com:443', 'example.test:443']) {
    assert.ok(net.effective.includes(host), `${host} in ${net.effective.join(', ')}`)
  }

  // Its own complete list: the agent preset it names survives the floor
  // (it is in the resulting user effective list); hosts neither list agrees
  // on are dropped, and the user-added host is not smuggled past the
  // project's own complete list.
  fx.writeProject({ version: 1, network: { mode: 'restricted', presets: ['anthropic'], allow: ['project.example:443'] } })
  const floored = fx.resolve({ command: ['claude'], agent: 'claude' })
  assert.deepEqual(floored.policy.network.effective, ['api.anthropic.com:443', 'platform.claude.com:443'])
  assert.ok(floored.floorLines.some(line => line.includes('ignored .vajra.json network')), floored.floorLines.join(''))

  // A project that tries to open the network cannot loosen the floor.
  fx.writeProject({ version: 1, network: { mode: 'open' } })
  const opened = fx.resolve({ command: ['claude'], agent: 'claude' })
  assert.equal(opened.policy.network.mode, 'restricted')
  for (const host of ['api.anthropic.com:443', 'example.test:443']) {
    assert.ok(opened.policy.network.effective.includes(host), `${host} in ${opened.policy.network.effective.join(', ')}`)
  }
  assert.ok(opened.floorLines.some(line => line.includes('ignored .vajra.json network')))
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
  // The user's added host is shown separately from the built-in hosts.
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
  // Removing it again is refused and changes nothing.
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
  // The built-in host is still allowed on its own terms.
  const builtin = fx.cliRun(['why', '--agent', 'claude', 'api.anthropic.com:443'])
  assert.equal(builtin.status, 0, `${builtin.stdout}\n${builtin.stderr}`)
  assert.match(builtin.stdout, /allowed/)
  // A refused host's hint states that the command adds the host.
  const refused = fx.cliRun(['why', '--agent', 'claude', 'refused.example:443'])
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /vajra config set claude network\.allow refused\.example:443/)
  assert.match(refused.stdout, /adds/)
})
