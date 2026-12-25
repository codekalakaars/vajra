import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { createDesk, MAX_TURNED_AWAY } = await load('delegate/desk.js')
const { parseCeiling } = await load('delegate/ceiling.js')

const limits = (over = {}) => parseCeiling({
  version: 1,
  helpers: { opencode: ['m'] },
  read: ['src/'],
  write: ['src/'],
  hide: ['src/keys/'],
  maxMinutes: 5,
  maxRuns: 2,
  ...over,
})
const inside = { task: 'do it', agent: 'opencode', model: 'm', read: ['src/'], write: [], minutes: 5 }
const outside = { ...inside, read: ['docs/'] }
const ok = { kind: 'ok', message: 'done' }
const outcome = async (d, id) => (await d.wait(id, 1000)).outcome?.kind

function defer() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function desk({ canApprove = true, trace, ...over } = {}) {
  const started = []
  const notes = []
  const waiting = []
  let approvals = 0
  const made = createDesk({
    ceiling: limits(),
    base: async () => 'c'.repeat(40),
    canApprove: () => {
      approvals += 1
      return typeof canApprove === 'function' ? canApprove() : canApprove
    },
    note: text => notes.push(text),
    onWaiting: value => waiting.push(value),
    start: job => {
      trace?.('start')
      const helper = { job, stops: 0 }
      helper.done = new Promise((resolve, reject) => { helper.finish = resolve; helper.fail = reject })
      started.push(helper)
      return { done: helper.done, stop: () => { helper.stops += 1 } }
    },
    ...over,
  })
  return { ...made, started, notes, waiting, approvals: () => approvals }
}

function ledger({ today = { runs: 0, minutes: 0 }, reserve = () => true } = {}) {
  const calls = []
  return {
    calls,
    today: () => (typeof today === 'function' ? today() : today),
    reserve: (job, ceiling) => {
      calls.push({ job, ceiling })
      return typeof reserve === 'function' ? reserve(job, ceiling, calls.length) : reserve
    },
  }
}

test('revoke refuses new requests, stops a waiting one, and announces it is no longer waiting', async () => {
  const d = desk()
  const { id, state } = await d.submit(outside)
  assert.equal(state, 'waiting')
  const { digest } = d.pending()
  assert.deepEqual(d.waiting, [true])
  d.revoke()
  assert.equal(await outcome(d, id), 'stopped')
  assert.equal(d.pending(), null)
  assert.deepEqual(d.waiting, [true, false])
  assert.equal(d.decide(id, digest, true), false)
  assert.equal(d.started.length, 0)
  assert.ok((await d.submit(inside)).refused)
})

test('revoke stops a running helper once and ends it as stopped even if it finishes well', async () => {
  const d = desk()
  const { id } = await d.submit(inside)
  d.revoke()
  assert.equal(d.started[0].stops, 1)
  d.revoke()
  assert.equal(d.stop(id), true)
  assert.equal(d.started[0].stops, 1)
  d.started[0].finish(ok)
  assert.equal(await outcome(d, id), 'stopped')
})

test('setCeiling cannot turn helpers back on after revoke', async () => {
  const d = desk()
  d.revoke()
  d.setCeiling(limits())
  assert.equal(d.ceiling(), null)
  assert.ok((await d.submit(inside)).refused)
  assert.equal(d.started.length, 0)
})

test('a request still arriving is refused when revoke or setCeiling is called', async () => {
  for (const change of [d => d.revoke(), d => d.setCeiling(limits({ maxMinutes: 7 }))]) {
    const pending = defer()
    const d = desk({ base: () => pending.promise })
    const answer = d.submit(inside)
    change(d)
    pending.resolve('c'.repeat(40))
    assert.ok((await answer).refused)
    assert.equal(d.pending(), null)
    assert.equal(d.started.length, 0)
  }
})

test('setCeiling closes a waiting request and applies the new limits to the next request', async () => {
  const d = desk()
  const waiting = await d.submit(outside)
  assert.equal(waiting.state, 'waiting')
  d.setCeiling(limits({ maxMinutes: 4 }))
  assert.equal(await outcome(d, waiting.id), 'stopped')
  assert.equal(d.pending(), null)
  assert.equal(d.decide(waiting.id, 'anything', true), false)
  const next = await d.submit(inside)
  assert.equal(next.state, 'waiting')
  assert.deepEqual(d.pending().beyond, [{ what: 'minutes', value: '5' }])
})

