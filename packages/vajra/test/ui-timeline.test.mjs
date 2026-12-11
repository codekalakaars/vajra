import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'

/**
 * The dashboard Timeline tab and the grouped Commands tab.
 *
 * Fake sessions are crafted under a temporary state home, exactly as in
 * ui.test.mjs, and read back through the same bounded detail API the
 * dashboard server serves (`getUiSession` in src/ui/data.ts): server-side
 * merge and sort, so no network or browser is needed to prove the bounds,
 * the redaction and the hostile-string handling. The page itself is checked
 * the way ui.test.mjs checks it: its script must stay valid JavaScript and
 * must never write recorded text as HTML.
 */

const dist = join(import.meta.dirname, '..', 'dist')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-timeline-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
  // The data layer reads the state home from the environment at call time.
  const saved = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME, TMPDIR: process.env.TMPDIR }
  process.env.HOME = home
  process.env.XDG_STATE_HOME = state
  process.env.TMPDIR = temp
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  delete process.env.XAUTHORITY
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const activityDir = join(state, 'vajra', 'activity')
  const record = (id, meta, events = []) => {
    const dir = join(activityDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1,
      id,
      pid: 999999,
      startedAt: Date.now() - 600_000,
      endedAt: Date.now() - 1_000,
      project,
      agent: 'claude',
      policy: 'balanced',
      network: 'restricted',
      sources: { net: true, exec: true, files: true, changes: true },
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''))
    return dir
  }
  return { root, project, record }
}

async function detailOf(id) {
  const { getUiSession } = await import(pathToFileURL(join(dist, 'ui', 'data.js')).href)
  return getUiSession(id)
}

test('timeline merges exec, net, change and note rows newest first, files as a "so far" block on top', async t => {
  const fx = fixture(t)
  const now = Date.now()
  // Deliberately not in time order in the file: sorting is the server's job.
  fx.record('20260101-000100-a001', {}, [
    { kind: 'note', t: now - 5_000, text: 'halfway there' },
    { kind: 'exec', t: now - 60_000, pid: 10, argv: ['make', 'test'] },
    { kind: 'change', t: now - 1_000, op: 'created', path: 'new.txt' },
    { kind: 'exec', t: now - 12_000, pid: 11, argv: ['git', 'status'] },
    { kind: 'change', t: now - 1_000, op: 'modified', path: 'a.txt' },
    { kind: 'change', t: now - 1_000, op: 'deleted', path: 'old.txt' },
    { kind: 'note', t: now - 30_000, text: 'started looking' },
  ])
  const detail = await detailOf('20260101-000100-a001')
  assert.ok(Array.isArray(detail.timeline), 'detail carries a timeline array')
  assert.equal(detail.timelineTruncated, false)
  const [first, second, third, ...rest] = detail.timeline
  // The change block comes first, labelled by its own rows, before any timed row.
  assert.deepEqual(detail.timeline.slice(0, 3).map(row => [row.kind, row.text]), [
    ['file', 'created new.txt'],
    ['file', 'modified a.txt'],
    ['file', 'deleted old.txt'],
  ])
  assert.ok(detail.timeline.slice(0, 3).every(row => row.t === null && row.ago === 'so far'))
  // Then timed rows newest first, each with a relative time from its own t.
  assert.deepEqual(rest.map(row => [row.kind, row.text]), [
    ['note', 'halfway there'],
    ['cmd', 'git status'],
    ['note', 'started looking'],
    ['cmd', 'make test'],
  ])
  assert.match(rest[1].ago, /^1[0-9]s ago$/)
  assert.match(rest[3].ago, /^6[0-9]s ago$/)
  assert.ok(rest.every(row => typeof row.t === 'number'))
  assert.equal(first.kind, 'file')
})

test('timeline net rows are one per first sight and per outcome change, tallies skipped', async t => {
  const fx = fixture(t)
  const now = Date.now()
  fx.record('20260101-000101-a002', {}, [
    { kind: 'net', t: now - 50_000, host: 'api.example.com', port: 443, outcome: 'allowed' },
    { kind: 'net', t: now - 40_000, host: 'api.example.com', port: 443, outcome: 'allowed' },
    { kind: 'net', t: now - 30_000, host: 'api.example.com', port: 443, outcome: 'denied' },
    { kind: 'net', t: now - 20_000, host: 'api.example.com', port: 443, outcome: 'denied' },
    { kind: 'net', t: now - 10_000, host: 'api.example.com', port: 443, outcome: 'allowed' },
    { kind: 'net', t: now - 9_000, host: 'api.example.com', port: 443, outcome: 'allowed', tally: true, count: 3 },
    { kind: 'net', t: now - 8_000, host: 'other.example.com', port: 443, outcome: 'failed' },
  ])
  const detail = await detailOf('20260101-000101-a002')
  const net = detail.timeline.filter(row => row.kind === 'net')
  assert.deepEqual(net.map(row => row.text), [
    'other.example.com:443 failed',
    'api.example.com:443 allowed',
    'api.example.com:443 refused',
    'api.example.com:443 allowed',
  ])
})

test('timeline is bounded at 300 rows and says when it was cut', async t => {
  const fx = fixture(t)
  const now = Date.now()
  const events = []
  for (let index = 0; index < 400; index += 1) {
    events.push({ kind: 'exec', t: now - (400 - index) * 1_000, pid: 1, argv: [`prog${index}`] })
  }
  fx.record('20260101-000102-a003', {}, events)
  const detail = await detailOf('20260101-000102-a003')
  assert.equal(detail.timeline.length, 300)
  assert.equal(detail.timelineTruncated, true)
  assert.ok(detail.omitted.timeline >= 100)
  // The newest 300 survive: prog399 first, prog100 last.
  assert.equal(detail.timeline[0].text, 'prog399')
  assert.equal(detail.timeline[299].text, 'prog100')
})

