import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controlCall } from './support/control-socket.mjs'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { startControlServer } = await load('panel/control-server.js')
const { createDesk } = await load('delegate/desk.js')
const { parseCeiling } = await load('delegate/ceiling.js')

const ceiling = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/'], maxMinutes: 5, maxRuns: 9 })
const outside = { task: 'line one\nline two', agent: 'opencode', model: 'm', read: ['docs/'], write: [], minutes: 5 }

async function session(t, withDesk = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-delegate-ui-')))
  const started = []
  const desk = createDesk({ ceiling, base: async () => 'c'.repeat(40), canApprove: () => true, note: () => {}, start: (job, say) => { started.push(job); say('read: docs/x'); return { done: new Promise(() => {}), stop: () => {} } } })
  const socket = join(root, 'control.sock')
  const server = await startControlServer({ projectRoot: root, controlSocket: socket, appliedPolicy: () => '', agent: () => 'claude', onApply: () => {}, ...(withDesk ? { delegation: desk } : {}) })
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }) })
  const answer = body => controlCall(socket, '/api/delegation', { method: 'POST', body })
  const waiting = async () => (await (await controlCall(socket, '/api/status')).json()).delegation
  return { desk, started, answer, waiting, socket }
}

test('a waiting request is shown whole, and allowing it starts exactly that one', async t => {
  const s = await session(t)
  assert.equal(await s.waiting(), null)
  const { id } = await s.desk.submit(outside)
  const shown = await s.waiting()
  assert.equal(shown.request.task, outside.task)
  assert.deepEqual(shown.beyond, [{ what: 'read', value: 'docs/' }])
  assert.equal((await s.answer({ id, digest: shown.digest, allow: true })).status, 200)
  assert.deepEqual(s.started.map(job => job.id), [id])
  assert.equal(await s.waiting(), null)
  assert.equal((await s.answer({ id, digest: shown.digest, allow: true })).status, 409, 'a second click starts nothing')
  assert.equal(s.started.length, 1)
})

test('only a complete, exact yes starts a helper', async t => {
  const s = await session(t)
  const { id } = await s.desk.submit(outside)
  const { digest } = await s.waiting()
  for (const [body, status] of [
    [{ id, digest }, 400], [{ id, digest, allow: 'true' }, 400], [{ id, digest, allow: 1 }, 400], [{ id, allow: true }, 400], [{ digest, allow: true }, 400],
    [{ id, digest: '0'.repeat(64), allow: true }, 409], [{ id: 'other', digest, allow: true }, 409],
  ]) assert.equal((await s.answer(body)).status, status, JSON.stringify(body))
  assert.equal(s.started.length, 0)
  assert.equal((await s.answer({ id, digest, allow: false })).status, 200)
  assert.equal((await s.desk.wait(id, 10)).outcome.kind, 'denied')
  assert.equal(s.started.length, 0)
})

test('a session without delegation has nothing to answer', async t => {
  const s = await session(t, false)
  assert.equal(await s.waiting(), null)
  assert.equal((await s.answer({ id: 'x', digest: 'y', allow: true })).status, 404)
})

test('the developer sees what a helper does and can stop that one, but not a request still waiting', async t => {
  const s = await session(t)
  const status = async () => (await controlCall(s.socket, '/api/status')).json()
  const stop = body => controlCall(s.socket, '/api/helper-stop', { method: 'POST', body })
  assert.deepEqual((await status()).helpers, [])
  const { id } = await s.desk.submit(outside)
  assert.equal((await stop({ id })).status, 409)
  assert.equal((await status()).delegation.id, id, 'the question is still there')
  await s.answer({ id, digest: (await s.waiting()).digest, allow: true })
  const [helper] = (await status()).helpers
  assert.deepEqual([helper.id, helper.task, helper.log[0].text, helper.stopping], [id, 'line one', 'read: docs/x', false])
  assert.equal((await stop({})).status, 400)
  assert.equal((await stop({ id: '0'.repeat(12) })).status, 409)
  assert.equal((await stop({ id })).status, 200)
  assert.equal((await status()).helpers[0].stopping, true)
})
