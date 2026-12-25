import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { reserveRun, usedToday, usageByModel, usageDay } = await load('delegate/usage.js')
const { parseCeiling, checkRequest } = await load('delegate/ceiling.js')
const { recordPermissions, readPermissions, forgetPermissions, permissionsDbPath } = await load('session/permissions-db.js')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-usage-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const activity = join(root, 'state', 'activity')
  return { root, activity, db: permissionsDbPath(activity) }
}

const makeRun = (id, minutes = 1, fields = {}) => ({
  id,
  main: 'opencode',
  project: '/project',
  request: { agent: 'opencode', model: 'opencode/small-1', minutes },
  ...fields,
})

const ceilingJson = (over = {}) => ({
  version: 1,
  helpers: { opencode: ['opencode/small-1'], claude: ['claude-small'] },
  read: ['src/', 'test/', 'package.json'],
  write: ['src/auth/', 'test/auth/'],
  hide: ['src/keys/', 'src/auth/private.ts'],
  hosts: ['registry.npmjs.org:443'],
  maxMinutes: 20,
  maxRuns: 2,
  ...over,
})
const requestJson = (over = {}) => ({ task: 'do it', agent: 'opencode', model: 'opencode/small-1', read: ['src/auth/'], write: ['src/auth/'], hosts: [], minutes: 20, ...over })
const ceiling = (over = {}) => parseCeiling(ceilingJson(over))
const check = (over, runs = 0, ceilingOver = {}, today = undefined) => checkRequest(parseCeiling(ceilingJson(ceilingOver)), requestJson(over), runs, today)
const beyond = result => result.beyond.map(entry => `${entry.what} ${entry.value}`)
const noon = Date.UTC(2026, 0, 1, 12)

test('reserveRun counts a run that fits and refuses one past the daily run limit without counting it', t => {
  const fx = fixture(t)
  const c = ceiling({ maxRunsPerDay: 2, maxMinutesPerDay: 100 })
  assert.equal(reserveRun(fx.activity, makeRun('a', 5), c, noon), true)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 5 })
  assert.equal(reserveRun(fx.activity, makeRun('b', 5), c, noon), true)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 2, minutes: 10 })
  assert.equal(reserveRun(fx.activity, makeRun('c', 5), c, noon), false)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 2, minutes: 10 })
})

test('reserveRun counts a run exactly at the daily minute limit and refuses one more without counting it', t => {
  const fx = fixture(t)
  const c = ceiling({ maxRunsPerDay: 10, maxMinutesPerDay: 10 })
  assert.equal(reserveRun(fx.activity, makeRun('too-long', 11), c, noon), false)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 0, minutes: 0 })
  assert.equal(reserveRun(fx.activity, makeRun('exact', 10), c, noon), true)
  assert.equal(reserveRun(fx.activity, makeRun('one-more', 1), c, noon), false)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 10 })
})

test('reserveRun counts all the minutes asked for at once', t => {
  const fx = fixture(t)
  const c = ceiling({ maxMinutesPerDay: 10 })
  assert.equal(reserveRun(fx.activity, makeRun('a', 7), c, noon), true)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 7 })
  assert.equal(reserveRun(fx.activity, makeRun('b', 4), c, noon), false)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 7 })
})

test('runs of every project and main agent count together', t => {
  const fx = fixture(t)
  const c = ceiling({ maxRunsPerDay: 2 })
  assert.equal(reserveRun(fx.activity, makeRun('a', 1, { project: '/one', main: 'opencode' }), c, noon), true)
  assert.equal(reserveRun(fx.activity, makeRun('b', 1, { project: '/two', main: 'claude' }), c, noon), true)
  assert.equal(reserveRun(fx.activity, makeRun('c', 1, { project: '/three', main: 'codex' }), c, noon), false)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 2, minutes: 2 })
})

test('with no ceiling a run is counted whatever it asks for', t => {
  const fx = fixture(t)
  for (const [id, minutes] of [['a', 1440], ['b', 900], ['c', 1]]) {
    assert.equal(reserveRun(fx.activity, makeRun(id, minutes), null, noon), true)
  }
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 3, minutes: 2341 })
})

