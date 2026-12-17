import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { planOpencodeStandalone, opencodeStandaloneArgs } = await import(pathToFileURL(join(dist, 'guard', 'opencode-args.js')).href)
const { buildConfinedEnv } = await import(pathToFileURL(join(dist, 'guard', 'env-policy.js')).href)
const { isOpenCodeServiceFile } = await import(pathToFileURL(join(dist, 'guard', 'agents.js')).href)
const { writeNotice } = await import(pathToFileURL(join(dist, 'session', 'notice.js')).href)
const { runGuarded } = await import(pathToFileURL(join(dist, 'guard', 'launch.js')).href)
const { ensureVajraOpencodeState, isOpencodeStateSeedExcluded } = await import(pathToFileURL(join(dist, 'session', 'opencode-state.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const PASSWORD = 'FAKE-OUTSIDE-PASSWORD'

test('opencodeStandaloneArgs adds --standalone where the real binary accepts it, and nowhere else', () => {
  const injected = [[], ['--model', 'x'], ['-s', 'ses_abc'], ['some/dir'], ['--log-level', 'debug', 'otherdir']]
  for (const args of injected) assert.deepEqual(opencodeStandaloneArgs(args), ['--standalone', ...args], args.join(' '))
  for (const sub of ['run', 'mini', 'session', 'api', 'models', 'reload', 'machine', 'auth', 'stats']) {
    assert.deepEqual(opencodeStandaloneArgs([sub, 'x']), ['--standalone', sub, 'x'], sub)
    assert.deepEqual(opencodeStandaloneArgs(['--assistant', sub]), ['--standalone', '--assistant', sub], `before ${sub}`)
  }
  // Subcommands that manage or are the background server (or need no client server) reject the unknown flag.
  for (const sub of ['service', 'serve', 'acp', 'debug', 'mcp', 'plugin', 'pair', 'upgrade', 'update', 'uninstall']) {
    assert.deepEqual(opencodeStandaloneArgs([sub, 'status']), [sub, 'status'], sub)
  }
  assert.deepEqual(opencodeStandaloneArgs(['--standalone', '--model', 'x']), ['--standalone', '--model', 'x'], 'already standalone is not doubled')
  assert.deepEqual(opencodeStandaloneArgs(['session', 'list', '--standalone']), ['session', 'list', '--standalone'])
  assert.deepEqual(opencodeStandaloneArgs(['--model', 'x', 'service', 'status']), ['--model', 'x', 'service', 'status'], 'a value flag does not hide the subcommand')
  assert.deepEqual(opencodeStandaloneArgs(['run', '--', '--server', 'not-a-flag']), ['--standalone', 'run', '--', '--server', 'not-a-flag'], 'after -- the words are the message')
  assert.equal(planOpencodeStandalone(['--help']).action, 'inject')
})

test('a user- or agent-given --server is refused in every spelling, never combined with --standalone', () => {
  for (const args of [
    ['--server', 'http://127.0.0.1:47931'],
    ['--server=http://127.0.0.1:47931'],
    ['run', '--server', 'http://127.0.0.1:47931', 'hello'],
    ['session', 'list', '--server=http://127.0.0.1:47931'],
    ['--standalone', '--server', 'http://127.0.0.1:47931'],
    ['--model', '--server'],
  ]) {
    assert.equal(opencodeStandaloneArgs(args), null, args.join(' '))
  }
})

test('the background-service file names are the config, the registration, their channel spellings and the handoff ticket', () => {
  for (const name of ['service.json', 'service-1.2.3.json', 'service-9f2c1ab4.json', 'service.json.pty-handoff', 'service.json.pty-handoff.3f8a2c1e-0000-4000-8000-000000000000.tmp']) {
    assert.ok(isOpenCodeServiceFile(name), name)
  }
  for (const name of ['opencode.json', 'service.json.bak', 'myservice.json', 'service2.json', 'auth.json', 'tui.json']) {
    assert.equal(isOpenCodeServiceFile(name), false, name)
  }
})

test('seeding excludes registration, lock and handoff names at the top level and below it', () => {
  for (const name of ['service.json', 'service-1.2.3.json', 'service.json.pty-handoff', 'locks', 'kv.json.lock', 'anything.pty-handoff.abc']) {
    assert.equal(isOpencodeStateSeedExcluded(name, true), true, name)
    assert.equal(isOpencodeStateSeedExcluded(name, false), true, name)
  }
  assert.equal(isOpencodeStateSeedExcluded('pty', true), true, 'the top-level pty folder stays outside')
  assert.equal(isOpencodeStateSeedExcluded('pty', false), false, 'a nested name is the folder\u2019s own business')
  for (const name of ['kv.json', 'model.json', 'prompt-history.jsonl', 'latest', 'highlights.json']) {
    assert.equal(isOpencodeStateSeedExcluded(name, true), false, name)
  }
})

test('seeding copies the ordinary state files once, never follows a symlink, and never re-seeds', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ocseed-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const host = join(root, 'state', 'opencode')
  const copy = join(root, 'vajra', 'opencode-state')
  mkdirSync(join(host, 'latest', 'tui'), { recursive: true })
  mkdirSync(join(host, 'locks'), { recursive: true })
  mkdirSync(join(host, 'pty'), { recursive: true })
  writeFileSync(join(host, 'kv.json'), 'kv-one\n')
  writeFileSync(join(host, 'prompt-history.jsonl'), 'a prompt\n')
  writeFileSync(join(host, 'latest', 'tui', 'highlights.json'), '{}\n')
  writeFileSync(join(host, 'service.json'), JSON.stringify({ password: PASSWORD }))
  writeFileSync(join(host, 'service.json.pty-handoff'), JSON.stringify({ ticket: PASSWORD }))
  writeFileSync(join(host, 'locks', 'held'), 'locked\n')
  writeFileSync(join(host, 'pty', 'handoff'), PASSWORD)
  const outsideFile = join(root, 'outside-secret.txt')
  writeFileSync(outsideFile, PASSWORD)
  symlinkSync(outsideFile, join(host, 'linked.json'))
  const outsideDir = join(root, 'outside-dir')
  mkdirSync(outsideDir)
  writeFileSync(join(outsideDir, 'deep.txt'), PASSWORD)
  symlinkSync(outsideDir, join(host, 'linked-dir'))

  const first = ensureVajraOpencodeState(host, copy)
  assert.deepEqual(first.skipped.sort(), ['linked-dir', 'linked.json'], 'only the links are reported, by name')
  assert.equal(readFileSync(join(copy, 'kv.json'), 'utf-8'), 'kv-one\n')
  assert.equal(readFileSync(join(copy, 'prompt-history.jsonl'), 'utf-8'), 'a prompt\n')
  assert.equal(readFileSync(join(copy, 'latest', 'tui', 'highlights.json'), 'utf-8'), '{}\n', 'ordinary nested files are copied')
  const names = []
  const walk = dir => { for (const name of readdirSync(dir)) { names.push(name); if (name !== 'latest' && name !== 'tui') continue; walk(join(dir, name)) } }
  walk(copy)
  for (const banned of ['service.json', 'service.json.pty-handoff', 'locks', 'pty', 'linked.json', 'linked-dir', 'held', 'handoff']) {
    assert.ok(!names.includes(banned), `${banned} never enters the copy`)
  }
  assert.doesNotMatch(readFileSync(join(copy, 'kv.json'), 'utf-8'), new RegExp(PASSWORD))

  // Seeded once: later changes on this machine (ordinary or registration) never enter the copy.
  writeFileSync(join(host, 'kv.json'), 'kv-two\n')
  writeFileSync(join(host, 'later.json'), 'later\n')
  writeFileSync(join(host, 'service.json'), JSON.stringify({ password: 'NEW-PASSWORD' }))
  const second = ensureVajraOpencodeState(host, copy)
  assert.deepEqual(second, { skipped: [], skippedCount: 0 })
  assert.equal(readFileSync(join(copy, 'kv.json'), 'utf-8'), 'kv-one\n', 'the copy is the sandbox\u2019s own from the first seeding')
  assert.equal(existsSync(join(copy, 'later.json')), false, 'a file made on this machine after seeding does not enter')
})

test('server credential variables are removed in both env modes, ahead of any allow', () => {
  const developerEnv = {
    OPENCODE_PASSWORD: 'pw', OPENCODE_SERVER_PASSWORD: 'pw2', OPENCODE_SSH_ASKPASS_PORT: '1234', OPENCODE_SSH_ASKPASS_TOKEN: 'tok',
    OPENCODE_CONFIG_CONTENT: '{"instructions":[]}', OPENCODE_MODEL: 'x/y', KEEP_ME: '1',
  }
  for (const policy of [{ mode: 'passthrough', allow: [], deny: [] }, { mode: 'filtered', allow: ['OPENCODE_PASSWORD', 'KEEP_ME'], deny: [] }]) {
    const { env } = buildConfinedEnv({ policy, developerEnv, vajraEnv: {}, agentEnvPatterns: ['OPENCODE_*'] })
    for (const name of ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SSH_ASKPASS_PORT', 'OPENCODE_SSH_ASKPASS_TOKEN']) {
      assert.equal(env[name], undefined, `${policy.mode}: ${name} must not reach the shell`)
    }
    assert.equal(env.OPENCODE_CONFIG_CONTENT, '{"instructions":[]}', `${policy.mode}: other OPENCODE variables stay`)
    assert.equal(env.KEEP_ME, policy.mode === 'passthrough' ? '1' : '1')
  }
})

function makeFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ocsvc-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  mkdirSync(join(project, 'out'), { recursive: true })
  mkdirSync(bin)
  mkdirSync(temp)
  const configDir = join(home, '.config', 'opencode')
  const stateDir = join(home, '.local', 'state', 'opencode')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(home, '.local', 'share', 'opencode'), { recursive: true })
  mkdirSync(join(home, '.cache', 'opencode'), { recursive: true })
  writeFileSync(join(configDir, 'service.json'), JSON.stringify({ port: 47931, password: PASSWORD }))
  writeFileSync(join(stateDir, 'service.json'), JSON.stringify({ id: 'x', version: '2.5.1', url: 'http://127.0.0.1:47931', pid: 424242, password: PASSWORD }))
  writeFileSync(join(stateDir, 'service.json.pty-handoff'), JSON.stringify({ source: { url: 'http://127.0.0.1:47931' }, handoff: { ticket: PASSWORD } }))
  writeFileSync(join(configDir, 'opencode.json'), '{"theme":"dark"}\n')
  writeFileSync(join(stateDir, 'keep.txt'), 'state-keep\n')
  mkdirSync(join(stateDir, 'latest', 'tui'), { recursive: true })
  writeFileSync(join(stateDir, 'latest', 'tui', 'highlights.json'), '{}\n')
  mkdirSync(join(stateDir, 'locks'), { recursive: true })
  writeFileSync(join(stateDir, 'locks', 'held'), 'locked\n')
  symlinkSync(join(configDir, 'opencode.json'), join(stateDir, 'linked.json'))
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '',
  }
  // The fixture writes its `out/` rule to .vajra.json; each launch imports that file explicitly.
  const withPolicy = args => ['--policy', '.vajra.json', ...args]
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...withPolicy(args)], {
    cwd: project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  // Where the sandbox's own persistent copy of the state folder lives: under Vajra's state directory.
  const vajraStateDir = join(home, '.local', 'state', 'vajra', 'opencode-state')
  return { root, project, home, bin, temp, env, run, configDir, stateDir, vajraStateDir }
}

