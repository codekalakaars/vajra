import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Where a session option may go. `vajra run` takes its options after `run`, and the agent shorthands take Vajra's
 * options before the agent name; an option given on the root before `run` used to be parsed and then dropped, so
 * `--project /elsewhere` ran in the wrong project and `--network open` stayed restricted without a word. It is honoured
 * now, and when it is given in both places the one nearer the command wins.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-place-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = join(root, 'a')
  const b = join(root, 'b')
  for (const dir of [a, b, join(root, 'home')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(a, 'package.json'), '{}\n')
  writeFileSync(join(b, 'package.json'), '{}\n')
  writeFileSync(join(b, 'MARKER-B'), 'b\n')
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  const run = (args, cwd = a) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 90_000 })
  return { a, b, run }
}

test('--project before run picks the project, as it does after run', { skip }, t => {
  const fx = fixture(t)
  const after = fx.run(['run', '--headless', '--agent', 'none', '--project', fx.b, '--', 'ls'])
  assert.match(after.stdout, /MARKER-B/)
  const before = fx.run(['--project', fx.b, 'run', '--headless', '--agent', 'none', '--', 'ls'])
  assert.equal(before.status, 0, before.stderr)
  assert.match(before.stdout, /MARKER-B/, 'the project named before run is the one used, not the current folder')
})

test('--network open before run opens the network, as it does after run', { skip }, t => {
  const fx = fixture(t)
  const probe = ['--agent', 'none', '--', 'sh', '-c', 'echo "proxy=[$HTTPS_PROXY]"']
  assert.match(fx.run(['run', '--headless', '--network', 'open', ...probe]).stdout, /proxy=\[\]/)
  const before = fx.run(['--network', 'open', 'run', '--headless', ...probe])
  assert.match(before.stdout, /proxy=\[\]/, 'open before run is open, not silently restricted')
  assert.match(before.stderr, /--network open/, 'and says so')
})

test('--headless and --name before run are honoured', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['--headless', '--name', 'placed', 'run', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /control page/, 'headless: no control page')
  assert.equal(JSON.parse(fx.run(['activity', 'show', 'last', '--json']).stdout).meta.name, 'placed')
})

test('when an option is given before and after run, the one after (nearer the command) wins', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['--project', fx.a, 'run', '--headless', '--agent', 'none', '--project', fx.b, '--', 'ls'])
  assert.match(result.stdout, /MARKER-B/)
})

test('a path that is not a project is refused, wherever the option is given', { skip }, t => {
  const fx = fixture(t)
  for (const args of [['--project', '/nope/at/all', 'run', '--headless', '--agent', 'none', '--', 'true'], ['run', '--headless', '--agent', 'none', '--project', '/nope/at/all', '--', 'true']]) {
    const result = fx.run(args)
    assert.notEqual(result.status, 0, args.join(' '))
    assert.match(result.stderr, /\/nope\/at\/all/)
  }
})

test('starting vajra inside a Vajra shell is refused with a clear message, not a crash', { skip }, t => {
  const fx = fixture(t)
  // The guard sets VAJRA_GUARD for everything it runs. (An installed vajra loads inside the view and reaches this check;
  // a development checkout cannot see its own node_modules there, so the variable is set from outside to test the check.)
  const result = spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--', 'true'], {
    cwd: fx.a, encoding: 'utf-8', timeout: 60_000,
    env: { ...process.env, VAJRA_GUARD: fx.a, HOME: join(fx.a, '..', 'home'), XDG_STATE_HOME: join(fx.a, '..', 'state'), DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' },
  })
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /already inside a Vajra session/)
  assert.match(result.stderr, /unset it/)
  assert.doesNotMatch(result.stderr, /\n\s+at /)
})
