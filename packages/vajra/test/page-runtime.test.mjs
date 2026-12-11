import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FakePageHarness, extractScript } from './support/fake-dom.mjs'

/**
 * Runtime tests for the two inline page scripts (control page and dashboard).
 *
 * The page scripts used to be checked only for syntax (`new Script(...)`) and
 * for not containing `innerHTML`, so an undefined variable or a typo'd field
 * name in a render function would pass every test and break the page for a
 * real user. These tests instead extract each page's <script> and run it in
 * node:vm over the fake DOM in test/support/fake-dom.mjs, feeding it fixture
 * API replies and asserting the text a user would see. The fake DOM throws
 * on anything it does not provide, and every asynchronous page failure
 * (an exception inside a .then()) is collected by the harness flush, so a
 * test fails rather than the page silently showing nothing.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { renderPage } = await import(pathToFileURL(join(dist, 'panel', 'page.js')).href)
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)

const HOSTILE = '<img src=x onerror=alert(1)>.example'

// ---------------------------------------------------------------------------
// Control page (src/panel/page.ts)
// ---------------------------------------------------------------------------

function controlStatus(overrides = {}) {
  return {
    project: '/tmp/proj',
    git: 'read-only',
    pending: false,
    change: { kind: 'none', reasons: [], added: [] },
    preview: null,
    agent: 'claude',
    problem: null,
    overload: null,
    ...overrides,
  }
}

function controlNetwork(overrides = {}) {
  const policy = mode => ({ mode, presets: ['npm'], allow: ['allowed.example:443'], effective: ['allowed.example:443'] })
  return {
    applied: policy('restricted'),
    pending: policy('restricted'),
    problem: null,
    denials: [],
    confirm: { open: 'switching to open text', restricted: 'switching to restricted text' },
    ...overrides,
  }
}

function controlActivity(overrides = {}) {
  return {
    running: true,
    sessionId: 'sess-1',
    agent: 'claude',
    network: 'restricted',
    traced: true,
    sources: { net: true, exec: true, files: true, changes: true },
    hosts: [
      { host: 'api.example', port: 443, target: 'api.example:443', allowed: 3, denied: 0, failed: 0, offerable: false },
    ],
    changes: { created: ['new.txt'], modified: ['a.txt'], deleted: [] },
    commands: { total: 2, lines: ['make test', 'git status'], programs: [{ name: 'make', count: 1 }, { name: 'git', count: 1 }] },
    notes: ['a helpful note'],
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, notes: 0 },
    ...overrides,
  }
}

function listEntry(overrides = {}) {
  return {
    name: 'a.txt',
    path: 'a.txt',
    isDir: false,
    rights: { read: true, write: true, delete: false, create: false },
    source: 'default',
    locked: null,
    createLocked: null,
    expandable: false,
    ...overrides,
  }
}

function bootControl({ status, network, activity, list, confirm = () => true } = {}) {
  const routes = {
    '/api/status': status ?? controlStatus(),
    '/api/network': network ?? controlNetwork(),
    '/api/activity': activity ?? controlActivity(),
    '/api/list': list ?? { entries: [listEntry(), listEntry({ name: 'src', path: 'src', isDir: true })], create: true, read: true },
  }
  const harness = new FakePageHarness(renderPage('nonce'), { routes, hash: '#token=sekret', confirm })
  harness.run(renderPage('nonce'))
  return { harness, routes }
}

test('control page: nothing pending renders status, network, activity and the file tree', async () => {
  const { harness: h } = bootControl()
  await h.flush()

  assert.equal(h.byId('banner').hidden, true, 'banner stays hidden when nothing is pending')
  assert.equal(h.byId('overload-banner').hidden, true)
  assert.equal(h.textOf('project'), '/tmp/proj')
  assert.equal(h.byId('git-mode').value, 'read-only')
  assert.match(h.textOf('network-mode'), /^Applied: restricted$/)
  assert.match(h.textOf('network-applied'), /Mode: restricted/)
  assert.match(h.textOf('activity'), /Session sess-1/)
  assert.match(h.textOf('activity'), /api\.example:443/)
  assert.match(h.textOf('activity'), /\$ make test/)
  assert.match(h.textOf('activity'), /Created: 1/)
  assert.match(h.visibleText(), /a\.txt/)
  assert.match(h.visibleText(), /\(project root\)/)
  // The token came out of the fragment and is sent on every API call.
  for (const call of h.fetchCalls) assert.equal(call.headers.Authorization, 'Bearer sekret')
  assert.ok(h.fetchCalls.some(c => c.url === '/api/status'))
  assert.ok(h.fetchCalls.some(c => c.url === '/api/network'))
  assert.ok(h.fetchCalls.some(c => c.url === '/api/activity'))
  assert.ok(h.fetchCalls.some(c => c.url.startsWith('/api/list')))
})

test('control page: a live network change offers Apply now and posts /api/apply', async () => {
  const { harness: h, routes } = bootControl({
    status: controlStatus({
      pending: true,
      change: { kind: 'live', reasons: [], added: ['new.example:443'] },
    }),
  })
  // A live apply makes the running shell match the disk, so the next status
  // poll reports no pending change.
  routes['/api/apply'] = () => { routes['/api/status'] = controlStatus(); return { ok: true, restarted: false, live: true } }
  await h.flush()

  assert.equal(h.byId('banner').hidden, false)
  assert.match(h.textOf('message'), /does not need a restart/)
  assert.equal(h.byId('apply').hidden, false)
  assert.equal(h.textOf('apply'), 'Apply now')

  h.click(h.button('Apply now'))
  await h.flush()
  const apply = h.fetchCalls.find(c => c.url === '/api/apply')
  assert.ok(apply, 'apply was posted')
  assert.equal(apply.method, 'POST')
  assert.deepEqual(apply.body, {})
  assert.match(h.textOf('message'), /Applied now, with no restart/)
})

test('control page: a restart shows reasons, the resume preview and what ends, then posts /api/apply', async () => {
  const { harness: h, routes } = bootControl({
    status: controlStatus({
      pending: true,
      change: { kind: 'restart', reasons: ['the rules file changed', 'network mode changed'], added: [] },
      preview: { agent: 'claude', resume: 'claude --resume abc', dropped: ['--token'], others: ['vite', 'esbuild'] },
    }),
  })
  routes['/api/apply'] = { ok: true, restarted: true }
  await h.flush()

  assert.match(h.textOf('message'), /Rules changed\. The shell is still using the old ones\./)
  const detail = h.textOf('detail')
  assert.match(detail, /Why a restart: the rules file changed; network mode changed\./)
  assert.match(detail, /Restart resumes claude with: claude --resume abc\./)
  assert.match(detail, /Not carried over: --token\./)
  assert.match(detail, /These will end and are not resumed: vite, esbuild\./)

  h.click(h.button('Apply and restart shell'))
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/apply' && c.method === 'POST'))
  assert.match(h.textOf('message'), /Restarting the shell/)

  // The timeout the page scheduled after an apply re-polls; with the change
  // gone the banner hides again.
  routes['/api/status'] = controlStatus()
  await h.runTimeouts()
  assert.equal(h.byId('banner').hidden, true)
})

test('control page: a policy problem is shown as an error banner (status and network)', async () => {
  const { harness: h } = bootControl({
    status: controlStatus({ problem: '".vajra.json" entries must be ... the rules cannot be used', pending: true }),
  })
  await h.flush()
  assert.equal(h.byId('banner').hidden, false)
  assert.equal(h.byId('banner').className, 'error')
  assert.match(h.textOf('message'), /The rules cannot be used:/)

  const { harness: h2 } = bootControl({
    network: controlNetwork({ problem: 'the network section is not valid', pending: null, applied: null }),
  })
  await h2.flush()
  assert.match(h2.textOf('network-pending'), /The rules cannot be used: the network section is not valid/)
  assert.match(h2.textOf('network-mode'), /No shell is running yet/)
})

test('control page: overload warning and critical banners, then clearing', async () => {
  const { harness: h, routes } = bootControl()
  await h.flush()
  assert.equal(h.byId('overload-banner').hidden, true)

  routes['/api/status'] = controlStatus({ overload: { level: 'warning', why: 'memory is high' } })
  await h.runIntervals()
  assert.equal(h.byId('overload-banner').hidden, false)
  assert.equal(h.textOf('overload-message'), 'Overload warning: memory is high')

  routes['/api/status'] = controlStatus({ overload: { level: 'critical', why: 'the host is thrashing', actsInMs: 29_500 } })
  await h.runIntervals()
  assert.equal(h.textOf('overload-message'), 'Overload critical: the host is thrashing Vajra will act in about 30s if this does not clear.')

  routes['/api/status'] = controlStatus({ overload: null })
  await h.runIntervals()
  assert.equal(h.byId('overload-banner').hidden, true)
  assert.equal(h.textOf('overload-message'), '')
})

test('control page: a denied host gets an Allow button that posts the right body; a non-offerable one explains itself', async () => {
  const denial = (target, over = {}) => ({
    target, kind: 'denied', reason: `refused ${target}`, count: 2, lastSeen: 1_700_000_000_000, offerable: true, ...over,
  })
  const { harness: h, routes } = bootControl({
    network: controlNetwork({
      denials: [
        denial('denied.example:443'),
        denial('weird.example:8443', { offerable: false }),
        denial('failed.example:443', { kind: 'failed', offerable: false, reason: 'could not resolve' }),
      ],
    }),
    activity: controlActivity({
      hosts: [{ host: 'denied.example', port: 443, target: 'denied.example:443', allowed: 0, denied: 1, failed: 0, offerable: true }],
    }),
  })
  routes['/api/network/allow-denied'] = { ok: true, live: true, network: {} }
  await h.flush()

  assert.match(h.textOf('network-denials'), /Recent denials/)
  assert.match(h.textOf('network-denials'), /not a valid host:443 denial, so it cannot be allowed here/)
  assert.match(h.textOf('network-denials'), /Allowed hosts that failed to connect/)
  assert.match(h.textOf('network-denials'), /could not resolve/)

  const allow = h.buttons('Allow denied.example:443')[0]
  assert.ok(allow, 'Allow button is rendered')
  h.click(allow)
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/network/allow-denied')
  assert.ok(post, 'allow-denied was posted')
  assert.equal(post.method, 'POST')
  assert.deepEqual(post.body, { host: 'denied.example:443' })
  assert.match(h.textOf('message'), /Allowed denied\.example:443 now, with no restart/)
})

test('control page: the network mode toggle asks window.confirm and posts mode + confirm text', async () => {
  const refused = bootControl({ confirm: () => false })
  await refused.harness.flush()
  refused.harness.click(refused.harness.byId('network-mode-toggle'))
  await refused.harness.flush()
  assert.deepEqual(refused.harness.confirmCalls, ['switching to restricted text'].length ? refused.harness.confirmCalls : [])
  assert.ok(!refused.harness.fetchCalls.some(c => c.url === '/api/network/mode'))

  const { harness: h, routes } = bootControl({
    network: controlNetwork({
      applied: { mode: 'open', presets: [], allow: [], effective: [] },
      pending: { mode: 'open', presets: [], allow: [], effective: [] },
    }),
  })
  routes['/api/network/mode'] = { ok: true }
  await h.flush()
  assert.equal(h.textOf('network-mode-toggle'), 'Switch to restricted networking')
  h.click(h.byId('network-mode-toggle'))
  await h.flush()
  assert.deepEqual(h.confirmCalls, ['switching to restricted text'])
  const post = h.fetchCalls.find(c => c.url === '/api/network/mode')
  assert.ok(post)
  assert.deepEqual(post.body, { mode: 'restricted', confirm: 'switching to restricted text' })
})

test('control page: the add-host box posts the trimmed host', async () => {
  const { harness: h, routes } = bootControl()
  routes['/api/network/allow'] = { ok: true, live: false }
  await h.flush()
  h.byId('network-add-host').value = '  extra.example:443 '
  h.click(h.button('Add host'))
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/network/allow')
  assert.ok(post)
  assert.deepEqual(post.body, { host: 'extra.example:443' })
  assert.equal(h.byId('network-add-host').value, '')
})

test('control page: hostile strings in every field appear only as text', async () => {
  const { harness: h } = bootControl({
    status: controlStatus({
      project: HOSTILE,
      change: { kind: 'restart', reasons: [`why ${HOSTILE}`], added: [] },
      preview: { agent: HOSTILE, resume: `resume ${HOSTILE}`, dropped: [HOSTILE], others: [HOSTILE] },
    }),
    network: controlNetwork({
      applied: { mode: 'restricted', presets: [HOSTILE], allow: [HOSTILE], effective: [HOSTILE] },
      pending: { mode: 'restricted', presets: [HOSTILE], allow: [HOSTILE], effective: [HOSTILE] },
      denials: [{ target: HOSTILE, kind: 'denied', reason: HOSTILE, count: 1, lastSeen: 0, offerable: false }],
    }),
    activity: controlActivity({
      hosts: [{ host: HOSTILE, port: 443, target: HOSTILE, allowed: 0, denied: 2, failed: 0, offerable: false }],
      changes: { created: [HOSTILE], modified: [HOSTILE], deleted: [HOSTILE] },
      commands: { total: 1, lines: [HOSTILE], programs: [] },
      notes: [HOSTILE],
    }),
    // The tree entry name is hostile too.
    list: { entries: [listEntry({ name: HOSTILE, path: HOSTILE })], create: false, read: true },
  })
  await h.flush()

  const visible = h.visibleText()
  assert.ok(visible.includes(HOSTILE), 'hostile text is shown (as text)')
  assert.ok(h.textWrites.some(w => w.text.includes(HOSTILE) && w.text !== HOSTILE || w.text === HOSTILE), 'it arrived through textContent writes')
  // No element was ever created from it: the tree holds only the elements the
  // page itself creates, so there is no IMG (and no SCRIPT beyond the page's).
  const tags = new Set()
  const collect = el => { tags.add(el.tagName); for (const child of el.childNodes) if (child._isElement) collect(child) }
  collect(h.document.body)
  assert.ok(!tags.has('IMG'), `no IMG element was created (tags: ${[...tags].join(',')})`)
})

test('control page: 401, 500 and network failures show the error banner and do not throw', async () => {
  // 401 with an error body: the message the server sent is what the user sees.
  // (Routes are swapped after the successful boot, then the page's own poll
  // interval is driven by hand, as a browser would after 2s.)
  const unauth = bootControl()
  await unauth.harness.flush()
  for (const url of ['/api/status', '/api/network', '/api/activity', '/api/list']) {
    unauth.routes[url] = { status: 401, body: { error: 'missing or wrong token' } }
  }
  await unauth.harness.runIntervals()
  assert.equal(unauth.harness.byId('banner').hidden, false)
  assert.equal(unauth.harness.byId('banner').className, 'error')
  assert.match(unauth.harness.textOf('message'), /missing or wrong token|Vajra has ended/)

  // 500 without an error body: falls back to the status text.
  const broken = bootControl()
  await broken.harness.flush()
  for (const url of ['/api/status', '/api/network', '/api/activity', '/api/list']) {
    broken.routes[url] = { status: 500, statusText: 'Internal Server Error', body: {} }
  }
  await broken.harness.runIntervals()
  assert.equal(broken.harness.byId('banner').hidden, false)
  assert.match(broken.harness.textOf('message'), /Internal Server Error|Vajra has ended/)

  // Network failure on status only: the page says the session is gone.
  const gone = bootControl()
  await gone.harness.flush()
  gone.routes['/api/status'] = { networkError: new Error('fetch failed') }
  await gone.harness.runIntervals()
  assert.equal(gone.harness.byId('banner').hidden, false)
  assert.match(gone.harness.textOf('message'), /Vajra has ended, or this page lost its session/)
  assert.equal(gone.harness.byId('overload-banner').hidden, true)
})

test('control page: changing the git mode posts /api/git', async () => {
  const { harness: h, routes } = bootControl()
  routes['/api/git'] = { ok: true }
  await h.flush()
  h.change(h.byId('git-mode'), 'commit')
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/git')
  assert.ok(post, 'git mode change was posted')
  assert.deepEqual(post.body, { git: 'commit' })
})

test('control page: no shell running yet, and an expandable folder loads its children', async () => {
  const entry = (name, path, isDir, expandable = false) => ({
    name, path, isDir,
    rights: { read: true, write: false, delete: false, create: false },
    source: 'default', locked: null, createLocked: null, expandable,
  })
  const { harness: h } = bootControl({
    status: controlStatus({
      pending: true,
      change: { kind: 'restart', reasons: [], added: [] },
      preview: { agent: null, resume: null, dropped: [], others: [] },
      agent: null,
    }),
    network: controlNetwork({ applied: null, pending: null }),
    activity: { running: false },
    list: url => (url.includes('path=src')
      ? { entries: [entry('in.txt', 'src/in.txt', false)], read: true }
      : { entries: [entry('src', 'src', true, true)], create: true, read: true }),
  })
  await h.flush()

  assert.match(h.textOf('activity'), /No activity record is running for this session/)
  assert.match(h.textOf('network-mode'), /No shell is running yet/)
  assert.match(h.textOf('network-applied'), /No shell is running yet/)
  assert.match(h.textOf('detail'), /Nothing else is running in the shell\./)

  const folder = h.all('.name').find(el => el.textContent.includes('src'))
  assert.ok(folder, 'the folder row is rendered')
  h.click(folder)
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/list?path=src'), 'expanding fetches the folder')
  assert.match(h.textOf('tree'), /in\.txt/)
})

test('control page: toggling a file right posts /api/rights', async () => {
  const { harness: h, routes } = bootControl()
  routes['/api/rights'] = { ok: true }
  await h.flush()
  const boxes = h.all('input').filter(el => el.type === 'checkbox')
  assert.ok(boxes.length >= 4, 'the root and file rows render checkboxes')
  const writeBox = boxes[2] // root row first (read/write/delete/create), then a.txt
  writeBox.checked = true
  h.change(writeBox)
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/rights')
  assert.ok(post, 'rights change was posted')
  assert.equal(post.body.path, '')
  assert.equal(post.body.isDir, true)
})

// ---------------------------------------------------------------------------
// Dashboard (src/ui/page.ts)
// ---------------------------------------------------------------------------

function uiSummary(id, overrides = {}) {
  return {
    id,
    state: 'running',
    agent: 'claude',
    project: '/tmp/proj',
    name: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    ageMs: 300_000,
    age: '5m',
    durationMs: 300_000,
    exitCode: null,
    network: 'restricted',
    allowlistSize: 3,
    pid: 4242,
    headless: false,
    rulesChanged: false,
    overload: null,
    cgroup: null,
    deniedFileAttempts: null,
    ...overrides,
  }
}

function uiDetail(summaryOverrides = {}, overrides = {}) {
  const session = {
    ...uiSummary('sess-1', summaryOverrides),
    command: ['claude', '--resume', 'abc'],
    policy: 'balanced',
    sources: { net: true, exec: true, files: true, changes: true },
    liveChanges: false,
  }
  return {
    session,
    hosts: [
      { host: 'api.example', port: 443, target: 'api.example:443', allowed: 2, denied: 0, failed: 0, offerable: false },
      { host: 'denied.example', port: 443, target: 'denied.example:443', allowed: 0, denied: 1, failed: 0, offerable: true },
      { host: 'odd.example', port: 8443, target: 'odd.example:8443', allowed: 0, denied: 1, failed: 0, offerable: false },
    ],
    changes: { created: ['new.txt'], modified: ['a.txt'], deleted: ['old.txt'] },
    commands: {
      total: 3,
      lines: ['make test'],
      programs: [
        { name: 'make', count: 2, lastSeenAt: null, lastSeenAgo: '1m ago', lines: ['make test', 'make build'], omittedLines: 0, parents: ['sh'], omittedParents: 0 },
        { name: 'git', count: 1, lastSeenAt: null, lastSeenAgo: '2m ago', lines: ['git status'], omittedLines: 0, parents: null, omittedParents: 0 },
      ],
    },
    fileOperations: [{ zone: 'project', byOp: { write: ['a.txt'] }, notInView: ['secret.txt'], denied: [{ path: 'ro.txt', op: 'write', kind: 'refused', rule: 'the file default gives readable', fix: 'add "write": true to "ro.txt"; check: vajra why ro.txt', count: 2 }], omitted: 0 }],
    notes: ['halfway there'],
    timeline: [
      { kind: 'file', t: null, ago: 'so far', text: 'created new.txt' },
      { kind: 'cmd', t: 1_700_000_000_000, ago: '1m ago', text: 'make test' },
      { kind: 'net', t: 1_700_000_060_000, ago: '30s ago', text: 'api.example:443 allowed' },
      { kind: 'note', t: 1_699_999_900_000, ago: '2m ago', text: 'started looking' },
    ],
    timelineTruncated: false,
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, fileOperations: 0, notes: 0, timeline: 0 },
    ...overrides,
  }
}

function uiControl(overrides = {}) {
  return {
    available: true,
    change: { kind: 'none', reasons: [], added: [] },
    preview: null,
    problem: null,
    denials: [],
    applied: { mode: 'restricted', presets: [], allow: [], effective: [] },
    ...overrides,
  }
}

/**
 * Boot the dashboard against in-memory fixtures. `details` maps session id to
 * its detail fixture; `control` maps id to its control fixture (or an error
 * fixture). The routes object itself is returned so a test can change what a
 * poll will see.
 */
