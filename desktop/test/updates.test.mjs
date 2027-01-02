import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanOutput, failureReason, OUTPUT_LIMIT, PROGRESS_LIMIT, progressLine, startUpdate, UpdateQueue } from '../dist/main/updates.js'
import { decideUpdate } from '../dist/main/tools.js'

const sleep = ms => new Promise(done => setTimeout(done, ms))
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'vd-updates-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const alive = pid => {
  try { process.kill(pid, 0); return true } catch { return false }
}

test('escape codes and control characters are removed, and the last line is kept short', () => {
  assert.equal(cleanOutput('\x1b[31mred\x1b[0m\x1b]0;title\x07\x00 done\r\nnext'), 'red done\nnext')
  assert.equal(cleanOutput('one\rtwo'), 'one\ntwo')
  assert.equal(progressLine('one\n\n  two   words \n'), 'two words')
  assert.equal(progressLine('\x1b[32mstep 1\x1b[0m\n'), 'step 1')
  assert.equal(progressLine('\n\n'), null)
  const long = progressLine('x'.repeat(500))
  assert.equal(long.length, PROGRESS_LIMIT)
  assert.ok(long.endsWith('…'))
  assert.equal(failureReason(1, 'some line\nnpm error boom\n'), 'Exited with code 1: npm error boom')
  assert.match(failureReason(null, ''), /The command failed/)
})

test('only the last 10,000 characters of output are kept', async t => {
  const cwd = folder(t)
  const started = startUpdate(process.execPath, ['-e', "process.stdout.write('a'.repeat(12000) + 'END')"], { cwd })
  const result = await started.result
  assert.equal(result.code, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.output.length, OUTPUT_LIMIT)
  assert.ok(result.output.endsWith('aaaaEND'))
})

test('the time limit stops the command and every process it started', async t => {
  const cwd = folder(t)
  const pidFile = join(cwd, 'child.pid')
  const started = startUpdate('/bin/sh', ['-c', 'sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], {
    cwd,
    timeoutMs: 300,
    graceMs: 300,
  })
  const result = await started.result
  assert.equal(result.timedOut, true)
  const child = Number(readFileSync(pidFile, 'utf-8').trim())
  assert.ok(child > 1)
  assert.equal(alive(child), false)
})

test('a background program an updater leaves behind is neither waited for nor ended', async t => {
  const cwd = folder(t)
  const pidFile = join(cwd, 'child.pid')
  const started = startUpdate('/bin/sh', ['-c', 'sleep 30 & echo $! > "$1"; echo updated', 'sh', pidFile], { cwd, drainMs: 200 })
  const from = Date.now()
  const result = await started.result
  const child = Number(readFileSync(pidFile, 'utf-8').trim())
  t.after(() => { try { process.kill(child) } catch {} })
  assert.ok(Date.now() - from < 5000)
  assert.deepEqual(result, { code: 0, timedOut: false, output: 'updated\n' })
  assert.equal(alive(child), true)
})

test('a program that left the group cannot keep a stopped update open', async t => {
  const cwd = folder(t)
  const pidFile = join(cwd, 'child.pid')
  const started = startUpdate('/bin/sh', ['-c', 'setsid sleep 30 & echo $! > "$1"; wait', 'sh', pidFile], { cwd, graceMs: 200, drainMs: 200 })
  await sleep(300)
  t.after(() => { try { process.kill(Number(readFileSync(pidFile, 'utf-8').trim())) } catch {} })
  const from = Date.now()
  started.stop()
  await started.result
  assert.ok(Date.now() - from < 5000)
})

test('updates that share a package manager never run at once, and one tool never runs twice', async () => {
  const queue = new UpdateQueue()
  const events = []
  let release = () => {}
  const gate = new Promise(done => { release = done })
  const first = queue.run('claude', 'npm', () => events.push('claude queued'), async () => {
    events.push('claude start')
    await gate
    events.push('claude done')
  })
  await sleep(20)
  const second = queue.run('codex', 'npm', () => events.push('codex queued'), async () => {
    events.push('codex start')
    events.push('codex done')
  })
  const duplicate = await queue.run('claude', 'npm', () => events.push('claude queued again'), async () => events.push('duplicate'))
  assert.equal(duplicate, null)
  await sleep(20)
  assert.deepEqual(events, ['claude start', 'codex queued'])
  assert.equal(queue.isActive('claude'), true)
  assert.equal(queue.isActive('codex'), true)
  release()
  await Promise.all([first, second])
  assert.deepEqual(events, ['claude start', 'codex queued', 'claude done', 'codex start', 'codex done'])
  assert.equal(queue.isActive('claude'), false)
  assert.equal(queue.isActive('codex'), false)
})

test('different updaters run at the same time', async () => {
  const queue = new UpdateQueue()
  const events = []
  let release = () => {}
  const gate = new Promise(done => { release = done })
  const first = queue.run('claude', 'npm', () => {}, async () => {
    events.push('claude start')
    await gate
    events.push('claude done')
  })
  await sleep(20)
  const second = queue.run('codex', 'codex', () => {}, async () => events.push('codex done'))
  await sleep(20)
  assert.deepEqual(events, ['claude start', 'codex done'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(events, ['claude start', 'codex done', 'claude done'])
})

test('an update is judged by the version found afterwards, not only the exit code', () => {
  const after = (version, path = '/bin/tool') => ({ path, version })
  const check = (extra) => decideUpdate({
    id: 'claude',
    before: { version: '1.0.0' },
    after: after('1.1.0'),
    latest: '1.1.0',
    code: 0,
    timedOut: false,
    output: 'out',
    ...extra,
  })

  assert.deepEqual(check({}), { status: 'succeeded', from: '1.0.0', to: '1.1.0', output: 'out' })
  assert.deepEqual(check({ code: 1 }), { status: 'succeeded', from: '1.0.0', to: '1.1.0', output: 'out' })
  assert.deepEqual(check({ after: after('1.0.0'), latest: '1.1.0' }), {
    status: 'unchanged', message: 'Still 1.0.0; 1.1.0 is available.', output: 'out',
  })
  assert.deepEqual(check({ after: after('1.1.0'), latest: '2.0.0' }), {
    status: 'unchanged', message: 'Updated to 1.1.0, but 2.0.0 is still newer.', output: 'out',
  })
  assert.deepEqual(check({ after: after('1.0.0'), latest: null }), {
    status: 'unchanged', message: 'Still 1.0.0.', output: 'out',
  })
  assert.deepEqual(check({ after: after('1.0.0'), latest: '1.1.0', code: 1, output: 'watch out\nerror boom\n' }), {
    status: 'failed', reason: 'Exited with code 1: error boom', output: 'watch out\nerror boom\n',
  })
  assert.deepEqual(check({ timedOut: true }), {
    status: 'failed', reason: 'The command took longer than 10 minutes and was stopped.', output: 'out',
  })
  assert.deepEqual(check({ after: after(null, null) }), {
    status: 'failed', reason: 'Claude Code was not found after the command finished.', output: 'out',
  })
  assert.deepEqual(check({ after: after(null) }), {
    status: 'failed', reason: 'Could not read the version of Claude Code after the command finished.', output: 'out',
  })
})
