import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closeSync, openSync } from 'node:fs'
import { InputWriter, MAX_QUEUED, spawnPty, terminalAt } from '../dist/main/pty.js'

const again = Object.assign(new Error('busy'), { code: 'EAGAIN' })
const sleep = ms => new Promise(done => setTimeout(done, ms))

test('unread input is bounded by bytes, however small its pieces, and drains in order', async () => {
  let open = false
  const got = []
  let tries = 0
  const writer = new InputWriter(9, () => true, (_fd, buffer, offset, _length, _position, done) => {
    tries += 1
    if (!open) return void setImmediate(done, again, 0)
    const part = buffer.subarray(offset, offset + 1_000_000)
    got.push(part)
    setImmediate(done, null, part.length)
  })
  const piece = 'é[0n'
  let taken = 0
  while (writer.push(piece)) taken += 1
  assert.equal(taken, Math.floor(MAX_QUEUED / Buffer.byteLength(piece)))
  await sleep(200)
  assert.ok(tries < 40, `${tries} tries while nothing was read`)
  open = true
  while (writer.queued > 0) await sleep(5)
  assert.equal(Buffer.concat(got).toString('utf-8'), piece.repeat(taken))
  assert.equal(writer.push('more'), true)
})

test('nothing is written once the terminal has ended', async () => {
  let writes = 0
  const writer = new InputWriter(9, () => true, (_fd, _buffer, _offset, _length, _position, done) => { writes += 1; setImmediate(done, again, 0) })
  writer.push('a')
  writer.stop()
  assert.equal(writer.push('b'), false)
  await sleep(50)
  assert.equal(writes, 1)
})

test('nothing is written once the descriptor is another file', async () => {
  let ours = true
  let writes = 0
  const writer = new InputWriter(9, () => ours, (_fd, _buffer, _offset, _length, _position, done) => { writes += 1; setImmediate(done, again, 0) })
  writer.push('a')
  ours = false
  await sleep(50)
  assert.equal(writes, 1)
  assert.equal(writer.push('b'), false)
  const file = openSync('/dev/null', 'r')
  assert.equal(terminalAt(file), null)
  closeSync(file)
  assert.equal(terminalAt(file), null)
})

test('input for a program that outlives its terminal never reaches the next one', async () => {
  const options = { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: { PATH: '/bin:/usr/bin' } }
  const old = spawnPty('/bin/sh', ['-c', 'exec 0<&- 1>&- 2>&-; trap "" HUP; exec sleep 3'], options)
  old.onData(() => {})
  await sleep(500)
  const next = spawnPty('/bin/sh', ['-c', 'stty raw -echo; head -c 6'], options)
  let out = ''
  next.onData(data => { out += data })
  await sleep(300)
  old.write('STRAY!')
  old.resize(33, 11)
  await sleep(200)
  next.write('intact')
  await sleep(300)
  assert.equal(out, 'intact')
  old.kill('SIGKILL')
  next.kill('SIGKILL')
})

test('a real terminal gets a large input whole, and input or a new size after it ended does no harm', async () => {
  const pty = spawnPty('/bin/sh', ['-c', 'stty raw -echo; printf ready; head -c 1000000 | cksum'], { name: 'xterm', cols: 80, rows: 24, cwd: '/', env: { PATH: '/bin:/usr/bin' } })
  let out = ''
  const ended = new Promise(done => pty.onExit(done))
  pty.onData(data => { if (out === '') pty.write('0123456789'.repeat(100_000)); out += data })
  await ended
  assert.match(out, /^ready\d+ 1000000/)
  pty.write('late')
  pty.resize(100, 30)
})