function fakeOpencode(bin, body) {
  const file = join(bin, 'opencode')
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\0' "$@" > out/args.bin\n${body}`)
  chmodSync(file, 0o755)
}

test('the service registration files do not exist inside a real sandbox, and the state folder works and persists', { skip }, t => {
  const fx = makeFixture(t)
  const state = '"$HOME/.local/state/opencode"'
  const script = [
    'cat "$HOME/.config/opencode/service.json" 2>/dev/null && echo CONFIG-SEEN || echo config-enoent',
    `cat ${state}/service.json 2>/dev/null && echo STATE-SEEN || echo state-enoent`,
    `cat ${state}/service.json.pty-handoff 2>/dev/null && echo HANDOFF-SEEN || echo handoff-enoent`,
    `cat ${state}/linked.json 2>/dev/null && echo LINK-SEEN || echo link-enoent`,
    `cat ${state}/locks/held 2>/dev/null && echo LOCK-SEEN || echo lock-enoent`,
    `cat ${state}/latest/tui/highlights.json`,
    'ls "$HOME/.config/opencode"',
    'cat "$HOME/.config/opencode/opencode.json"',
    'echo changed >> "$HOME/.config/opencode/opencode.json" 2>/dev/null && echo config-writable || echo config-read-only',
    `cat ${state}/keep.txt`,
    `echo more >> ${state}/keep.txt && echo state-writable`,
    `echo fresh > ${state}/safe-save.tmp && mv ${state}/safe-save.tmp ${state}/safe-save.json && echo safe-save-ok`,
    `echo brand > ${state}/brand-new.json && echo state-creates`,
    'printenv OPENCODE_PASSWORD >/dev/null && echo env-password-seen || echo env-password-absent',
    'printenv OPENCODE_SSH_ASKPASS_TOKEN >/dev/null && echo env-token-seen || echo env-token-absent',
  ].join('\n')
  const result = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', script], { env: { OPENCODE_PASSWORD: PASSWORD, OPENCODE_SSH_ASKPASS_TOKEN: 'tok' } })
  assert.equal(result.status, 0, result.stderr)
  const out = result.stdout
  assert.match(out, /config-enoent/)
  assert.match(out, /state-enoent/)
  assert.match(out, /handoff-enoent/)
  assert.match(out, /link-enoent/, 'a symbolic link in the host state folder is never followed into the copy')
  assert.match(out, /lock-enoent/, 'lock material from the host folder never enters the copy')
  assert.doesNotMatch(out, /CONFIG-SEEN|STATE-SEEN|HANDOFF-SEEN|LINK-SEEN|LOCK-SEEN/)
  const listing = out.split('\n').filter(line => line.trim() === 'opencode.json' || line.trim() === 'service.json')
  assert.deepEqual(listing, ['opencode.json'], 'the config listing holds the settings and no service.json')
  assert.match(out, /\{\}/)
  assert.match(out, /\{"theme":"dark"\}/)
  assert.match(out, /config-read-only/, 'config is still read-only, as the profile intends')
  assert.match(out, /state-keep/)
  assert.match(out, /state-writable/)
  assert.match(out, /safe-save-ok/, 'write-new-then-rename over an existing name works in the mounted copy')
  assert.match(out, /state-creates/, 'a writable state folder still accepts new names')
  assert.match(out, /env-password-absent/)
  assert.match(out, /env-token-absent/)
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(PASSWORD), 'the outside password never reaches the shell')
  assert.equal(readFileSync(join(fx.configDir, 'opencode.json'), 'utf-8'), '{"theme":"dark"}\n', 'the host config is unchanged')
  // The folder on this machine is not mounted: nothing written inside reaches it, and was never read back.
  assert.equal(readFileSync(join(fx.stateDir, 'keep.txt'), 'utf-8'), 'state-keep\n', 'the host state file is unchanged by the session')
  assert.equal(existsSync(join(fx.stateDir, 'safe-save.json')), false, 'the host folder gained no file')
  assert.equal(existsSync(join(fx.stateDir, 'brand-new.json')), false, 'the host folder gained no file')
  assert.equal(existsSync(join(fx.vajraStateDir, 'service.json')), false, 'the registration file was not seeded into the copy')
  // The copy persists across sessions: a second run reads back what the first wrote and saved.
  assert.equal(readFileSync(join(fx.vajraStateDir, 'keep.txt'), 'utf-8'), 'state-keep\nmore\n', 'an in-place write inside persisted in the copy')
  assert.equal(readFileSync(join(fx.vajraStateDir, 'safe-save.json'), 'utf-8'), 'fresh\n', 'a safe-saved file persisted in the copy')
  assert.equal(readFileSync(join(fx.vajraStateDir, 'brand-new.json'), 'utf-8'), 'brand\n', 'a newly created file survived the session, in the copy')
  const again = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', `cat ${state}/safe-save.json ${state}/brand-new.json`])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /fresh/)
  assert.match(again.stdout, /brand/)
})

