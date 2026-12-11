import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'

const dist = join(import.meta.dirname, '..', 'dist')
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)
const { renderPage } = await import(pathToFileURL(join(dist, 'panel', 'page.js')).href)
const { loadRunningActivity, toPanelActivity, boundPanelActivity, MAX_ACTIVITY_HOSTS, MAX_ACTIVITY_STRING } = await import(pathToFileURL(join(dist, 'panel', 'activity.js')).href)
const { ActivityLog } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { snapshotTree, saveBaseline } = await import(pathToFileURL(join(dist, 'activity', 'changes.js')).href)
const { summarize } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)

/**
 * The activity section of the control page. The record is untrusted (hosts,
 * file names and command lines come from inside the shell), so these tests
 * pin the token/Host/Origin checks, the bound, and text-only rendering.
 */

const restrictedPolicy = {
  version: 1,
  paths: { 'a.txt': { read: true } },
  network: { mode: 'restricted', allow: ['allowed.example:443'] },
}

async function panel(t, { policy = restrictedPolicy, denials = [], activity } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-activity-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'a.txt'), 'x\n')
  if (policy !== undefined) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const server = await startPanel({
    projectRoot: root,
    appliedPolicy: () => '',
    agent: () => 'claude',
    onApply: () => {},
    network: () => ({ applied: null, denials }),
    ...(activity ? { activity } : {}),
  })
  t.after(async () => { await server.close() })
  const base = `http://127.0.0.1:${server.port}`
  const call = (path, { method = 'GET', body, headers = {}, token = server.token } = {}) => fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { root, server, base, call, file: join(root, '.vajra.json') }
}

function activityFromEvents(events, { exec = true } = {}) {
  return toPanelActivity(summarize(events), {
    sessionId: 'test-session',
    agent: 'claude',
    network: 'restricted',
    sources: { net: true, exec, files: exec, changes: true },
  })
}

test('with no activity record running, the endpoint says so and the section says so', async (t) => {
  const { call } = await panel(t)
  const res = await call('/api/activity')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { running: false })
  assert.deepEqual(loadRunningActivity('/nonexistent-project', null), { running: false })
  const html = renderPage('abc')
  assert.match(html, /id="activity"/)
  const script = html.match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  assert.match(script, /No activity record is running for this session\./)
})

test('/api/activity needs the token and keeps the Host and Origin checks', async (t) => {
  const { server, call } = await panel(t, { activity: () => ({ running: false }) })
  assert.equal((await call('/api/activity', { token: null })).status, 401)
  assert.equal((await call('/api/activity', { token: 'wrong' })).status, 401)
  assert.equal((await call('/api/activity')).status, 200)
  // A read must stay a read: no other method is routed to it.
  assert.equal((await call('/api/activity', { method: 'POST', body: {} })).status, 404)

  const raw = (headers) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: '/api/activity', headers: { Authorization: `Bearer ${server.token}`, ...headers } }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  assert.equal(await raw({ Host: 'evil.example' }), 403)
  assert.equal(await raw({ Host: `127.0.0.1:${server.port}`, Origin: 'http://evil.example' }), 403)
  assert.equal(await raw({ Host: `localhost:${server.port}` }), 403)
  assert.equal(await raw({ Host: `127.0.0.1:${server.port}`, Origin: `http://127.0.0.1:${server.port}` }), 200)
})

