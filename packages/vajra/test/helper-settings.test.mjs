import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'

const cli = join(import.meta.dirname, '../dist/cli/index.js')
const files = ['auth.json', 'config.toml', 'managed_config.toml', 'hooks.json', 'environments.toml', 'AGENTS.md', 'AGENTS.override.md', '.env']
const folders = ['agents', 'agent-plugins', 'hooks', 'packages', 'plugins', 'prompts', 'rules', 'skills']
const serviceDirs = ['app-server-control', 'app-server-daemon']
const wildcard = 'custom.config.toml'
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

function fixture(t, override = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-helper-settings-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  const codex = override ? join(root, 'custom-codex') : join(home, '.codex')
  for (const path of [home, project, codex, join(root, 'bin'), join(root, 'tmp')]) mkdirSync(path)
  const env = {
    HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, TMPDIR: join(root, 'tmp'),
    SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...(override ? { CODEX_HOME: codex } : {}),
  }
  const policy = join(root, 'policy.json')
  writeFileSync(policy, JSON.stringify({ version: 1, paths: {} }))
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf8', timeout: 60_000 })
    assert.ifError(result.error)
    return result
  }
  const program = (path, script) => writeFileSync(path, `#!/bin/sh\nset -eu\ncodex="\${CODEX_HOME:-$HOME/.codex}"\n${script}\n`, { mode: 0o755 })
  const directArgs = (script, { lock = true, installed = false, extra = [] } = {}) => {
    const dir = installed ? join(codex, 'packages') : join(root, 'bin')
    if (installed) env.PATH = `${dir}:${env.PATH}`
    program(join(dir, 'codex'), script)
    return ['run', '--headless', '--policy', policy, '--agent', 'codex', ...extra, ...(lock ? ['--lock-agent-settings'] : []), '--', 'codex']
  }
  return { root, home, project, codex, env, run, program, directArgs, direct: (script, options) => run(...directArgs(script, options)) }
}

const checks = protectedFiles => `
  deny() {
    if "$@" 2>/dev/null; then
      echo "unexpected success: $*" >&2
      exit 1
    fi
  }
  for name in ${protectedFiles.join(' ')}; do
    target="$codex/$name"
    test "$(cat "$target")" = host
    deny sh -c 'echo changed > "$1"' sh "$target"
    deny rm "$target"
    deny sh -c 'set -C; echo changed > "$1"' sh "$target"
    echo replacement > "$codex/replacement"
    deny mv -fT "$codex/replacement" "$target"
    rm "$codex/replacement"
  done
  for name in ${folders.join(' ')}; do
    target="$codex/$name"
    test "$(cat "$target/host")" = host
    deny touch "$target/new"
    if [ -f "$target/host" ]; then
      deny sh -c 'echo changed > "$1"' sh "$target/host"
      deny rm "$target/host"
    fi
    deny rm -r "$target"
    deny mkdir "$target"
    mkdir "$codex/replacement"
    deny mv -fT "$codex/replacement" "$target"
    rmdir "$codex/replacement"
  done
  for name in ${serviceDirs.join(' ')}; do
    target="$codex/$name"
    test -d "$target"
    test -z "$(ls -A "$target")"
    touch "$target/temporary"
  done
  test ! -e "$codex/history.jsonl"
  test ! -e "$codex/sessions/old"
  mkdir -p "$codex/sessions"
  echo session > "$codex/sessions/new"
`

function populate(f) {
  for (const name of [...files, wildcard, 'history.jsonl']) writeFileSync(join(f.codex, name), 'host')
  for (const name of [...folders, ...serviceDirs, 'sessions']) {
    mkdirSync(join(f.codex, name))
    writeFileSync(join(f.codex, name, name === 'sessions' ? 'old' : 'host'), 'host')
  }
}