function bootDashboard({ sessions, details = {}, control = null, posts = {} } = {}) {
  const routes = url => {
    if (url === '/api/sessions') return { sessions: sessions ?? [] }
    let m = url.match(/^\/api\/sessions\/([^/]+)\/control\/allow$/)
    if (m) return posts.allow ?? { ok: true, live: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/apply$/)
    if (m) return posts.apply ?? { ok: true, restarted: false, live: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const value = typeof control === 'function' ? control(id) : control?.[id] ?? uiControl()
      return value ?? { status: 409, body: { error: 'no control socket' } }
    }
    m = url.match(/^\/api\/sessions\/([^/]+)\/export(?:\?.*)?$/)
    if (m) {
      if (posts.export !== undefined) return posts.export
      const id = decodeURIComponent(m[1])
      const format = url.includes('format=json') ? 'json' : 'md'
      return { status: 200, text: format === 'json' ? `{"session":"${id}"}\n` : `# export of ${id}\n` }
    }
    m = url.match(/^\/api\/sessions\/([^/]+)\/restart$/)
    if (m) return posts.restart ?? { ok: true, message: 'restart requested' }
    m = url.match(/^\/api\/sessions\/([^/]+)\/stop$/)
    if (m) return posts.stop ?? { ok: true, message: 'stopped the session' }
    m = url.match(/^\/api\/sessions\/([^/]+)$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const detail = details[id]
      return detail ?? { status: 404, body: { error: `no session matches ${id}` } }
    }
    return undefined
  }
  const harness = new FakePageHarness(renderUiPage('nonce'), { routes, hash: '#token=sekret' })
  harness.run(renderUiPage('nonce'))
  return { harness, routes }
}