test('the summary matches a known set of events, including live project changes against the baseline', async (t) => {
  const { root, call } = await panel(t, {})
  // A throwaway activity record for this project, in its own temp state home.
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-activity-home-')))
  t.after(() => rmSync(stateHome, { recursive: true, force: true }))
  const log = ActivityLog.start({
    project: root,
    agent: 'claude',
    policy: 'test policy',
    network: 'restricted',
    sources: { net: true, exec: true, files: true, changes: true },
  }, join(stateHome, 'activity'))
  t.after(() => log.end(0))
  writeFileSync(join(root, 'gone.txt'), 'x')
  saveBaseline(join(log.dir, 'baseline.json'), snapshotTree(root))

  log.append({ kind: 'net', host: 'api.example', port: 443, outcome: 'allowed' })
  log.append({ kind: 'net', host: 'api.example', port: 443, outcome: 'allowed', count: 3, tally: true })
  log.append({ kind: 'net', host: 'denied.example', port: 443, outcome: 'denied', reason: 'Denied denied.example:443' })
  log.append({ kind: 'net', host: 'denied.example', port: 443, outcome: 'denied', reason: 'Denied denied.example:443', count: 2, tally: true })
  log.append({ kind: 'net', host: 'failed.example', port: 443, outcome: 'failed' })
  log.append({ kind: 'exec', pid: 1, argv: ['git', 'status'] })
  log.append({ kind: 'exec', pid: 1, argv: ['git', 'status'] })
  log.append({ kind: 'exec', pid: 1, argv: ['node', 'build.js'] })
  log.append({ kind: 'note', text: 'a note about this session' })

  // Project changes made after the baseline: one created, one modified, one deleted.
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'made.ts'), 'new\n')
  writeFileSync(join(root, 'a.txt'), 'changed and longer\n')
  const later = new Date(Date.now() + 60_000)
  utimesSync(join(root, 'a.txt'), later, later)
  rmSync(join(root, 'gone.txt'))

  const activity = loadRunningActivity(root, log)
  assert.equal(activity.running, true)
  assert.equal(activity.sessionId, log.id)
  assert.equal(activity.agent, 'claude')
  assert.equal(activity.network, 'restricted')
  assert.equal(activity.traced, true)
  const hosts = Object.fromEntries(activity.hosts.map(h => [h.target, h]))
  assert.deepEqual(
    { allowed: hosts['api.example:443'].allowed, denied: hosts['api.example:443'].denied, offerable: hosts['api.example:443'].offerable },
    { allowed: 3, denied: 0, offerable: false },
  )
  assert.deepEqual(
    { allowed: hosts['denied.example:443'].allowed, denied: hosts['denied.example:443'].denied, offerable: hosts['denied.example:443'].offerable },
    { allowed: 0, denied: 2, offerable: true },
  )
  assert.equal(hosts['failed.example:443'].failed, 1)
  assert.deepEqual(activity.changes.created, ['src/made.ts'])
  assert.deepEqual(activity.changes.modified, ['a.txt'])
  assert.deepEqual(activity.changes.deleted, ['gone.txt'])
  assert.equal(activity.commands.total, 3)
  assert.deepEqual(activity.commands.lines, ['git status', 'node build.js'])
  assert.ok(activity.notes.includes('a note about this session'))

  // The same values through the endpoint. A fresh log object avoids the
  // loader's short-lived cache serving the snapshot above.
  const { call: call2 } = await panel(t, { activity: () => activityFromEvents([
    { kind: 'net', t: 1, host: 'denied.example', port: 443, outcome: 'denied' },
  ]) })
  const viaApi = await (await call2('/api/activity')).json()
  assert.equal(viaApi.hosts[0].target, 'denied.example:443')
  assert.equal(viaApi.hosts[0].offerable, true)
  assert.equal((await call('/api/activity')).status, 200, 'the default provider also answers (no record in this process)')
})

test('commands are empty unless tracing was on, and notes and hosts still show', async (t) => {
  const activity = activityFromEvents([
    { kind: 'exec', t: 1, pid: 1, argv: ['git', 'status'] },
    { kind: 'net', t: 2, host: 'api.example', port: 443, outcome: 'allowed' },
    { kind: 'note', t: 3, text: 'hosts only' },
  ], { exec: false })
  assert.equal(activity.traced, false)
  assert.deepEqual(activity.commands, { total: 0, lines: [], programs: [] })
  const { call } = await panel(t, { activity: () => activity })
  const body = await (await call('/api/activity')).json()
  assert.equal(body.traced, false)
  assert.deepEqual(body.commands.lines, [])
  assert.equal(body.hosts[0].target, 'api.example:443')
  assert.deepEqual(body.notes, ['hosts only'])
  const script = renderPage('abc').match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  assert.match(script, /Commands were not recorded for this session: it ran headless or with --no-trace/)
})

test('hostile names come back as plain JSON strings and are never put on the page as HTML', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>'
  const activity = activityFromEvents([
    { kind: 'net', t: 1, host: `${hostile}.example`, port: 443, outcome: 'denied' },
    { kind: 'change', t: 2, op: 'created', path: `${hostile}.txt` },
    { kind: 'exec', t: 3, pid: 1, argv: ['sh', '-c', `echo ${hostile}`] },
    { kind: 'note', t: 4, text: `note ${hostile}` },
  ])
  const { call, base } = await panel(t, { activity: () => activity })
  const res = await call('/api/activity')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  const text = await res.text()
  const body = JSON.parse(text)
  // JSON carries the exact strings as data: a name cannot break out of its string.
  assert.equal(body.hosts[0].host, `${hostile}.example`)
  assert.equal(body.hosts[0].offerable, false, 'a hostile name is not a valid DNS name, so it earns no Allow button')
  assert.deepEqual(body.changes.created, [`${hostile}.txt`])
  assert.ok(body.commands.lines[0].includes(hostile))
  assert.deepEqual(body.notes, [`note ${hostile}`])

  const html = await (await fetch(base + '/')).text()
  assert.ok(!html.includes(hostile), 'the page never embeds activity data')
  const script = html.match(/<script nonce="([^"]+)">([\s\S]*)<\/script>/)[2]
  assert.doesNotThrow(() => new Script(script))
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  // Activity data is written through textContent, and refreshed from the endpoint.
  assert.match(script, /target\.textContent = host\.target/)
  assert.match(script, /\/api\/activity/)
  assert.match(script, /setInterval\(pollActivity, 4000\)/)
  assert.match(script, /line\(activityBody, prefix \+ ' ' \+ path\)/)
})

