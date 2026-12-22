import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { accepts, cli, descendants, dist, expectGone, fake, fixture, freePort, leftoverPaths, related, sessions, startRun, stillAlive, until } from './support/lifecycle.mjs'

const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const HARD = 90_000

async function assertNothingLeft(fx, run, { published, closed = true, within = 10_000 } = {}) {
  const took = await expectGone(fx, run, { within })
  await until(() => leftoverPaths(fx).length === 0, 'the egress socket, inbound sockets and private directories to be removed', 5_000, () => leftoverPaths(fx).join('\n'))
  if (published !== undefined) assert.equal(await accepts(published), false, `nothing listens on the published port ${published}`)
  const recorded = sessions(fx)
  assert.equal(recorded.length, 1, 'one session was recorded')
  assert.equal(recorded[0].running, false, 'the activity record does not say running')
  if (closed) assert.notEqual(recorded[0].meta.endedAt, undefined, 'the activity record has its end mark')
  const listed = spawnSync(process.execPath, [cli, 'activity', 'list'], { env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout
  assert.doesNotMatch(listed, /\brunning\b/, listed)
  assert.match(listed, closed ? /\bended\b/ : /\b(ended|interrupted)\b/, listed)
  return took
}

test('SIGTERM to vajra run: the agent, its children, the proxy, the published port and the directories all go, and the record is closed', { skip, timeout: HARD }, async t => {
  const fx = fixture(t)
  const published = await freePort()
  const run = await startRun(fx, { publish: published, loopback: await freePort() })
  assert.equal(await accepts(published), true, 'the published port listens while the session runs')
  assert.ok(leftoverPaths(fx).length > 0, 'the runtime directory exists while the session runs')
  assert.ok(run.tree.some(p => p.cmd.includes('bwrap')) && run.tree.some(p => p.cmd.includes('shell-inner')), 'the tree has bwrap and shell-inner')
  run.child.kill('SIGTERM')
  await run.exit
  await assertNothingLeft(fx, run, { published })
})

test('SIGINT and SIGHUP to vajra run end the session just as SIGTERM does', { skip, timeout: HARD }, async t => {
  for (const signal of ['SIGINT', 'SIGHUP']) {
    const fx = fixture(t)
    const published = await freePort()
    const run = await startRun(fx, { publish: published })
    run.child.kill(signal)
    await run.exit
    await assertNothingLeft(fx, run, { published })
  }
})

test('SIGKILL to vajra run: nothing confined survives, and what Vajra could not clean up is cleaned by its helper', { skip, timeout: HARD }, async t => {
  const fx = fixture(t)
  const published = await freePort()
  const run = await startRun(fx, { publish: published })
  run.child.kill('SIGKILL')
  await run.exit
  await assertNothingLeft(fx, run, { published, closed: false })
})

test('stdin closing ends an agent that reads it, and the session leaves nothing behind', { skip, timeout: HARD }, async t => {
  const fx = fixture(t)
  const published = await freePort()
  const run = await startRun(fx, { mode: 'stdin', publish: published })
  run.child.stdin.end()
  const ended = await run.exit
  assert.equal(ended.code, 0, run.output)
  await assertNothingLeft(fx, run, { published })
})

test('an agent that forks a background process and exits ends the session and takes the background process down', { skip, timeout: HARD }, async t => {
  const fx = fixture(t)
  const published = await freePort()
  const run = await startRun(fx, { mode: 'fork-exit', publish: published })
  const ended = await run.exit
  assert.equal(ended.code, 0, run.output)
  assert.ok(run.tree.length > 0, 'the agent had descendants')
  await assertNothingLeft(fx, run, { published })
})

test('SIGTERM that arrives while the session is still starting ends it too, instead of being lost', { skip, timeout: HARD }, async t => {
  for (const wait of (process.env.WAITS ?? "0,150,300,500").split(",").map(Number)) {
    const fx = fixture(t)
    fake(fx, 'lifeagent', (await import('./support/lifecycle.mjs')).FAKE_AGENT)
    const child = spawn(process.execPath, [cli, 'run', '--headless', '--project', fx.project, '--agent', 'none', '--network', 'restricted', '--', 'lifeagent', 'loop'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', c => { output += c })
    child.stderr.on('data', c => { output += c })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    await delay(wait)
    child.kill('SIGTERM')
    const result = await Promise.race([exited, delay(8000, undefined, { ref: false }).then(() => 'still running')])
    const left = related(fx.root).map(p => `${p.pid} ${p.cmd}`)
    if (result === 'still running') child.kill('SIGKILL')
    assert.notEqual(result, 'still running', `after SIGTERM at +${wait} ms vajra kept running with:\n${left.join('\n')}\n${output}`)
    await until(() => related(fx.root).length === 0, `nothing left after SIGTERM at +${wait} ms`, 10_000, () => related(fx.root).map(p => `${p.pid} ${p.cmd}`).join('\n'))
  }
})

// Bubblewrap ties its inner process to the outer one only once the view is built. The cases below land inside that gap on purpose: they act the moment the inner process exists.
const children = pid => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean).map(Number) } catch { return [] } }
const commandLine = pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8') } catch { return '' } }
// With both gone at once, only the helper that outlives Vajra is left to end it.
for (const victims of [['bubblewrap'], ['vajra'], ['bubblewrap', 'vajra']]) {
  test(`SIGKILL to ${victims.join(' and ')} while the view is still being built: nothing survives and the program never starts`, { skip, timeout: HARD }, async t => {
    for (let round = 0; round < 5; round++) {
      const fx = fixture(t)
      fake(fx, 'lifeagent', '#!/bin/sh\necho started > out/started\nwhile :; do sleep 1; done\n')
      const child = spawn(process.execPath, [cli, 'run', '--headless', '--project', fx.project, '--policy', join(fx.project, '.vajra.json'), '--agent', 'none', '--network', 'restricted', '--', 'lifeagent'], { cwd: fx.project, env: fx.env, stdio: 'ignore' })
      const exited = new Promise(resolve => child.once('exit', resolve))
      // A tight loop with no waiting: the gap is a few milliseconds, too short for a timer to land in.
      let monitor = null
      let inner = null
      const deadline = Date.now() + 20_000
      while (inner === null && Date.now() < deadline) {
        if (monitor === null) {
          for (const pid of children(child.pid)) {
            // Only the real launch has an inner guard on its command line; the probes before it do not.
            if (commandLine(pid).includes('shell-inner.js') && commandLine(pid).includes('--die-with-parent')) monitor = pid
          }
        } else inner = children(monitor)[0] ?? null
      }
      assert.ok(inner !== null, 'the inner bubblewrap process was seen')
      for (const victim of victims) process.kill(victim === 'vajra' ? child.pid : monitor, 'SIGKILL')
      await exited
      await until(() => related(fx.root).length === 0, `nothing left in round ${round}`, 10_000, () => related(fx.root).map(p => `${p.pid} ppid ${p.ppid} ${p.cmd.slice(0, 200)}`).join('\n'))
      assert.equal(existsSync(join(fx.project, 'out', 'started')), false, 'the program was never started')
    }
  })
}

for (const flag of ['--allow-parent-loopback', '--stop-with-parent']) {
  test(`the program that started vajra run dies without a signal (SIGKILL): ${flag} takes the session down with it`, { skip, timeout: HARD }, async t => {
    const fx = fixture(t)
    const published = await freePort()
    const run = await startRun(fx, { viaParent: true, publish: published, extra: [flag] })
    run.parent.kill('SIGKILL')
    await assertNothingLeft(fx, run, { published, closed: false })
  })
}

test('the cleanup helper removes only directories with the names Vajra makes, and only once its parent is gone', { skip, timeout: HARD }, async t => {
  const fx = fixture(t)
  const mine = join(fx.temp, 'vajra-net-AbCd12')
  const theirs = join(fx.temp, 'precious')
  const normal = join(fx.temp, 'vajra-shims-Zz9Zz9')
  const reaper = pathToFileURL(join(dist, 'session', 'reaper.js')).href
  const script = `import { mkdirSync, writeFileSync } from 'node:fs'
const { removeIfKilled } = await import(${JSON.stringify(reaper)})
for (const dir of ${JSON.stringify([mine, theirs, normal])}) { mkdirSync(dir); writeFileSync(dir + '/f', 'x') }
removeIfKilled([${JSON.stringify(mine)}, ${JSON.stringify(theirs)}])
// A directory taken off the list again is left for the normal teardown, not removed behind its back.
removeIfKilled([${JSON.stringify(normal)}])()
console.log('registered'); setInterval(() => {}, 1000)`
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { env: fx.env, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { try { parent.kill('SIGKILL') } catch {} })
  await until(() => new Promise(resolve => { parent.stdout.once('data', () => resolve(true)) }), 'the directories to be registered', 15_000)
  await delay(300)
  assert.ok(existsSync(mine) && existsSync(theirs) && existsSync(normal), 'nothing is removed while the parent lives')
  parent.kill('SIGKILL')
  await until(() => !existsSync(mine), 'the helper to remove the registered Vajra directory', 5_000)
  await delay(300)
  assert.ok(existsSync(theirs), 'a directory without a Vajra name is refused and left alone')
  assert.ok(existsSync(normal), 'a directory taken off the list is left alone')
})

test('ending a sandbox touches only bubblewrap started with that launch\'s own home folder, whatever its file is called', { skip, timeout: HARD }, async t => {
  const { endSandbox } = await import(pathToFileURL(join(dist, 'session', 'end-sandbox.js')).href)
  const start = (command, args) => {
    const proc = spawn(command, args, { argv0: 'renamed-bubblewrap', stdio: ['ignore', 'pipe', 'inherit'] })
    t.after(() => { proc.kill('SIGKILL') })
    return new Promise((resolve, reject) => { proc.once('error', reject); proc.stdout.once('data', () => resolve(proc)) })
  }
  const sandbox = home => start(view.path, ['--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/', '--setenv', 'STAGE', home, 'sh', '-c', 'echo up; sleep 1000'])
  const mine = '/tmp/vajra-home-AbCd12'
  const [target, otherHome, noVajraName, otherProgram] = await Promise.all([
    sandbox(mine),
    sandbox('/tmp/vajra-home-Zz9Zz9'),
    sandbox('/tmp/precious'),
    start(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)', '--', '--die-with-parent', mine]),
  ])
  assert.equal(endSandbox('/tmp/precious'), true, 'a folder without a Vajra name is refused')
  assert.equal(endSandbox(mine), true)
  await until(() => target.signalCode === 'SIGKILL', 'the sandbox to be ended', 5_000)
  for (const [name, proc] of Object.entries({ otherHome, noVajraName, otherProgram })) assert.equal(proc.signalCode, null, `${name} is left running`)
})