test('commands are grouped by program basename with count, last seen, at most 20 distinct lines each', async t => {
  const fx = fixture(t)
  const now = Date.now()
  const events = [{ kind: 'exec', t: now - 90_000, pid: 10, argv: ['/bin/sh', '-c', 'make'] }]
  for (let index = 0; index < 25; index += 1) {
    events.push({ kind: 'exec', t: now - 80_000 + index * 1_000, pid: 100 + index, ppid: 10, argv: ['/usr/bin/make', `target${index}`] })
  }
  events.push({ kind: 'exec', t: now - 5_000, pid: 200, ppid: 10, argv: ['/usr/bin/make', 'target0'] })
  events.push({ kind: 'exec', t: now - 4_000, pid: 201, argv: ['ls'] })
  fx.record('20260101-000103-a004', {}, events)
  const detail = await detailOf('20260101-000103-a004')
  assert.equal(detail.commands.total, 28)
  const make = detail.commands.programs.find(program => program.name === 'make')
  assert.ok(make, 'make is grouped by basename')
  assert.equal(make.count, 26)
  assert.equal(make.lines.length, 20)
  assert.equal(make.lines[0], '/usr/bin/make target0')
  assert.equal(make.omittedLines, 5)
  assert.match(make.lastSeenAgo, /^([5-9]|1[0-9])s ago$/)
  assert.ok(Number.isFinite(Date.parse(make.lastSeenAt)))
  // The parent relationship comes from the recorded ppid, nothing invented.
  assert.deepEqual(make.parents, ['sh'])
  const ls = detail.commands.programs.find(program => program.name === 'ls')
  assert.equal(ls.parents, null, 'no ppid carried, so no parent is shown')
})

test('a session recorded before exec was default has no command rows and reports commands as not recorded', async t => {
  const fx = fixture(t)
  const now = Date.now()
  fx.record('20260101-000104-a005', { sources: { net: true, exec: false, files: false, changes: true } }, [
    { kind: 'net', t: now - 10_000, host: 'api.example.com', port: 443, outcome: 'allowed' },
    { kind: 'note', t: now - 5_000, text: 'an old session' },
    { kind: 'change', t: now - 1_000, op: 'created', path: 'old.txt' },
  ])
  const detail = await detailOf('20260101-000104-a005')
  assert.equal(detail.commands, null)
  assert.ok(detail.timeline.every(row => row.kind !== 'cmd'), 'no invented command rows')
  assert.ok(detail.timeline.some(row => row.kind === 'file'))

  const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
  const html = renderUiPage('abc')
  assert.match(html, /commands were not recorded for this session/i)
})

test('timeline and grouped commands keep hostile strings as bounded text, secrets redacted', async t => {
  const fx = fixture(t)
  const now = Date.now()
  const hostile = '<script>alert(1)</script>'
  const esc = '\u001b[31mEVIL\u001b[0m\nforged line'
  fx.record('20260101-000105-a006', {}, [
    { kind: 'exec', t: now - 10_000, pid: 1, argv: [hostile, '--token=supersecretvalue', esc, 'x'.repeat(5_000)] },
    { kind: 'net', t: now - 9_000, host: hostile, port: 443, outcome: 'denied' },
    { kind: 'note', t: now - 8_000, text: `${hostile} ${esc} --token=supersecretvalue ${'y'.repeat(5_000)}` },
    { kind: 'change', t: now - 1_000, op: 'created', path: `${hostile}.txt` },
  ])
  const detail = await detailOf('20260101-000105-a006')
  const asJson = JSON.stringify(detail)
  assert.ok(!asJson.includes('\u001b'), 'a raw escape reached the detail JSON')
  assert.ok(!asJson.includes('supersecretvalue'), 'a secret reached the detail JSON')
  assert.ok(detail.timeline.every(row => row.text.length <= 1024), 'timeline rows are cut at the panel bound')
  assert.ok(detail.timeline.some(row => row.text.includes('<script>')), 'hostile text is data, shown as text')
  assert.ok(detail.commands.programs.every(program => program.lines.every(line => line.length <= 1024)))
  assert.ok(!detail.commands.programs.some(program => program.name.includes('supersecret')))

  const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
  const html = renderUiPage('abc')
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!html.includes(unsafe), `page uses ${unsafe}`)
  }
  const script = html.match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  assert.doesNotThrow(() => new Script(script))
})

test('the page has a Timeline tab first, defaults to it for a running session, and its filters are in the script', async t => {
  const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
  const html = renderUiPage('abc')
  assert.match(html, /\['timeline', 'Timeline', renderTimeline\]/)
  // Timeline precedes Overview in the tab list.
  assert.ok(html.indexOf("'timeline', 'Timeline'") < html.indexOf("'overview', 'Overview'"))
  assert.match(html, /renderTimeline/)
  assert.match(html, /renderCommands/)
  // The default tab is Timeline only for a running session.
  assert.match(html, /session\.state === 'running' \? 'timeline' : 'overview'/)
  // Filter chips toggle each kind; a text box searches the row text.
  for (const kind of ['cmd', 'net', 'file', 'note']) assert.match(html, new RegExp(`'${kind}'`))
  assert.match(html, /timelineFilter/)
  assert.match(html, /textContent/)
})