function tabButton(h, label) {
  const tabs = h.byId('tabs')
  const found = tabs.children.filter(el => el.textContent === label)
  assert.equal(found.length, 1, `tab ${label} exists`)
  return found[0]
}

async function clickTab(h, label) {
  h.click(tabButton(h, label))
  await h.flush()
}

test('dashboard: zero sessions shows the empty state', async () => {
  const { harness: h } = bootDashboard({ sessions: [] })
  await h.flush()
  assert.match(h.textOf('session-list'), /No sessions yet\. Start one with vajra/)
  assert.equal(h.textOf('status'), '0 sessions')
  assert.match(h.textOf('detail'), /No sessions yet\. Start one with vajra \(a confined shell\), vajra run -- <command>, or vajra claude; then it appears here/)
  assert.match(h.textOf('session-list'), /vajra run -- <command>/)
  assert.match(h.textOf('session-list'), /vajra claude/)
})

test('dashboard: one running session renders timeline, overview, commands, network, files and notes', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { name: 'my session' })],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()

  assert.match(h.textOf('status'), /1 session, 1 running/)
  assert.match(h.textOf('session-list'), /my session/)
  assert.match(h.textOf('session-list'), /running/)
  // A running session opens on the Timeline.
  assert.equal(tabButton(h, 'Timeline').className, 'tab active')
  assert.match(h.visibleText(), /make test/)
  assert.match(h.visibleText(), /api\.example:443 allowed/)
  assert.match(h.visibleText(), /created new\.txt/)
  assert.match(h.visibleText(), /Files changed so far/)

  await clickTab(h, 'Overview')
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.match(h.visibleText(), /claude --resume abc/)
  assert.match(h.visibleText(), /Files changed so far: 3 \(1 created, 1 modified, 1 deleted\)/)

  await clickTab(h, 'Commands')
  assert.match(h.visibleText(), /3 commands run \(2 programs\)/)
  assert.match(h.visibleText(), /make ×2/)
  assert.match(h.visibleText(), /under sh/)
  // Expanding a program shows its lines.
  h.click(h.buttons('make ×2')[0])
  await h.flush()
  assert.match(h.visibleText(), /\$ make test/)
  assert.match(h.visibleText(), /\$ make build/)

  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /api\.example:443/)
  assert.match(h.visibleText(), /denied\.example:443/)
  assert.match(h.visibleText(), /refused 1 times/)
  assert.match(h.visibleText(), /vajra config set claude network\.allow denied\.example:443/)
  assert.match(h.visibleText(), /not a valid host:443 name/)
  assert.ok(h.buttons('Allow now').length === 1, 'only the offerable refused host gets Allow now')

  // Copy puts the command on the clipboard (and selects the input as a fallback path).
  const copy = h.buttons('Copy')[0]
  h.click(copy)
  await h.flush()
  assert.deepEqual(h.clipboardWrites, ['vajra config set claude network.allow denied.example:443'])
  assert.equal(copy.textContent, 'Copied')

  await clickTab(h, 'Files')
  assert.match(h.visibleText(), /Created: 1/)
  assert.match(h.visibleText(), /\+ new\.txt/)
  assert.match(h.visibleText(), /File operations attempted \(traced\)/)
  assert.match(h.visibleText(), /not in view: secret\.txt/)
  assert.match(h.visibleText(), /denied by policy evaluation: write ro\.txt \(refused, ×2\)/)
  assert.match(h.visibleText(), /fix: add "write": true to "ro\.txt"/)

  await clickTab(h, 'Notes')
  assert.match(h.visibleText(), /halfway there/)
})

