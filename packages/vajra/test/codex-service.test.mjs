import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { probeBubblewrap } from '../dist/view/launch.js'

const cli = join(import.meta.dirname, '../dist/cli/index.js')
const serviceDirs = ['app-server-control', 'app-server-daemon']
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, { override = false, makeHome = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-codex-service-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  const temp = join(root, 'tmp')
  const codex = override ? join(root, 'custom-codex') : join(home, '.codex')
  mkdirSync(home)
  mkdirSync(join(project, 'out'), { recursive: true })
  mkdirSync(temp)
  if (makeHome) mkdirSync(codex)
  writeFileSync(join(project, 'policy.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  const env = {
    ...process.env, HOME: home, CODEX_HOME: override ? codex : '', TMPDIR: temp,
    SHELL: '/bin/sh', PATH: '/usr/bin:/bin', DISPLAY: '', WAYLAND_DISPLAY: '',
    XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  }
  const args = (script, agent = 'codex') => [
    cli, 'run', '--policy', 'policy.json', '--no-browser', '--agent', agent, '--', 'sh', '-eu', '-c',
    'codex="${CODEX_HOME:-$HOME/.codex}"\n' + script,
  ]
  const options = { cwd: project, env }
  const run = (script, agent) => spawnSync(process.execPath, args(script, agent), {
    ...options, encoding: 'utf-8', timeout: 30_000,
  })
  return { codex, project, run, args, options }
}

for (const override of [false, true]) {
  test(`existing service directories are covered and ordinary saves persist (${override ? 'CODEX_HOME' : 'default home'})`, { skip }, t => {
    const fx = fixture(t, { override })
    for (const name of serviceDirs) {
      const dir = join(fx.codex, name)
      mkdirSync(dir)
      chmodSync(dir, 0o750)
      writeFileSync(join(dir, 'host'), 'host-only')
    }
    for (const name of ['auth.json', 'config.toml', 'history.jsonl']) writeFileSync(join(fx.codex, name), 'before\n')

    const result = fx.run(`
      for name in app-server-control app-server-daemon; do
        test -d "$codex/$name"
        test -z "$(ls -A "$codex/$name")"
        echo temporary > "$codex/$name/session"
      done
      grep -qx before "$codex/auth.json"
      echo refreshed > "$codex/auth.tmp"
      mv "$codex/auth.tmp" "$codex/auth.json"
      echo settings > "$codex/config.toml"
      echo prompt >> "$codex/history.jsonl"
      mkdir "$codex/sessions"
      echo session > "$codex/sessions/new"
    `)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.equal(readFileSync(join(fx.codex, 'auth.json'), 'utf8'), 'refreshed\n')
    assert.equal(readFileSync(join(fx.codex, 'config.toml'), 'utf8'), 'settings\n')
    assert.equal(readFileSync(join(fx.codex, 'history.jsonl'), 'utf8'), 'before\nprompt\n')
    assert.equal(readFileSync(join(fx.codex, 'sessions/new'), 'utf8'), 'session\n')
    for (const name of serviceDirs) {
      const dir = join(fx.codex, name)
      assert.equal(lstatSync(dir).mode & 0o777, 0o750)
      assert.deepEqual(readdirSync(dir), ['host'])
      assert.equal(readFileSync(join(dir, 'host'), 'utf8'), 'host-only')
    }
  })
}

test('missing service directories become empty private mountpoints', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(`
    for name in app-server-control app-server-daemon; do
      test -d "$codex/$name"
      test -z "$(ls -A "$codex/$name")"
      echo temporary > "$codex/$name/session"
    done
  `)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  for (const name of serviceDirs) {
    const dir = join(fx.codex, name)
    assert.equal(lstatSync(dir).mode & 0o777, 0o700)
    assert.deepEqual(readdirSync(dir), [])
  }
})

test('host writes during the session stay hidden when the directories started out missing', { skip }, async t => {
  const fx = fixture(t)
  const child = spawn(process.execPath, fx.args(`
    touch out/started
    while [ ! -f out/proceed ]; do sleep 0.05; done
    for name in app-server-control app-server-daemon; do
      test -d "$codex/$name"
      test -z "$(ls -A "$codex/$name")"
    done
  `), { ...fx.options, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const ended = new Promise(resolve => child.once('close', resolve))
  t.after(async () => { child.kill(); await ended })
  const started = join(fx.project, 'out/started')
  for (let i = 0; i < 200 && !existsSync(started) && child.exitCode === null; i++) await delay(50)
  assert.ok(existsSync(started), output)
  for (const name of serviceDirs) {
    const dir = join(fx.codex, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'late-host'), 'host-only')
  }
  writeFileSync(join(fx.project, 'out/proceed'), '')
  assert.equal(await ended, 0, output)
  for (const name of serviceDirs) assert.deepEqual(readdirSync(join(fx.codex, name)), ['late-host'])
})

for (const kind of ['file', 'symlink']) {
  test(`a service path that is a ${kind} refuses startup`, { skip }, t => {
    const fx = fixture(t)
    const invalid = join(fx.codex, 'app-server-daemon')
    if (kind === 'file') writeFileSync(invalid, 'untouched')
    else symlinkSync(join(fx.project, 'out'), invalid)
    const result = fx.run('touch out/ran')
    assert.equal(result.status, 125, result.stderr + result.stdout)
    assert.match(result.stderr, /app-server-daemon.*(?:directory|symbolic link)/)
    assert.equal(existsSync(join(fx.project, 'out/ran')), false)
    assert.equal(existsSync(join(fx.codex, 'app-server-control')), false)
    if (kind === 'file') assert.equal(readFileSync(invalid, 'utf8'), 'untouched')
    else assert.ok(lstatSync(invalid).isSymbolicLink())
  })
}

test('a missing Codex home is left absent when the launch would not create agent state', { skip }, t => {
  const fx = fixture(t, { makeHome: false })
  const result = fx.run('test ! -e "$codex"', 'all')
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(existsSync(fx.codex), false)
})