test('with XDG_STATE_HOME outside HOME the private copy still mounts, seeded and registration-free', { skip }, t => {
  const fx = makeFixture(t)
  const xdgState = join(fx.root, 'xdg-state')
  const hostState = join(xdgState, 'opencode')
  mkdirSync(hostState, { recursive: true })
  writeFileSync(join(hostState, 'keep.txt'), 'xdg-keep\n')
  writeFileSync(join(hostState, 'service.json'), JSON.stringify({ password: PASSWORD }))
  const script = [
    'cat "$XDG_STATE_HOME/opencode/service.json" 2>/dev/null && echo STATE-SEEN || echo state-enoent',
    'cat "$XDG_STATE_HOME/opencode/keep.txt"',
    'echo saved > "$XDG_STATE_HOME/opencode/saved.json" && echo saved-ok',
  ].join('\n')
  const result = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', script], { env: { XDG_STATE_HOME: xdgState } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /state-enoent/)
  assert.match(result.stdout, /xdg-keep/)
  assert.match(result.stdout, /saved-ok/)
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(PASSWORD))
  const copy = join(xdgState, 'vajra', 'opencode-state')
  assert.equal(readFileSync(join(copy, 'keep.txt'), 'utf-8'), 'xdg-keep\n', 'seeded from the overridden folder')
  assert.equal(readFileSync(join(copy, 'saved.json'), 'utf-8'), 'saved\n', 'writes under the override persist in the copy there')
  assert.equal(existsSync(join(copy, 'service.json')), false, 'the registration file was not seeded')
})

