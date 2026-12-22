import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { listRecordedSessions, readPermissions } = await import(pathToFileURL(join(dist, 'session', 'permissions-db.js')).href)
const { activityRoot } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, config) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-commands-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [project, home, bin, lib, temp] = ['project', 'home', 'bin', 'lib', 'tmp'].map(name => join(root, name))
  for (const dir of [project, home, bin, lib, temp]) mkdirSync(dir)
  const install = (dir, name) => { writeFileSync(join(dir, name), '#!/bin/sh\necho "RAN $*"\n'); chmodSync(join(dir, name), 0o755) }
  install(bin, 'vjdeploy')
  install(bin, 'npm')
  install(lib, 'vjcloud-2')
  symlinkSync(join(lib, 'vjcloud-2'), join(bin, 'vjcloud'))
  if (config !== undefined) {
    mkdirSync(join(home, '.config', 'vajra'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, '.config', 'vajra', 'config.json'), JSON.stringify({ version: 1, default: { commands: config } }), { mode: 0o600 })
  }
  const env = { ...process.env, HOME: home, TMPDIR: temp, SHELL: '/bin/bash', PATH: `${bin}:${lib}:/usr/bin:/bin`, XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const vajra = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  const run = (flags, script) => vajra(['run', '--headless', ...flags, '--', 'sh', '-c', script])
  return { root, project, home, bin, lib, env, vajra, run }
}

test('a whole program is refused by name, by full path and through its link, and the host file is untouched', { skip }, (t) => {
  const f = fixture(t, { block: ['vjdeploy', 'vjcloud'] })
  const before = readFileSync(join(f.bin, 'vjdeploy'), 'utf-8')
  const result = f.run([], `vjdeploy a; ${f.bin}/vjdeploy b; vjcloud c; ${f.bin}/vjcloud d; ${f.lib}/vjcloud-2 e; echo x > ${f.bin}/vjdeploy; rm -f ${f.bin}/vjdeploy; umount ${f.bin}/vjdeploy; ${f.bin}/vjdeploy again; echo END`)
  assert.match(result.stdout, /END/, result.stderr)
  assert.doesNotMatch(result.stdout, /RAN/)
  assert.equal(result.stderr.match(/`vjdeploy` is blocked in this sandbox/g)?.length, 3, result.stderr)
  assert.match(result.stderr, /`vjcloud` is blocked in this sandbox/)
  assert.equal(readFileSync(join(f.bin, 'vjdeploy'), 'utf-8'), before)
})

test('a rule with words stops the command by name only, and everything else about the program runs', { skip }, (t) => {
  const f = fixture(t)
  const result = f.run([], `npm publish; npm run publish; npm publish --dry-run; ${f.bin}/npm publish by-path; echo END`)
  assert.match(result.stderr, /`npm publish` is blocked in this sandbox.*built-in/s)
  assert.deepEqual(result.stdout.trim().split('\n'), ['RAN run publish', 'RAN publish --dry-run', 'RAN publish by-path', 'END'])
})

test('flags decide for one run, over the configuration, and a checkout file has no say', { skip }, (t) => {
  const f = fixture(t, { block: ['vjdeploy'] })
  writeFileSync(join(f.project, '.vajra.json'), JSON.stringify({ version: 1, commands: { allow: ['vjdeploy', 'npm publish'], block: ['vjcloud'] } }))
  const script = 'vjdeploy a; npm publish; vjcloud c; true'
  assert.equal(f.run([], script).stdout.trim(), 'RAN c')
  assert.equal(f.run(['--allow-command', 'vjdeploy', '--allow-command', 'npm publish', '--block-command', 'vjcloud'], script).stdout.trim(), 'RAN a\nRAN publish')
  assert.equal(f.run([], script).stdout.trim(), 'RAN c', 'the next run is back to the configuration')
  assert.equal(f.run(['--policy', '.vajra.json'], script).stdout.trim(), 'RAN a\nRAN publish', 'named on purpose, it is a policy like any other')
  const bad = f.run(['--block-command', 'a;b'], 'echo STARTED')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /--block-command/)
  assert.doesNotMatch(bad.stdout, /STARTED/)
})

test('a rule over a program the session needs stops the start and leaves nothing behind', { skip }, (t) => {
  const f = fixture(t)
  symlinkSync(realpathSync(process.execPath), join(f.bin, 'vjruntime'))
  const result = f.run(['--block-command', 'vjruntime'], 'echo STARTED')
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /vjruntime.*the session itself needs/s)
  assert.doesNotMatch(result.stdout, /STARTED/)
  assert.deepEqual(readdirSync(join(f.root, 'tmp')).filter(name => name.startsWith('vajra-shims-')), [])
})

test('a repeatable option typed before and after run is one list', { skip }, (t) => {
  const f = fixture(t)
  writeFileSync(join(f.project, 'one.txt'), '1')
  writeFileSync(join(f.project, 'two.txt'), '2')
  const result = f.vajra(['--block-command', 'vjdeploy', '--deny-read', 'one.txt', 'run', '--headless', '--preset', 'review', '--block-command', 'vjcloud', '--deny-read', 'two.txt', '--', 'sh', '-c', 'vjdeploy; vjcloud; ls; echo END'])
  assert.equal(result.stdout.trim(), 'END', result.stderr)
})

test('without the notice the rules still hold', { skip }, (t) => {
  const f = fixture(t, { block: ['vjdeploy'] })
  const result = f.run(['--no-notice'], `vjdeploy a; ${f.bin}/vjdeploy b; npm publish; unshare --version; echo END`)
  assert.equal(result.stdout.trim(), 'END', result.stderr)
  assert.match(result.stderr, /you ran: unshare --version/)
})

