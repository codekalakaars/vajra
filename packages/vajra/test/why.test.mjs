import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')

/**
 * A throwaway project with its own throwaway home and XDG config home, so a
 * test never reads or writes the developer's real configuration. Display
 * variables are removed, as for every process these tests start.
 */
function fixture({ policy = null, userConfig = null, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-why-'))
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(join(xdg, 'vajra'), { recursive: true, mode: 0o700 })
  chmodSync(join(xdg, 'vajra'), 0o700)
  mkdirSync(project, { recursive: true, mode: 0o700 })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(project, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  if (policy !== null) writeFileSync(join(project, '.vajra.json'), `${JSON.stringify(policy, null, 2)}\n`)
  if (userConfig !== null) {
    const configPath = join(xdg, 'vajra', 'config.json')
    writeFileSync(configPath, `${JSON.stringify(userConfig)}\n`, { mode: 0o600 })
    chmodSync(configPath, 0o600)
  }
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    delete env[name]
  }
  const why = (...args) => spawnSync(process.execPath, [cli, 'why', ...args], { cwd: project, encoding: 'utf-8', env })
  return { root, home, project, why, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const projectPolicy = {
  version: 1,
  default: { read: true, write: false, delete: false },
  paths: {
    'src/': { write: true },
    '.env': { read: false },
  },
}

test('a path granted by .vajra.json is visible, readable and writable, with its entry named', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const result = fx.why('src/app.ts')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /src\/app\.ts: visible, readable, writable/)
  assert.match(result.stdout, /\.vajra\.json entry "src\/" gives readable, writable/)
})

test('a path no rule grants is refused by default and exits 1', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  mkdirSync(join(fx.home, '.ssh'), { recursive: true })
  writeFileSync(join(fx.home, '.ssh', 'id_rsa'), 'key\n')
  const result = fx.why(join(fx.home, '.ssh', 'id_rsa'))
  assert.equal(result.status, 1)
  assert.match(result.stdout, /not granted \(deny by default\)/)
})

test('a masked secret file is hidden, named as a secret mask, and exits 1', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const result = fx.why('.env')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /\.env: hidden \(masked\)/)
  assert.match(result.stdout, /secret mask/)
  assert.match(result.stdout, /read: false/)
})

test('a system path is visible read-only under the system default', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const result = fx.why('/usr/share/doc')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /visible, readable/)
  assert.match(result.stdout, /system default: \/usr is read-only/)
  assert.doesNotMatch(result.stdout, /writable/)
})

test('a host allowed by an agent preset is allowed, with the preset named', t => {
  const fx = fixture({ files: { 'a.txt': 'x\n' } })
  t.after(fx.cleanup)
  const result = fx.why('--agent', 'claude', 'api.anthropic.com:443')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /api\.anthropic\.com:443: allowed/)
  assert.match(result.stdout, /agent preset "anthropic"/)
})

test('a host allowed by user config is allowed, with the configuration named', t => {
  const fx = fixture({
    policy: { version: 1 },
    userConfig: { version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['user.example.com:443'] } } } },
    files: { 'a.txt': 'x\n' },
  })
  t.after(fx.cleanup)
  const result = fx.why('--agent', 'claude', 'user.example.com:443')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /user\.example\.com:443: allowed/)
  assert.match(result.stdout, /your configuration.*network\.allow/)
})

test('a refused host prints the exact config-set hint and exits 1', t => {
  const fx = fixture({ files: { 'a.txt': 'x\n' } })
  t.after(fx.cleanup)
  const result = fx.why('--agent', 'claude', 'refused.example.com:443')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /refused\.example\.com:443: refused/)
  assert.match(result.stdout, /vajra config set claude network\.allow refused\.example\.com:443/)
  assert.match(result.stdout, /to add refused\.example\.com:443:/)
  assert.match(result.stdout, /adds the host to the restricted default/)
})

test('--json prints stable keys for a path and for a host', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)

  const pathResult = fx.why('--json', 'src/app.ts')
  assert.equal(pathResult.status, 0, pathResult.stderr)
  const path = JSON.parse(pathResult.stdout)
  assert.deepEqual(Object.keys(path), ['kind', 'target', 'path', 'project', 'agent', 'visible', 'readable', 'writable', 'creatable', 'hidden', 'masked', 'allowed', 'rule', 'source'])
  assert.equal(path.kind, 'path')
  assert.equal(path.target, 'src/app.ts')
  assert.equal(path.visible, true)
  assert.equal(path.readable, true)
  assert.equal(path.writable, true)
  assert.equal(path.hidden, false)
  assert.equal(path.allowed, true)
  assert.match(path.rule, /\.vajra\.json entry "src\/"/)

  const hostResult = fx.why('--json', '--agent', 'claude', 'api.anthropic.com:443')
  assert.equal(hostResult.status, 0, hostResult.stderr)
  const host = JSON.parse(hostResult.stdout)
  assert.deepEqual(Object.keys(host), ['kind', 'target', 'host', 'port', 'agent', 'networkMode', 'allowed', 'rule', 'source', 'hint'])
  assert.equal(host.kind, 'host')
  assert.equal(host.host, 'api.anthropic.com')
  assert.equal(host.port, 443)
  assert.equal(host.agent, 'claude')
  assert.equal(host.allowed, true)
  assert.equal(host.hint, null)
})

test('--json for a refused host carries the hint and exits 1', t => {
  const fx = fixture({ files: { 'a.txt': 'x\n' } })
  t.after(fx.cleanup)
  const result = fx.why('--json', 'refused.example.com:443')
  assert.equal(result.status, 1)
  const host = JSON.parse(result.stdout)
  assert.equal(host.allowed, false)
  assert.equal(host.hint, 'to add refused.example.com:443: vajra config set <agent> network.allow refused.example.com:443 (adds the host to the restricted default); for this run only: --network open')
  // With an agent chosen, the command is ready to paste.
  const named = JSON.parse(fx.why('--json', '--agent', 'claude', 'refused.example.com:443').stdout)
  assert.equal(named.hint, 'to add refused.example.com:443: vajra config set claude network.allow refused.example.com:443 (adds the host to the restricted default); for this run only: --network open')
})

test('with no .vajra.json the rule is named as the in-memory default, not as a file entry', t => {
  const fx = fixture({ files: { 'src/a.js': 'x\n', 'package.json': '{}\n' } })
  t.after(fx.cleanup)
  const result = fx.why('--json', 'src/a.js')
  const answer = JSON.parse(result.stdout)
  assert.match(answer.rule, /^the balanced default's entry "src\/" \(no \.vajra\.json here; in memory, nothing written\)/)
})

test('usage errors exit 125', t => {
  const fx = fixture({ files: { 'a.txt': 'x\n' } })
  t.after(fx.cleanup)
  for (const args of [
    [],
    ['a.txt', 'extra'],
    ['--agent', 'bogus', 'a.txt'],
    ['--network', 'banana', 'a.txt'],
    ['--bogus', 'a.txt'],
    ['example.com:99999'],
  ]) {
    const result = fx.why(...args)
    assert.equal(result.status, 125, `${JSON.stringify(args)}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /Usage: vajra why/)
  }
})

test('a path with terminal escapes in its name is printed with the controls made visible', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const hostile = 'src/bad\u001bname.txt'
  writeFileSync(join(fx.project, hostile), 'x\n')
  const result = fx.why(hostile)
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /\u001b/)
  assert.match(result.stdout, /\\x1b/)
})
