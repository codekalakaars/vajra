import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * The network nobody configured is restricted: the agent's own model API and the registries of the ecosystems found in the
 * project, exact hosts only. A project file's own network and `--network` replace it; the user's
 * `network.allow` adds to it, an explicit user preset list defines the base, and an explicit user
 * `open` opens.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { defaultNetwork } = await import(pathToFileURL(join(dist, 'guard', 'default-network.js')).href)
const { loadLaunchPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, files = { 'package.json': '{}\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-netdefault-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const config = join(root, 'config')
  for (const dir of [project, home, config]) mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  // The developer's consent to the project's file as it is now (guard/project-trust.ts): a file that names hosts beyond the
  // default, or an open network, applies only after this, in the state directory the resolution reads.
  const trust = () => trustPolicyFile(project, { ...env })
  const resolve = (options = {}) => {
    const saved = { ...process.env }
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state') })
    try { return loadLaunchPolicy(project, options).policy.network } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  }
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  const writeConfig = object => { mkdirSync(join(config, 'vajra'), { recursive: true, mode: 0o700 }); writeFileSync(join(config, 'vajra', 'config.json'), JSON.stringify(object), { mode: 0o600 }) }
  return { root, project, home, config, env, resolve, run, writeConfig, trust }
}

test('the default names an agent preset and ecosystem presets, once each, and refuses a name that is not a preset', () => {
  assert.deepEqual(defaultNetwork(['anthropic'], ['npm', undefined, 'npm']), { mode: 'restricted', presets: ['anthropic', 'npm'] })
  assert.deepEqual(defaultNetwork([], []), { mode: 'restricted', presets: [] })
  assert.throws(() => defaultNetwork(['no-such-preset'], []), /does not exist/)
  assert.throws(() => defaultNetwork(['__proto__'], []), /does not exist/)
})

test('no file: restricted to the chosen agent\'s model API and the project\'s registry, and nothing else', t => {
  const fx = fixture(t)
  const claude = fx.resolve({ command: ['claude'], agent: 'claude' })
  assert.equal(claude.mode, 'restricted')
  assert.deepEqual(claude.effective, ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443'])
  const none = fx.resolve({ command: ['true'], agent: 'none' })
  assert.deepEqual(none.effective, ['registry.npmjs.org:443'])
  const codex = fx.resolve({ command: ['codex'], agent: 'codex' })
  assert.deepEqual(codex.effective, ['api.openai.com:443', 'auth.openai.com:443', 'chatgpt.com:443', 'registry.npmjs.org:443'])
  // A shell granted every agent gets every agent's model host; a list narrows it the same way.
  const shell = fx.resolve({ agent: 'all' })
  for (const host of ['api.anthropic.com:443', 'api.openai.com:443', 'registry.npmjs.org:443']) assert.ok(shell.effective.includes(host), host)
  const two = fx.resolve({ agent: 'claude,codex' })
  assert.ok(two.effective.includes('api.anthropic.com:443') && two.effective.includes('api.openai.com:443'), 'both listed agents keep their hosts')
  assert.ok(!two.effective.includes('models.opencode.ai:443'), 'an unlisted agent contributes no host')
})

test('a project with nothing recognisable gets no registry, only the agent', t => {
  const fx = fixture(t, { 'notes.txt': 'x\n' })
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude' }).effective, ['api.anthropic.com:443', 'platform.claude.com:443'])
  assert.deepEqual(fx.resolve({ command: ['true'], agent: 'none' }).effective, [])
})

test('a project file with no network key gets the default; one that says so keeps what it says', t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'restricted')
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude' }).effective, ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443'])
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' } }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'restricted', 'an open network the developer has not trusted is not applied')
  fx.trust()
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'open', 'a project that chose an open network, and was trusted, is not overridden')
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['only.example:443'] } }))
  fx.trust()
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude' }).effective, ['only.example:443'], 'an explicit allowlist is exactly that, with no agent preset added behind it')
})

test('--network open and --network restricted are this run only and beat the file and the default', t => {
  const fx = fixture(t)
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude', networkMode: 'open' }).mode, 'open')
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['only.example:443'] } }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude', networkMode: 'open' }).mode, 'open')
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' } }))
  const closed = fx.resolve({ command: ['claude'], agent: 'claude', networkMode: 'restricted' })
  assert.equal(closed.mode, 'restricted')
  assert.deepEqual(closed.effective, ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443'])
})

test('the user\'s network.allow adds to the default (an explicit open still opens), and still floors a project file', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { network: { mode: 'open' } } })
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'open', 'a developer who chose open gets open without a project file')
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'open', 'and for a file that took no position')
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['mine.example:443'] } } } })
  // Changed expectation, deliberately: `allow` adds to the built-in default instead of replacing
  // it, so Claude keeps its model API and the project's registry alongside the added host.
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude' }).effective, ['api.anthropic.com:443', 'mine.example:443', 'platform.claude.com:443', 'registry.npmjs.org:443'])
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' } }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'restricted', 'a project cannot open what the user restricted')
})

test('a real run is restricted with no setting at all: direct connections fail, the proxy refuses other hosts, and the first refusal says how to allow one', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['--agent', 'none', '--', 'python3', '-c', `
import os, socket
s = socket.socket(); s.settimeout(4)
try:
    s.connect(('1.1.1.1', 443)); print('DIRECT-REACHED')
except Exception as e:
    print('direct-blocked')
print('proxy-set' if os.environ.get('HTTPS_PROXY') else 'NO-PROXY')
import urllib.request
try:
    urllib.request.urlopen('https://example.com/', timeout=6).read(1); print('EXAMPLE-REACHED')
except Exception as e:
    print('example-refused')
`])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /direct-blocked/)
  assert.match(result.stdout, /proxy-set/)
  assert.match(result.stdout, /example-refused/)
  assert.doesNotMatch(result.stdout, /REACHED/)
  assert.match(result.stderr, /network: restricted to registry\.npmjs\.org:443/)
  assert.match(result.stderr, /network denied example\.com:443/)
  assert.match(result.stderr, /to add example\.com:443: vajra config set default network\.allow example\.com:443 \(adds the host to the restricted default\); for this run only: --network open/)
})

test('--network open runs on the host network and says so, loudly', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'echo ran'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /network: open/)
  assert.match(result.stderr, /warning: --network open: the network is not restricted for this run/)
})

test('a bad --network value is a usage error', t => {
  const fx = fixture(t)
  const result = fx.run(['--network', 'wide-open', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 125, result.stderr)
})

test('vajra init writes the restricted network it proposes', t => {
  const fx = fixture(t)
  const result = spawnSync(process.execPath, [cli, 'init', '--yes'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  const written = JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'))
  assert.equal(written.network.mode, 'restricted')
  assert.ok(written.network.presets.includes('npm'))
})
