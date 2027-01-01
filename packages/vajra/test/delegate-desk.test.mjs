import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { createDesk, MAX_TURNED_AWAY } = await load('delegate/desk.js')
const { parseCeiling } = await load('delegate/ceiling.js')

const ceiling = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/'], write: ['src/'], hide: ['src/keys/'], maxMinutes: 5, maxRuns: 2 })
const inside = { task: 'do it', agent: 'opencode', model: 'm', read: ['src/'], write: [], minutes: 5 }
const outside = { ...inside, read: ['docs/'] }
const ok = { kind: 'ok', message: 'done' }

function desk(over = {}) {
  const started = []
  const notes = []
  const made = createDesk({
    ceiling,
    base: async () => 'c'.repeat(40),
    canApprove: () => true,
    note: text => notes.push(text),
    start: job => {
      const helper = { job, stops: 0 }
      helper.done = new Promise((resolve, reject) => { helper.finish = resolve; helper.fail = reject })
      started.push(helper)
      return { done: helper.done, stop: () => { helper.stops += 1 } }
    },
    ...over,
  })
  return { ...made, started, notes }
}
const outcome = async (d, id) => (await d.wait(id, 1000)).outcome?.kind

test('a request inside the ceiling runs at once, and its outcome comes back', async () => {
  const d = desk()
  const { id, state } = await d.submit(inside)
  assert.equal(state, 'running')
  assert.equal(d.pending(), null)
  assert.equal(d.started[0].job.commit, 'c'.repeat(40))
  assert.deepEqual(await d.wait(id, 5), { state: 'running' })
  d.started[0].finish(ok)
  assert.deepEqual(await d.wait(id, 1000), { state: 'ended', outcome: ok })
})

test('a request beyond the ceiling starts nothing until it is allowed, and then runs as shown', async () => {
  const d = desk()
  const sent = structuredClone(outside)
  const { id, state } = await d.submit(sent)
  assert.equal(state, 'waiting')
  const shown = d.pending()
  assert.deepEqual(shown.beyond, [{ what: 'read', value: 'docs/' }])
  // Neither what was sent nor what was shown is the desk's own copy.
  sent.read.push('secret/'); shown.request.read.push('secret/')
  assert.equal(d.started.length, 0)
  assert.ok(d.decide(id, shown.digest, true))
  assert.deepEqual(d.started[0].job.request.read, ['docs/'])
  assert.ok(!d.decide(id, shown.digest, true), 'one approval starts one helper')
  assert.equal(d.started.length, 1)
})

test('an approval covers one request only', async () => {
  const d = desk()
  const first = await d.submit(outside)
  const { digest } = d.pending()
  d.decide(first.id, digest, true)
  d.started[0].finish(ok); await d.wait(first.id, 1000)
  const second = await d.submit(outside)
  assert.equal(second.state, 'waiting')
  assert.ok(!d.decide(second.id, digest, true), 'an earlier digest does not answer a later question')
  assert.ok(!d.decide(first.id, d.pending().digest, true))
  assert.equal(d.started.length, 1)
})

test('something never allowed is refused and never shown for approval', async () => {
  const d = desk()
  for (const read of [['src/keys/'], ['docs/', 'src/keys/'], ['../x']]) assert.ok((await d.submit({ ...outside, read })).refused)
  assert.equal(d.pending(), null)
})

test('one request at a time, also when two arrive together', async () => {
  const d = desk()
  const answers = await Promise.all([d.submit(inside), d.submit(inside), d.submit(outside)])
  assert.deepEqual(answers.map(answer => answer.state ?? 'refused'), ['running', 'refused', 'refused'])
  assert.equal(d.started.length, 1)
  const w = desk()
  await w.submit(outside)
  assert.ok((await w.submit(inside)).refused)
})

test('runs are counted, and one past the limit waits', async () => {
  const d = desk()
  for (let i = 0; i < 2; i++) { const { id } = await d.submit(inside); d.started[i].finish(ok); await d.wait(id, 1000) }
  assert.equal((await d.submit(inside)).state, 'waiting')
  assert.deepEqual(d.pending().beyond, [{ what: 'runs', value: '3' }])
})

