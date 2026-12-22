import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { readPermissions } = await import(pathToFileURL(join(dist, 'session', 'permissions-db.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipSession = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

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
  const children = []
  // A real running session that imported .vajra.json with --policy: `why --session` then answers from the rules recorded for it, which is the only way a file's rules reach why.
  const session = async () => {
    const child = spawn(process.execPath, [cli, 'run', '--headless', '--no-browser', '--policy', '.vajra.json', '--agent', 'none', '--', 'sleep', '60'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const activity = join(home, '.local', 'state', 'vajra', 'activity')
    for (let waited = 0; waited < 20_000; waited += 100) {
      if (existsSync(activity)) {
        for (const name of readdirSync(activity)) {
          try {
            const meta = JSON.parse(readFileSync(join(activity, name, 'meta.json'), 'utf-8'))
            if (meta.pid !== child.pid) continue
            const revisions = readPermissions(activity, meta.id)
            if (revisions.some(revision => typeof revision.record?.rules === 'object' && revision.record.rules !== null)) return meta.id
          } catch {}
        }
      }
      if (child.exitCode !== null) throw new Error(`the session ended before recording its rules (exit ${child.exitCode}):\n${output}`)
      await delay(100)
    }
    throw new Error(`the session never recorded its rules:\n${output}`)
  }
  const cleanup = () => {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true })
  }
  return { root, home, project, why, run, session, cleanup }
}

const projectPolicy = {
  version: 1,
  default: { read: true, write: false, delete: false },
  network: { mode: 'restricted', allow: ['allowed.example:443'] },
  paths: {
    'src/': { write: true },
    '.env': { read: false },
  },
}

test('a checkout .vajra.json is not read by fresh why, and --session answers from the recorded rules', { skip: skipSession }, async t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const fresh = fx.why('src/app.ts')
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.match(fresh.stdout, /src\/app\.ts: visible, readable\n/)
  assert.doesNotMatch(fresh.stdout, /writable/)
  assert.match(fresh.stdout, /the balanced default policy for a fresh launch/)
  assert.doesNotMatch(fresh.stdout, /\.vajra\.json entry|recorded session rules/)

  const id = await fx.session()
  const result = fx.why('--session', id, 'src/app.ts')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /src\/app\.ts: visible, readable, writable/)
  assert.match(result.stdout, /recorded session rules entry "src\/" gives readable, writable/)
  assert.match(result.stdout, /rules recorded snapshot \(revision 1\)/)
  assert.match(result.stdout, /note: this answer uses the recorded session rules snapshot/)
  const answer = JSON.parse(fx.why('--json', '--session', id, 'src/app.ts').stdout)
  assert.equal(answer.writable, true)
  assert.equal(answer.rule, 'recorded session rules entry "src/" gives readable, writable')
  assert.equal(answer.session.rulesRecorded, true)
  assert.equal(answer.session.revision, 1)
})

test('why --session keeps its snapshot when the checkout file changes, and reports the recorded network', { skip: skipSession }, async t => {
  const fx = fixture({ policy: projectPolicy, files: { 'src/app.ts': 'export {}\n', '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const id = await fx.session()
  // A later edit to the file on disk is not part of the running session's recorded snapshot.
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { read: false } } }))
  const still = fx.why('--session', id, 'src/app.ts')
  assert.equal(still.status, 0, still.stderr)
  assert.match(still.stdout, /src\/app\.ts: visible, readable, writable/)
  const host = fx.why('--session', id, 'allowed.example:443')
  assert.equal(host.status, 0, host.stderr)
  assert.match(host.stdout, /the recorded session network allowlist lists allowed\.example:443/)
  const refused = fx.why('--session', id, 'refused.example:443')
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stdout, /not in the recorded session network allowlist \(deny by default\)/)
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
  const fx = fixture({ files: { '.env': 'TOKEN=1\n' } })
  t.after(fx.cleanup)
  const result = fx.why('.env')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /\.env: hidden \(masked\)/)
  assert.match(result.stdout, /secret mask/)
  assert.match(result.stdout, /read: false/)
  assert.match(result.stdout, /"\.env" looks like a secret, so the balanced default hides it with read: false \(a secret mask\)\. The balanced default is in memory only and nothing was written\. The shell cannot see "\.env" at all — it does not exist in the shell, rather than merely being unreadable\./)
  assert.doesNotMatch(result.stdout, /the path does not exist in the shell/)
  const answer = JSON.parse(fx.why('--json', '.env').stdout)
  assert.equal(answer.source, 'secret-mask')
  assert.equal(answer.hidden, true)
  assert.equal(answer.masked, true)
})

test('a recorded read: false on a plain name is hidden in plain sentences, without the secret wording', { skip: skipSession }, async t => {
  const fx = fixture({
    policy: { version: 1, default: { read: true, write: false, delete: false }, paths: { 'notes.txt': { read: false } } },
    files: { 'notes.txt': 'notes\n' },
  })
  t.after(fx.cleanup)
  const id = await fx.session()
  const result = fx.why('--session', id, 'notes.txt')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /notes\.txt: hidden \(masked\)/)
  assert.match(result.stdout, /"notes\.txt" is hidden because the recorded session rules sets read: false\. The shell cannot see "notes\.txt" at all — it does not exist in the shell, rather than merely being unreadable\./)
  assert.doesNotMatch(result.stdout, /secret mask/)
  const answer = JSON.parse(fx.why('--json', '--session', id, 'notes.txt').stdout)
  assert.equal(answer.source, 'project-policy')
})

test('a path under a recorded hidden folder names both the path and the folder entry that hides it', { skip: skipSession }, async t => {
  const fx = fixture({
    policy: { version: 1, default: { read: true, write: false, delete: false }, paths: { 'vault/': { read: false } } },
    files: { 'vault/notes.txt': 'notes\n' },
  })
  t.after(fx.cleanup)
  const id = await fx.session()
  const result = fx.why('--session', id, 'vault/notes.txt')
  assert.equal(result.status, 1)
  assert.match(result.stdout, /vault\/notes\.txt: hidden \(masked\)/)
  assert.match(result.stdout, /"vault\/notes\.txt" is hidden because the recorded session rules sets read: false for "vault"\. The shell cannot see "vault\/notes\.txt" at all/)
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
  assert.equal(path.writable, false, 'the checkout file is not read by fresh why')
  assert.equal(path.hidden, false)
  assert.equal(path.allowed, true)
  assert.match(path.rule, /the balanced default policy for a fresh launch.* gives readable/)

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
  const named = JSON.parse(fx.why('--json', '--agent', 'claude', 'refused.example.com:443').stdout)
  assert.equal(named.hint, 'to add refused.example.com:443: vajra config set claude network.allow refused.example.com:443 (adds the host to the restricted default); for this run only: --network open')
})

test('with no .vajra.json the rule is named as the fresh-launch default, not as a file entry', t => {
  const fx = fixture({ files: { 'src/a.js': 'x\n', 'package.json': '{}\n' } })
  t.after(fx.cleanup)
  const result = fx.why('--json', 'src/a.js')
  const answer = JSON.parse(result.stdout)
  assert.match(answer.rule, /^the balanced default policy for a fresh launch \(in memory, nothing written; a checkout \.vajra\.json is not read at launch\) gives readable/)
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
