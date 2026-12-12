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
function fixture({ policy = null, userConfig = null, files = {}, pathEntries = [] } = {}) {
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
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, PATH: [...pathEntries, '/usr/local/bin', '/usr/bin', '/bin'].join(':') }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
    delete env[name]
  }
  const why = (...args) => spawnSync(process.execPath, [cli, 'why', ...args], { cwd: project, encoding: 'utf-8', env })
  const run = (...args) => spawnSync(process.execPath, [cli, 'run', '--headless', '--no-browser', ...args], { cwd: project, encoding: 'utf-8', env })
  return { root, home, project, why, run, cleanup: () => rmSync(root, { recursive: true, force: true }) }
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
  // The rule is a plain sentence naming the path and its source, and saying
  // the shell cannot see the path at all rather than merely not reading it.
  assert.match(result.stdout, /"\.env" looks like a secret, so \.vajra\.json hides it with read: false \(a secret mask\)\. The shell cannot see "\.env" at all — it does not exist in the shell, rather than merely being unreadable\./)
  assert.doesNotMatch(result.stdout, /the path does not exist in the shell/)
  const answer = JSON.parse(fx.why('--json', '.env').stdout)
  assert.equal(answer.source, 'secret-mask')
  assert.equal(answer.hidden, true)
  assert.equal(answer.masked, true)
})

test('a masked secret under the balanced default is hidden, with the in-memory default in its own sentence', t => {
  const fx = fixture({ files: { '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const result = fx.why('.env')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /\.env: hidden \(masked\)/)
  assert.match(result.stdout, /"\.env" looks like a secret, so the balanced default hides it with read: false \(a secret mask\)\. There is no \.vajra\.json here, so the balanced default is in memory only and nothing was written\. The shell cannot see "\.env" at all — it does not exist in the shell, rather than merely being unreadable\./)
  // The old fragment put the in-memory note between the entry and its rule.
  assert.doesNotMatch(result.stdout, /nothing written\) \(read: false\)/)
  const answer = JSON.parse(fx.why('--json', '.env').stdout)
  assert.equal(answer.source, 'secret-mask')
})

test('an explicit read: false on a plain name is hidden in plain sentences, without the secret wording', t => {
  const fx = fixture({
    policy: { version: 1, default: { read: true, write: false, delete: false }, paths: { 'notes.txt': { read: false } } },
    files: { 'notes.txt': 'notes\n' },
  })
  t.after(fx.cleanup)
  const result = fx.why('notes.txt')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /notes\.txt: hidden \(masked\)/)
  assert.match(result.stdout, /"notes\.txt" is hidden because \.vajra\.json sets read: false\. The shell cannot see "notes\.txt" at all — it does not exist in the shell, rather than merely being unreadable\./)
  assert.doesNotMatch(result.stdout, /secret mask/)
  const answer = JSON.parse(fx.why('--json', 'notes.txt').stdout)
  assert.equal(answer.source, 'project-policy')
})

test('a path under a hidden folder names both the path and the folder entry that hides it', t => {
  const fx = fixture({
    policy: { version: 1, default: { read: true, write: false, delete: false }, paths: { 'vault/': { read: false } } },
    files: { 'vault/notes.txt': 'notes\n' },
  })
  t.after(fx.cleanup)
  const result = fx.why('vault/notes.txt')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /vault\/notes\.txt: hidden \(masked\)/)
  assert.match(result.stdout, /"vault\/notes\.txt" is hidden because \.vajra\.json sets read: false for "vault"\. The shell cannot see "vault\/notes\.txt" at all/)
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
  assert.equal(host.hint, 'to add refused.example.com:443: vajra config set <agent> network.allow refused.example.com:443 (replace <agent> with the agent you use, such as claude; the command adds the host to that agent\'s restricted default); for this run only: --network open')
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

test('why agrees with a real confined cat or ls for representative paths outside and inside the project', t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  // PATH names ~/.local/bin and ~/.cargo/bin (the rustup proxy dir), as on a Rust machine.
  // The fixture's own PATH is fixed at creation, so this case spawns with an env naming the
  // throwaway home's two directories.
  const env = { ...process.env, HOME: fx.home, XDG_CONFIG_HOME: join(fx.root, 'xdg'), PATH: `${join(fx.home, '.local', 'bin')}:${join(fx.home, '.cargo', 'bin')}:/usr/local/bin:/usr/bin:/bin` }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete env[name]
  const why = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'dist', 'cli', 'index.js'), 'why', ...args], { cwd: fx.project, encoding: 'utf-8', env })
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'dist', 'cli', 'index.js'), 'run', '--headless', '--no-browser', ...args], { cwd: fx.project, encoding: 'utf-8', env })

  const homeFiles = [
    ['.local/bin/.keep', ''],
    ['.local/share/keyrings/secret.txt', 'kr\n'],
    ['.cargo/bin/cargo', 'cargo\n'],
    ['.rustup/settings.toml', 'x\n'],
    ['.ssh/id_rsa', 'key\n'],
    ['.claude/state.txt', 'claude\n'],
  ]
  for (const [rel, content] of homeFiles) {
    const full = join(fx.home, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }

  const cases = [
    ['a project file', join(fx.project, 'src', 'app.ts'), 'cat'],
    ['a hidden file', join(fx.project, '.env'), 'cat'],
    ['~/.ssh', join(fx.home, '.ssh', 'id_rsa'), 'cat'],
    ['~/.cargo/bin', join(fx.home, '.cargo', 'bin', 'cargo'), 'cat'],
    ['~/.rustup', join(fx.home, '.rustup', 'settings.toml'), 'cat'],
    ['~/.local/bin', join(fx.home, '.local', 'bin'), 'ls'],
    ['~/.local/share/keyrings', join(fx.home, '.local', 'share', 'keyrings', 'secret.txt'), 'cat'],
    ['an agent state dir', join(fx.home, '.claude', 'state.txt'), 'cat'],
    ['/etc/passwd', '/etc/passwd', 'cat'],
    ['/tmp', '/tmp', 'ls'],
  ]
  // The confined side runs once for all cases: each `cat`/`ls` is its own command in one
  // session (markers carry its exit status), instead of one launch per path. `--agent all`
  // on both sides: the plain shell grants every profile, and a direct command without it
  // would grant no agent state, so the two launches must match.
  const batch = cases.map(([, path, op], i) => `printf '@@CASE ${i}@@\\n'; ${op} -- ${JSON.stringify(path)} >/dev/null 2>&1; printf '@@END ${i} %s@@\\n' "$?"`).join('\n')
  const confined = run('--agent', 'all', '--', 'sh', '-c', batch)
  assert.equal(confined.status, 0, confined.stderr)
  const confinedStatuses = new Map()
  for (const line of confined.stdout.split('\n')) {
    const match = line.match(/^@@END (\d+) (\d+)@@$/)
    if (match) confinedStatuses.set(Number(match[1]), Number(match[2]))
  }
  for (const [index, [name, path]] of cases.entries()) {
    const answer = why('--agent', 'all', '--json', path)
    const verdict = JSON.parse(answer.stdout)
    const expectedStatus = confinedStatuses.get(index)
    assert.ok(expectedStatus !== undefined, `${name}: the confined batch reported no status`)
    assert.equal(verdict.allowed, expectedStatus === 0, `${name}: why allowed=${verdict.allowed} (${verdict.rule}) but confined command exited ${expectedStatus}`)
    assert.equal(answer.status, verdict.allowed ? 0 : 1, `${name}: why exit ${answer.status} for allowed=${verdict.allowed}`)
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