test('after three denials or withdrawals no more questions are asked, and requests inside the ceiling still run', async () => {
  const d = desk()
  for (let i = 0; i < MAX_TURNED_AWAY; i++) {
    const { id } = await d.submit(outside)
    if (i === 1) d.stop(id)
    else d.decide(id, d.pending().digest, false)
    assert.equal(await outcome(d, id), i === 1 ? 'stopped' : 'denied')
  }
  assert.match((await d.submit(outside)).refused, /docs\//)
  assert.equal(d.pending(), null)
  assert.equal((await d.submit(inside)).state, 'running')
  assert.equal(d.started.length, 1)
})

test('without anyone to approve, a request beyond the ceiling is refused', async () => {
  const d = desk({ canApprove: () => false })
  assert.ok((await d.submit(outside)).refused)
  assert.equal((await d.submit(inside)).state, 'running')
})

test('a stop holds the desk until the helper has really ended, and wins over its outcome', async () => {
  const d = desk()
  const { id } = await d.submit(inside)
  assert.ok(d.stop(id)); assert.ok(d.stop(id))
  assert.equal(d.started[0].stops, 1)
  assert.ok((await d.submit(inside)).refused, 'the old helper is still there')
  d.started[0].finish(ok)
  assert.equal(await outcome(d, id), 'stopped')
  assert.ok(!d.stop(id))
  assert.equal((await d.submit(inside)).state, 'running')
})

test('closing at each stage starts nothing more and waits for a running helper', async () => {
  let release
  const arriving = desk({ base: () => new Promise(resolve => { release = resolve }) })
  const answer = arriving.submit(inside)
  await arriving.close(); release('c'.repeat(40))
  assert.ok((await answer).refused)
  assert.equal(arriving.started.length, 0)

  const waiting = desk()
  const { id } = await waiting.submit(outside)
  const { digest } = waiting.pending()
  await waiting.close()
  assert.ok(!waiting.decide(id, digest, true))
  assert.equal(await outcome(waiting, id), 'stopped')
  assert.equal(waiting.started.length, 0)

  const running = desk()
  await running.submit(inside)
  let closed = false
  const closing = running.close().then(() => { closed = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(running.started[0].stops, 1)
  assert.ok(!closed)
  running.started[0].finish(ok)
  await closing
  assert.ok((await running.submit(inside)).refused)
})

test('a helper that cannot start, or breaks, ends as an error and frees the desk', async () => {
  const d = desk({ start: () => { throw new Error('/private/path') } })
  const { id } = await d.submit(inside)
  assert.deepEqual(await d.wait(id, 1000), { state: 'ended', outcome: { kind: 'not-started', message: 'the helper could not be started' } })
  const e = desk()
  const job = await e.submit(inside)
  e.started[0].fail(new Error('/private/path'))
  assert.equal(await outcome(e, job.id), 'not-started')
  assert.equal((await e.submit(inside)).state, 'running')
  const f = desk({ base: async () => { throw new Error('/private/path') } })
  assert.doesNotMatch((await f.submit(inside)).refused, /private/)
  assert.doesNotMatch((await f.submit(inside)).refused, /another helper/)
})

test('every decision is noted', async () => {
  const d = desk()
  const { id } = await d.submit(outside)
  d.decide(id, d.pending().digest, true)
  d.started[0].finish(ok); await d.wait(id, 1000)
  assert.deepEqual(d.notes.map(note => note.replace(id, 'ID')), ['delegation ID: waiting for approval', 'delegation ID: allowed once by the developer', 'delegation ID: started opencode (m)', 'delegation ID: ok'])
  assert.equal(await d.wait('unknown', 10), null)
})

test('the dashboard list hears when a request starts and stops waiting, however it ends', async () => {
  for (const settle of [(d, id) => d.decide(id, d.pending().digest, true), (d, id) => d.decide(id, d.pending().digest, false), (d, id) => d.stop(id), d => d.close()]) {
    const heard = []
    const d = desk({ onWaiting: waiting => heard.push(waiting) })
    const { id } = await d.submit(outside)
    assert.deepEqual(heard, [true])
    await settle(d, id)
    assert.deepEqual(heard, [true, false])
  }
  const heard = []
  await desk({ onWaiting: waiting => heard.push(waiting) }).submit(inside)
  assert.deepEqual(heard, [], 'a request inside the ceiling never waits')
})

const several = (over = {}) => parseCeiling({ version: 1, helpers: { opencode: ['m'], codex: ['c'] }, read: ['src/'], maxMinutes: 5, maxRuns: 9, maxAtOnce: 3, ...over })

test('as many helpers as allowed run together, and each place is free again only when its helper has ended', async () => {
  const d = desk({ ceiling: several() })
  const all = await Promise.all([d.submit(inside), d.submit(inside), d.submit(inside), d.submit(inside)])
  assert.deepEqual(all.map(one => one.state ?? 'refused'), ['running', 'running', 'running', 'refused'], 'also when they arrive together')
  assert.match(all[3].refused, /3 helpers/)
  d.stop(all[1].id)
  assert.ok((await d.submit(inside)).refused, 'one being stopped is still there')
  d.started[1].finish(ok)
  assert.equal(await outcome(d, all[1].id), 'stopped')
  assert.equal((await d.submit(inside)).state, 'running')
  d.started[0].finish(ok)
  assert.equal(await outcome(d, all[0].id), 'ok')
  assert.deepEqual(await d.wait(all[2].id, 5), { state: 'running' }, 'the others go on')
})

test('one question at a time, others run beside it, and what they used up is not allowed again by its answer', async () => {
  const d = desk({ ceiling: several({ maxRuns: 2 }) })
  const asked = await d.submit(outside)
  assert.equal(asked.state, 'waiting')
  assert.match((await d.submit({ ...outside, read: ['lib/'] })).refused, /already waiting for the user/)
  const { digest } = d.pending()
  for (let i = 0; i < 2; i++) assert.equal((await d.submit(inside)).state, 'running')
  assert.equal(d.pending().digest, digest)
  assert.ok(d.decide(asked.id, digest, true))
  assert.equal(await outcome(d, asked.id), 'not-started')
  assert.equal(d.started.length, 2)
})

test('new limits, turning helpers off and closing end every helper, not only one', async () => {
  for (const act of [d => d.setCeiling(several({ maxRuns: 1 })), d => d.revoke(), d => { void d.close() }]) {
    const d = desk({ ceiling: several() })
    for (let i = 0; i < 2; i++) await d.submit(inside)
    const { id } = await d.submit(outside)
    act(d)
    assert.deepEqual(d.started.map(helper => helper.stops), [1, 1])
    assert.equal(d.pending(), null)
    assert.equal(await outcome(d, id), 'stopped')
  }
  const d = desk({ ceiling: several() })
  for (let i = 0; i < 2; i++) await d.submit(inside)
  let closed = false
  const closing = d.close().then(() => { closed = true })
  d.started[0].finish(ok)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(closed, false, 'the second one has not ended')
  d.started[1].finish(ok)
  await closing
})

test('what helpers do is kept for the developer: running ones and the last few that ended', async () => {
  const say = []
  const finish = []
  const d = desk({ ceiling: several(), start: (job, tell) => { say.push(tell); return { done: new Promise(resolve => finish.push(resolve)), stop: () => {} } } })
  assert.deepEqual(d.helpers(), [])
  const { id } = await d.submit({ ...inside, task: '\nfirst line\nsecond' })
  for (let i = 0; i < 150; i++) say[0](`step ${i}`)
  const [view] = d.helpers()
  assert.deepEqual([view.id, view.agent, view.model, view.task, view.endedAt], [id, 'opencode', 'm', 'first line', null])
  assert.equal(view.log.length, 100)
  assert.equal(view.log.at(-1).text, 'step 149')
  view.log.length = 0
  assert.equal(d.helpers()[0].log.length, 100, 'what is handed out is a copy')
  finish[0](ok); await d.wait(id, 1000)
  say[0]('too late')
  assert.deepEqual([d.helpers()[0].outcome, d.helpers()[0].log.at(-1).text], [ok, 'step 149'])
  for (let i = 1; i < 6; i++) { const next = await d.submit(inside); finish[i](ok); await d.wait(next.id, 1000) }
  assert.equal(d.helpers().length, 3)
})

test('a request allowed while another is still arriving does not let both pass the session limit', async () => {
  const commits = []
  const d = desk({ ceiling: { ...ceiling, maxRuns: 1, maxAtOnce: 2 }, base: () => new Promise(resolve => { commits.push(() => resolve('c'.repeat(40))) }) })
  const first = d.submit(outside)
  await new Promise(setImmediate)
  commits[0]()
  const { id } = await first
  const second = d.submit(inside)
  await new Promise(setImmediate)
  assert.equal(commits.length, 2, 'the second is waiting for the commit')
  assert.equal(d.decide(id, d.pending().digest, true), true)
  commits[1]()
  assert.match((await second).refused, /used up its limit for helpers in the meantime/)
  assert.equal(d.started.length, 1)
})
