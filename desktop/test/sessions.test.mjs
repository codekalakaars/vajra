import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queuedInput, Sessions } from '../dist/main/sessions.js'
import { createRequire } from 'node:module'

function fake() {
  const made = []
  const spawn = (file, args, options) => {
    const listeners = {}
    const pty = {
      pid: 100 + made.length, file, args, options, written: [], sizes: [], signals: [], paused: false, stubborn: false,
      write: data => pty.written.push(data),
      resize: (cols, rows) => pty.sizes.push([cols, rows]),
      kill: signal => { pty.signals.push(signal); if (!pty.stubborn || signal === 'SIGKILL') queueMicrotask(() => listeners.exit({ exitCode: 1 })) },
      pause: () => { pty.paused = true },
      resume: () => { pty.paused = false },
      onData: listener => { listeners.data = listener },
      onExit: listener => { listeners.exit = listener },
      print: data => listeners.data(data),
    }
    made.push(pty)
    return pty
  }
  return { made, spawn }
}
const sink = () => { const got = []; return { got, data: data => got.push(data), exit: code => got.push({ exit: code }) } }

test('input and resize reach only their own session, and junk is dropped', () => {
  const { made, spawn } = fake()
  const sessions = new Sessions(spawn)
  const a = sessions.start('vajra', [], '/', {})
  sessions.start('vajra', [], '/', {})
  sessions.input(a, 'ls\r')
  for (const bad of [null, 5, {}, '', 'x'.repeat(1024 * 1024 + 1)]) sessions.input(a, bad)
  sessions.input(999, 'nothing')
  assert.deepEqual(made[0].written, ['ls\r'])
  assert.deepEqual(made[1].written, [])
  sessions.resize(a, 120, 40)
  for (const [cols, rows] of [[0, 1], [1e9, 40], [120, -1], ['80', 24], [80.5, 24], [NaN, NaN]]) sessions.resize(a, cols, rows)
  assert.deepEqual(made[0].sizes, [[120, 40]])
})

test('output before the view is ready is kept, and heavy output pauses until the view catches up', () => {
  const { made, spawn } = fake()
  const sessions = new Sessions(spawn)
  const key = sessions.start('vajra', [], '/', {})
  made[0].print('early')
  const view = sink()
  sessions.attach(key, view)
  assert.deepEqual(view.got, ['early'])
  const chunk = 'x'.repeat(600 * 1024)
  made[0].print(chunk)
  made[0].print(chunk)
  assert.equal(made[0].paused, true)
  for (const bad of [-1, 'all', NaN]) sessions.ack(key, bad)
  assert.equal(made[0].paused, true)
  sessions.ack(key, chunk.length * 2 + 5)
  assert.equal(made[0].paused, false)
})

test('a session whose view cannot be made is ended', async () => {
  const { made, spawn } = fake()
  const sessions = new Sessions(spawn)
  await assert.rejects(sessions.startWith('vajra', [], '/', {}, async () => { throw new Error('no view') }), /no view/)
  assert.deepEqual(made[0].signals, ['SIGHUP'])
  assert.deepEqual(sessions.running(), [])
  const key = await sessions.startWith('vajra', [], '/', {}, async () => {})
  assert.deepEqual(sessions.running(), [key])
})

test('input is refused while too much is still unread, and once closing has begun', async () => {
  const { made, spawn } = fake()
  const sessions = new Sessions(spawn)
  const key = sessions.start('vajra', [], '/', {})
  made[0]._writeStream = { _writeQueue: [{ buffer: Buffer.alloc(4 * 1024 * 1024), offset: 0 }] }
  sessions.input(key, 'more')
  assert.deepEqual(made[0].written, [])
  made[0]._writeStream._writeQueue = []
  made[0].stubborn = true
  const closing = sessions.close(key, 20)
  sessions.input(key, 'late')
  await closing
  assert.deepEqual(made[0].written, [])
})

test('the terminal library still shows what is unread', async () => {
  const pty = createRequire(import.meta.url)('node-pty').spawn('/bin/sh', ['-c', 'stty raw -echo; sleep 5'], {})
  await new Promise(done => setTimeout(done, 300))
  for (let i = 0; i < 8; i += 1) pty.write('x'.repeat(256 * 1024))
  await new Promise(done => setTimeout(done, 200))
  assert.ok(queuedInput(pty) > 1024 * 1024, String(queuedInput(pty)))
  pty.kill('SIGKILL')
})

test('closing hangs up, kills only what stays, and leaves other sessions running', async () => {
  const { made, spawn } = fake()
  const sessions = new Sessions(spawn)
  const a = sessions.start('vajra', [], '/', {})
  const b = sessions.start('vajra', [], '/', {})
  await sessions.close(a, 20)
  assert.deepEqual(made[0].signals, ['SIGHUP'])
  assert.deepEqual(sessions.running(), [b])
  made[1].stubborn = true
  await sessions.closeAll(20)
  assert.deepEqual(made[1].signals, ['SIGHUP', 'SIGKILL'])
  assert.deepEqual(sessions.running(), [])
})