test('setCeiling stops a running helper, whose result was made under the old limits, and keeps runs counted toward maxRuns', async () => {
  const d = desk()
  const first = await d.submit(inside)
  d.setCeiling(limits({ maxRuns: 2 }))
  assert.equal(d.started[0].stops, 1)
  d.started[0].finish(ok)
  assert.equal(await outcome(d, first.id), 'stopped')
  const second = await d.submit(inside)
  assert.equal(second.state, 'running')
  d.started[1].finish(ok)
  assert.equal(await outcome(d, second.id), 'ok')
  d.setCeiling(limits({ maxRuns: 2 }))
  const third = await d.submit(inside)
  assert.equal(third.state, 'waiting')
  assert.deepEqual(d.pending().beyond, [{ what: 'runs', value: '3' }])
})

test('setCeiling(null) refuses requests until a ceiling is set again', async () => {
  const d = desk()
  d.setCeiling(null)
  assert.equal(d.ceiling(), null)
  assert.ok((await d.submit(inside)).refused)
  assert.equal(d.started.length, 0)
  d.setCeiling(limits())
  assert.equal((await d.submit(inside)).state, 'running')
})

test('reserve is called once before start with the limits that still hold, never for a refusal or denial', async () => {
  const cap = limits()
  const events = []
  const booked = ledger({ reserve: () => { events.push('reserve'); return true } })
  const d = desk({ ceiling: cap, ledger: booked, trace: event => events.push(event) })
  const fit = await d.submit(inside)
  assert.equal(fit.state, 'running')
  assert.equal(booked.calls.length, 1)
  assert.equal(booked.calls[0].ceiling, cap)
  assert.equal(booked.calls[0].job.request.agent, 'opencode')
  assert.deepEqual(events, ['reserve', 'start'])
  d.started[0].finish(ok)
  assert.equal(await outcome(d, fit.id), 'ok')

  const waiting = await d.submit(outside)
  assert.equal(waiting.state, 'waiting')
  assert.equal(booked.calls.length, 1)
  assert.ok(d.decide(waiting.id, d.pending().digest, true))
  assert.equal(booked.calls.length, 2)
  assert.equal(booked.calls[1].ceiling.maxRunsPerDay, cap.maxRunsPerDay)
  assert.deepEqual(events, ['reserve', 'start', 'reserve', 'start'])
  d.started[1].finish(ok)
  assert.equal(await outcome(d, waiting.id), 'ok')

  const denied = await d.submit(outside)
  assert.equal(denied.state, 'waiting')
  assert.ok(d.decide(denied.id, d.pending().digest, false))
  assert.equal(await outcome(d, denied.id), 'denied')
  assert.equal(booked.calls.length, 2)

  const refused = await d.submit({ ...inside, read: ['src/keys/'] })
  assert.ok(refused.refused)
  assert.equal(booked.calls.length, 2)
})

test('when reserve returns false or throws, the helper does not start, the outcome is not-started, and the next request is taken', async () => {
  for (const mode of ['false', 'throw']) {
    let calls = 0
    const d = desk({
      ledger: {
        today: () => ({ runs: 0, minutes: 0 }),
        reserve: () => {
          calls += 1
          if (calls > 1) return true
          if (mode === 'throw') throw new Error('ledger is unavailable')
          return false
        },
      },
    })
    const first = await d.submit(inside)
    assert.equal(await outcome(d, first.id), 'not-started', mode)
    assert.equal(d.started.length, 0, mode)
    const second = await d.submit(inside)
    assert.equal(second.state, 'running', mode)
    assert.equal(d.started.length, 1, mode)
  }
})

