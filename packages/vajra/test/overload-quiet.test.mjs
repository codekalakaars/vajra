import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * The false-positive check for overload protection: ordinary busy work must not trip it.
 * Two busy loops and a 150 MiB allocation for about six seconds stay quiet under the
 * default limits (no warning, no overload note, no `meta.overload`), and the same work
 * warns and is acted on when a small `--max-memory` with a short grace is given.
 * Kept small on purpose: at most two busy processes and 150 MiB, for a few seconds.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

// Holds 150 MiB resident, spins two child processes for six seconds, then ends.
const WORKLOAD = `
const { spawn } = require('node:child_process')
const hold = Buffer.alloc(150 * 1024 * 1024, 1)
hold[12345] = 7
if (process.argv[2] === 'busy') {
  const until = Date.now() + 6000
  let n = 0
  while (Date.now() < until) { n += Math.sqrt(n + 1) }
  process.exit(0)
}
const kids = [spawn(process.execPath, [__filename, 'busy'], { stdio: 'ignore' }), spawn(process.execPath, [__filename, 'busy'], { stdio: 'ignore' })]
setTimeout(() => { for (const kid of kids) kid.kill('SIGKILL'); }, 8000)
setTimeout(() => process.exit(0), 6000)
`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-overload-quiet-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'workload.cjs'), WORKLOAD)
  const state = join(root, 'state')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  t.after(async () => { await delay(200); rmSync(root, { recursive: true, force: true }) })
  const run = (args, timeout = 90_000) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout })
  const record = () => {
    const dir = join(state, 'vajra', 'activity')
    const id = readdirSync(dir).sort().at(-1)
    return {
      meta: JSON.parse(readFileSync(join(dir, id, 'meta.json'), 'utf-8')),
      events: readFileSync(join(dir, id, 'events.jsonl'), 'utf-8').split('\n').filter(Boolean).map(l => JSON.parse(l)),
    }
  }
  return { run, record }
}

test('two busy loops and 150 MiB for six seconds do not trip the default limits', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'node workload.cjs; echo workload-done'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /workload-done/)
  assert.doesNotMatch(result.stderr, /overload/, 'normal work must not warn')
  const { meta, events } = fx.record()
  assert.equal(meta.overload, undefined, 'no overload level was recorded')
  assert.ok(!events.some(e => e.kind === 'note' && /overload/.test(e.text)), 'no overload note was recorded')
})

test('the same work warns and is acted on under --max-memory 100M with a 2s grace', { skip }, t => {
  const fx = fixture(t)
  // --no-cgroup pins the polling path: an automatic kernel memory.max would OOM-kill the workload first.
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--max-memory', '100M', '--overload-grace', '2', '--', 'sh', '-c', 'node workload.cjs; echo workload-done'])
  assert.match(result.stderr, /vajra: overload/, 'a warning was printed')
  const { events } = fx.record()
  const notes = events.filter(e => e.kind === 'note').map(e => e.text)
  assert.ok(notes.some(text => /overload/.test(text)), `an overload note was recorded:\n${notes.join('\n')}`)
  assert.ok(/stopped|stopping the session/.test(result.stderr) || result.status === 124, `the guard acted:\n${result.stderr}`)
})
