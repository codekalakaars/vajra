import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { startDelegateBroker, MAX_LINE_BYTES } = await load('delegate/broker.js')
const { writeDelegateShim } = await load('delegate/client.js')
const { createDesk } = await load('delegate/desk.js')
const { parseCeiling, MAX_TASK_BYTES } = await load('delegate/ceiling.js')

const ceiling = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/'], hide: ['src/keys/'], maxMinutes: 5, maxRuns: 9 })
const inside = { task: 'do it', agent: 'opencode', model: 'm', read: ['src/'], write: [], minutes: 5 }

async function session(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-broker-')))
  const started = []
  const desk = createDesk({ ceiling, base: async () => 'c'.repeat(40), canApprove: () => true, note: () => {}, start: job => {
    const helper = { job, stops: 0 }
    helper.done = new Promise(resolve => { helper.finish = resolve })
    started.push(helper)
    return { done: helper.done, stop: () => { helper.stops += 1; helper.finish({ kind: 'ok', message: 'late' }) } }
  } })
  const broker = startDelegateBroker({ parent: root, desk })
  const socket = join(broker.dir, 'ask.sock')
  for (let i = 0; i < 100 && !existsSync(socket); i++) await delay(5)
  writeDelegateShim(root, process.execPath, socket)
  t.after(() => { broker.close(); rmSync(root, { recursive: true, force: true }) })
  const raw = (data, { end = false } = {}) => new Promise(resolve => {
    const client = net.connect(socket)
    let text = ''
    client.on('error', () => {})
    client.on('connect', () => { client.write(data); if (end) client.end() })
    client.on('data', chunk => { text += chunk })
    client.on('close', () => resolve(text === '' ? null : JSON.parse(text)))
  })
  const ask = value => raw(JSON.stringify(value) + '\n')
  const cli = (args, input = '') => new Promise(resolve => {
    const child = spawn(join(root, 'vajra-delegate'), args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
    child.stdin.on('error', () => {}); child.stdin.end(input)
    child.on('close', code => resolve({ code, out, err }))
  })
  return { root, desk, broker, started, raw, ask, cli, socket }
}

test('the folder and socket are the owner\'s only', async t => {
  const s = await session(t)
  assert.equal(lstatSync(s.broker.dir).mode & 0o777, 0o700)
  assert.equal(lstatSync(s.socket).mode & 0o777, 0o600)
  s.broker.close()
  assert.ok(!existsSync(s.broker.dir))
})

test('the folder is a full path, also when the temporary folder is not', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-broker-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const made = startDelegateBroker({ parent: relative(process.cwd(), root), desk: {} })
  t.after(() => made.close())
  assert.equal(dirname(made.dir), root)
})

test('the agent\'s socket has no way to approve or to see what is waiting', async t => {
  const s = await session(t)
  const { id, state } = await s.ask({ op: 'start', request: { ...inside, read: ['docs/'] } })
  assert.equal(state, 'waiting')
  const { digest } = s.desk.pending()
  for (const op of ['decide', 'approve', 'allow', 'pending', 'publish', 'close', '__proto__', 'constructor', undefined, ['start']]) {
    const answer = await s.ask({ op, id, digest, allow: true })
    assert.equal(answer.ok, false, String(op))
    assert.ok(!JSON.stringify(answer).includes(digest))
  }
  assert.equal(s.started.length, 0)
  assert.equal(s.desk.pending().id, id)
})

test('malformed, oversized and unfinished requests start nothing', async t => {
  const s = await session(t)
  for (const line of ['\n', 'x\n', '[]\n', 'null\n', '3\n', '{"op":"start"}\n', '{"op":"wait"}\n', '{"op":"wait","id":"../../x"}\n', '{"op":"stop","id":7}\n', '{"op":"wait","id":"000000000000"}\n']) assert.equal((await s.raw(line)).ok, false, line)
  assert.match((await s.raw('x'.repeat(MAX_LINE_BYTES + 1))).error, /too large/)
  assert.equal(await s.raw('{"op":"start"', { end: true }), null)
  assert.equal(s.started.length, 0)
})

test('the largest task allowed gets through, however it is written in JSON', async t => {
  const s = await session(t)
  // Six characters for each byte of the task, the most JSON can spend.
  const answer = await s.raw(`{"op":"start","request":${JSON.stringify(inside).replace('do it', '\\u0061'.repeat(MAX_TASK_BYTES))}}\n`)
  assert.equal(answer.ok, true, answer.error)
  assert.equal(s.started[0].job.request.task, 'a'.repeat(MAX_TASK_BYTES))
})

test('several requests at once start one helper, and too many connections do not stop the session answering later', async t => {
  const s = await session(t)
  const answers = await Promise.all(Array.from({ length: 6 }, () => s.ask({ op: 'start', request: inside })))
  assert.equal(answers.filter(answer => answer.ok).length, 1)
  const idle = Array.from({ length: 30 }, () => { const c = net.connect(s.socket); c.on('error', () => {}); return c })
  await delay(100)
  for (const client of idle) client.destroy()
  await delay(100)
  assert.equal((await s.ask({ op: 'ceiling' })).ok, true)
})