test('an approval covers only what it showed: a daily limit used up meanwhile stops the run', async () => {
  const cap = limits({ maxRunsPerDay: 5, maxMinutesPerDay: 50 })
  const cases = [
    [outside, { runs: 0, minutes: 0 }, { maxRunsPerDay: 5, maxMinutesPerDay: 50 }],
    [inside, { runs: 5, minutes: 0 }, { maxRunsPerDay: undefined, maxMinutesPerDay: 50 }],
    [inside, { runs: 0, minutes: 50 }, { maxRunsPerDay: 5, maxMinutesPerDay: undefined }],
  ]
  for (const [request, today, still] of cases) {
    const book = ledger({ today, reserve: () => false })
    const d = desk({ ceiling: cap, ledger: book })
    const { id } = await d.submit(request)
    assert.ok(d.decide(id, d.pending().digest, true))
    assert.equal(await outcome(d, id), 'not-started')
    assert.equal(d.started.length, 0)
    const { maxRunsPerDay, maxMinutesPerDay } = book.calls[0].ceiling
    assert.deepEqual({ maxRunsPerDay, maxMinutesPerDay }, still)
  }
})

test('answers from before a change of limits are gone, also the words of an error', async () => {
  for (const change of [d => d.revoke(), d => d.setCeiling(limits({ maxMinutes: 4 }))]) {
    const d = desk()
    const { id } = await d.submit(inside)
    d.started[0].finish({ kind: 'agent-failed', message: 'private words' })
    assert.equal((await d.wait(id, 1000)).outcome.message, 'private words')
    change(d)
    const { outcome: left } = await d.wait(id, 0)
    assert.equal(left.kind, 'agent-failed')
    assert.doesNotMatch(left.message, /private/)
  }
})

test('when today throws, the request is refused and nothing starts', async () => {
  let reserves = 0
  const d = desk({
    ledger: {
      today: () => { throw new Error('ledger is unavailable') },
      reserve: () => { reserves += 1; return true },
    },
  })
  const answer = await d.submit(inside)
  assert.ok(answer.refused)
  assert.equal(d.pending(), null)
  assert.equal(d.started.length, 0)
  assert.equal(reserves, 0)
})

test('a request over a daily limit waits for approval, and is refused at once when nobody can approve', async () => {
  const cases = [
    [{ maxRunsPerDay: 1 }, { runs: 1, minutes: 0 }, { what: 'day-runs', value: '2' }],
    [{ maxMinutesPerDay: 10 }, { runs: 0, minutes: 10 }, { what: 'day-minutes', value: '15' }],
  ]
  for (const [ceiling, today, beyond] of cases) {
    const d = desk({ ceiling: limits(ceiling), ledger: ledger({ today }) })
    const asked = await d.submit(inside)
    assert.equal(asked.state, 'waiting')
    assert.deepEqual(d.pending().beyond, [beyond])
    assert.equal(d.started.length, 0)
  }
  const none = desk({ ceiling: limits({ maxRunsPerDay: 1 }), ledger: ledger({ today: { runs: 1, minutes: 0 } }), canApprove: false })
  const answer = await none.submit(inside)
  assert.ok(answer.refused)
  assert.equal(none.pending(), null)
  assert.equal(none.started.length, 0)
  assert.deepEqual(none.waiting, [])
})

test('supports returning false refuses a request without asking the developer', async () => {
  const seen = []
  const d = desk({ supports: agent => { seen.push(agent); return false } })
  assert.ok((await d.submit(outside)).refused)
  assert.equal(d.approvals(), 0)
  assert.equal(d.pending(), null)
  assert.equal(d.started.length, 0)
  assert.ok((await d.submit(inside)).refused)
  assert.equal(d.approvals(), 0)
  assert.deepEqual(seen, ['opencode', 'opencode'])
})

test('after three requests are turned away no more questions are asked, also after setCeiling', async () => {
  const d = desk()
  for (let i = 0; i < MAX_TURNED_AWAY; i++) {
    const { id, state } = await d.submit(outside)
    assert.equal(state, 'waiting')
    if (i === 1) d.stop(id)
    else d.decide(id, d.pending().digest, false)
    assert.equal(await outcome(d, id), i === 1 ? 'stopped' : 'denied')
  }
  assert.equal(d.pending(), null)
  assert.ok((await d.submit(outside)).refused)
  d.setCeiling(limits({ maxMinutes: 6 }))
  assert.ok((await d.submit(outside)).refused)
  assert.equal(d.pending(), null)
  assert.equal(d.started.length, 0)
})