test('a helper can read its mounted settings and run a program under packages', t => {
  const f = fixture(t, true)
  populate(f)
  const release = join(f.codex, 'packages/standalone/releases/1')
  mkdirSync(release, { recursive: true })
  f.program(join(release, 'run'), 'echo package-link')
  f.program(join(f.codex, 'packages/helper-blocked'), 'exit 0')
  symlinkSync('releases/1', join(f.codex, 'packages/standalone/current'))
  symlinkSync('../sessions/old', join(f.codex, 'prompts/x'))
  writeFileSync(join(f.root, 'outside'), 'private')
  symlinkSync(join(f.root, 'outside'), join(f.codex, 'skills/y'))
  const result = f.direct(checks([...files, wildcard]) + `
    test ! -r "$codex/prompts/x"
    test ! -r "$codex/skills/y"
    test "$("$codex/packages/standalone/current/run")" = package-link
    deny "$codex/packages/helper-blocked"
  `, { installed: true, extra: ['--block-command', 'helper-blocked'] })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  for (const name of [...files, wildcard, 'history.jsonl']) assert.equal(readFileSync(join(f.codex, name), 'utf8'), 'host')
  for (const name of [...folders, ...serviceDirs]) {
    assert.equal(readFileSync(join(f.codex, name, 'host'), 'utf8'), 'host')
    assert.equal(existsSync(join(f.codex, name, 'new')), false)
    assert.equal(existsSync(join(f.codex, name, 'temporary')), false)
  }
  assert.deepEqual(readdirSync(join(f.codex, 'sessions')), ['old'])
})

test('absent settings can be made in the temporary home and disappear after exit', t => {
  const f = fixture(t)
  const result = f.direct(`
    for name in ${[...files, wildcard].join(' ')}; do
      test ! -e "$codex/$name"
      echo private > "$codex/$name"
    done
    for name in ${folders.join(' ')}; do
      test ! -e "$codex/$name"
      mkdir "$codex/$name"
    done
    for name in ${serviceDirs.join(' ')}; do
      test -d "$codex/$name"
      test -z "$(ls -A "$codex/$name")"
    done
    echo "$TMPDIR"
  `)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.deepEqual(readdirSync(f.codex), [])
  const temp = /^\/tmp\/(view-tmp-[^/\s]+)$/m.exec(result.stdout)
  assert.ok(temp, result.stdout)
  assert.equal(existsSync(join('/tmp', temp[1])), false)
})

test('a linked Codex home still resolves to the usual location', t => {
  const f = fixture(t)
  const target = join(f.root, 'linked-codex')
  renameSync(f.codex, target)
  symlinkSync(target, f.codex)
  writeFileSync(join(target, 'config.toml'), 'host')
  const result = f.direct('test "$(cat "$codex/config.toml")" = host; echo private > "$codex/history.jsonl"')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.deepEqual(readdirSync(target), ['config.toml'])
})

test('a helper can use its temporary home when the host home is missing', t => {
  const f = fixture(t, true)
  rmSync(f.codex, { recursive: true })
  const result = f.direct('test -d "$codex/app-server-control"; echo private > "$codex/config.toml"')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(existsSync(f.codex), false)
})