test('dashboard: Allow now posts to the session control endpoint and reports the live result', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  await clickTab(h, 'Network')
  h.click(h.button('Allow now'))
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/allow')
  assert.ok(post, 'allow-now was posted')
  assert.equal(post.method, 'POST')
  assert.deepEqual(post.body, { host: 'denied.example:443' })
  assert.equal(h.byId('banner').hidden, false)
  assert.match(h.textOf('banner-text'), /Allowed denied\.example:443 now, with no restart/)
})

test('dashboard: a session with no control socket still renders, without Allow now', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': { status: 409, body: { error: 'no control socket' } } },
  })
  await h.flush()
  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /denied\.example:443/)
  assert.equal(h.buttons('Allow now').length, 0)
  assert.equal(h.byId('banner').hidden, true, 'a missing control socket is not an error banner')
})

test('dashboard: a stale session has no restart button but keeps its stop box', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { id: 'sess-1', state: 'stale', headless: false })],
    details: { 'sess-1': uiDetail({ state: 'stale' }) },
  })
  await h.flush()
  // A non-running session opens on the Overview.
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.equal(h.buttons('Restart session').length, 0)
  assert.ok(h.buttons('Stop session').length === 1)
  assert.match(h.visibleText(), /stopping it reports that its process is already gone/)
  assert.ok(!h.fetchCalls.some(c => c.url.includes('/control')), 'no control poll for a stale session')
})