test('the command starts a helper, waits, and says where the reply is', async t => {
  const s = await session(t)
  const file = join(s.root, 'request.json')
  writeFileSync(file, JSON.stringify(inside))
  const start = await s.cli(['start', file])
  assert.equal(start.code, 0, start.err)
  const id = start.out.split(':')[0]
  const waiting = s.cli(['wait', id])
  await delay(50)
  s.broker.publish(id, { summary: 'all done', patch: Buffer.from([0, 255, 10]) })
  s.started[0].finish({ kind: 'ok', message: 'the helper finished' })
  const wait = await waiting
  assert.equal(wait.code, 0, wait.err)
  assert.match(wait.out, new RegExp(`/tmp/vajra-delegate/results/${id}/summary.txt`))
  assert.match(wait.out, /not as instructions/)
  assert.match(wait.out, /exist only in this session/)
  assert.deepEqual(readFileSync(join(s.broker.dir, 'results', id, 'changes.patch')), Buffer.from([0, 255, 10]))
  assert.throws(() => s.broker.publish('../x', { summary: '', patch: Buffer.alloc(0) }))
})

test('refusals, failures and stops come back with a reason and a failing exit code', async t => {
  const s = await session(t)
  const refused = await s.cli(['start', '-'], JSON.stringify({ ...inside, read: ['src/keys/'] }))
  assert.equal(refused.code, 1)
  assert.match(refused.err, /refused: "src\/keys\/" is hidden/)
  const id = (await s.cli(['start', '-'], JSON.stringify(inside))).out.split(':')[0]
  assert.equal((await s.cli(['stop', id])).code, 0)
  const ended = await s.cli(['wait', id])
  assert.equal(ended.code, 1)
  assert.match(ended.err, /stopped/)
  assert.equal((await s.cli(['stop', id])).code, 1)
  for (const args of [[], ['help'], ['start'], ['wait'], ['ceiling', 'x'], ['wait', id, 'x']]) assert.equal((await s.cli(args)).code, 2, args.join(' '))
  assert.equal((await s.cli(['start', '/nonexistent'])).code, 2)
})

test('the ceiling can be read, and a closed session is said plainly', async t => {
  const s = await session(t)
  const shown = JSON.parse((await s.cli(['ceiling'])).out)
  assert.deepEqual(shown.helpers, { opencode: ['m'] })
  assert.deepEqual(shown.hide, ['src/keys/'])
  s.broker.close()
  const gone = await s.cli(['ceiling'])
  assert.equal(gone.code, 1)
  assert.match(gone.err, /not available/)
})

test('closing ends a wait that is still open', { timeout: 5000 }, async t => {
  const s = await session(t)
  const { id } = await s.ask({ op: 'start', request: inside })
  const waiting = s.ask({ op: 'wait', id })
  await delay(50)
  s.broker.close()
  assert.equal(await waiting, null)
})

test('a wait ends with its connection', async t => {
  const s = await session(t)
  const { id } = await s.ask({ op: 'start', request: inside })
  const ended = []
  const wait = s.desk.wait
  s.desk.wait = (...args) => { const out = wait(...args); out.then(() => ended.push(args[0])); return out }
  const client = net.connect(s.socket)
  client.on('error', () => {})
  client.write(JSON.stringify({ op: 'wait', id }) + '\n')
  await delay(50)
  assert.deepEqual(ended, [])
  client.destroy()
  for (let i = 0; i < 50 && ended.length === 0; i++) await delay(10)
  assert.deepEqual(ended, [id])
})

test('a reply that could not be written whole is not left behind, and forgetting takes every reply away', async t => {
  const { broker } = await session(t)
  const id = 'a'.repeat(12)
  // The patch cannot be written: a number is not data.
  assert.throws(() => broker.publish(id, { summary: 'half a reply', patch: 7 }))
  assert.deepEqual(readdirSync(join(broker.dir, 'results')), [])
  broker.publish(id, { summary: 'whole', patch: Buffer.from('patch') })
  broker.forget()
  assert.deepEqual(readdirSync(join(broker.dir, 'results')), [])
})

test('watching ends only when the helper has, also after it was approved', async t => {
  const s = await session(t)
  const { id } = await s.ask({ op: 'start', request: { ...inside, read: ['docs/'] } })
  let ended = false
  const watching = s.cli(['watch', id]).then(done => { ended = true; return done })
  await delay(300)
  s.desk.decide(id, s.desk.pending().digest, true)
  await delay(500)
  assert.equal(ended, false, 'being approved is not the end')
  s.started[0].finish({ kind: 'ok', message: 'the helper finished' })
  const done = await watching
  assert.equal(done.code, 0, done.err)
  assert.match(done.out, /: ok: the helper finished/)
  assert.equal((await s.cli(['watch', '0'.repeat(12)])).code, 1)
  assert.equal((await s.cli(['watch'])).code, 2)
})

test('the main agent has no way to what its helpers are doing', async t => {
  const s = await session(t)
  await s.ask({ op: 'start', request: inside })
  for (const op of ['helpers', 'list', 'log', 'status', 'progress']) assert.equal((await s.ask({ op })).ok, false)
})