test('the notice in the session lists the rules, and the permission record keeps them with their source', { skip }, (t) => {
  const f = fixture(t, { block: ['vjdeploy'] })
  const result = f.run(['--block-command', 'vjcloud apply'], 'cat "$VAJRA_NOTICE_FILE"')
  const refused = result.stdout.split('\n').find(line => line.startsWith('- These are refused:')) ?? ''
  for (const rule of ['vjdeploy', 'vjcloud apply', 'npm publish']) assert.ok(refused.includes(`"${rule}"`), `${rule}: ${refused}${result.stderr}`)
  assert.doesNotMatch(refused, /poetry publish/, 'a built-in rule for a program that is not here is not worth the words')
  const root = activityRoot(f.env)
  const [session] = listRecordedSessions(root)
  const { commands } = readPermissions(root, session.id).at(-1).record
  assert.ok(commands.some(rule => rule.rule === 'vjdeploy' && rule.effect === 'block' && rule.source === 'default'))
  assert.ok(commands.some(rule => rule.rule === 'vjcloud apply' && rule.source === 'flag'))
  assert.deepEqual(readPermissions(root, session.id).at(-1).record.commandMasks, [{ program: 'vjdeploy', dest: join(f.bin, 'vjdeploy') }])
  assert.match(f.vajra(['session', 'permissions', session.id]).stdout, /blocked commands:.*vjdeploy/)
})

test('why gives the verdict the session gives, and starts nothing', { skip }, (t) => {
  const f = fixture(t, { block: ['vjdeploy'] })
  for (const [text, status] of [['vjdeploy a', 1], [`${f.bin}/vjdeploy a`, 1], [`${f.lib}/../bin/vjdeploy a`, 1], ['npm publish', 1], [`${f.bin}/npm publish`, 0], ['npm run publish', 0], ['npm publish --dry-run', 0], ['sudo ls', 1], ['ls -la', 0]]) {
    const why = f.vajra(['why', '--command', text])
    assert.equal(why.status, status, `${text}: ${why.stdout}${why.stderr}`)
    assert.doesNotMatch(why.stdout, /RAN/)
    if (!text.startsWith('sudo') && !text.startsWith('ls')) assert.equal(/RAN/.test(f.run([], text).stdout), status === 0, text)
  }
  assert.equal(f.vajra(['why', '--command', 'mount -l']).status, 0)
  const refused = f.vajra(['why', '--command', 'npm publish'])
  assert.match(refused.stdout, /npm publish/)
  assert.match(refused.stdout, /built-in/)
  assert.match(refused.stdout, /--allow-command 'npm publish'/)
  const json = JSON.parse(f.vajra(['why', '--json', '--command', 'npm publish']).stdout)
  assert.deepEqual([json.kind, json.allowed, json.rule, json.source], ['command', false, 'npm publish', 'built-in'])
  for (const args of [['why', '--command', 'a; b'], ['why', '--command', 'ls', 'some/path'], ['why']]) assert.equal(f.vajra(args).status, 125, args.join(' '))
})

test('why for a running session uses the files that session masked, not this terminal\'s PATH', { skip }, async (t) => {
  const f = fixture(t, { block: ['vjdeploy'] })
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--trace-exec', '--name', 'masked', '--', 'sleep', '30'], { cwd: f.project, env: f.env, stdio: 'ignore' })
  t.after(() => child.kill('SIGTERM'))
  const ask = () => spawnSync(process.execPath, [cli, 'why', '--session', 'masked', '--command', `${f.bin}/vjdeploy a`], { cwd: f.project, env: { ...f.env, PATH: '/usr/bin:/bin' }, encoding: 'utf-8' })
  let answer = ask()
  for (let tries = 0; tries < 40 && !/refused|allowed/.test(answer.stdout); tries += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    answer = ask()
  }
  assert.match(answer.stdout, /refused/, answer.stderr)
  assert.equal(answer.status, 1)
})

test('another name for a masked file is refused, and why says so', { skip }, (t) => {
  const f = fixture(t)
  writeFileSync(join(f.bin, 'vjpy3.12'), '#!/bin/sh\necho RAN\n')
  chmodSync(join(f.bin, 'vjpy3.12'), 0o755)
  symlinkSync('vjpy3.12', join(f.bin, 'vjpy3'))
  f.vajra(['config', 'set', 'default', 'commands.block', 'vjpy3'])
  assert.doesNotMatch(f.run([], 'vjpy3.12 -V').stdout, /RAN/)
  assert.equal(f.vajra(['why', '--command', 'vjpy3.12 -V']).status, 1)
})

test('vajra config adds, shows and removes rules', (t) => {
  const f = fixture(t)
  assert.equal(f.vajra(['config', 'set', 'default', 'commands.block', 'terraform apply']).status, 0)
  assert.equal(f.vajra(['config', 'set', 'default', 'commands.allow', 'npm publish']).status, 0)
  const shown = f.vajra(['config', 'show']).stdout
  assert.match(shown, /commands\.block: terraform apply \(source: default\)/)
  assert.match(shown, /commands\.allow: npm publish \(source: default\)/)
  assert.notEqual(f.vajra(['config', 'set', 'default', 'commands.block', 'a;b']).status, 0)
  assert.equal(f.vajra(['config', 'unset', 'default', 'commands.block', 'terraform apply']).status, 0)
  assert.match(f.vajra(['config', 'show']).stdout, /commands\.block: none/)
})