test('the day is the UTC day, so a run at 23:59:59.999 does not count at 00:00:00.000', t => {
  const fx = fixture(t)
  const before = Date.UTC(2026, 0, 1, 23, 59, 59, 999)
  const after = Date.UTC(2026, 0, 2, 0, 0, 0, 0)
  assert.equal(usageDay(before), '2026-01-01')
  assert.equal(usageDay(after), '2026-01-02')
  assert.equal(reserveRun(fx.activity, makeRun('late', 5), null, before), true)
  assert.deepEqual(usedToday(fx.activity, before), { runs: 1, minutes: 5 })
  assert.deepEqual(usedToday(fx.activity, after), { runs: 0, minutes: 0 })
  assert.equal(reserveRun(fx.activity, makeRun('next', 1), ceiling({ maxRunsPerDay: 1 }), after), true)
  assert.deepEqual(usedToday(fx.activity, after), { runs: 1, minutes: 1 })
})

test('runs of a later day still count after the clock is set back a day', t => {
  const fx = fixture(t)
  const later = Date.UTC(2026, 0, 2, 12)
  const back = Date.UTC(2026, 0, 1, 12)
  assert.equal(reserveRun(fx.activity, makeRun('later', 5), null, later), true)
  assert.deepEqual(usedToday(fx.activity, back), { runs: 1, minutes: 5 })
  assert.equal(reserveRun(fx.activity, makeRun('back', 1), ceiling({ maxRunsPerDay: 1 }), back), false)
  assert.deepEqual(usedToday(fx.activity, back), { runs: 1, minutes: 5 })
})

test('a clock set back over midnight and forward again gives no run back', t => {
  const fx = fixture(t)
  const midnight = Date.UTC(2026, 0, 2)
  const c = ceiling({ maxRunsPerDay: 2 })
  assert.equal(reserveRun(fx.activity, makeRun('a'), c, midnight + 10), true)
  assert.equal(reserveRun(fx.activity, makeRun('b'), c, midnight - 10), true)
  assert.equal(reserveRun(fx.activity, makeRun('c'), c, midnight + 20), false)
  assert.equal(usedToday(fx.activity, midnight + 20).runs, 2)
})

test('one start with a clock far in the future does not use up every later day', t => {
  const fx = fixture(t)
  assert.equal(reserveRun(fx.activity, makeRun('future'), null, Date.UTC(2099, 0, 1)), true)
  assert.equal(reserveRun(fx.activity, makeRun('today'), ceiling({ maxRunsPerDay: 2 }), noon), true)
  assert.equal(reserveRun(fx.activity, makeRun('tomorrow'), ceiling({ maxRunsPerDay: 2 }), noon + 86_400_000), true)
})

test('the same run id twice throws and counts once', t => {
  const fx = fixture(t)
  assert.equal(reserveRun(fx.activity, makeRun('same', 5), null, noon), true)
  assert.throws(() => reserveRun(fx.activity, makeRun('same', 5), null, noon))
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 5 })
})

test('eight processes that keep reserving at the same time never pass the limit together', async t => {
  const fx = fixture(t)
  const usageUrl = pathToFileURL(join(import.meta.dirname, '..', 'dist', 'delegate', 'usage.js')).href
  const ceilingUrl = pathToFileURL(join(import.meta.dirname, '..', 'dist', 'delegate', 'ceiling.js')).href
  const script = join(fx.root, 'reserve.mjs')
  writeFileSync(script, `
const { reserveRun } = await import(process.argv[2])
const { parseCeiling } = await import(process.argv[3])
const [activity, id, now] = process.argv.slice(4)
await new Promise(resolve => { process.stdin.once('end', resolve); process.stdin.resume() })
const c = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/'], maxMinutes: 20, maxRuns: 2, maxRunsPerDay: 60 })
let yes = 0
for (let i = 0; i < 25; i++) if (reserveRun(activity, { id: id + '-' + i, main: 'opencode', project: '/p', request: { agent: 'opencode', model: 'm', minutes: 1 } }, c, Number(now))) yes += 1
process.stdout.write(String(yes))
`)
  const children = Array.from({ length: 8 }, (_, i) => spawn(process.execPath, [script, usageUrl, ceilingUrl, fx.activity, `id-${i}`, String(noon)], { stdio: ['pipe', 'pipe', 'pipe'] }))
  const answers = children.map(child => new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(`child exited ${code}: ${err}`))))
  }))
  for (const child of children) child.stdin.end('go\n')
  const results = await Promise.all(answers)
  assert.equal(results.reduce((sum, yes) => sum + Number(yes), 0), 60)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 60, minutes: 60 })
})

