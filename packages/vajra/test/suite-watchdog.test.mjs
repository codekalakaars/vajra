import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'

// Each run uses a private lock file, so this file can run inside the very suite it is testing without contending for the machine lock the outer run already holds.

const suiteScript = join(import.meta.dirname, '..', 'scripts', 'run-suite.sh')
const packageDir = join(import.meta.dirname, '..')

// A grandchild whose command line names a .test.mjs file, like a real test-file child of the runner, so the watchdog names it.
const FAKE_HANG = `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const grandchild = spawn(process.execPath, [process.env.FAKE_RUNNING_FILE], { stdio: 'ignore' })
fs.writeFileSync(process.env.FAKE_PIDS_FILE, JSON.stringify({ runner: process.pid, grandchild: grandchild.pid }))
console.log('fake runner starting (pid ' + process.pid + ')')
setInterval(() => {}, 1000)
`

const FAKE_EXIT = `#!/usr/bin/env node
console.log('fake runner exiting 7')
process.exit(7)
`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-suite-wd-')))
  const suiteChildren = []
  t.after(async () => {
    for (const child of suiteChildren) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    try {
      const pids = JSON.parse(readFileSync(join(root, 'fake-pids.json'), 'utf-8'))
      for (const pid of Object.values(pids)) {
        try {
          const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
          if (cmd.includes(root)) process.kill(pid, 'SIGKILL')
        } catch {}
      }
    } catch {}
    await removeTree(root)
  })
  const hang = join(root, 'fake-hang.cjs')
  const exit = join(root, 'fake-exit.cjs')
  const runningFile = join(root, 'fake-running.test.mjs')
  writeFileSync(hang, FAKE_HANG)
  writeFileSync(exit, FAKE_EXIT)
  writeFileSync(runningFile, 'setInterval(() => {}, 1000)\n')
  const pidsFile = join(root, 'fake-pids.json')

  const runSuite = (command, envExtra = {}) => {
    const env = { ...process.env, ...envExtra }
    delete env.DISPLAY
    delete env.WAYLAND_DISPLAY
    delete env.XAUTHORITY
    const child = spawn(suiteScript, [], {
      cwd: packageDir,
      env: {
        ...env,
        VAJRA_TEST_LOCK: join(root, 'suite.lock'),
        VAJRA_SUITE_COMMAND: `node ${command}`,
        VAJRA_SUITE_WATCHDOG_POLL_SECONDS: '0.2',
        VAJRA_SUITE_KILL_GRACE_SECONDS: '2',
        FAKE_PIDS_FILE: pidsFile,
        FAKE_RUNNING_FILE: runningFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    suiteChildren.push(child)
    let output = ''
    child.stdout.on('data', c => { output += c.toString() })
    child.stderr.on('data', c => { output += c.toString() })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    return { child, exited, output: () => output }
  }
  return { root, hang, exit, pidsFile, runSuite }
}

async function waitFor(predicate, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let value = null
    try { value = predicate() } catch {}
    if (value) return value
    await delay(100)
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`)
}

async function awaitExit(run, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const done = await Promise.race([run.exited, delay(250, undefined, { ref: false }).then(() => null)])
    if (done !== null) return done
  }
  try { run.child.kill('SIGTERM') } catch {}
  const done = await Promise.race([run.exited, delay(5000, undefined, { ref: false }).then(() => null)])
  if (done !== null) return done
  try { run.child.kill('SIGKILL') } catch {}
  assert.fail(`run-suite.sh did not exit within ${timeoutMs}ms (${what}); output so far:\n${run.output()}`)
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('suite watchdog: a hung runner is named, its tree dumped, its group terminated, exit 124', async (t) => {
  const f = fixture(t)
  const run = f.runSuite(f.hang, { VAJRA_SUITE_IDLE_TIMEOUT: '3' })
  await waitFor(() => run.output().includes('fake runner starting'), 'the fake runner to start')
  const { code } = await awaitExit(run, 'watchdog termination')
  assert.equal(code, 124, run.output())
  assert.match(run.output(), /vajra suite watchdog: no new output for 3s/)
  assert.match(run.output(), /--- process tree of runner \d+ ---/)
  assert.match(run.output(), /fake-running\.test\.mjs/, 'the still-running test file is named from descendant command lines')
  assert.match(run.output(), /leftover check:/)
  const pids = JSON.parse(readFileSync(f.pidsFile, 'utf-8'))
  await waitFor(() => !pidAlive(pids.runner) && !pidAlive(pids.grandchild), 'the hung runner group to be gone')
})

test('suite watchdog: a runner that finishes passes its exit code and output through, no watchdog', async (t) => {
  const f = fixture(t)
  const run = f.runSuite(f.exit, { VAJRA_SUITE_IDLE_TIMEOUT: '30' })
  const { code } = await awaitExit(run, 'fake exit')
  assert.equal(code, 7, run.output())
  assert.match(run.output(), /fake runner exiting 7/)
  assert.doesNotMatch(run.output(), /watchdog: no new output/)
  assert.match(run.output(), /leftover check: 0 process\(es\) of this run's group still alive/)
})

test('suite watchdog: SIGTERM to the script cleans up the run group and exits 143', async (t) => {
  const f = fixture(t)
  const run = f.runSuite(f.hang, { VAJRA_SUITE_IDLE_TIMEOUT: '600' })
  await waitFor(() => run.output().includes('fake runner starting'), 'the fake runner to start')
  run.child.kill('SIGTERM')
  const { code } = await awaitExit(run, 'interrupt cleanup')
  assert.equal(code, 143, run.output())
  assert.match(run.output(), /interrupted by signal 15/)
  const pids = JSON.parse(readFileSync(f.pidsFile, 'utf-8'))
  await waitFor(() => !pidAlive(pids.runner) && !pidAlive(pids.grandchild), 'the interrupted run group to be gone')
})

test('suite: a detached vajra process left by a test is named at the end, although it left the run group', async (t) => {
  const fx = fixture(t)
  const cli = join(realpathSync(packageDir), 'dist', 'cli', 'index.js')
  const runner = join(fx.root, 'fake-detach.cjs')
  writeFileSync(runner, `
const { spawn } = require('node:child_process')
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', ${JSON.stringify(cli)}, 'ui', '--foreground'], { stdio: 'ignore', detached: true })
child.unref()
require('node:fs').writeFileSync(process.env.FAKE_PIDS_FILE + '.detached', String(child.pid))
`)
  const run = fx.runSuite(runner)
  assert.equal((await awaitExit(run, 'the fake runner')).code, 0, run.output())
  // Read now: the fixture's folder is gone by the time the hooks added here run.
  const pid = Number(readFileSync(fx.pidsFile + '.detached', 'utf-8'))
  t.after(() => { try { process.kill(pid, 'SIGKILL') } catch {} })
  assert.match(run.output(), /still running after this run/)
  assert.match(run.output(), new RegExp(`^ +${pid} .*ui --foreground`, 'm'))
})
