import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'

/**
 * Overload protection in a real confined session. A real memory hog is started under a small limit with a short grace:
 * the guard warns, then stops the hog's branch and leaves the session (and its shell) alone; with nothing but the hog to
 * stop, it stops the session with exit 124. A quiet session, and one with the guard off, record nothing.
 * The `--max-memory` runs pass `--no-cgroup`: they pin the polling guard's warn-then-act path,
 * which an automatic kernel `memory.max` (a hard cap, OOM-killing the hog at allocation) would
 * pre-empt where cgroup2 delegation exists — that layer is cgroup.test.mjs's subject.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

// Holds about 400 MiB resident until it is stopped.
const HOG = `const hold = Buffer.alloc(400 * 1024 * 1024, 1); setInterval(() => { hold[0] = hold[0] }, 1000)\n`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-overload-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'hog.cjs'), HOG)
  const state = join(root, 'state')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  const children = []
  // Kill, then wait for the exits themselves (bounded poll), not a fixed
  // 200 ms: on a loaded machine the processes may need longer to die, and
  // removing the tree under them is the ENOTEMPTY race removeTree retries.
  t.after(async () => {
    for (const child of children) { try { child.kill('SIGKILL') } catch { /* gone */ } }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && children.some(c => c.exitCode === null && c.signalCode === null)) await delay(25)
    await removeTree(root)
  })
  const run = (args, timeout = 90_000) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout })
  const start = args => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    children.push(child)
    return { child, stderr: () => stderr }
  }
  const record = () => {
    const dir = join(state, 'vajra', 'activity')
    const id = readdirSync(dir).sort().at(-1)
    return {
      meta: JSON.parse(readFileSync(join(dir, id, 'meta.json'), 'utf-8')),
      events: readFileSync(join(dir, id, 'events.jsonl'), 'utf-8').split('\n').filter(Boolean).map(l => JSON.parse(l)),
    }
  }
  return { project, run, start, record }
}

test('a memory hog is warned about, then its branch is stopped, and the session carries on', { skip }, t => {
  const fx = fixture(t)
  // The shell starts the hog as a child and waits for it. The guard samples every 2 s; grace 1 s
  // (the shortest accepted) still proves warn-then-act: the warning comes at the first sample
  // past the hog's allocation and the stop at the next one, a full grace later.
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--max-memory', '300M', '--overload-grace', '1', '--', 'sh', '-c', 'node hog.cjs & wait; echo shell-still-here'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /shell-still-here/, 'the shell was spared')
  assert.match(result.stderr, /vajra: overload: the session uses \d+ MiB of memory, against a limit of 300 MiB/)
  assert.match(result.stderr, /stopped node hog\.cjs/)
  const { events, meta } = fx.record()
  const notes = events.filter(e => e.kind === 'note').map(e => e.text)
  assert.ok(notes.some(text => /overload/.test(text) && /warning|limit/.test(text)), notes.join('\n'))
  assert.ok(notes.some(text => /stopped node hog\.cjs/.test(text)))
  assert.equal(meta.exitCode, 0)
})

test('with nothing but the hog to stop, the session is stopped with exit 124', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--max-memory', '300M', '--overload-grace', '1', '--', 'node', 'hog.cjs'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /stopping the session/)
  assert.equal(fx.record().meta.exitCode, 124)
})

test('status and the dashboard list show the level while it lasts', { skip }, async t => {
  const fx = fixture(t)
  // A long grace: it warns and keeps warning, and nothing is stopped.
  const session = fx.start(['run', '--headless', '--no-cgroup', '--agent', 'none', '--max-memory', '300M', '--overload-grace', '600', '--', 'sh', '-c', 'node hog.cjs & wait'])
  let status
  for (let i = 0; i < 200; i++) {
    status = JSON.parse(fx.run(['status', '--json']).stdout).sessions[0]
    if (status?.overload) break
    await delay(100)
  }
  assert.ok(status?.overload, 'the level reached status')
  assert.equal(status.overload.level, 'critical')
  assert.match(status.overload.why, /memory/)
  assert.match(fx.run(['status']).stdout, /LOAD/)
  assert.equal(session.child.exitCode, null, 'nothing was stopped inside the grace period')
})

test('a quiet session records nothing about overload, and --no-overload-guard is accepted', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'sleep 3; echo done'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /overload/)
  const { meta, events } = fx.record()
  assert.equal(meta.overload, undefined)
  assert.ok(!events.some(e => e.kind === 'note' && /overload/.test(e.text)))
  const off = fx.run(['run', '--headless', '--no-overload-guard', '--agent', 'none', '--', 'true'])
  assert.equal(off.status, 0, off.stderr)
})

test('the flags are checked: a bad size, core count or grace is a usage error', () => {
  const bad = args => spawnSync(process.execPath, [cli, 'run', ...args, '--', 'true'], { encoding: 'utf-8', timeout: 30_000 })
  for (const args of [['--max-memory', 'lots'], ['--max-cpu', '0'], ['--max-cpu', 'x'], ['--overload-grace', '0'], ['--overload-grace', '99999']]) {
    const result = bad(args)
    assert.equal(result.status, 125, `${args.join(' ')}: ${result.stderr}`)
  }
})