test('a run another session is just counting is seen before the limit is checked', async t => {
  const fx = fixture(t)
  usedToday(fx.activity, noon)
  const { DatabaseSync } = await import('node:sqlite')
  const other = new DatabaseSync(fx.db)
  other.exec('BEGIN IMMEDIATE')
  other.prepare('INSERT INTO helper_runs (id, day, started_at, main, project, agent, model, minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('other', usageDay(noon), noon, 'claude', '/p', 'opencode', 'm', 1)
  const url = file => JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'delegate', file)).href)
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
const { reserveRun } = await import(${url('usage.js')})
process.stdout.write('ready ')
process.stdout.write(String(reserveRun(${JSON.stringify(fx.activity)}, ${JSON.stringify(makeRun('mine'))}, { maxRunsPerDay: 1 }, ${noon})))`], { stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  const closed = new Promise(resolve => child.on('close', resolve))
  await new Promise(resolve => child.stdout.once('data', resolve))
  // Long enough for a check that does not wait to have been made.
  await new Promise(resolve => setTimeout(resolve, 500))
  other.exec('COMMIT')
  other.close()
  await closed
  assert.equal(out, 'ready false')
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 1 })
})

test('the database is made 0600 and forgetting permissions leaves the daily count alone', t => {
  const fx = fixture(t)
  assert.equal(reserveRun(fx.activity, makeRun('a', 5), null, noon), true)
  assert.equal(statSync(fx.db).mode & 0o777, 0o600)
  recordPermissions(fx.activity, 's1', {})
  forgetPermissions(fx.activity, ['s1'])
  assert.deepEqual(readPermissions(fx.activity, 's1'), [])
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 5 })
})

test('usageByModel groups by agent and model and adds up to usedToday', t => {
  const fx = fixture(t)
  const runs = [
    makeRun('a1', 3, { project: '/one', main: 'opencode', request: { agent: 'opencode', model: 'opencode/small-1', minutes: 3 } }),
    makeRun('a2', 4, { project: '/two', main: 'claude', request: { agent: 'opencode', model: 'opencode/small-1', minutes: 4 } }),
    makeRun('b1', 5, { project: '/one', main: 'opencode', request: { agent: 'claude', model: 'claude-small', minutes: 5 } }),
  ]
  for (const run of runs) assert.equal(reserveRun(fx.activity, run, null, noon), true)
  const rows = usageByModel(fx.activity, noon)
  assert.deepEqual(rows, [
    { agent: 'claude', model: 'claude-small', runs: 1, minutes: 5 },
    { agent: 'opencode', model: 'opencode/small-1', runs: 2, minutes: 7 },
  ])
  const today = usedToday(fx.activity, noon)
  assert.deepEqual(today, { runs: 3, minutes: 12 })
  assert.equal(rows.reduce((sum, row) => sum + row.runs, 0), today.runs)
  assert.equal(rows.reduce((sum, row) => sum + row.minutes, 0), today.minutes)
})

test('a vajra.db made before the helper_runs table works', t => {
  const fx = fixture(t)
  recordPermissions(fx.activity, 'old-session', {})
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 0, minutes: 0 })
  assert.equal(reserveRun(fx.activity, makeRun('first', 4), null, noon), true)
  assert.deepEqual(usedToday(fx.activity, noon), { runs: 1, minutes: 4 })
  assert.deepEqual(readPermissions(fx.activity, 'old-session').map(row => row.revision), [1])
})

test('checkRequest reports day-runs and day-minutes with the totals they would reach', () => {
  assert.deepEqual(beyond(check({ minutes: 1 }, 0, { maxRunsPerDay: 2 }, { runs: 2, minutes: 0 })), ['day-runs 3'])
  assert.deepEqual(beyond(check({ minutes: 1 }, 0, { maxMinutesPerDay: 8 }, { runs: 0, minutes: 8 })), ['day-minutes 9'])
  const both = check({ minutes: 1 }, 0, { maxRunsPerDay: 2, maxMinutesPerDay: 8 }, { runs: 2, minutes: 8 })
  assert.equal(both.kind, 'beyond')
  assert.deepEqual(beyond(both), ['day-runs 3', 'day-minutes 9'])
})

test('checkRequest reports no daily excess when no daily limit is set', () => {
  assert.equal(check({ minutes: 1 }, 0, {}, { runs: 500, minutes: 9999 }).kind, 'fits')
})