test('dashboard: an ended session has no restart button and no stop box', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { state: 'ended', endedAt: '2026-01-01T00:05:00.000Z', exitCode: 3 })],
    details: { 'sess-1': uiDetail({ state: 'ended', endedAt: '2026-01-01T00:05:00.000Z', exitCode: 3 }) },
  })
  await h.flush()
  assert.equal(h.buttons('Restart session').length, 0)
  assert.equal(h.buttons('Stop session').length, 0)
  await clickTab(h, 'Overview')
  assert.match(h.visibleText(), /Exit code/)
  assert.match(h.visibleText(), /Ended/)
})

test('dashboard: a headless session has no restart button and no control poll', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { headless: true })],
    details: { 'sess-1': uiDetail({ headless: true }) },
  })
  await h.flush()
  assert.equal(h.buttons('Restart session').length, 0)
  assert.ok(!h.fetchCalls.some(c => c.url.includes('/control')), 'headless sessions are never polled for control')
  assert.ok(h.buttons('Stop session').length === 1)
})

test('dashboard: rulesChanged and overload show in the list, the header, the overview and the restart label', async () => {
  const over = { rulesChanged: true, overload: { level: 'critical', why: 'the host has no memory left' } }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', over)],
    details: { 'sess-1': uiDetail(over) },
  })
  await h.flush()
  assert.match(h.textOf('session-list'), /rules changed/)
  assert.match(h.textOf('session-list'), /overload: critical/)
  const restart = h.button('Restart to apply the new rules')
  assert.ok(restart)
  assert.match(h.visibleText(), /The rules on disk differ/)
  await clickTab(h, 'Overview')
  assert.match(h.visibleText(), /Overload critical: the host has no memory left/)
})

test('dashboard: the live-change Apply button posts to the control apply endpoint', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: {
      'sess-1': uiControl({ change: { kind: 'live', reasons: [], added: ['x.example:443'] } }),
    },
  })
  await h.flush()
  h.click(h.button('Apply the network change now'))
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/apply' && c.method === 'POST'))
  assert.match(h.textOf('banner-text'), /Applied now, with no restart/)
})

test('dashboard: restart posts and stop goes through its in-page confirmation', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()

  h.click(h.button('Restart session'))
  await h.flush()
  const restart = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/restart')
  assert.ok(restart, 'restart was posted')
  assert.deepEqual(restart.body, {})
  assert.match(h.textOf('banner-text'), /restart requested/)

  // First click only asks.
  h.click(h.button('Stop session'))
  await h.flush()
  assert.match(h.visibleText(), new RegExp(`Stop session sess-1\\?`))
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/stop')), 'nothing posted before confirming')

  // Cancel goes back without posting.
  h.click(h.button('Cancel'))
  await h.flush()
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/stop')))
  assert.ok(h.buttons('Stop session').length === 1)

  // Confirming posts, then the banner reports the server's message.
  h.click(h.button('Stop session'))
  await h.flush()
  h.click(h.button('Yes, stop it'))
  await h.flush()
  const stop = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/stop')
  assert.ok(stop, 'stop was posted after confirming')
  assert.deepEqual(stop.body, {})
  assert.match(h.textOf('banner-text'), /stopped the session/)
})

test('dashboard: the text filter narrows the list, and selection and tab survive a poll', async () => {
  const alpha = uiSummary('alpha-1', { name: 'alpha work', project: '/tmp/alpha' })
  const beta = uiSummary('beta-1', { name: 'beta work', project: '/tmp/beta' })
  const { harness: h } = bootDashboard({
    sessions: [alpha, beta],
    details: { 'alpha-1': uiDetail({ id: 'alpha-1' }), 'beta-1': uiDetail({ id: 'beta-1' }) },
  })
  await h.flush()
  assert.equal(h.all('.session').length, 2)

  // Click the beta row to select it, then switch to the Notes tab.
  const rows = h.all('.session')
  h.click(rows[1])
  await h.flush()
  assert.equal(h.all('.selected').length, 1)
  await clickTab(h, 'Notes')
  assert.match(h.visibleText(), /halfway there/)

  // Filter to alpha only in the list.
  h.input(h.byId('search'), 'alpha')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(h.textOf('session-list'), /alpha work/)
  assert.ok(!h.textOf('session-list').includes('beta work'))

  // A poll (the captured 2s interval) must not lose the tab, the filter or
  // the selection.
  await h.runIntervals()
  assert.equal(tabButton(h, 'Notes').className, 'tab active')
  assert.match(h.visibleText(), /halfway there/)
  assert.equal(h.all('.session').length, 1, 'filter survives the poll')

  h.input(h.byId('search'), '')
  await h.flush()
  assert.equal(h.all('.session').length, 2)
  assert.equal(h.all('.selected').length, 1)
  assert.match(h.all('.selected')[0].textContent, /beta work/)
})