test('a registration file written on the host during the session never appears inside', { skip }, async t => {
  const fx = makeFixture(t)
  rmSync(join(fx.stateDir, 'service.json'))
  rmSync(join(fx.configDir, 'service.json'))
  const script = [
    'touch out/started',
    'sleep 3',
    'if [ -e "$HOME/.local/state/opencode/service.json" ]; then echo STATE-APPEARED; cat "$HOME/.local/state/opencode/service.json"; else echo state-still-hidden; fi',
    'if [ -e "$HOME/.config/opencode/service.json" ]; then echo CONFIG-APPEARED; cat "$HOME/.config/opencode/service.json"; else echo config-still-hidden; fi',
    'if [ -e "$HOME/.config/opencode/added.json" ]; then echo CONFIG-ADDED-SEEN; else echo config-added-hidden; fi',
    'echo made-inside > "$HOME/.local/state/opencode/made-inside.json" && echo made-inside-ok',
    'if [ -e "$HOME/.local/state/opencode/service.json" ]; then echo STATE-APPEARED-AGAIN; else echo state-still-hidden-again; fi',
  ].join('\n')
  const child = spawn(process.execPath, [cli, 'run', '--policy', '.vajra.json', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', script], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const ended = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  for (let waited = 0; waited < 20_000 && !existsSync(join(fx.project, 'out', 'started')); waited += 100) await delay(100)
  assert.ok(existsSync(join(fx.project, 'out', 'started')), `the sandbox command never started:\n${output}`)
  writeFileSync(join(fx.stateDir, 'service.json'), JSON.stringify({ url: 'http://127.0.0.1:47931', pid: 424242, password: PASSWORD }))
  writeFileSync(join(fx.configDir, 'service.json'), JSON.stringify({ port: 47931, password: PASSWORD }))
  writeFileSync(join(fx.configDir, 'added.json'), '{"added":true}\n')
  const { code, signal } = await ended
  assert.equal(signal, null, output)
  assert.equal(code, 0, output)
  assert.match(output, /state-still-hidden/)
  assert.match(output, /config-still-hidden/)
  assert.match(output, /config-added-hidden/, 'the read-only config folder is the snapshot from launch: a file added on the host during the session does not appear until the next one')
  assert.match(output, /made-inside-ok/)
  assert.match(output, /state-still-hidden-again/)
  assert.doesNotMatch(output, /STATE-APPEARED|CONFIG-APPEARED|CONFIG-ADDED-SEEN/)
  assert.doesNotMatch(output, new RegExp(PASSWORD))
  assert.equal(readFileSync(join(fx.vajraStateDir, 'made-inside.json'), 'utf-8'), 'made-inside\n', 'a file made inside persists in the copy')
  assert.equal(existsSync(join(fx.stateDir, 'made-inside.json')), false, 'and never reaches the host folder')
  assert.equal(existsSync(join(fx.vajraStateDir, 'service.json')), false, 'the registration written mid-session never entered the copy')
  // The config file added mid-session is ordinary settings material: the next session reads it.
  const next = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', 'cat "$HOME/.config/opencode/added.json"'])
  assert.equal(next.status, 0, next.stderr)
  assert.match(next.stdout, /"added":true/)
})

test('a direct opencode launch always gets --standalone, except where the binary rejects it', { skip }, t => {
  const fx = makeFixture(t)
  fakeOpencode(fx.bin, 'echo fake-ran\n')
  const argvs = args => {
    rmSync(join(fx.project, 'out', 'args.bin'), { force: true })
    const result = fx.run(['--no-browser', '--no-notice', 'opencode', ...args])
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`)
    const raw = readFileSync(join(fx.project, 'out', 'args.bin'), 'utf-8').split('\0')
    if (raw.at(-1) === '') raw.pop()
    return raw
  }
  assert.deepEqual(argvs([]), ['--standalone'])
  assert.deepEqual(argvs(['--model', 'x', '-s', 'ses_abc']), ['--standalone', '--model', 'x', '-s', 'ses_abc'], 'user options still work behind it')
  assert.deepEqual(argvs(['run', 'hello']), ['--standalone', 'run', 'hello'])
  assert.deepEqual(argvs(['session', 'list']), ['--standalone', 'session', 'list'])
  assert.deepEqual(argvs(['--standalone']), ['--standalone'], 'not doubled when the user gave it')
  assert.deepEqual(argvs(['service', 'status']), ['service', 'status'], 'the binary rejects the flag there')
  assert.deepEqual(argvs(['serve', '--help']), ['serve', '--help'])
})

test('--server is refused on a direct launch, before anything runs', { skip }, t => {
  const fx = makeFixture(t)
  fakeOpencode(fx.bin, 'echo fake-ran > out/ran.txt\n')
  for (const args of [
    ['opencode', '--server', 'http://127.0.0.1:47931'],
    ['opencode', '--server=http://127.0.0.1:47931'],
    ['opencode', 'run', 'hi', '--server', 'http://127.0.0.1:47931'],
  ]) {
    const result = fx.run(['--no-browser', ...args])
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stderr, /refusing opencode --server/)
    assert.equal(existsSync(join(fx.project, 'out', 'args.bin')), false, 'the agent never started')
  }
  const viaRun = fx.run(['run', '--no-browser', '--', 'opencode', '--server', 'http://127.0.0.1:47931'])
  assert.equal(viaRun.status, 125, viaRun.stderr)
  assert.match(viaRun.stderr, /refusing opencode --server/)
})

test('opencode typed in the shell goes through the launcher: --standalone added, --server refused', { skip }, t => {
  const fx = makeFixture(t)
  fakeOpencode(fx.bin, 'echo fake-ran\n')
  const typed = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', 'opencode run hello'])
  assert.equal(typed.status, 0, typed.stderr)
  const raw = readFileSync(join(fx.project, 'out', 'args.bin'), 'utf-8').split('\0')
  if (raw.at(-1) === '') raw.pop()
  assert.deepEqual(raw, ['--standalone', 'run', 'hello'])

  rmSync(join(fx.project, 'out', 'args.bin'), { force: true })
  const refused = fx.run(['run', '--no-browser', '--agent', 'opencode', '--', 'sh', '-c', 'opencode --server http://127.0.0.1:47931'])
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stdout + refused.stderr, /refusing opencode --server/)
  assert.equal(existsSync(join(fx.project, 'out', 'args.bin')), false, 'the real opencode never ran')
})

test('the launcher relay itself adds --standalone and refuses --server when run as Python', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ocrelay-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const shims = join(root, 'shims')
  const real = join(root, 'real')
  mkdirSync(shims)
  mkdirSync(real)
  writeNotice(shims, { writable: [], hidden: [], agents: ['opencode'] })
  writeFileSync(join(real, 'opencode'), '#!/bin/sh\nfor a in "$@"; do printf "ARG:%s\\n" "$a"; done\n')
  chmodSync(join(real, 'opencode'), 0o755)
  const env = { PATH: `${shims}:${real}:/usr/bin:/bin`, TMPDIR: '' }
  const plain = spawnSync('python3', [join(shims, 'opencode'), '--continue'], { encoding: 'utf-8', env })
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /ARG:--standalone/)
  assert.match(plain.stdout, /ARG:--continue/)
  const service = spawnSync('python3', [join(shims, 'opencode'), 'service', 'status'], { encoding: 'utf-8', env })
  assert.equal(service.status, 0, service.stderr)
  assert.doesNotMatch(service.stdout, /--standalone/)
  const refused = spawnSync('python3', [join(shims, 'opencode'), '--server', 'http://127.0.0.1:47931'], { encoding: 'utf-8', env })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /refusing opencode --server/)
})

test('without the view, a registration file already present refuses the run instead of leaking', { skip }, async t => {
  const fx = makeFixture(t)
  const lines = []
  const base = {
    projectDir: fx.project,
    command: ['sh', '-c', 'true'],
    allowRead: [], allowWrite: [],
    agent: 'opencode',
    dryRun: false, quiet: true,
    write: line => lines.push(line),
    env: { ...fx.env },
  }
  const refused = await runGuarded(base)
  assert.equal(refused, 125)
  assert.match(lines.join('\n'), /cannot hide|refusing/)
  const dryLines = []
  const dry = await runGuarded({ ...base, dryRun: true, write: line => dryLines.push(line) })
  assert.equal(dry, 0, 'a dry run only prints the policy and starts nothing')
})