test('settings stay isolated while the host atomically saves new config and auth files', async t => {
  const f = fixture(t)
  for (const name of ['config.toml', 'auth.json']) writeFileSync(join(f.codex, name), 'before')
  mkdirSync(join(f.project, 'sync'))
  const args = f.directArgs(`
    touch sync/ready
    while [ ! -e sync/proceed ]; do sleep 0.025; done
    for name in config.toml auth.json; do
      sh -c 'echo helper > "$1"' sh "$codex/$name" 2>/dev/null || :
    done
  `)
  const policy = join(f.root, 'policy.json')
  writeFileSync(policy, JSON.stringify({ version: 1, paths: { 'sync/': { write: true } } }))
  const child = spawn(process.execPath, [cli, ...args], { cwd: f.project, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const ended = new Promise(resolve => child.once('close', resolve))
  t.after(async () => { child.kill(); await ended })
  const ready = join(f.project, 'sync/ready')
  for (let i = 0; i < 240 && !existsSync(ready) && child.exitCode === null; i++) await delay(25)
  assert.ok(existsSync(ready), output)
  for (const name of ['config.toml', 'auth.json']) {
    const temp = join(f.codex, 'new')
    writeFileSync(temp, 'host replacement')
    renameSync(temp, join(f.codex, name))
  }
  writeFileSync(join(f.project, 'sync/proceed'), '')
  assert.equal(await ended, 0, output)
  for (const name of ['config.toml', 'auth.json']) assert.equal(readFileSync(join(f.codex, name), 'utf8'), 'host replacement', name)
})

for (const [kind, name, problem, setup] of [
  ['a symbolic link', 'config.toml', /symbolic link.*Replace it with a real file/s, path => symlinkSync('target', path)],
  ['a dangling link', '.env', /symbolic link/, path => symlinkSync('missing', path)],
  ['the wrong type', 'skills', /directory/, path => writeFileSync(path, 'host')],
  ['a file with a second name', 'AGENTS.md', /second name/, path => linkSync(join(path, '../target'), path)],
]) {
  test(`Codex helper refuses ${kind} without creating host paths`, t => {
    const f = fixture(t)
    writeFileSync(join(f.codex, 'target'), 'host')
    const path = join(f.codex, name)
    setup(path)
    const result = f.direct('echo ran')
    assert.equal(result.status, 125, result.stderr + result.stdout)
    assert.ok(result.stderr.includes(path), result.stderr)
    assert.match(result.stderr, problem)
    assert.doesNotMatch(result.stdout, /^ran$/m)
    assert.deepEqual(readdirSync(f.codex).sort(), [name, 'target'].sort())
  })
}

for (const [place, folder] of [['its temporary home', '$codex'], ['TMPDIR', '$TMPDIR']]) {
  test(`what a helper writes to ${place} counts toward the disk cap`, t => {
    const f = fixture(t)
    f.env.VAJRA_DISK_POLL_MS = '200'
    const result = f.direct(`dd if=/dev/zero of="${folder}/big" bs=1M count=15 2>/dev/null; sleep 8; echo survived`, { extra: ['--max-disk', '10M'] })
    assert.equal(result.status, 124, result.stderr + result.stdout)
    assert.match(result.stderr, /limit reached/)
    assert.doesNotMatch(result.stdout, /^survived$/m)
  })
}

test('an ordinary Codex session can still write its config', t => {
  const f = fixture(t)
  const result = f.direct('echo settings > "$codex/config.toml"', { lock: false })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(readFileSync(join(f.codex, 'config.toml'), 'utf8'), 'settings\n')
  assert.equal(existsSync(join(f.codex, 'hooks.json')), false)
})

function delegation(t, scripts) {
  const f = fixture(t)
  populate(f)
  mkdirSync(join(f.home, '.claude'))
  const git = (...args) => execFileSync('git', args, { cwd: f.project, env: f.env })
  writeFileSync(join(f.project, 'tracked'), 'tracked')
  git('init', '-q')
  git('add', 'tracked')
  git('commit', '-qm', 'fixture')
  const ceiling = join(f.root, 'ceiling.json')
  const hosts = ['auth.openai.com:443']
  writeFileSync(ceiling, JSON.stringify({ version: 1, helpers: { codex: ['test-model'] }, read: ['tracked'], write: [], hosts, maxMinutes: 1, maxRuns: 2 }))
  const request = { task: 'check settings', agent: 'codex', model: 'test-model', read: ['tracked'], write: [], minutes: 1 }
  const start = value => `printf '%s' ${quote(JSON.stringify(value))} | vajra-delegate start -`
  f.program(join(f.root, 'bin/claude'), scripts.claude(start(request), start({ ...request, hosts })))
  f.program(join(f.root, 'bin/codex'), scripts.codex)
  return { ...f, result: f.run('--headless', '--delegate', ceiling, 'claude') }
}

test('a delegated Codex helper gets the settings mounts and cannot request the login host', t => {
  const f = delegation(t, {
    claude: (normal, login) => `
      id=$(${normal} | cut -d: -f1)
      vajra-delegate wait "$id"
      cat "/tmp/vajra-delegate/results/$id/summary.txt"
      id=$(${login} | cut -d: -f1)
      if vajra-delegate wait "$id"; then exit 1; fi
    `,
    codex: checks([...files, wildcard]) + `
      grep -F 'chatgpt.com:443' "$VAJRA_NOTICE_FILE"
      if grep -F 'auth.openai.com:443' "$VAJRA_NOTICE_FILE"; then exit 1; fi
      printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"settings checked"}}' '{"type":"turn.completed"}'
    `,
  })
  const { result } = f
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /^settings checked$/m)
  assert.match(result.stdout + result.stderr, /not-started: auth\.openai\.com:443 refreshes the Codex login/)
  assert.equal(readFileSync(join(f.codex, 'config.toml'), 'utf8'), 'host')
  assert.deepEqual(readdirSync(join(f.codex, 'sessions')), ['old'])
})

test('a denied refresh tells the user to run Codex outside the helper', t => {
  const { result } = delegation(t, {
    claude: normal => `
      id=$(${normal} | cut -d: -f1)
      if vajra-delegate wait "$id"; then exit 1; fi
    `,
    codex: "curl --silent --show-error --max-time 5 https://auth.openai.com/; exit 1",
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout + result.stderr, /blocked: The Codex login needs refreshing\. Run Codex once outside the helper/)
})