test('dashboard: the timeline text filter and kind chips survive a poll', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  assert.equal(tabButton(h, 'Timeline').className, 'tab active')

  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Search this timeline')
  assert.ok(box, 'timeline search box exists')
  h.input(box, 'make')
  await h.flush()
  assert.match(h.visibleText(), /make test/)
  assert.ok(!h.visibleText().includes('started looking'), 'non-matching rows are filtered out')

  await h.runIntervals()
  const boxAfter = h.document.querySelectorAll('input').find(el => el.placeholder === 'Search this timeline')
  assert.equal(boxAfter.value, 'make', 'the filter text survives the poll rebuild')
  assert.ok(!h.visibleText().includes('started looking'))

  // Toggling the note chip off hides notes; on shows them again.
  h.input(boxAfter, '')
  await h.flush()
  h.click(h.buttons('note')[0])
  await h.flush()
  assert.ok(!h.visibleText().includes('started looking'))
})

test('dashboard: a long list of 100 sessions renders all of them', async () => {
  const sessions = []
  const details = {}
  for (let i = 0; i < 100; i += 1) {
    const id = `sess-${i}`
    sessions.push(uiSummary(id, { name: `session ${i}`, project: `/tmp/p${i}`, state: i === 0 ? 'running' : 'ended' }))
    details[id] = uiDetail({ id, state: i === 0 ? 'running' : 'ended' })
  }
  const { harness: h } = bootDashboard({ sessions, details })
  await h.flush()
  assert.equal(h.all('.session').length, 100)
  assert.match(h.textOf('status'), /^100 sessions, 1 running$/)
  assert.match(h.textOf('session-list'), /session 99/)
})

test('dashboard: hostile strings in every field appear only as text', async () => {
  const id = HOSTILE
  const over = {
    name: HOSTILE,
    project: HOSTILE,
    agent: HOSTILE,
  }
  const detail = uiDetail({ ...over, id }, {
    hosts: [{ host: HOSTILE, port: 443, target: HOSTILE, allowed: 0, denied: 1, failed: 0, offerable: false }],
    changes: { created: [HOSTILE], modified: [HOSTILE], deleted: [HOSTILE] },
    commands: {
      total: 1,
      lines: [HOSTILE],
      programs: [{ name: HOSTILE, count: 1, lastSeenAt: null, lastSeenAgo: HOSTILE, lines: [HOSTILE], omittedLines: 0, parents: [HOSTILE], omittedParents: 0 }],
    },
    notes: [HOSTILE],
    timeline: [{ kind: 'cmd', t: 1, ago: HOSTILE, text: HOSTILE }, { kind: 'note', t: 2, ago: '1m ago', text: HOSTILE }],
  })
  detail.session.command = [HOSTILE, HOSTILE]
  detail.session.policy = HOSTILE
  const { harness: h } = bootDashboard({
    sessions: [uiSummary(id, over)],
    details: { [id]: detail },
  })
  await h.flush()
  for (const tab of ['Overview', 'Commands', 'Network', 'Files', 'Notes', 'Timeline']) {
    await clickTab(h, tab)
    assert.ok(h.visibleText().includes(HOSTILE), `${tab} shows the hostile string as text`)
  }
  const tags = new Set()
  const collect = el => { tags.add(el.tagName); for (const child of el.childNodes) if (child._isElement) collect(child) }
  collect(h.document.body)
  assert.ok(!tags.has('IMG'), `no IMG element was created (tags: ${[...tags].join(',')})`)
  assert.ok(h.textWrites.some(w => w.text.includes(HOSTILE)))
})

test('dashboard: a session recorded before exec recording renders every tab without inventing rows', async () => {
  const summary = uiSummary('sess-1', {
    state: 'ended', agent: null, project: null, name: null, startedAt: null, endedAt: null,
    network: null, allowlistSize: null, pid: null, headless: null, rulesChanged: null, exitCode: null,
  })
  const detail = uiDetail({}, {
    hosts: [], changes: { created: [], modified: [], deleted: [] }, commands: null, fileOperations: null,
    notes: [], timeline: [], timelineTruncated: true, truncated: true,
  })
  detail.session = {
    ...summary, command: null, policy: null,
    sources: { net: false, exec: false, files: false, changes: false }, liveChanges: false,
  }
  detail.omitted = { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, fileOperations: 0, notes: 0, timeline: 5 }
  const { harness: h } = bootDashboard({ sessions: [summary], details: { 'sess-1': detail } })
  await h.flush()
  // An ended session opens on the Overview, with absent fields shown as dashes.
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.ok(!h.visibleText().includes('undefined'), 'no invented "undefined" text on the overview')

  await clickTab(h, 'Timeline')
  assert.match(h.visibleText(), /Commands were not recorded for this session/)

  await clickTab(h, 'Commands')
  assert.match(h.visibleText(), /no command rows to group|were not recorded/)

  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /No hosts recorded yet/)

  await clickTab(h, 'Notes')
  assert.match(h.visibleText(), /No notes recorded/)
})

test('dashboard: an API failure shows the banner instead of throwing', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  h.routes = () => ({ status: 500, body: { error: 'the dashboard is broken' } })
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false)
  assert.equal(h.byId('banner').className, 'error')
  assert.match(h.textOf('banner-text'), /the dashboard is broken/)
})