test('the size bound holds for a huge record, however large the stored strings are', async (t) => {
  const hugeHosts = Array.from({ length: 5000 }, (_, i) => ({
    host: `host-${i}.example`, port: 443, target: `host-${i}.example:443`, allowed: 1, denied: i === 0 ? 2 : 0, failed: 0, offerable: true,
  }))
  const huge = {
    running: true,
    sessionId: 'huge',
    agent: 'claude',
    network: 'restricted',
    traced: true,
    sources: { net: true, exec: true, files: true, changes: true },
    hosts: hugeHosts,
    changes: {
      created: Array.from({ length: 5000 }, (_, i) => `created-${i}.txt`),
      modified: Array.from({ length: 5000 }, (_, i) => `modified-${i}.txt`),
      deleted: Array.from({ length: 5000 }, (_, i) => `deleted-${i}.txt`),
    },
    commands: {
      total: 5000,
      lines: Array.from({ length: 5000 }, (_, i) => `command-${i} ${'x'.repeat(5000)}`),
      programs: Array.from({ length: 5000 }, (_, i) => ({ name: `prog-${i}`, count: 1 })),
    },
    notes: Array.from({ length: 5000 }, (_, i) => `note-${i} ${'y'.repeat(5000)}`),
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0 },
  }
  const { call, file } = await panel(t, { activity: () => huge })
  const before = readFileSync(file, 'utf-8')
  const res = await call('/api/activity')
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.ok(text.length < 256 * 1024, `response is bounded, was ${text.length} bytes`)
  const body = JSON.parse(text)
  assert.equal(body.hosts.length, MAX_ACTIVITY_HOSTS)
  assert.equal(body.omitted.hosts, 5000 - MAX_ACTIVITY_HOSTS)
  assert.ok(body.changes.created.length <= 100 && body.changes.modified.length <= 100 && body.changes.deleted.length <= 100)
  assert.ok(body.commands.lines.length <= 100 && body.commands.programs.length <= 50)
  assert.ok(body.notes.length <= 50)
  assert.equal(body.truncated, true)
  for (const line of body.commands.lines) assert.ok(line.length <= MAX_ACTIVITY_STRING)
  assert.equal(readFileSync(file, 'utf-8'), before, 'reading activity writes nothing')

  // One enormous stored name is cut, and a cut host loses its Allow offer.
  const longHost = `${'a'.repeat(5000)}.example`
  const bounded = boundPanelActivity(activityFromEvents([{ kind: 'net', t: 1, host: longHost, port: 443, outcome: 'denied' }]))
  assert.ok(bounded.hosts[0].host.length <= MAX_ACTIVITY_STRING)
  assert.equal(bounded.hosts[0].offerable, false)
})

test('Allow on a refused activity host goes through the existing network allow, and the next session would have it', async (t) => {
  const denials = [{ host: 'denied.example', port: 443, reason: 'Denied denied.example:443', at: 1 }]
  const activity = activityFromEvents([
    { kind: 'net', t: 1, host: 'denied.example', port: 443, outcome: 'denied', reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.' },
    { kind: 'net', t: 2, host: 'api.example', port: 443, outcome: 'allowed' },
  ])
  const { call, root } = await panel(t, { denials, activity: () => activity })
  const body = await (await call('/api/activity')).json()
  const refused = body.hosts.find(h => h.target === 'denied.example:443')
  assert.equal(refused.denied, 1)
  assert.equal(refused.offerable, true)
  assert.match(refused.reason, /add it to the network allowlist/, 'the activity host carries the refusal reason in full')
  assert.equal(body.hosts.find(h => h.target === 'api.example:443').reason, null, 'an allowed-only host carries none')

  // The page script builds this exact call for an offerable refused host.
  const script = renderPage('abc').match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  const activityScript = script.slice(script.indexOf('function renderActivity'))
  assert.match(activityScript, /api\('\/api\/network\/allow-denied', \{ host: host\.target \}\)/)

  const res = await call('/api/network/allow-denied', { method: 'POST', body: { host: refused.target } })
  assert.equal(res.status, 200)
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.network.allow, ['allowed.example:443', 'denied.example:443'])
  // What a restarted shell reads is exactly the file the allow wrote.
  assert.ok(loadProjectPolicy(root).network.effective.includes('denied.example:443'))
})
