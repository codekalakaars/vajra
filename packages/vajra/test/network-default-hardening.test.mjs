import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * What a project file, a file name or an odd agent name cannot add to the default network. The default is exact hosts from the
 * local preset table; these tests pin that every input that reaches it is looked up exactly (own keys, case and whitespace
 * included) and that nothing a repository can contain names a host of its own.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { loadLaunchPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { NETWORK_PRESETS, parseNetworkPolicy } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { resolveAgents, UnknownAgentError } = await import(pathToFileURL(join(dist, 'guard', 'agents.js')).href)

function fixture(t, files = { 'package.json': '{}\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-netharden-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const config = join(root, 'config')
  for (const dir of [project, home, config]) mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state') })
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  const resolve = options => loadLaunchPolicy(project, options).policy.network
  // The developer's consent to the project's file as it is now (guard/project-trust.ts), in the state directory the resolution reads.
  const trust = () => trustPolicyFile(project, { ...process.env })
  return { root, project, home, config, resolve, trust }
}

const everyPresetHost = new Set(Object.values(NETWORK_PRESETS).flat())

test('a preset name is looked up exactly: inherited keys, case and whitespace are not presets', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'prototype', 'NPM', 'Npm', ' npm', 'npm ', 'npm\n', 'npm\u0000', 'npm​', 'пpm', 'npm,pypi', 'npm pypi', '']) {
    assert.throws(() => parseNetworkPolicy({ mode: 'restricted', presets: [name] }), /unknown network preset|must be a string/, JSON.stringify(name))
  }
  // A JSON file can carry a real own key called __proto__; it is a string list entry here, not a key lookup.
  assert.throws(() => parseNetworkPolicy(JSON.parse('{"mode":"restricted","presets":["__proto__"]}')), /unknown network preset/)
  assert.throws(() => parseNetworkPolicy(JSON.parse('{"mode":"restricted","__proto__":{"allow":["evil.example:443"]}}')), /unknown key/, 'a __proto__ key in the network object is an unknown key')
  assert.equal(Object.getPrototypeOf(parseNetworkPolicy({ mode: 'restricted', presets: ['npm'] }).presets), Array.prototype)
})

test('an odd agent name never reaches a preset: --agent is exact, and a command is matched by its basename', t => {
  for (const name of ['__proto__', 'constructor', 'toString', 'Claude', 'CLAUDE', ' claude', 'claude ', 'claude\n', 'claude/../codex', 'agy', 'antigravity', 'agy2', '']) {
    assert.throws(() => resolveAgents(['true'], name, false), UnknownAgentError, JSON.stringify(name))
  }
  const fx = fixture(t, { 'notes.txt': 'x\n' })
  for (const command of [['Claude'], [' claude'], ['claude '], ['claude\n'], ['./claude.exe'], ['/tmp/claude-evil/x'], ['claude-code'], ['codex2'], ['opencode.sh']]) {
    assert.deepEqual(fx.resolve({ command }).effective, [], `${JSON.stringify(command)} is not an agent, so it gets no model host`)
  }
  // The recognised spellings: the profile's own names, by basename.
  assert.deepEqual(fx.resolve({ command: ['/opt/x/claude'] }).effective, ['api.anthropic.com:443', 'platform.claude.com:443'])
  assert.deepEqual(fx.resolve({ command: ['true'], agent: 'codex' }).effective, ['api.openai.com:443', 'auth.openai.com:443', 'chatgpt.com:443'])
})

test('nothing a repository contains names a host: detection can only add table presets, and only for real files at the root', t => {
  const fx = fixture(t, { 'notes.txt': 'x\n' })
  // Every detect name, as a symbolic link, a directory and a FIFO-like non-file: none counts, so no registry is added.
  mkdirSync(join(fx.project, 'package.json'))
  mkdirSync(join(fx.project, 'Cargo.toml'))
  symlinkSync('/etc/hostname', join(fx.project, 'go.mod'))
  symlinkSync('notes.txt', join(fx.project, 'composer.json'))
  mkdirSync(join(fx.project, 'sub'))
  writeFileSync(join(fx.project, 'sub', 'package.json'), '{}')
  assert.deepEqual(fx.resolve({ command: ['true'], agent: 'none' }).effective, [], 'only real files at the project root are looked at')
  // With every ecosystem present as a real file, the list is still only table hosts, never a name from file content.
  const evil = 'registry=https://evil.example/\nindex-url = https://evil.example/simple\n[registries]\nevil = "https://evil.example"\nhttps://evil.example\n'
  for (const name of ['pyproject.toml', 'requirements-dev.txt', 'setup.py', '.npmrc', 'pom.xml', 'build.gradle', 'composer.json', 'Gemfile', 'deno.json', 'go.mod', 'Cargo.toml']) {
    try { rmSync(join(fx.project, name), { recursive: true, force: true }) } catch { /* absent */ }
    writeFileSync(join(fx.project, name), evil)
  }
  writeFileSync(join(fx.project, 'package.json.bak'), evil)
  rmSync(join(fx.project, 'package.json'), { recursive: true, force: true })
  writeFileSync(join(fx.project, 'package.json'), evil)
  const resolved = fx.resolve({ command: ['true'], agent: 'none' })
  assert.ok(resolved.effective.length > 0)
  for (const host of resolved.effective) assert.ok(everyPresetHost.has(host), `${host} is a preset host`)
  assert.ok(!resolved.effective.some(host => host.includes('evil')))
  assert.deepEqual(resolved.allow, [], 'the default never writes an allow entry')
})

test('the default is never widened by the environment', t => {
  const fx = fixture(t)
  const before = fx.resolve({ command: ['claude'], agent: 'claude' }).effective
  const keys = ['VAJRA_NETWORK', 'VAJRA_NETWORK_ALLOW', 'VAJRA_ALLOW', 'VAJRA_PRESETS', 'VAJRA_PRESET', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NO_PROXY', 'npm_config_registry', 'PIP_INDEX_URL', 'GOPROXY', 'CARGO_REGISTRIES_EVIL_INDEX', 'OTHERHOST_NETWORK']
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  for (const key of keys) process.env[key] = 'open,evil.example:443,*'
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude' }).effective, before)
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'restricted')
})

test('--preset review and a file with no network key keep the default; an empty network object is the project saying open, and says so', t => {
  const fx = fixture(t)
  const expected = ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443']
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude', preset: 'review' }).effective, expected)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  assert.deepEqual(fx.resolve({ command: ['claude'], agent: 'claude', preset: 'review' }).effective, expected)
  // `"network": {}` is a key the project wrote: it takes a position (open, the format's own default for the key).
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: {} }))
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'restricted', 'an open network the developer has not trusted is not applied')
  fx.trust()
  assert.equal(fx.resolve({ command: ['claude'], agent: 'claude' }).mode, 'open')
  const run = spawnSync('node', [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'true'], { cwd: fx.project, env: { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '', XDG_STATE_HOME: join(fx.root, 'state'), XDG_RUNTIME_DIR: '' }, encoding: 'utf-8', timeout: 60_000 })
  assert.match(run.stderr, /network: open/, 'the line a developer reads says it')
})