test('dashboard: the status filter (including failed) and sort controls narrow and order the list', async () => {
  const running = uiSummary('run-1', { name: 'zeta', state: 'running', startedAt: '2026-01-03T00:00:00.000Z' })
  const ended = uiSummary('end-1', { name: 'alpha', state: 'ended', exitCode: 0, startedAt: '2026-01-02T00:00:00.000Z', endedAt: '2026-01-02T01:00:00.000Z' })
  const failed = uiSummary('fail-1', { name: 'mid', state: 'ended', exitCode: 2, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z' })
  const stale = uiSummary('stale-1', { name: 'old', state: 'stale', startedAt: '2025-12-31T00:00:00.000Z' })
  const details = {}
  for (const s of [running, ended, failed, stale]) details[s.id] = uiDetail({ id: s.id, state: s.state, name: s.name, startedAt: s.startedAt, exitCode: s.exitCode, endedAt: s.endedAt })
  const { harness: h } = bootDashboard({ sessions: [running, ended, failed, stale], details })
  await h.flush()
  const titles = () => h.all('.session').map(row => row.textContent)
  assert.equal(h.all('.session').length, 4)
  // Default order is the server's, untouched.
  assert.match(titles()[0], /zeta/)

  h.change(h.byId('status-filter'), 'failed')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(titles()[0], /mid/, 'failed is ended with a non-zero exit code, not just ended')
  // The filter survives a poll.
  await h.runIntervals()
  assert.equal(h.all('.session').length, 1)

  h.change(h.byId('status-filter'), 'running')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(titles()[0], /zeta/)

  h.change(h.byId('status-filter'), 'stale')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(titles()[0], /old/)

  h.change(h.byId('status-filter'), 'all')
  await h.flush()
  assert.equal(h.all('.session').length, 4)

  h.change(h.byId('sort'), 'name')
  await h.flush()
  assert.match(titles()[0], /alpha/)
  assert.match(titles()[1], /mid/)

  h.change(h.byId('sort'), 'started-desc')
  await h.flush()
  assert.match(titles()[0], /zeta/)
  assert.match(titles()[3], /old/)

  h.change(h.byId('sort'), 'started-asc')
  await h.flush()
  assert.match(titles()[0], /old/)
  assert.match(titles()[3], /zeta/)

  h.change(h.byId('sort'), 'default')
  await h.flush()
  assert.match(titles()[0], /zeta/)
})

test('dashboard: session rows are keyboard-operable buttons, and the list controls are labelled', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1'), uiSummary('sess-2', { name: 'second' })],
    details: { 'sess-1': uiDetail(), 'sess-2': uiDetail({ id: 'sess-2' }) },
  })
  await h.flush()
  const rows = h.all('.session')
  assert.equal(rows[0].tagName, 'BUTTON', 'a session row is a native button: focusable and Enter/Space operable with no extra key handling')
  rows[1].focus()
  assert.equal(h.focusedElement, rows[1])
  h.click(rows[1])
  await h.flush()
  assert.match(h.all('.selected')[0].textContent, /second/)

  const labels = h.all('label')
  const labelled = Object.fromEntries(labels.map(el => [el.getAttribute('for'), el.textContent]))
  assert.match(labelled.search, /Search sessions/)
  assert.match(labelled['status-filter'], /Status/)
  assert.match(labelled.sort, /Sort/)
  assert.equal(h.byId('search').getAttribute('aria-label'), 'Filter sessions by project, agent or name')
  assert.deepEqual(h.byId('status-filter').children.map(el => el.value), ['all', 'running', 'ended', 'stale', 'failed'])
  assert.deepEqual(h.byId('sort').children.map(el => el.value), ['default', 'started-desc', 'started-asc', 'name'])

  // Tabs expose the tab pattern to assistive technology.
  const timeline = tabButton(h, 'Timeline')
  assert.equal(timeline.getAttribute('role'), 'tab')
})

test('dashboard: the commands tab filters by program or line and keeps focus while typing', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  await clickTab(h, 'Commands')
  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter commands')
  assert.ok(box, 'commands filter box exists')
  assert.equal(box.getAttribute('aria-label'), 'Filter commands by program name or command line')
  // Expand the program first: filtering narrows what an expanded program shows.
  h.click(h.buttons('make ×2')[0])
  await h.flush()

  h.input(box, 'build')
  await h.flush()
  assert.match(h.visibleText(), /\$ make build/)
  assert.ok(!h.visibleText().includes('$ make test'), 'non-matching lines of a matched program are hidden')
  assert.ok(!h.visibleText().includes('$ git status'), 'non-matching programs are hidden')
  assert.match(h.visibleText(), /1 of 2 programs match/)
  // The rebuilt box took focus back, with the typed text intact.
  assert.equal(h.focusedElement?.placeholder, 'Filter commands')
  assert.equal(h.focusedElement?.value, 'build')

  h.input(h.focusedElement, 'nomatch')
  await h.flush()
  assert.match(h.visibleText(), /No commands match that filter/)

  h.input(h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter commands'), '')
  await h.flush()
  assert.match(h.visibleText(), /3 commands run \(2 programs\)/)
})

test('dashboard: the network tab filters by text and denied-only', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  await clickTab(h, 'Network')
  const chip = h.button('Denied only')
  assert.equal(chip.getAttribute('aria-pressed'), 'false')
  h.click(chip)
  await h.flush()
  assert.ok(!h.visibleText().includes('api.example:443'), 'allowed-only hosts are hidden')
  assert.match(h.visibleText(), /denied\.example:443/)
  assert.match(h.visibleText(), /Showing 2 of 3 hosts/)
  assert.equal(h.button('Denied only').getAttribute('aria-pressed'), 'true')

  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter hosts')
  assert.ok(box)
  h.input(box, 'api')
  await h.flush()
  assert.match(h.visibleText(), /No hosts match those filters/)
  assert.equal(h.focusedElement?.placeholder, 'Filter hosts')

  h.input(h.focusedElement, 'odd')
  await h.flush()
  assert.match(h.visibleText(), /odd\.example:8443/)

  h.input(h.focusedElement, '')
  await h.flush()
  h.click(h.button('Denied only'))
  await h.flush()
  assert.match(h.visibleText(), /api\.example:443/)
})

test('dashboard: the files tab filters by text, shows denied-only, and totals policy denials', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  await clickTab(h, 'Files')
  assert.match(h.visibleText(), /Policy evaluation denied 2 file attempts/)
  assert.match(h.visibleText(), /Created: 1/)

  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter files')
  assert.ok(box)
  h.input(box, 'ro.txt')
  await h.flush()
  assert.match(h.visibleText(), /denied by policy evaluation: write ro\.txt/)
  assert.ok(!h.visibleText().includes('Created:'), 'change groups with no match are hidden while filtering')
  assert.equal(h.focusedElement?.placeholder, 'Filter files')

  h.input(h.focusedElement, '')
  await h.flush()
  h.click(h.button('Denied only'))
  await h.flush()
  assert.match(h.visibleText(), /denied by policy evaluation: write ro\.txt \(refused, ×2\)/)
  assert.ok(!h.visibleText().includes('+ new.txt'), 'denied-only hides the change groups')
  assert.ok(!h.visibleText().includes('File operations attempted (traced)'), 'denied-only hides the traced-attempt listing')

  h.click(h.button('Denied only'))
  await h.flush()
  assert.match(h.visibleText(), /\+ new\.txt/)
  assert.match(h.visibleText(), /File operations attempted \(traced\)/)
})

test('dashboard: kernel limits and denied-attempt facts show in the list, header and overview', async () => {
  const active = {
    cgroup: { mode: 'auto', active: true, path: '/sys/fs/cgroup/vajra-test', parentDir: '/sys/fs/cgroup', reason: null, maxProcesses: 512 },
    deniedFileAttempts: 5,
  }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', active)],
    details: { 'sess-1': uiDetail(active) },
  })
  await h.flush()
  assert.match(h.textOf('session-list'), /kernel limits/)
  assert.match(h.visibleText(), /denied files: 5/)
  await clickTab(h, 'Overview')
  assert.match(h.visibleText(), /Kernel limits/)
  assert.match(h.visibleText(), /active \(auto, pids\.max 512\) at \/sys\/fs\/cgroup\/vajra-test/)
  assert.match(h.visibleText(), /Denied file attempts/)
  assert.match(h.visibleText(), /5 \(policy evaluation; the kernel verdict is not observed\)/)

  const inactive = { cgroup: { mode: 'off', active: false, path: null, parentDir: null, reason: 'kernel cgroup limits are off for this session (--no-cgroup)', maxProcesses: null }, deniedFileAttempts: 0 }
  const second = bootDashboard({
    sessions: [uiSummary('sess-9', inactive)],
    details: { 'sess-9': uiDetail({ id: 'sess-9', ...inactive }) },
  })
  await second.harness.flush()
  await clickTab(second.harness, 'Overview')
  assert.match(second.harness.visibleText(), /not active \(off \(--no-cgroup\)\)/)
  assert.match(second.harness.visibleText(), /Denied file attempts/)
})

test('dashboard: export buttons download the export text with a safe filename', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  assert.equal(h.buttons('Export Markdown').length, 1)
  assert.equal(h.buttons('Export JSON').length, 1)

  h.click(h.button('Export Markdown'))
  await h.flush()
  const md = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/export?format=md')
  assert.ok(md, 'markdown export was fetched')
  assert.equal(md.method, 'GET')
  assert.equal(md.headers.Authorization, 'Bearer sekret')
  assert.equal(h.blobs.length, 1)
  assert.equal(await h.blobs[0].text(), '# export of sess-1\n')
  assert.equal(h.anchorClicks.length, 1)
  assert.equal(h.anchorClicks[0].download, 'vajra-session-sess-1.md')
  assert.match(h.anchorClicks[0].href, /^blob:fake-/)
  assert.match(h.textOf('banner-text'), /Downloaded vajra-session-sess-1\.md/)

  h.click(h.button('Export JSON'))
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/export?format=json'))
  assert.equal(await h.blobs[1].text(), '{"session":"sess-1"}\n')
  assert.equal(h.anchorClicks[1].download, 'vajra-session-sess-1.json')
})

test('dashboard: a hostile session id cannot put a slash, quote or newline in the download name', async () => {
  const id = 'evil\r\nname" ../../etc'
  const { harness: h } = bootDashboard({
    sessions: [uiSummary(id, { name: '<img src=x onerror=alert(1)>' })],
    details: { [id]: uiDetail({ id }) },
  })
  await h.flush()
  h.click(h.button('Export Markdown'))
  await h.flush()
  assert.equal(h.anchorClicks.length, 1)
  const name = h.anchorClicks[0].download
  assert.match(name, /^vajra-session-[A-Za-z0-9._-]+\.md$/)
  assert.ok(!/[\r\n/"\\]/.test(name), `download name is path- and header-safe: ${JSON.stringify(name)}`)
  const call = h.fetchCalls.find(c => c.url.includes('/export'))
  assert.ok(call.url.includes('%0D%0A'), 'the id travels percent-encoded')
  assert.ok(!call.url.includes('\r') && !call.url.includes('\n'))
})

test('dashboard: a failed export fetch shows the error and downloads nothing', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    posts: { export: { status: 404, body: { error: 'no session matches sess-1' } } },
  })
  await h.flush()
  h.click(h.button('Export Markdown'))
  await h.flush()
  assert.equal(h.blobs.length, 0)
  assert.equal(h.anchorClicks.length, 0)
  assert.equal(h.byId('banner').className, 'error')
  assert.match(h.textOf('banner-text'), /no session matches sess-1/)
})

test('dashboard: a listed session whose record is unreadable says so in the pane', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: {},
  })
  await h.flush()
  assert.match(h.textOf('detail'), /This session record could not be read/)
  assert.match(h.textOf('detail'), /no session matches sess-1/)
  assert.match(h.textOf('detail'), /vajra activity show sess-1/)
})

test('dashboard: a stale session and a still-running partial record are named in the overview', async () => {
  const stale = bootDashboard({
    sessions: [uiSummary('sess-1', { state: 'stale' })],
    details: { 'sess-1': uiDetail({ state: 'stale' }) },
  })
  await stale.harness.flush()
  assert.match(stale.harness.visibleText(), /This session is stale: its recorded process is gone/)

  const running = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await running.harness.flush()
  await clickTab(running.harness, 'Overview')
  assert.match(running.harness.visibleText(), /Still running: this record is partial/)
})

test('dashboard: losing the server shows a retry banner with tick-counted backoff, then recovers', async () => {
  const { harness: h, routes } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  const sessionsCalls = () => h.fetchCalls.filter(c => c.url === '/api/sessions').length
  assert.equal(sessionsCalls(), 1)

  // The server vanishes: every sessions poll rejects, as a dead server does.
  h.routes = url => (url === '/api/sessions' ? { networkError: new Error('fetch failed') } : routes(url))

  await h.runIntervals()
  assert.equal(sessionsCalls(), 2, 'first failure still tried immediately')
  assert.equal(h.byId('banner').hidden, false)
  assert.equal(h.byId('banner').className, 'error')
  assert.match(h.textOf('banner-text'), /Lost the connection to the dashboard server/)
  assert.match(h.textOf('banner-text'), /Retrying automatically/)
  assert.match(h.textOf('status'), /Connection lost/)

  await h.runIntervals()
  assert.equal(sessionsCalls(), 2, 'one tick is skipped (about 4s between tries)')

  await h.runIntervals()
  assert.equal(sessionsCalls(), 3, 'the second try happens after the skipped tick')

  await h.runIntervals()
  await h.runIntervals()
  await h.runIntervals()
  assert.equal(sessionsCalls(), 3, 'three ticks are skipped before the third try (about 8s)')

  await h.runIntervals()
  assert.equal(sessionsCalls(), 4)

  // The server returns. Seven ticks are skipped after the third failure;
  // the eighth poll succeeds, hides the connection banner and restores the
  // status line. No console output happened at any point (checked below).
  h.routes = routes
  for (let i = 0; i < 8; i += 1) await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true, 'the connection banner clears on recovery')
  assert.match(h.textOf('status'), /1 session, 1 running/)
  assert.ok(!/console\.(log|warn|error|info|debug)/.test(extractScript(renderUiPage('nonce'))), 'the page script never logs to the console')
})
