import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FakePageHarness, extractScript } from './support/fake-dom.mjs'

// Pages run in node:vm over a fake DOM that throws on anything it does not provide, and async page failures are collected by the harness flush, so a typo'd field fails a test rather than silently showing nothing.

const dist = join(import.meta.dirname, '..', 'dist')
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)

const HOSTILE = '<img src=x onerror=alert(1)>.example'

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

function uiSummary(id, overrides = {}) {
  return {
    id,
    state: 'running',
    agent: 'claude',
    command: ['claude'],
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
    draft: null,
    problem: null,
    denials: [],
    applied: { mode: 'restricted', presets: [], allow: [], effective: [] },
    pending: null,
    git: 'read-only',
    overload: null,
    confirm: { open: 'switching to open text', restricted: 'switching to restricted text' },
    ...overrides,
  }
}

function bootDashboard({ sessions, details = {}, control = null, posts = {}, statuses = null, networks = null, lists = null, rules = null, finds = null, confirm = () => true } = {}) {
  const isErrorShape = value => value !== null && typeof value === 'object' && 'status' in value && 'body' in value
  const controlFor = id => {
    const value = typeof control === 'function' ? control(id) : control?.[id] ?? uiControl()
    return value ?? { status: 409, body: { error: 'no control socket' } }
  }
  const pickOverride = (source, id) => (typeof source === 'function' ? source(id) : source?.[id])
  const statusFor = id => {
    const base = controlFor(id)
    if (isErrorShape(base)) return base
    const build = override => {
      if (isErrorShape(override)) return override
      return {
        project: '/tmp/proj',
        git: base.git ?? 'read-only',
        pending: (base.change?.kind ?? 'none') !== 'none',
        change: base.change ?? { kind: 'none', reasons: [], added: [] },
        preview: base.preview ?? null,
        draft: base.draft ?? null,
        agent: 'claude',
        problem: base.problem ?? null,
        overload: base.overload ?? null,
        ...(override ?? {}),
      }
    }
    const override = pickOverride(statuses, id)
    return override && typeof override.then === 'function' ? override.then(build) : build(override)
  }
  const networkFor = id => {
    const base = controlFor(id)
    if (isErrorShape(base)) return base
    const build = override => {
      if (isErrorShape(override)) return override
      return {
        applied: base.applied ?? null,
        pending: base.pending ?? base.applied ?? null,
        problem: null,
        denials: base.denials ?? [],
        confirm: base.confirm ?? { open: 'switching to open text', restricted: 'switching to restricted text' },
        ...(override ?? {}),
      }
    }
    const override = pickOverride(networks, id)
    return override && typeof override.then === 'function' ? override.then(build) : build(override)
  }
  const defaultList = path => {
    if (path === 'src') {
      return { entries: [listEntry({ name: 'in.txt', path: 'src/in.txt', rights: { read: true, write: false, delete: false, create: false } })], read: true }
    }
    if (path === '') {
      return {
        entries: [
          listEntry({ rights: { read: true, write: false, delete: false, create: false } }),
          listEntry({ name: 'src', path: 'src', isDir: true, expandable: true, rights: { read: true, write: true, delete: true, create: false } }),
        ],
        create: true,
        read: true,
      }
    }
    return { entries: [], read: true }
  }
  const listFor = (id, path) => {
    if (typeof lists === 'function') return lists(id, path)
    return lists?.[`${id}:${path}`] ?? lists?.[path] ?? defaultList(path)
  }
  const rulesFor = id => {
    if (typeof rules === 'function') return rules(id)
    const found = rules?.[id]
    if (found !== undefined) return found
    return { default: { read: true, write: false, delete: false, create: true }, rules: [] }
  }
  const routes = url => {
    if (url === '/api/login') return { ok: true, secret: 'login-secret' }
    if (url === '/api/dashboard/stop') {
      const value = posts.dashboardStop
      return typeof value === 'function' ? value() : value ?? { ok: true }
    }
    if (url === '/api/sessions') return { sessions: sessions ?? [] }
    let m = url.match(/^\/api\/sessions\/([^/]+)\/control\/status$/)
    if (m) return statusFor(decodeURIComponent(m[1]))
    if (/^\/api\/sessions\/[^/]+\/control\/delegation$/.test(url)) return posts.delegation ?? { ok: true }
    if (/^\/api\/sessions\/[^/]+\/control\/helper-stop$/.test(url)) return { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/network$/)
    if (m) return networkFor(decodeURIComponent(m[1]))
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/network\/allow-denied$/)
    if (m) return typeof posts.networkAllowDenied === 'function' ? posts.networkAllowDenied(decodeURIComponent(m[1])) : posts.networkAllowDenied ?? { ok: true, live: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/network\/allow$/)
    if (m) return typeof posts.networkAllow === 'function' ? posts.networkAllow(decodeURIComponent(m[1])) : posts.networkAllow ?? { ok: true, live: false }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/network\/mode$/)
    if (m) return typeof posts.networkMode === 'function' ? posts.networkMode(decodeURIComponent(m[1])) : posts.networkMode ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/draft\/rights$/)
    if (m) return typeof posts.draftRights === 'function' ? posts.draftRights(decodeURIComponent(m[1])) : posts.draftRights ?? posts.rights ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/draft\/allow-denied$/)
    if (m) return typeof posts.draftAllowDenied === 'function' ? posts.draftAllowDenied(decodeURIComponent(m[1])) : posts.draftAllowDenied ?? { ok: true, staged: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/draft\/git$/)
    if (m) return typeof posts.draftGit === 'function' ? posts.draftGit(decodeURIComponent(m[1])) : posts.draftGit ?? posts.git ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/draft\/save$/)
    if (m) return typeof posts.draftSave === 'function' ? posts.draftSave(decodeURIComponent(m[1])) : posts.draftSave ?? { ok: true, saved: true, restarted: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/draft\/discard$/)
    if (m) return typeof posts.draftDiscard === 'function' ? posts.draftDiscard(decodeURIComponent(m[1])) : posts.draftDiscard ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/rights$/)
    if (m) return typeof posts.rights === 'function' ? posts.rights(decodeURIComponent(m[1])) : posts.rights ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/git$/)
    if (m) return typeof posts.git === 'function' ? posts.git(decodeURIComponent(m[1])) : posts.git ?? { ok: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/list(?:\?(.*))?$/)
    if (m) {
      const path = new URLSearchParams(m[2] ?? '').get('path') ?? ''
      return listFor(decodeURIComponent(m[1]), path)
    }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/find\?q=(.*)$/)
    if (m) return typeof finds === 'function' ? finds(decodeURIComponent(m[1]), decodeURIComponent(m[2])) : { matches: [], folders: {}, truncated: false }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/rules$/)
    if (m) return rulesFor(decodeURIComponent(m[1]))
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/allow$/)
    if (m) return typeof posts.allow === 'function' ? posts.allow(decodeURIComponent(m[1])) : posts.allow ?? { ok: true, live: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/settings$/)
    // A function route is handed the request itself, so a fixture can answer a read and a change differently.
    if (m) return (_url, call) => (typeof posts.settings === 'function' ? posts.settings(decodeURIComponent(m[1]), call) : posts.settings ?? { settings: [], pendingRestart: false })
    m = url.match(/^\/api\/sessions\/([^/]+)\/defaults$/)
    if (m) return (_url, call) => (typeof posts.defaults === 'function' ? posts.defaults(decodeURIComponent(m[1]), call) : posts.defaults ?? { ok: true })
    m = url.match(/^\/api\/sessions\/([^/]+)\/control\/apply$/)
    if (m) return typeof posts.apply === 'function' ? posts.apply(decodeURIComponent(m[1])) : posts.apply ?? { ok: true, restarted: false, live: true }
    m = url.match(/^\/api\/sessions\/([^/]+)\/control$/)
    if (m) return controlFor(decodeURIComponent(m[1]))
    m = url.match(/^\/api\/sessions\/([^/]+)\/export(?:\?.*)?$/)
    if (m) {
      if (posts.export !== undefined) return posts.export
      const id = decodeURIComponent(m[1])
      const format = url.includes('format=json') ? 'json' : 'md'
      return { status: 200, text: format === 'json' ? `{"session":"${id}"}\n` : `# export of ${id}\n` }
    }
    m = url.match(/^\/api\/sessions\/([^/]+)\/remove$/)
    if (m) {
      if (typeof posts.remove === 'function') return posts.remove(decodeURIComponent(m[1]))
      return posts.remove ?? { ok: true, message: 'removed the session' }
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
  const harness = new FakePageHarness(renderUiPage('nonce'), { routes, hash: '#token=sekret', confirm })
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

async function openMore(h) {
  h.click(h.byId('session-more'))
  await h.flush()
}

test('dashboard: zero sessions shows the empty state', async () => {
  const { harness: h } = bootDashboard({ sessions: [] })
  await h.flush()
  assert.match(h.textOf('session-list'), /No sessions yet\. Run vajra in a project folder/)
  assert.equal(h.byId('status').hidden, true, 'no running pill when nothing runs')
  assert.match(h.textOf('detail'), /No sessions yet\./)
  assert.match(h.textOf('detail'), /Vajra runs a coding agent/)
  assert.match(h.textOf('detail'), /run vajra in a project folder/)
  assert.match(h.textOf('session-list'), /vajra run -- <command>/)
  assert.match(h.textOf('session-list'), /vajra claude/)
})

test('dashboard: one running session defaults to Overview and renders every tab', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { name: 'my session' })],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()

  assert.equal(h.textOf('status'), '1 running')
  assert.equal(h.byId('status').hidden, false)
  assert.match(h.textOf('session-list'), /my session/)
  assert.match(h.textOf('session-list'), /running/)
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.deepEqual(h.byId('tabs').children.map(el => el.textContent), ['Overview', 'Files', 'Network', 'Activity', 'Settings'])
  assert.match(h.visibleText(), /What the agent can do/)
  assert.match(h.visibleText(), /What happened/)
  assert.match(h.visibleText(), /3 files changed \(1 created, 1 modified, 1 deleted\)/)
  assert.match(h.visibleText(), /3 commands run/)
  assert.match(h.visibleText(), /1 host reached/)
  assert.match(h.visibleText(), /claude --resume abc/)
  assert.match(h.visibleText(), /halfway there/, 'notes sit under Technical notes on the overview')

  await clickTab(h, 'Activity')
  assert.equal(tabButton(h, 'Activity').className, 'tab active')
  assert.match(h.visibleText(), /make test/)
  assert.match(h.visibleText(), /api\.example:443 allowed/)
  assert.match(h.visibleText(), /created new\.txt/)
  assert.match(h.visibleText(), /Files changed so far/)
  assert.ok(!h.visibleText().includes('started looking'), 'notes are hidden by default in the timeline')
  h.click(h.button('Notes'))
  await h.flush()
  assert.match(h.visibleText(), /started looking/, 'the Notes chip shows notes')

  h.click(h.button('By program'))
  await h.flush()
  assert.match(h.visibleText(), /3 commands run \(2 programs\)/)
  assert.match(h.visibleText(), /make ×2/)
  assert.match(h.visibleText(), /last run 1 min ago/)
  assert.ok(!h.visibleText().includes('under sh'), 'parent pids are hidden')
  h.click(h.buttons('make ×2')[0])
  await h.flush()
  assert.match(h.visibleText(), /\$ make test/)
  assert.match(h.visibleText(), /\$ make build/)

  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /api\.example:443/)
  assert.match(h.visibleText(), /denied\.example:443/)
  assert.match(h.visibleText(), /refused 1 time/)
  assert.match(h.visibleText(), /Blocked hosts/)
  assert.match(h.visibleText(), /vajra config set claude network\.allow denied\.example:443/)
  assert.match(h.visibleText(), /not a valid host:443 name/)
  assert.ok(h.buttons('Allow now').length === 1, 'only the offerable refused host gets Allow now')
  const commandDetails = h.all('details').find(el => el.className === 'blocked-more')
  assert.equal(commandDetails.open, false, 'the per-project command sits in a collapsed row')

  const copy = h.buttons('Copy')[0]
  h.click(copy)
  await h.flush()
  assert.deepEqual(h.clipboardWrites, ['vajra config set claude network.allow denied.example:443'])
  assert.equal(copy.textContent, 'Copied')

  await clickTab(h, 'Files')
  assert.match(h.visibleText(), /Created: 1/)
  assert.match(h.visibleText(), /\+ new\.txt/)
  assert.match(h.visibleText(), /Changed files/)
  assert.match(h.visibleText(), /not in view: secret\.txt/)
  assert.match(h.visibleText(), /Blocked attempts/)
  assert.match(h.visibleText(), /write ro\.txt \(refused, ×2\)/)
  assert.match(h.visibleText(), /add "write": true to "ro\.txt"/)
  assert.match(h.visibleText(), /vajra why ro\.txt/)
})

test('dashboard: Overview is the default tab with plain cards, plain times, no ISO timestamp and collapsed Technical notes', async () => {
  const startedAt = new Date().toISOString()
  const summary = uiSummary('sess-1', { startedAt, age: '12m', network: 'restricted', allowlistSize: 8, deniedFileAttempts: 0 })
  const detail = uiDetail({ startedAt, age: '12m', network: 'restricted', allowlistSize: 8, deniedFileAttempts: 0 }, {
    hosts: [],
    changes: { created: [], modified: [], deleted: [] },
    commands: { total: 0, lines: [], programs: [] },
    notes: ['the before/after comparison covers only the parts of the project this session could write'],
  })
  const { harness: h } = bootDashboard({
    sessions: [summary],
    details: { 'sess-1': detail },
    control: { 'sess-1': uiControl({ git: 'commit' }) },
    rules: {
      'sess-1': {
        default: { read: true, write: false, delete: false, create: false },
        rules: [
          { path: 'src', isDir: true, rights: { read: true, write: true, delete: false, create: false } },
          { path: 'secrets', isDir: true, rights: { read: false, write: false, delete: false, create: false } },
        ],
      },
    },
  })
  await h.flush()
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  const text = h.visibleText()
  assert.match(text, /What the agent can do/)
  assert.match(text, /Edit: src\/ · Hidden: secrets\/ · everything else read only/)
  assert.match(text, /Restricted: 8 allowed hosts/)
  assert.match(text, /Git\ncan commit/)
  assert.match(text, /Nothing blocked\./)
  assert.match(text, /No files changed\./)
  assert.match(text, /No commands run yet\./)
  assert.match(text, /No hosts reached yet\./)
  assert.match(text, /Started today \d{2}:\d{2} \(12 min ago\)\./)
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(text), 'no ISO timestamp appears on the Overview')
  assert.ok(!text.includes('allowlist'), 'no allowlist jargon')
  assert.ok(!text.includes('policy evaluation'), 'no policy jargon')
  const tech = h.all('details').find(el => el.className.includes('technical-notes'))
  assert.ok(tech, 'Technical notes is a details element')
  assert.equal(tech.open, false, 'Technical notes starts collapsed')
  assert.equal(tech.children[0].textContent, 'Technical notes')
  assert.ok(tech.textContent.includes('the before/after comparison'))
  assert.ok(h.fetchCalls.some(call => call.url === '/api/sessions/sess-1/control/rules'), 'the cards reuse the Files rules answer')
  const rows = h.all('.overview-row')
  assert.equal(rows.length, 3, 'Files, Network and Git each link to their tab')
  assert.ok(rows.every(el => el.tagName === 'BUTTON'))
  h.click(rows.find(el => el.textContent.startsWith('Network')))
  await h.flush()
  assert.equal(tabButton(h, 'Network').className, 'tab active')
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
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.equal(h.buttons('Restart session').length, 0)
  assert.ok(h.buttons('Stop session').length === 1)
  assert.match(h.button('Stop session').title, /stopping it reports that its process is already gone/)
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
  assert.match(h.visibleText(), /pending rules differ from the ones it is running with/)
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

  h.click(h.button('Stop session'))
  await h.flush()
  assert.match(h.visibleText(), new RegExp(`Stop session sess-1\\?`))
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/stop')), 'nothing posted before confirming')

  h.click(h.button('Cancel'))
  await h.flush()
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/stop')))
  assert.ok(h.buttons('Stop session').length === 1)

  h.click(h.button('Stop session'))
  await h.flush()
  h.click(h.button('Yes, stop it'))
  await h.flush()
  const stop = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/stop')
  assert.ok(stop, 'stop was posted after confirming')
  assert.deepEqual(stop.body, {})
  assert.match(h.textOf('banner-text'), /stopped the session/)
})

test('dashboard: the Stop dashboard button asks in-page, tells running sessions keep running, then replaces the page and stops polling', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  const headerButton = h.button('Stop dashboard')
  assert.equal(headerButton.className, 'secondary')
  assert.equal(h.confirmCalls.length, 0, 'no window.confirm before clicking')

  h.click(headerButton)
  await h.flush()
  assert.match(h.visibleText(), /Stop the dashboard\? Running sessions keep running; start it again with vajra ui\./)
  assert.equal(h.confirmCalls.length, 0, 'the confirmation is in-page, not window.confirm')
  assert.ok(!h.fetchCalls.some(call => call.url === '/api/dashboard/stop'), 'nothing posted before confirming')

  h.click(h.button('Cancel'))
  await h.flush()
  assert.equal(h.buttons('Yes, stop dashboard').length, 0, 'cancel closes the confirmation')
  assert.equal(h.buttons('Stop dashboard').length, 1)
  assert.ok(!h.fetchCalls.some(call => call.url === '/api/dashboard/stop'), 'cancel posted nothing')

  h.click(h.button('Stop dashboard'))
  await h.flush()
  h.click(h.button('Yes, stop dashboard'))
  await h.flush()
  const stop = h.fetchCalls.find(call => call.url === '/api/dashboard/stop')
  assert.ok(stop, 'the stop was posted after confirming')
  assert.equal(stop.method, 'POST')
  assert.deepEqual(stop.body, {})
  assert.equal(stop.headers['X-Vajra-Dashboard-Secret'], 'login-secret')
  assert.equal(stop.headers.Authorization, undefined, 'the stop route was called with the access token instead of the login pair')
  assert.match(h.visibleText(), /Vajra dashboard stopped/)
  assert.match(h.visibleText(), /Running sessions keep running\. Start it again with:/)
  assert.ok(!h.visibleText().includes('Loading'), 'the old page is gone')
  // The restart command is copyable from the stopped page, with no server left to answer.
  const copy = h.button('Copy')
  h.click(copy)
  await h.flush()
  assert.deepEqual(h.clipboardWrites, ['vajra ui'])
  assert.equal(copy.textContent, 'Copied')

  const callsAtStop = h.fetchCalls.length
  await h.runIntervals()
  assert.equal(h.fetchCalls.length, callsAtStop, 'polling kept going after the dashboard stopped')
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

  const rows = h.all('.session')
  h.click(rows[1])
  await h.flush()
  assert.equal(h.all('.selected').length, 1)
  await clickTab(h, 'Files')

  h.input(h.byId('search'), 'alpha')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(h.textOf('session-list'), /alpha work/)
  assert.ok(!h.textOf('session-list').includes('beta work'))

  await h.runIntervals()
  assert.equal(tabButton(h, 'Files').className, 'tab active')
  assert.match(h.visibleText(), /Created: 1/)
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
  await clickTab(h, 'Activity')
  assert.equal(tabButton(h, 'Activity').className, 'tab active')
  const chip = label => h.all('.toggle-chip').find(el => el.textContent === label)
  assert.equal(chip('Notes').getAttribute('aria-pressed'), 'false', 'notes are off by default')
  assert.ok(!h.visibleText().includes('started looking'), 'notes are hidden by default')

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

  h.input(boxAfter, '')
  await h.flush()
  h.click(chip('Notes'))
  await h.flush()
  assert.equal(chip('Notes').getAttribute('aria-pressed'), 'true', 'the chip reports it is on')
  assert.match(h.visibleText(), /started looking/, 'the Notes chip shows notes')
  h.click(chip('Notes'))
  await h.flush()
  assert.ok(!h.visibleText().includes('started looking'), 'toggling Notes again hides them')
})

test('dashboard: timeline chips show pressed state, hide notes and shell startup lines until toggled, and use plain clock times', async () => {
  const now = Date.now()
  const minute = 60_000
  const detail = uiDetail({}, {
    timeline: [
      { kind: 'file', t: null, ago: 'so far', text: 'created new.txt' },
      { kind: 'cmd', t: now, ago: '1m ago', text: '/bin/bash --noprofile --norc' },
      { kind: 'cmd', t: now - minute, ago: '2m ago', text: 'make test' },
      { kind: 'net', t: now - 2 * minute, ago: '3m ago', text: 'api.example:443 allowed' },
      { kind: 'note', t: now - 3 * minute, ago: '4m ago', text: 'a private note' },
    ],
  })
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': detail } })
  await h.flush()
  await clickTab(h, 'Activity')
  const chip = label => h.all('.toggle-chip').find(el => el.textContent === label)
  assert.deepEqual(['Commands', 'Network', 'Files', 'Notes', 'Shell startup'].map(label => chip(label).getAttribute('aria-pressed')), ['true', 'true', 'true', 'false', 'false'])
  assert.equal(chip('Timeline').getAttribute('aria-pressed'), 'true')
  assert.equal(chip('By program').getAttribute('aria-pressed'), 'false')
  assert.ok(!h.visibleText().includes('/bin/bash --noprofile --norc'), 'the shell startup line is hidden by default')
  assert.ok(!h.visibleText().includes('a private note'), 'notes are hidden by default')
  assert.match(h.visibleText(), /make test/)

  const makeRow = h.all('.timeline-row').find(el => el.textContent.includes('make test'))
  const timeEl = makeRow.children[0]
  assert.match(timeEl.textContent, /^\d{2}:\d{2}$/, 'rows show a clock time')
  assert.match(timeEl.title, /min ago$/, 'the relative time is in the title')
  assert.ok(h.all('.timeline-day').length >= 1, 'days group rows')
  assert.ok(h.all('.timeline-minute').some(el => /^\d{2}:\d{2}$/.test(el.textContent)), 'minutes group rows')

  h.click(chip('Shell startup'))
  await h.flush()
  assert.equal(chip('Shell startup').getAttribute('aria-pressed'), 'true')
  assert.match(h.visibleText(), /\/bin\/bash --noprofile --norc/)
  h.click(chip('Notes'))
  await h.flush()
  assert.equal(chip('Notes').getAttribute('aria-pressed'), 'true')
  assert.match(h.visibleText(), /a private note/)
  h.click(chip('Commands'))
  await h.flush()
  assert.equal(chip('Commands').getAttribute('aria-pressed'), 'false')
  assert.ok(!h.visibleText().includes('make test'), 'turning Commands off hides command rows')
})

test('dashboard: empty activity views say what will appear there in plain words', async () => {
  const detail = uiDetail({}, {
    commands: { total: 0, lines: [], programs: [] },
    timeline: [],
    hosts: [],
    changes: { created: [], modified: [], deleted: [] },
    notes: [],
  })
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': detail } })
  await h.flush()
  await clickTab(h, 'Activity')
  assert.match(h.visibleText(), /Nothing recorded yet\. Activity appears here as the agent works\./)
  h.click(h.button('By program'))
  await h.flush()
  assert.match(h.visibleText(), /No commands yet\. They appear here as the agent runs them\./)
})

test('dashboard: old timeline and commands tab keys still open Activity', async () => {
  const html = renderUiPage('abc')
  assert.ok(html.includes("if (name === 'timeline') { activityView = 'timeline'; name = 'activity'; }"), 'timeline key maps to Activity')
  assert.ok(html.includes("else if (name === 'commands') { activityView = 'programs'; name = 'activity'; }"), 'commands key maps to Activity by program')
  assert.ok(html.includes("['overview', 'Overview', renderOverview]"), 'Overview is the first tab')
  assert.ok(!html.includes("['timeline', 'Timeline', renderTimeline]") && !html.includes("['commands', 'Commands', renderCommands]"), 'old tab entries are gone')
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
  assert.equal(h.textOf('status'), '1 running')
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
  // The hostile agent name is none of the known agents and the record names a command, so it sits under Commands; switch to reach its detail pane.
  h.click(h.byId('view-commands'))
  await h.flush()
  for (const tab of ['Overview', 'Files', 'Network', 'Activity']) {
    await clickTab(h, tab)
    assert.ok(h.visibleText().includes(HOSTILE), `${tab} shows the hostile string as text`)
  }
  h.click(h.button('By program'))
  await h.flush()
  assert.ok(h.visibleText().includes(HOSTILE), 'Activity by program shows the hostile program as text')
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
  // This old record names an unknown agent and a command, so it sits under Commands rather than the default Sessions view.
  h.click(h.byId('view-commands'))
  await h.flush()
  assert.equal(tabButton(h, 'Overview').className, 'tab active')
  assert.ok(!h.visibleText().includes('undefined'), 'no invented "undefined" text on the overview')

  await clickTab(h, 'Activity')
  assert.match(h.visibleText(), /Commands were not recorded for this session/)
  assert.match(h.visibleText(), /Nothing recorded yet\. Activity appears here as the agent works\./)
  h.click(h.button('By program'))
  await h.flush()
  assert.match(h.visibleText(), /no commands to group|were not recorded/)

  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /No hosts recorded yet/)

  await clickTab(h, 'Overview')
  assert.match(h.visibleText(), /No notes recorded/)
  assert.match(h.visibleText(), /Nothing blocked\./)
  assert.match(h.visibleText(), /No files changed\./)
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

test('dashboard: the status filter (including failed) narrows the list', async () => {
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
  assert.match(titles()[0], /zeta/)

  h.change(h.byId('status-filter'), 'failed')
  await h.flush()
  assert.equal(h.all('.session').length, 1)
  assert.match(titles()[0], /mid/, 'failed is ended with a non-zero exit code, not just ended')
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
  assert.equal(h.byId('search').getAttribute('aria-label'), 'Filter sessions by project, agent, name or command')
  assert.deepEqual(h.byId('status-filter').children.map(el => el.value), ['all', 'running', 'ended', 'stale', 'failed'])

  const activity = tabButton(h, 'Activity')
  assert.equal(activity.getAttribute('role'), 'tab')
})

test('dashboard: the commands view filters by program or line and keeps focus while typing', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  await clickTab(h, 'Activity')
  h.click(h.button('By program'))
  await h.flush()
  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter commands')
  assert.ok(box, 'commands filter box exists')
  assert.equal(box.getAttribute('aria-label'), 'Filter commands by program name or command line')
  h.click(h.buttons('make ×2')[0])
  await h.flush()

  h.input(box, 'build')
  await h.flush()
  assert.match(h.visibleText(), /\$ make build/)
  assert.ok(!h.visibleText().includes('$ make test'), 'non-matching lines of a matched program are hidden')
  assert.ok(!h.visibleText().includes('$ git status'), 'non-matching programs are hidden')
  assert.match(h.visibleText(), /1 of 2 programs match/)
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
  assert.match(h.visibleText(), /Blocked attempts/)
  assert.match(h.visibleText(), /2 blocked attempts \(policy evaluation\)/)
  assert.match(h.visibleText(), /Created: 1/)

  const box = h.document.querySelectorAll('input').find(el => el.placeholder === 'Filter changes')
  assert.ok(box)
  h.input(box, 'ro.txt')
  await h.flush()
  assert.match(h.visibleText(), /write ro\.txt/)
  assert.ok(!h.visibleText().includes('Created:'), 'change groups with no match are hidden while filtering')
  assert.equal(h.focusedElement?.placeholder, 'Filter changes')

  h.input(h.focusedElement, '')
  await h.flush()
  h.click(h.button('Denied only'))
  await h.flush()
  assert.match(h.visibleText(), /write ro\.txt \(refused, ×2\)/)
  assert.ok(!h.visibleText().includes('+ new.txt'), 'denied-only hides the change groups')
  assert.ok(!h.visibleText().includes('Changed files'), 'denied-only hides the changed-files listing')
  assert.equal(h.button('Denied only').getAttribute('aria-pressed'), 'true')

  h.click(h.button('Denied only'))
  await h.flush()
  assert.match(h.visibleText(), /\+ new\.txt/)
  assert.match(h.visibleText(), /Changed files/)
  assert.equal(h.button('Denied only').getAttribute('aria-pressed'), 'false')
})

test('dashboard: Blocked attempts show project-relative paths and hide the system zone under a collapsed System files row', async () => {
  const detail = uiDetail({}, {
    changes: { created: ['/tmp/proj/new.txt'], modified: ['/tmp/proj/src/a.txt'], deleted: [] },
    fileOperations: [
      {
        zone: 'project',
        byOp: { write: ['/tmp/proj/a.txt'] },
        notInView: ['/tmp/proj/secret.txt'],
        denied: [{ path: '/tmp/proj/ro.txt', op: 'write', kind: 'refused', rule: 'the file default gives readable', fix: 'add "write": true; check: vajra why /tmp/proj/ro.txt', count: 2, offerable: false, allowPath: null }],
        omitted: 0,
      },
      { zone: 'system', byOp: { write: ['/dev/tty', '/dev/null'] }, notInView: [], denied: [], omitted: 0 },
    ],
  })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': detail },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const text = h.visibleText()
  assert.match(text, /Changed files/)
  assert.match(text, /\+ new\.txt/)
  assert.match(text, /write a\.txt/)
  assert.match(text, /not in view: secret\.txt/)
  assert.match(text, /Blocked attempts/)
  assert.match(text, /write ro\.txt \(refused, ×2\)/)
  assert.match(text, /add "write": true/)
  assert.ok(!text.includes('/tmp/proj/'), 'recorded project paths are shown relative to the project')
  assert.match(text, /vajra why ro\.txt/, 'the check command uses the project-relative path')

  const system = h.all('details').find(el => el.className === 'system-files')
  assert.ok(system, 'the system zone is a Details row')
  assert.equal(system.querySelector('summary').textContent, 'System files')
  assert.equal(system.open, false, 'System files starts collapsed')
  assert.match(system.textContent, /\/dev\/tty/)
  assert.match(system.textContent, /\/dev\/null/)
  const outside = []
  const visit = node => {
    if (!node || node === system) return
    if (node._isElement) {
      if (node._text && node._text.includes('/dev/tty')) outside.push(node)
      for (const child of node.childNodes) visit(child)
    } else if (node.textContent && node.textContent.includes('/dev/tty')) outside.push(node)
  }
  visit(h.document.body)
  assert.equal(outside.length, 0, '/dev/tty is only inside System files')

  const copy = h.buttons('Copy')[0]
  h.click(copy)
  await h.flush()
  assert.deepEqual(h.clipboardWrites, ['vajra why ro.txt'])
})

test('dashboard: a blocked attempt that can be allowed offers Stage allow, which stages and saves nothing', async () => {
  const detail = uiDetail({}, {
    fileOperations: [{ zone: 'project', byOp: { write: ['ro.txt'] }, notInView: [], denied: [
      { path: 'ro.txt', op: 'write', kind: 'refused', rule: 'the file default gives readable', fix: 'add "write": true', count: 1, offerable: true, allowPath: '/tmp/proj/ro.txt' },
      { path: 'secret.env', op: 'read', kind: 'hidden', rule: 'read: false', fix: 'leave it hidden', count: 1, offerable: false, allowPath: null },
    ], omitted: 0 }],
  })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': detail },
  })
  await h.flush()
  await clickTab(h, 'Files')
  assert.equal(h.buttons('Stage allow').length, 1, 'only the allowables attempt is offered')
  h.click(h.button('Stage allow'))
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/draft/allow-denied')
  assert.ok(post, 'staging went to the draft allow route')
  assert.deepEqual(post.body, { path: '/tmp/proj/ro.txt', op: 'write' })
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/control/draft/save')), 'staging saved nothing')
  assert.match(h.textOf('banner-text'), /Staged an allow for ro\.txt/)
  assert.match(h.textOf('banner-text'), /Nothing is written yet/)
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
  assert.ok(!h.textOf('session-list').includes('kernel limits'), 'the list badges only what needs attention')
  assert.match(h.visibleText(), /5 file attempts were blocked — Review in Files/)
  h.click(h.buttons('5 file attempts were blocked')[0])
  await h.flush()
  assert.equal(tabButton(h, 'Files').className, 'tab active', 'the blocked-files alert opens the Files tab')
  await clickTab(h, 'Overview')
  assert.match(h.visibleText(), /Kernel limits/)
  assert.match(h.visibleText(), /active \(auto, pids\.max 512\) at \/sys\/fs\/cgroup\/vajra-test/)
  assert.match(h.visibleText(), /5 blocked file attempts/)
  assert.ok(!h.visibleText().includes('policy evaluation'), 'the overview uses plain words, not policy jargon')

  const inactive = { cgroup: { mode: 'off', active: false, path: null, parentDir: null, reason: 'kernel cgroup limits are off for this session (--no-cgroup)', maxProcesses: null }, deniedFileAttempts: 0 }
  const second = bootDashboard({
    sessions: [uiSummary('sess-9', inactive)],
    details: { 'sess-9': uiDetail({ id: 'sess-9', ...inactive }) },
  })
  await second.harness.flush()
  await clickTab(second.harness, 'Overview')
  assert.match(second.harness.visibleText(), /not active \(off \(--no-cgroup\)\)/)
  assert.ok(!second.harness.visibleText().includes('blocked file attempts'), 'no failed file attempt is claimed when there are none')
  assert.match(second.harness.visibleText(), /2 refused hosts/)
})

test('dashboard: export buttons download the export text with a safe filename', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  assert.equal(h.buttons('Export Markdown').length, 0, 'exports sit behind the More menu')
  assert.equal(h.buttons('Export JSON').length, 0)
  await openMore(h)
  assert.equal(h.buttons('Export Markdown').length, 1)
  assert.equal(h.buttons('Export JSON').length, 1)

  h.click(h.button('Export Markdown'))
  await h.flush()
  const md = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/export?format=md')
  assert.ok(md, 'markdown export was fetched')
  assert.equal(md.method, 'GET')
  assert.equal(md.headers['X-Vajra-Dashboard-Secret'], 'login-secret')
  assert.equal(md.headers.Authorization, undefined, 'the export sent the access token instead of the login secret')
  const login = h.fetchCalls.find(c => c.url === '/api/login')
  assert.equal(login.headers.Authorization, 'Bearer sekret', 'the fragment token was not exchanged at login')
  assert.equal(h.blobs.length, 1)
  assert.equal(await h.blobs[0].text(), '# export of sess-1\n')
  assert.equal(h.anchorClicks.length, 1)
  assert.equal(h.anchorClicks[0].download, 'vajra-session-sess-1.md')
  assert.match(h.anchorClicks[0].href, /^blob:fake-/)
  assert.match(h.textOf('banner-text'), /Downloaded vajra-session-sess-1\.md/)

  await openMore(h)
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
  await openMore(h)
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
  await openMore(h)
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

  h.routes = routes
  for (let i = 0; i < 8; i += 1) await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true, 'the connection banner clears on recovery')
  assert.equal(h.textOf('status'), '1 running')
  assert.ok(!/console\.(log|warn|error|info|debug)/.test(extractScript(renderUiPage('nonce'))), 'the page script never logs to the console')
})

test('dashboard: there is no Configure link to a second page, and the panel address is never asked for', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  assert.equal(h.buttons('Configure').length, 0, 'the selected session is configured here, not on another page')
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/panel')), 'the dashboard no longer asks for the separate page address')
  await clickTab(h, 'Files')
  assert.match(h.visibleText(), /File permissions/)
  assert.match(h.visibleText(), /Git: read only/)
  assert.equal(h.document.getElementById('git-mode'), null)
  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /Restricted — the agent can reach 0 hosts/)
  assert.match(h.visibleText(), /All traffic/)
})

test('dashboard: a session the dashboard cannot reach is read-only and says why, and an ended one is not asked', async () => {
  const running = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': { status: 409, body: { error: 'this session does not answer on its control socket' } } },
  })
  await running.harness.flush()
  await clickTab(running.harness, 'Files')
  assert.match(running.harness.visibleText(), /cannot reach this session to change its rules: this session does not answer/)
  assert.equal(running.harness.all('input').filter(el => el.type === 'checkbox').length, 0, 'no rights boxes for an unreachable session')
  assert.equal(running.harness.document.getElementById('git-mode'), null, 'no Git selector for an unreachable session')

  const ended = bootDashboard({ sessions: [uiSummary('sess-1', { state: 'ended' })], details: { 'sess-1': uiDetail({ state: 'ended' }) } })
  await ended.harness.flush()
  assert.ok(!ended.harness.fetchCalls.some(call => call.url.includes('/control')), 'an ended session is never asked over its control socket')
  await clickTab(ended.harness, 'Files')
  assert.match(ended.harness.visibleText(), /has ended, so its rules cannot be changed here/)
})

test('dashboard: an alert opens the tab that explains it', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  h.click(h.button('2 hosts refused'))
  await h.flush()
  assert.equal(tabButton(h, 'Network').className, 'tab active')
  assert.match(h.visibleText(), /denied\.example:443/)
})

function removeMenuItemFor(h, id) {
  const found = h.buttons('Remove').filter(el => (el.getAttribute('aria-label') ?? '').startsWith('Remove session') && el.getAttribute('aria-label').includes(id))
  assert.equal(found.length, 1, `one Remove menu item for ${id}`)
  return found[0]
}

function splicingRemove(sessions) {
  return id => {
    const at = sessions.findIndex(session => session.id === id)
    if (at >= 0) sessions.splice(at, 1)
    return { ok: true, message: `Removed session ${id}.` }
  }
}

test('dashboard: Remove lives in the selected session header menu, not on list rows', async () => {
  const { harness: h } = bootDashboard({
    sessions: [
      uiSummary('run-1', { name: 'runner work', state: 'running' }),
      uiSummary('end-1', { name: 'finished work', state: 'ended', exitCode: 2, endedAt: '2026-01-01T00:05:00.000Z' }),
      uiSummary('stale-1', { name: 'stale work', state: 'stale' }),
    ],
    details: {
      'run-1': uiDetail({ id: 'run-1', name: 'runner work' }),
      'end-1': uiDetail({ id: 'end-1', name: 'finished work', state: 'ended' }),
      'stale-1': uiDetail({ id: 'stale-1', name: 'stale work', state: 'stale' }),
    },
  })
  await h.flush()

  // Every list row is only a selection button: no per-row Remove control remains.
  for (const row of h.all('.session')) assert.ok(!row.textContent.includes('Remove'), 'rows carry no Remove button')
  assert.equal(h.buttons('Remove').filter(el => el.textContent === 'Remove').length, 0, 'no bare Remove button in the list')
  const removeAll = h.buttons('Remove all')
  assert.equal(removeAll.length, 1, 'the Earlier heading has one Remove all')
  assert.match(removeAll[0].getAttribute('aria-label'), /Remove all 2 earlier sessions shown/)
  assert.ok(removeAll[0].className.includes('quiet'), 'Remove all is a quiet text button')
  assert.ok(!removeAll[0].className.includes('danger'))

  // The running selected session still opens More for exports, but has no Remove.
  await openMore(h)
  assert.equal(h.buttons('Export Markdown').length, 1)
  assert.equal(h.buttons('Remove').filter(el => (el.getAttribute('aria-label') ?? '').startsWith('Remove session')).length, 0, 'the running session has no Remove item')

  // A finished session offers Remove in its header menu, as a native button with an accessible name.
  h.click(h.all('.session').find(row => row.textContent.includes('finished work')))
  await h.flush()
  await openMore(h)
  const endRemove = removeMenuItemFor(h, 'end-1')
  assert.equal(endRemove.tagName, 'BUTTON', 'Remove is a native button: focusable and keyboard-operable')
  assert.match(endRemove.getAttribute('aria-label'), /Remove session .+\(.+\)/)
  endRemove.focus()
  assert.equal(h.focusedElement, endRemove)

  // A stale session is finished too and gets the same menu item.
  h.click(h.all('.session').find(row => row.textContent.includes('stale work')))
  await h.flush()
  await openMore(h)
  removeMenuItemFor(h, 'stale-1')

  // No button is nested inside another button anywhere on the page.
  const visit = el => {
    if (el.tagName === 'BUTTON') {
      const nested = []
      const walkButtons = node => { for (const child of node.childNodes) if (child._isElement) { if (child.tagName === 'BUTTON') nested.push(child); walkButtons(child) } }
      walkButtons(el)
      assert.equal(nested.length, 0, `button ${JSON.stringify(el.textContent.slice(0, 40))} contains no nested button`)
    }
    for (const child of el.childNodes) if (child._isElement) visit(child)
  }
  visit(h.document.body)
})

test('dashboard: removing one session asks in-page, cancel posts nothing, and confirming removes it and selects another', async () => {
  const sessions = [
    uiSummary('end-1', { name: 'finished work', state: 'ended', exitCode: 1, endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('run-1', { name: 'runner work', state: 'running' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: {
      'end-1': uiDetail({ id: 'end-1', name: 'finished work', state: 'ended' }),
      'run-1': uiDetail({ id: 'run-1', name: 'runner work' }),
    },
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()
  h.click(h.all('.session').find(row => row.textContent.includes('finished work')))
  await h.flush()
  assert.equal(h.all('.selected').length, 1)
  assert.match(h.all('.selected')[0].textContent, /finished work/)

  await openMore(h)
  h.click(removeMenuItemFor(h, 'end-1'))
  await h.flush()
  assert.match(h.visibleText(), /Remove finished work\?/)
  assert.match(h.visibleText(), /record will be deleted and cannot be undone/)
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')), 'nothing posted before confirming')

  h.click(h.button('Cancel'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove it').length, 0, 'cancel closes the confirmation')
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')), 'cancel posted nothing')

  await openMore(h)
  assert.ok(removeMenuItemFor(h, 'end-1'), 'Remove is reachable from the menu again after cancel')
  h.click(removeMenuItemFor(h, 'end-1'))
  await h.flush()
  h.click(h.button('Yes, remove it'))
  await h.flush()
  const post = h.fetchCalls.find(call => call.url === '/api/sessions/end-1/remove')
  assert.ok(post, 'removal was posted after confirming')
  assert.equal(post.method, 'POST')
  assert.deepEqual(post.body, {})
  assert.match(h.textOf('banner-text'), /Removed session end-1\./)
  assert.ok(!h.textOf('session-list').includes('finished work'), 'the removed session leaves the list at once')
  assert.match(h.all('.selected')[0].textContent, /runner work/, 'another session is selected')
  assert.match(h.textOf('detail'), /runner work/)
})

test('dashboard: removing the only session shows the empty state', async () => {
  const sessions = [uiSummary('end-1', { name: 'only work', state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' })]
  const { harness: h } = bootDashboard({
    sessions,
    details: { 'end-1': uiDetail({ id: 'end-1', name: 'only work', state: 'ended' }) },
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()
  await openMore(h)
  h.click(removeMenuItemFor(h, 'end-1'))
  await h.flush()
  h.click(h.button('Yes, remove it'))
  await h.flush()
  assert.match(h.textOf('session-list'), /No sessions yet/)
  assert.match(h.textOf('detail'), /No sessions yet\./)
  assert.match(h.textOf('detail'), /Vajra runs a coding agent/)
  assert.equal(h.all('.session').length, 0)
})

test('dashboard: Remove all with a search filter acts only on the sessions currently shown, and says so', async () => {
  const sessions = [
    uiSummary('run-1', { name: 'runner work', state: 'running' }),
    uiSummary('end-a', { name: 'alpha one', state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('end-b', { name: 'beta two', state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
    uiSummary('stale-a', { name: 'alpha old', state: 'stale' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: {
      'run-1': uiDetail({ id: 'run-1', name: 'runner work' }),
      'end-a': uiDetail({ id: 'end-a', name: 'alpha one', state: 'ended' }),
      'end-b': uiDetail({ id: 'end-b', name: 'beta two', state: 'ended' }),
      'stale-a': uiDetail({ id: 'stale-a', name: 'alpha old', state: 'stale' }),
    },
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()
  h.input(h.byId('search'), 'alpha')
  await h.flush()
  assert.equal(h.all('.session').length, 2, 'only the alpha sessions are shown')

  h.click(h.button('Remove all'))
  await h.flush()
  assert.match(h.visibleText(), /Remove all 2 earlier sessions currently shown\?/)
  assert.match(h.visibleText(), /records will be deleted and cannot be undone/)
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')), 'nothing posted before confirming')

  h.click(h.button('Yes, remove them'))
  await h.flush()
  const removedIds = h.fetchCalls.filter(call => call.url.endsWith('/remove')).map(call => call.url)
  assert.deepEqual(removedIds.sort(), ['/api/sessions/end-a/remove', '/api/sessions/stale-a/remove'], 'only the shown earlier sessions were removed')

  h.input(h.byId('search'), '')
  await h.flush()
  assert.match(h.textOf('session-list'), /beta two/, 'the filtered-out session remains')
  assert.match(h.textOf('session-list'), /runner work/, 'the running session remains')
  assert.ok(!h.textOf('session-list').includes('alpha one'))
})

test('dashboard: Remove all with a status filter acts only on the sessions currently shown', async () => {
  const sessions = [
    uiSummary('run-1', { name: 'runner work', state: 'running' }),
    uiSummary('clean-1', { name: 'clean work', state: 'ended', exitCode: 0, endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('fail-1', { name: 'failed work', state: 'ended', exitCode: 2, endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: {
      'run-1': uiDetail({ id: 'run-1', name: 'runner work' }),
      'clean-1': uiDetail({ id: 'clean-1', name: 'clean work', state: 'ended' }),
      'fail-1': uiDetail({ id: 'fail-1', name: 'failed work', state: 'ended' }),
    },
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()
  h.change(h.byId('status-filter'), 'failed')
  await h.flush()
  assert.equal(h.all('.session').length, 1)

  h.click(h.button('Remove all'))
  await h.flush()
  assert.match(h.visibleText(), /Remove all 1 earlier session currently shown\?/)
  h.click(h.button('Yes, remove them'))
  await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url.endsWith('/remove')).map(call => call.url), ['/api/sessions/fail-1/remove'])

  h.change(h.byId('status-filter'), 'all')
  await h.flush()
  assert.match(h.textOf('session-list'), /clean work/, 'the ended session the filter hid remains')
})

test('dashboard: a removal confirmation survives a poll, for one session and for all', async () => {
  const sessions = [
    uiSummary('end-1', { name: 'first old', state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('end-2', { name: 'second old', state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: {
      'end-1': uiDetail({ id: 'end-1', name: 'first old', state: 'ended' }),
      'end-2': uiDetail({ id: 'end-2', name: 'second old', state: 'ended' }),
    },
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()

  await openMore(h)
  h.click(removeMenuItemFor(h, 'end-1'))
  await h.flush()
  assert.ok(h.buttons('Yes, remove it').length === 1)
  await h.runIntervals()
  assert.ok(h.buttons('Yes, remove it').length === 1, 'the single confirmation survives the poll re-render')
  assert.match(h.visibleText(), /cannot be undone/)
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')))
  h.click(h.button('Cancel'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove it').length, 0)

  h.click(h.button('Remove all'))
  await h.flush()
  assert.match(h.visibleText(), /Remove all 2 earlier sessions\?/)
  await h.runIntervals()
  assert.ok(h.buttons('Yes, remove them').length === 1, 'the Remove-all confirmation survives the poll re-render')
  assert.match(h.visibleText(), /Remove all 2 earlier sessions\?/)
  h.click(h.button('Cancel'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove them').length, 0)
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')), 'cancelling both confirmations posted nothing')
})

function detailsFor(list) {
  const details = {}
  for (const session of list) {
    details[session.id] = uiDetail({
      id: session.id, name: session.name, agent: session.agent, state: session.state,
      headless: session.headless, exitCode: session.exitCode, endedAt: session.endedAt,
    })
  }
  return details
}

function rowTitles(h) {
  return h.all('.title').map(el => el.textContent)
}

test('dashboard: Sessions is the default view, Commands holds one-off runs, and the switch reports counts and running sessions', async () => {
  const sessions = [
    uiSummary('agent-run', { name: 'claude work', agent: 'claude', command: ['claude'], state: 'running' }),
    uiSummary('agent-end', { name: 'opencode work', agent: 'opencode', command: ['opencode'], state: 'ended', exitCode: 0, endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('cmd-run', { name: 'shell@proj', agent: null, command: ['curl', 'https://example.com'], state: 'running' }),
    uiSummary('cmd-end', { name: 'shell@proj', agent: null, command: ['ls', '~/.ssh'], state: 'ended', exitCode: 0, endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()

  assert.deepEqual(rowTitles(h), ['claude work', 'opencode work'], 'only sessions are listed by default')
  assert.ok(!h.textOf('session-list').includes('curl https://example.com'), 'a one-off command is not listed under Sessions')
  assert.ok(!h.textOf('session-list').includes('ls ~/.ssh'), 'a one-off command is not listed under Sessions')
  assert.equal(h.textOf('status'), '2 running', 'the header carries one running pill for every running session')

  const sessionsButton = h.byId('view-sessions')
  const commandsButton = h.byId('view-commands')
  assert.equal(sessionsButton.textContent, 'Sessions 2', 'the switch shows a plain count')
  assert.equal(sessionsButton.getAttribute('aria-pressed'), 'true')
  assert.equal(sessionsButton.getAttribute('aria-label'), 'Show sessions: 2 sessions, 1 running')
  assert.equal(commandsButton.textContent, 'Commands 2')
  assert.equal(commandsButton.getAttribute('aria-pressed'), 'false')
  assert.equal(commandsButton.getAttribute('aria-label'), 'Show command sessions: 2 sessions, 1 running')
  assert.ok(!commandsButton.textContent.includes('running'), 'the switch repeats no running count')
  assert.ok(!commandsButton.className.includes('has-running'))

  assert.equal(commandsButton.tagName, 'BUTTON', 'the switch is a native button: focusable and Enter/Space operable')
  commandsButton.focus()
  assert.equal(h.focusedElement, commandsButton)
  h.click(commandsButton)
  await h.flush()

  assert.deepEqual(rowTitles(h), ['curl https://example.com', 'ls ~/.ssh'], 'command rows are titled by the command that ran, not by shell@project')
  assert.equal(h.textOf('status'), '2 running')
  assert.equal(h.byId('view-commands').getAttribute('aria-pressed'), 'true')
  assert.equal(h.byId('view-sessions').getAttribute('aria-pressed'), 'false')
  assert.match(h.all('.selected')[0].textContent, /curl https:\/\/example\.com/, 'switching selects a session in the new view')

  h.click(h.byId('view-sessions'))
  await h.flush()
  assert.deepEqual(rowTitles(h), ['claude work', 'opencode work'])
  assert.match(h.all('.selected')[0].textContent, /claude work/, 'switching back selects a session')
})

test('dashboard: an empty Sessions view says so and offers Commands', async () => {
  const sessions = [
    uiSummary('cmd-1', { name: 'shell@proj', agent: null, command: ['curl', 'https://example.com'], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('cmd-2', { name: 'shell@proj', agent: null, command: ['ls'], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()

  assert.equal(h.all('.session').length, 0, 'no session rows are shown')
  assert.match(h.textOf('session-list'), /No sessions\. You have 2 command sessions instead\./)
  assert.equal(h.byId('status').hidden, true)
  assert.match(h.textOf('detail'), /No sessions\. Switch to Commands/)
  assert.equal(h.byId('view-commands').textContent, 'Commands 2')

  h.click(h.button('Show commands'))
  await h.flush()
  assert.deepEqual(rowTitles(h), ['curl https://example.com', 'ls'], 'command rows are titled by the command that ran')
  assert.equal(h.byId('status').hidden, true)
  assert.equal(h.focusedElement, h.byId('view-commands'), 'the empty-state offer moves focus to the switch it pressed')
  assert.match(h.all('.selected')[0].textContent, /curl https:\/\/example\.com/)
})

test('dashboard: plain shells sit under Sessions by their session name, and only one-off runs under Commands', async () => {
  const sessions = [
    uiSummary('shell-1', { name: 'shell@proj', agent: null, command: null, state: 'running' }),
    uiSummary('shell-2', { name: 'my shell', agent: null, command: [], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
    uiSummary('cmd-ls', { name: 'shell@proj', agent: null, command: ['ls'], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
  ]
  const details = detailsFor(sessions)
  details['shell-1'].session.command = null
  details['shell-2'].session.command = null
  const { harness: h } = bootDashboard({ sessions, details })
  await h.flush()

  assert.deepEqual(rowTitles(h), ['shell@proj', 'my shell'], 'plain shells sit under Sessions, titled by their session name')
  assert.ok(!rowTitles(h).includes('shell'), 'no plain shell is titled by the literal word shell')
  assert.equal(h.textOf('status'), '1 running')
  assert.equal(h.byId('view-sessions').textContent, 'Sessions 2')
  assert.equal(h.byId('view-commands').textContent, 'Commands 1')

  h.click(h.byId('view-commands'))
  await h.flush()
  assert.deepEqual(rowTitles(h), ['ls'], 'only the one-off run is under Commands')
  assert.equal(h.textOf('status'), '1 running')
})

test('dashboard: a long command is shortened in its row, kept whole in the tooltip, searchable, and shown only as text', async () => {
  const longTail = 'x'.repeat(200)
  const full = `curl ${HOSTILE} ${longTail}`
  const sessions = [
    uiSummary('cmd-1', { name: 'shell@proj', agent: null, command: ['curl', HOSTILE, longTail], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
  ]
  const detail = uiDetail({ id: 'cmd-1', agent: null, state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' })
  detail.session.command = ['curl', HOSTILE, longTail]
  const { harness: h } = bootDashboard({ sessions, details: { 'cmd-1': detail } })
  await h.flush()
  h.click(h.byId('view-commands'))
  await h.flush()

  const title = rowTitles(h)[0]
  assert.ok(title.endsWith('…'), 'the visible command is shortened with an ellipsis')
  assert.equal(title.length, 48, 'the visible command is cut at a fixed length')
  assert.ok(title.includes(HOSTILE), 'the hostile part is shown as text')
  assert.ok(!title.includes(longTail), 'the whole long command is not in the visible title')
  assert.ok(h.all('.session')[0].title.includes(full), 'the tooltip carries the full command line')
  assert.ok(h.textWrites.some(w => w.text.includes(HOSTILE)), 'the command arrived through textContent writes')
  const tags = new Set()
  const collect = el => { tags.add(el.tagName); for (const child of el.childNodes) if (child._isElement) collect(child) }
  collect(h.document.body)
  assert.ok(!tags.has('IMG'), `no IMG element was created (tags: ${[...tags].join(',')})`)

  h.input(h.byId('search'), 'onerror')
  await h.flush()
  assert.equal(h.all('.session').length, 1, 'the command text is searchable in the Commands view')
  h.input(h.byId('search'), 'nothing-matches-this')
  await h.flush()
  assert.equal(h.all('.session').length, 0)
  assert.match(h.textOf('session-list'), /No command sessions match that filter\. Clear the search or the status filter to see all 1 command sessions\./)
})

test('dashboard: Remove all acts only on the shown view, sessions first and then commands', async () => {
  const sessions = [
    uiSummary('agent-a', { name: 'agent alpha', agent: 'claude', command: ['claude'], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('agent-b', { name: 'agent beta', agent: 'opencode', command: ['opencode'], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
    uiSummary('cmd-a', { name: 'shell@proj', agent: null, command: ['ls'], state: 'ended', endedAt: '2026-01-01T00:03:00.000Z' }),
    uiSummary('cmd-b', { name: 'shell@proj', agent: null, command: ['curl', 'x'], state: 'ended', endedAt: '2026-01-01T00:02:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: detailsFor(sessions),
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()

  h.click(h.button('Remove all'))
  await h.flush()
  assert.match(h.visibleText(), /Remove all 2 earlier sessions currently shown\?/, 'the hidden view counts as not shown')
  h.click(h.button('Yes, remove them'))
  await h.flush()
  assert.deepEqual(
    h.fetchCalls.filter(call => call.url.endsWith('/remove')).map(call => call.url).sort(),
    ['/api/sessions/agent-a/remove', '/api/sessions/agent-b/remove'],
    'only the session records were removed',
  )
  assert.match(h.textOf('session-list'), /No sessions\. You have 2 command sessions instead\./)

  h.click(h.byId('view-commands'))
  await h.flush()
  assert.equal(h.all('.session').length, 2)
  h.click(h.button('Remove all'))
  await h.flush()
  h.click(h.button('Yes, remove them'))
  await h.flush()
  assert.deepEqual(
    h.fetchCalls.filter(call => call.url.endsWith('/remove')).map(call => call.url).sort(),
    ['/api/sessions/agent-a/remove', '/api/sessions/agent-b/remove', '/api/sessions/cmd-a/remove', '/api/sessions/cmd-b/remove'],
    'the command sessions were removed only when Commands was shown',
  )
  assert.match(h.textOf('session-list'), /No sessions yet\./)
})

test('dashboard: a Remove-all confirmation is dropped when the view changes', async () => {
  const sessions = [
    uiSummary('agent-a', { name: 'agent alpha', agent: 'claude', command: ['claude'], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('cmd-a', { name: 'shell@proj', agent: null, command: ['ls'], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({
    sessions,
    details: detailsFor(sessions),
    posts: { remove: splicingRemove(sessions) },
  })
  await h.flush()

  h.click(h.button('Remove all'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove them').length, 1)

  h.click(h.byId('view-commands'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove them').length, 0, 'the confirmation does not follow into the other view')
  assert.ok(!/Remove all 1 earlier/.test(h.visibleText()))

  h.click(h.byId('view-sessions'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove them').length, 0, 'switching back does not resurrect the dropped confirmation')
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/remove')), 'nothing was removed')

  h.click(h.button('Remove all'))
  await h.flush()
  assert.equal(h.buttons('Yes, remove them').length, 1, 'Remove all can be asked again in the view it belongs to')
})

test('dashboard: the chosen view and its selection survive a poll, and a vanished selection is replaced within the view', async () => {
  const sessions = [
    uiSummary('agent-run', { name: 'claude work', agent: 'claude', command: ['claude'], state: 'running' }),
    uiSummary('cmd-run', { name: 'shell@proj', agent: null, command: ['curl', 'https://example.com'], state: 'running' }),
    uiSummary('cmd-end', { name: 'shell@proj', agent: null, command: ['ls', '~/.ssh'], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' }),
  ]
  const details = detailsFor(sessions)
  const { harness: h } = bootDashboard({ sessions, details })
  await h.flush()

  h.click(h.byId('view-commands'))
  await h.flush()
  h.click(h.all('.session').find(row => row.textContent.includes('ls ~/.ssh')))
  await h.flush()
  assert.match(h.all('.selected')[0].textContent, /ls ~\/\.ssh/)

  await h.runIntervals()
  assert.equal(h.byId('view-commands').getAttribute('aria-pressed'), 'true', 'the view survives the poll')
  assert.equal(h.all('.session').length, 2)
  assert.equal(h.textOf('status'), '2 running')
  assert.match(h.all('.selected')[0].textContent, /ls ~\/\.ssh/, 'the selection survives the poll')

  const added = uiSummary('cmd-new', { name: 'shell@proj', agent: null, command: ['make', 'test'], state: 'ended', endedAt: '2026-01-01T00:03:00.000Z' })
  sessions.push(added)
  details[added.id] = uiDetail({ id: added.id, agent: null, state: 'ended' })
  await h.runIntervals()
  assert.equal(h.all('.session').length, 3, 'a new command session joins the shown view on the next poll')
  assert.match(h.all('.selected')[0].textContent, /ls ~\/\.ssh/, 'the selection is not reset by the new arrival')
  assert.equal(h.byId('view-sessions').textContent, 'Sessions 1')

  sessions.splice(sessions.findIndex(session => session.id === 'cmd-end'), 1)
  await h.runIntervals()
  assert.match(h.all('.selected')[0].textContent, /curl https:\/\/example\.com/, 'a selection that vanishes is replaced by a running session in the same view')
})

test('dashboard: search and the status filter act only on the shown view', async () => {
  const sessions = [
    uiSummary('agent-alpha', { name: 'alpha agent', agent: 'claude', command: ['claude'], state: 'running' }),
    uiSummary('cmd-alpha', { name: 'shell@proj', agent: null, command: ['alpha-tool', '--go'], state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
    uiSummary('cmd-run', { name: 'shell@proj', agent: null, command: ['curl', 'https://example.com'], state: 'running' }),
  ]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()

  h.input(h.byId('search'), 'alpha')
  await h.flush()
  assert.deepEqual(rowTitles(h), ['alpha agent'], 'search in Sessions matches only session records')

  h.click(h.byId('view-commands'))
  await h.flush()
  assert.deepEqual(rowTitles(h), ['alpha-tool --go'], 'the same search in Commands matches by command text')
  assert.equal(h.textOf('status'), '2 running', 'the header counts every running session')

  h.change(h.byId('status-filter'), 'running')
  await h.flush()
  assert.equal(h.all('.session').length, 0, 'status and search combine within the view')

  h.input(h.byId('search'), '')
  await h.flush()
  assert.deepEqual(rowTitles(h), ['curl https://example.com'], 'the status filter alone narrows Commands to its running session')

  h.change(h.byId('status-filter'), 'all')
  await h.flush()
  assert.equal(h.all('.session').length, 2)
})

test('dashboard: a headless run of an agent binary is an agent session, and an empty Commands view offers Sessions', async () => {
  const headless = uiSummary('headless-claude', {
    name: 'claude@proj', agent: 'claude', command: ['claude', '--print'], headless: true,
    state: 'ended', endedAt: '2026-01-01T00:05:00.000Z',
  })
  const command = uiSummary('cmd-1', { name: 'shell@proj', agent: null, command: ['ls'], state: 'ended', endedAt: '2026-01-01T00:04:00.000Z' })
  const sessions = [headless, command]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()
  assert.deepEqual(rowTitles(h), ['claude@proj'], 'a headless vajra run -- claude record names its agent and lists under Sessions')
  assert.equal(h.byId('view-commands').textContent, 'Commands 1')

  const only = bootDashboard({ sessions: [headless], details: detailsFor([headless]) })
  await only.harness.flush()
  only.harness.click(only.harness.byId('view-commands'))
  await only.harness.flush()
  assert.match(only.harness.textOf('session-list'), /No command sessions\. You have 1 session instead\./)
  assert.match(only.harness.textOf('detail'), /No command sessions\. Switch to Sessions/)
  only.harness.click(only.harness.button('Show sessions'))
  await only.harness.flush()
  assert.deepEqual(rowTitles(only.harness), ['claude@proj'])
})

function accessSelect(h, path) {
  const row = h.all('.row').find(el => el.dataset.path === path)
  assert.ok(row, `a tree row for ${path === '' ? 'project root' : path}`)
  return row.querySelector('select')
}

test('dashboard: the Files tab edits rights and Git mode for the selected running session', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    // The root allows no create here, so Hidden stays an offered level on a direct child.
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ rights: { read: true, write: false, delete: false, create: false } }),
          listEntry({ name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule', rights: { read: true, write: true, delete: true, create: false } }),
        ],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')

  assert.match(h.visibleText(), /Project root \(new files at top level\)/)
  assert.match(h.visibleText(), /a\.txt/)
  assert.match(h.visibleText(), /Git: read only/)
  assert.match(h.visibleText(), /change in Settings/)
  assert.equal(h.document.getElementById('git-mode'), null, 'Git mode changes in Settings, not in Files')
  assert.match(h.visibleText(), /What the agent can do here/)

  // Root first, then a.txt: choosing Edit stages that path's new rights with the session;
  // nothing is saved until the reviewed batch is saved.
  assert.ok(h.all('.level').length >= 3)
  const aSelect = accessSelect(h, 'a.txt')
  assert.equal(aSelect.value, 'read')
  h.change(aSelect, 'edit')
  await h.flush()
  const rightsPost = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/draft/rights')
  assert.ok(rightsPost, 'rights were staged with the selected session, not saved')
  assert.equal(rightsPost.method, 'POST')
  assert.deepEqual(rightsPost.body, { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false })
  assert.ok(!h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/rights'), 'no edit saved anything on its own')

  // Choosing Hidden on the re-rendered row clears every right.
  const readSelect = accessSelect(h, 'a.txt')
  assert.equal(readSelect.value, 'read')
  h.change(readSelect, 'hidden')
  await h.flush()
  const secondPost = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights').at(-1)
  assert.deepEqual(secondPost.body, { path: 'a.txt', isDir: false, read: false, write: false, delete: false, create: false })

  // A folder expands through the control list route for this session.
  const folder = h.all('.name').find(el => el.textContent.includes('src'))
  const caret = folder.children.find(el => el.tagName === 'BUTTON')
  assert.ok(caret, 'the folder expander is a button')
  h.click(caret)
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/list?path=src'), 'expanding fetched the folder from this session')
  assert.match(h.textOf('perm-tree'), /in\.txt/)

  h.click(h.button('change in Settings'))
  await h.flush()
  assert.equal(tabButton(h, 'Settings').className, 'tab active', 'the Git line links to the Settings tab')
})

test('dashboard: access levels send the exact rights for folders, files and the project root', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  await clickTab(h, 'Files')

  const rootSelect = accessSelect(h, '')
  assert.deepEqual(rootSelect.children.filter(el => el.tagName === 'OPTION').map(el => el.value), ['read', 'add'])
  assert.equal(rootSelect.value, 'add')
  h.change(rootSelect, 'read')
  await h.flush()
  let post = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights').at(-1)
  assert.deepEqual(post.body, { path: '', isDir: true, read: true, write: false, delete: false, create: false })
  h.change(accessSelect(h, ''), 'add')
  await h.flush()
  post = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights').at(-1)
  assert.deepEqual(post.body, { path: '', isDir: true, read: true, write: false, delete: false, create: true })

  const folderOptions = accessSelect(h, 'src').children.filter(el => el.tagName === 'OPTION')
  assert.deepEqual(folderOptions.map(el => el.value), ['read', 'add', 'edit', 'full'])
  assert.deepEqual(folderOptions.map(el => el.textContent), ['Read only', 'Add new files', 'Edit', 'Edit and delete'])
  for (const [level, expected] of [
    ['read', { read: true, write: false, delete: false, create: false }],
    ['add', { read: true, write: false, delete: false, create: true }],
    ['edit', { read: true, write: true, delete: false, create: false }],
    ['full', { read: true, write: true, delete: true, create: false }],
  ]) {
    h.change(accessSelect(h, 'src'), level)
    await h.flush()
    post = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights').at(-1)
    assert.deepEqual(post.body, { path: 'src', isDir: true, ...expected }, `folder level ${level}`)
  }

  assert.deepEqual(accessSelect(h, 'a.txt').children.filter(el => el.tagName === 'OPTION').map(el => el.value), ['read', 'edit'])
  for (const [level, expected] of [
    ['read', { read: true, write: false, delete: false, create: false }],
    ['edit', { read: true, write: true, delete: false, create: false }],
  ]) {
    h.change(accessSelect(h, 'a.txt'), level)
    await h.flush()
    post = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights').at(-1)
    assert.deepEqual(post.body, { path: 'a.txt', isDir: false, ...expected }, `file level ${level}`)
  }
  assert.ok(!h.all('.row').find(el => el.dataset.path === 'a.txt').textContent.includes('project default'), 'a row inheriting the project default has no extra hint')
})

test('dashboard: access levels follow the parent folder', async () => {
  const readOnly = { read: true, write: false, delete: false, create: false }
  const edit = { read: true, write: true, delete: false, create: false }
  const full = { read: true, write: true, delete: true, create: false }
  const add = { read: true, write: false, delete: false, create: true }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'edit', path: 'edit', isDir: true, expandable: true, source: 'rule', rights: edit }),
          listEntry({ name: 'full', path: 'full', isDir: true, expandable: true, source: 'rule', rights: full }),
          listEntry({ name: 'adding', path: 'adding', isDir: true, expandable: true, source: 'rule', rights: add }),
        ],
        create: false, read: true,
      },
      'sess-1:edit': {
        entries: [
          listEntry({ name: 'sub', path: 'edit/sub', isDir: true, source: 'inherited', rights: edit }),
          listEntry({ name: 'file.txt', path: 'edit/file.txt', source: 'inherited', rights: edit }),
        ],
        create: false, read: true,
      },
      'sess-1:full': {
        entries: [
          listEntry({ name: 'sub', path: 'full/sub', isDir: true, source: 'inherited', rights: full }),
          listEntry({ name: 'file.txt', path: 'full/file.txt', source: 'inherited', rights: full }),
        ],
        create: false, read: true,
      },
      'sess-1:adding': {
        entries: [
          listEntry({ name: 'sub', path: 'adding/sub', isDir: true, source: 'inherited', rights: readOnly }),
          listEntry({ name: 'new.txt', path: 'adding/new.txt', source: 'inherited', rights: readOnly }),
        ],
        create: false, read: true,
      },
    },
    rules: {
      'sess-1': {
        default: readOnly,
        rules: [
          { path: 'edit', isDir: true, rights: edit },
          { path: 'full', isDir: true, rights: full },
          { path: 'adding', isDir: true, rights: add },
        ],
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  for (const path of ['edit', 'full', 'adding']) {
    const row = h.all('.row').find(el => el.dataset.path === path)
    assert.ok(row)
    h.click(row.querySelector('.caret'))
    await h.flush()
  }
  const rowFor = path => {
    const row = h.all('.row').find(el => el.dataset.path === path)
    assert.ok(row, `row for ${path}`)
    return row
  }
  const optionsFor = path => {
    const select = rowFor(path).querySelector('select')
    assert.ok(select, `select for ${path}`)
    return select.children.filter(el => el.tagName === 'OPTION')
  }

  // Inside a folder that allows editing, a folder can only stay editable (Edit or Edit and delete).
  const editSub = rowFor('edit/sub')
  assert.deepEqual(optionsFor('edit/sub').map(el => el.value), ['edit', 'full'])
  assert.deepEqual(optionsFor('edit/sub').map(el => el.textContent), ['Edit', 'Edit and delete'])
  assert.match(editSub.textContent, /from edit\//)
  const editFile = rowFor('edit/file.txt')
  assert.equal(editFile.querySelector('select'), null, 'a file under an editable folder has one fixed level')
  assert.equal(editFile.querySelector('.level-fixed').textContent, 'Edit')
  const editFileHint = editFile.querySelector('.hint')
  assert.equal(editFileHint.textContent, 'inherits Edit from edit/; a file cannot have less')
  assert.equal(editFileHint.title, 'inside edit/, which allows editing; a file inside cannot have less')

  // Inside a folder that allows deleting, nothing below can have less than Edit and delete.
  const fullSub = rowFor('full/sub')
  assert.equal(fullSub.querySelector('select'), null)
  assert.equal(fullSub.querySelector('.level-fixed').textContent, 'Edit and delete')
  const fullSubHint = fullSub.querySelector('.hint')
  assert.equal(fullSubHint.textContent, 'inherits Edit and delete from full/; a folder cannot have less')
  assert.equal(fullSubHint.title, 'inside full/, which allows editing and deleting; a folder inside cannot have less')
  const fullFile = rowFor('full/file.txt')
  assert.equal(fullFile.querySelector('select'), null)
  assert.equal(fullFile.querySelector('.level-fixed').textContent, 'Edit')
  const fullFileHint = fullFile.querySelector('.hint')
  assert.equal(fullFileHint.textContent, 'inherits Edit from full/; a file cannot have delete on its own')
  assert.equal(fullFileHint.title, 'inside full/, which allows editing and deleting; a file cannot have delete on its own')

  // A folder that allows adding new files blocks Hidden on its direct children.
  assert.deepEqual(optionsFor('adding/sub').map(el => el.value), ['read', 'add', 'edit', 'full'])
  assert.deepEqual(optionsFor('adding/new.txt').map(el => el.value), ['read', 'edit'])
  assert.match(rowFor('adding/new.txt').textContent, /from adding\//)
})

test('dashboard: staging a parent immediately constrains its children', async () => {
  const readOnly = { read: true, write: false, delete: false, create: false }
  const edit = { read: true, write: true, delete: false, create: false }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule', rights: readOnly }),
        ],
        create: false, read: true,
      },
      'sess-1:src': {
        entries: [
          listEntry({ name: 'own.txt', path: 'src/own.txt', source: 'rule', rights: readOnly }),
          listEntry({ name: 'plain.txt', path: 'src/plain.txt', source: 'inherited', rights: readOnly }),
        ],
        create: false, read: true,
      },
    },
    rules: {
      'sess-1': {
        default: readOnly,
        rules: [
          { path: 'src', isDir: true, rights: readOnly },
          { path: 'src/own.txt', isDir: false, rights: readOnly },
        ],
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const srcRow = h.all('.row').find(el => el.dataset.path === 'src')
  h.click(srcRow.querySelector('.caret'))
  await h.flush()
  assert.equal(accessSelect(h, 'src/plain.txt').children.filter(el => el.tagName === 'OPTION').map(el => el.value).join(','), 'hidden,read,edit')

  h.change(accessSelect(h, 'src'), 'edit')
  // No poll has answered yet: the staged parent constrains both children immediately.
  const ownRow = h.all('.row').find(el => el.dataset.path === 'src/own.txt')
  const plainRow = h.all('.row').find(el => el.dataset.path === 'src/plain.txt')
  assert.equal(ownRow.querySelector('select'), null)
  assert.ok(ownRow.querySelector('.level-fixed').className.includes('level-warning'))
  assert.equal(ownRow.querySelector('.level-fixed').textContent, 'Read only')
  const ownWarning = ownRow.querySelector('.warning')
  assert.equal(ownWarning.textContent, 'Saved Read only is not allowed inside src/ (allows editing); choose Edit or Reset')
  assert.equal(ownWarning.title, 'Saved level Read only is not allowed inside src/, which now allows editing; choose Edit or Reset')
  assert.ok(ownRow.querySelector('.reset'))
  assert.equal(plainRow.querySelector('select'), null)
  assert.equal(plainRow.querySelector('.level-fixed').textContent, 'Edit')
  const plainHint = plainRow.querySelector('.hint')
  assert.equal(plainHint.textContent, 'inherits Edit from src/; a file cannot have less')
  assert.equal(plainHint.title, 'inside src/, which allows editing; a file inside cannot have less')
  await h.flush()
})

test('dashboard: the project root does not offer Add new files while a top-level name is hidden', async () => {
  const hidden = { read: false, write: false, delete: false, create: false }
  const readOnly = { read: true, write: false, delete: false, create: false }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'visible.txt', path: 'visible.txt', source: 'default', rights: readOnly }),
          listEntry({ name: 'secret.txt', path: 'secret.txt', source: 'rule', rights: hidden }),
        ],
        create: false, read: true,
      },
    },
    rules: {
      'sess-1': {
        default: readOnly,
        rules: [{ path: 'secret.txt', isDir: false, rights: hidden }],
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const rootRow = h.all('.row').find(el => el.dataset.path === '')
  assert.equal(rootRow.querySelector('select'), null, 'only Read only is legal at the root, so it is shown as text')
  assert.equal(rootRow.querySelector('.level-fixed').textContent, 'Read only')
  const rootHint = rootRow.querySelector('.hint')
  assert.equal(rootHint.textContent, 'secret.txt is hidden at the top level; show every top-level name or hide it below a folder')
  assert.equal(rootHint.title, 'secret.txt is hidden at the top level, so the root cannot allow adding new files; show every top-level name or hide it below a folder')
})

test('dashboard: the review lists descendant conflicts, disables saving and resets each one', async () => {
  const readOnly = { read: true, write: false, delete: false, create: false }
  const edit = { read: true, write: true, delete: false, create: false }
  const rules = {
    default: readOnly,
    rules: [
      { path: 'src', isDir: true, rights: readOnly },
      { path: 'src/deep.txt', isDir: false, rights: readOnly },
      { path: 'src/other.txt', isDir: false, rights: readOnly },
    ],
  }
  const parentDraft = { path: 'src', isDir: true, before: readOnly, after: edit }
  const deepDraft = { path: 'src/deep.txt', isDir: false, before: readOnly, after: edit }
  const otherDraft = { path: 'src/other.txt', isDir: false, before: readOnly, after: edit }
  const draft = { rights: [parentDraft], git: null, reasons: ['rights changed (a path rule)'], conflict: null }
  const controlSession = uiControl({ draft })
  let resets = 0
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': controlSession },
    rules: { 'sess-1': rules },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule', rights: readOnly }),
        ],
        create: false, read: true,
      },
    },
    posts: {
      draftRights: () => {
        resets += 1
        controlSession.draft = { ...draft, rights: resets === 1 ? [parentDraft, deepDraft] : [parentDraft, deepDraft, otherDraft] }
        return { ok: true }
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const lines = () => h.all('.conflict-line')
  assert.equal(lines().length, 2)
  assert.match(lines()[0].textContent, /Conflict: src\/deep\.txt cannot lose write inside src\/, which allows editing\./)
  assert.match(lines()[0].textContent, /Saving is disabled until it is reset or the batch is discarded\./)
  assert.match(lines()[1].textContent, /src\/other\.txt cannot lose write inside src\//)
  const save = h.button('Save changes and restart shell')
  assert.equal(save.disabled, true, 'saving stays disabled while a descendant conflicts')
  assert.match(save.title, /Saving is disabled until the conflicts are reset or the batch is discarded/)
  assert.match(save.title, /src\/deep\.txt cannot lose write inside src\//)

  h.click(lines()[0].querySelector('.conflict-reset'))
  await h.flush()
  let posts = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights')
  assert.deepEqual(posts.at(-1).body, { path: 'src/deep.txt', isDir: false, read: true, write: true, delete: false, create: false })
  assert.equal(lines().length, 1, 'only the remaining conflict stays listed')
  assert.match(lines()[0].textContent, /src\/other\.txt cannot lose write inside src\//)
  assert.equal(h.button('Save changes and restart shell').disabled, true)

  h.click(lines()[0].querySelector('.conflict-reset'))
  await h.flush()
  posts = h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/draft/rights')
  assert.deepEqual(posts.at(-1).body, { path: 'src/other.txt', isDir: false, read: true, write: true, delete: false, create: false })
  assert.equal(lines().length, 0)
  assert.equal(h.button('Save changes and restart shell').disabled, false, 'resetting every conflict allows saving again')
})

test('dashboard: a save error appears beside the Save button as well as the banner, with the policy prefix stripped', async () => {
  const readOnly = { read: true, write: false, delete: false, create: false }
  const edit = { read: true, write: true, delete: false, create: false }
  const draft = {
    rights: [{ path: 'a.txt', isDir: false, before: readOnly, after: edit }],
    git: null, reasons: ['rights changed (a path rule)'], conflict: null,
  }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ draft }) },
    posts: { draftSave: () => ({ status: 409, body: { error: '.vajra.json: default "write" must be false' } }) },
  })
  await h.flush()
  await clickTab(h, 'Files')
  h.click(h.button('Save changes and restart shell'))
  await h.flush()
  assert.equal(h.byId('banner').hidden, false)
  assert.equal(h.textOf('banner-text'), 'default "write" must be false', 'the banner drops the policy file prefix')
  let error = h.byId('draft-review').querySelector('.save-error')
  assert.ok(error, 'the review box shows the save error beside the Save button')
  assert.equal(error.textContent, 'default "write" must be false')
  assert.equal(error.parentNode.className, 'draft-actions')

  // Staging the next change clears the review error.
  h.change(accessSelect(h, 'a.txt'), 'read')
  await h.flush()
  assert.equal(h.byId('draft-review').querySelector('.save-error'), null)

  // A later failed save shows it again, and starting a discard clears it.
  h.click(h.button('Save changes and restart shell'))
  await h.flush()
  assert.ok(h.byId('draft-review').querySelector('.save-error'))
  h.click(h.button('Discard unsaved changes'))
  await h.flush()
  assert.equal(h.byId('draft-review').querySelector('.save-error'), null)
  assert.match(h.textOf('draft-review'), /Discard all unsaved file and Git changes\?/)
})

test('dashboard: an untraced session says denied badges need trace recording', async () => {
  const untraced = uiDetail({}, { fileOperations: null })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': untraced },
  })
  await h.flush()
  await clickTab(h, 'Files')
  assert.match(h.visibleText(), /Denied-attempt badges appear only when the session records file operations; start the session with --trace or --trace-reads to record them/)
  assert.ok(!h.visibleText().includes('Policy evaluation denied'))

  const traced = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await traced.harness.flush()
  await clickTab(traced.harness, 'Files')
  assert.ok(!traced.harness.visibleText().includes('--trace or --trace-reads'))
})

test('dashboard: a create-locked folder offers no Add new files level and shows why', async () => {
  const reason = 'create is not supported here; use write to allow changes throughout the folder'
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [listEntry({
          name: 'node_modules', path: 'node_modules', isDir: true, expandable: true,
          rights: { read: true, write: true, delete: true, create: false }, createLocked: reason,
        })],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const row = h.all('.row').find(el => el.dataset.path === 'node_modules')
  assert.ok(row)
  const select = row.querySelector('select')
  assert.ok(select)
  assert.ok(!select.children.some(el => el.value === 'add'), 'Add new files is not offered on a create-locked folder')
  assert.deepEqual(select.children.map(el => el.value), ['hidden', 'read', 'edit', 'full'])
  const createHint = row.querySelector('.hint')
  assert.equal(createHint.textContent, 'use Edit, not Add new files, here')
  assert.equal(createHint.title, reason, 'the full reason is kept in the hint title')
})

test('dashboard: a locked row shows its access level with a lock marker and the visible reason', async () => {
  const reason = 'a symbolic link cannot have a rule; change the file it points to'
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [listEntry({
          name: 'link', path: 'link', locked: reason,
          rights: { read: true, write: false, delete: false, create: false },
        })],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const row = h.all('.row').find(el => el.dataset.path === 'link')
  assert.ok(row)
  assert.equal(row.querySelector('select'), null, 'a locked row has no access selector')
  const locked = row.querySelector('.level-locked')
  assert.ok(locked)
  assert.match(locked.textContent, /Read only/)
  assert.ok(row.textContent.includes(reason), 'the locked reason is visible text, not only a tooltip')
})

test('dashboard: Reset on an explicit rule stages the inherited rights', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({
            name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule',
            rights: { read: true, write: true, delete: true, create: false },
          }),
          listEntry({ name: 'a.txt', path: 'a.txt', rights: { read: true, write: false, delete: false, create: false }, source: 'default' }),
        ],
        create: false, read: true,
      },
    },
    rules: {
      'sess-1': {
        default: { read: true, write: false, delete: false, create: false },
        rules: [{ path: 'src', isDir: true, rights: { read: true, write: true, delete: true, create: false } }],
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const row = h.all('.row').find(el => el.dataset.path === 'src')
  assert.ok(row)
  assert.ok(row.querySelector('.level-rule'), 'an explicit rule is highlighted')
  const resetHint = row.querySelector('.hint')
  assert.equal(resetHint.textContent, 'own rule · Reset → Read only')
  assert.equal(resetHint.title, 'own rule; Reset returns to Read only (project default)')
  const reset = row.querySelector('.reset')
  assert.ok(reset)
  h.click(reset)
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/draft/rights')
  assert.ok(post, 'Reset staged the inherited rights')
  assert.deepEqual(post.body, { path: 'src', isDir: true, read: true, write: false, delete: false, create: false })
  assert.ok(!h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/rights'), 'Reset never saved anything')
})

test('dashboard: the summary groups rules by level, overlays staged changes and reveals unexpanded paths', async () => {
  const rules = {
    default: { read: true, write: false, delete: false, create: false },
    rules: [
      { path: 'src', isDir: true, rights: { read: true, write: true, delete: true, create: false } },
      { path: 'src/deep', isDir: true, rights: { read: true, write: false, delete: false, create: true } },
      { path: 'src/deep/inner.txt', isDir: false, rights: { read: false, write: false, delete: false, create: false } },
    ],
  }
  const lists = {
    'sess-1:': {
      entries: [listEntry({
        name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule',
        rights: { read: true, write: true, delete: true, create: false },
      })],
      create: false, read: true,
    },
    'sess-1:src': {
      entries: [listEntry({
        name: 'deep', path: 'src/deep', isDir: true, expandable: true, source: 'rule',
        rights: { read: true, write: false, delete: false, create: true },
      })],
      create: false, read: true,
    },
    'sess-1:src/deep': {
      entries: [listEntry({
        name: 'inner.txt', path: 'src/deep/inner.txt', source: 'rule',
        rights: { read: false, write: false, delete: false, create: false },
      })],
      create: false, read: true,
    },
  }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists,
    rules: { 'sess-1': rules },
  })
  await h.flush()
  await clickTab(h, 'Files')

  const summary = h.textOf('perm-summary')
  assert.match(summary, /What the agent can do here/)
  assert.match(summary, /Edit and delete: src\//)
  assert.match(summary, /Add new files: src\/deep\//)
  assert.match(summary, /Hidden: src\/deep\/inner\.txt/)
  assert.match(summary, /Everything else: Read only/)
  assert.ok(!h.all('.row').some(row => row.dataset.path === 'src/deep/inner.txt'), 'the deep rule starts unexpanded in the tree')

  const deepLink = h.byId('perm-summary').querySelectorAll('.path-link').find(el => el.textContent === 'src/deep/inner.txt')
  assert.ok(deepLink)
  h.click(deepLink)
  await h.flush()
  assert.ok(h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/list?path=src'), 'the summary opened the ancestor folder')
  assert.ok(h.fetchCalls.some(c => c.url === '/api/sessions/sess-1/control/list?path=src%2Fdeep'), 'the summary opened every ancestor folder')
  const row = h.all('.row').find(el => el.dataset.path === 'src/deep/inner.txt')
  assert.ok(row, 'the deep rule row is now in the tree')
  assert.equal(h.focusedElement, row, 'the revealed row took focus')
  assert.ok(h.scrollCalls.includes(row), 'the revealed row was scrolled into view')

  // A staged draft overlays its after-rights on the summary, even for a path without an explicit rule yet.
  const draft = {
    rights: [
      { path: 'notes.txt', isDir: false, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write: true, delete: false, create: false } },
      { path: 'src', isDir: true, before: { read: true, write: true, delete: true, create: false }, after: { read: false, write: false, delete: false, create: false } },
    ],
    git: null, reasons: [], conflict: null,
  }
  const staged = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists,
    rules: { 'sess-1': rules },
    control: { 'sess-1': uiControl({ draft }) },
  })
  await staged.harness.flush()
  await clickTab(staged.harness, 'Files')
  const stagedSummary = staged.harness.textOf('perm-summary')
  assert.match(stagedSummary, /Edit: notes\.txt/)
  assert.match(stagedSummary, /Hidden: src\//)
  assert.doesNotMatch(stagedSummary, /Edit and delete: src\//, 'the staged change replaced the saved rule level in the summary')
})

test('dashboard: the unsaved bar counts staged changes and sends the user to review or discard', async () => {
  const draft = {
    rights: [{ path: 'a.txt', isDir: false, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write: true, delete: false, create: false } }],
    git: { from: 'read-only', to: 'commit' },
    reasons: [], conflict: null,
  }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ draft }) },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const bar = h.byId('perm-unsaved')
  assert.match(bar.textContent, /2 unsaved changes/)
  assert.match(bar.textContent, /Review and restart/)
  assert.match(bar.textContent, /Discard/)
  const barButtons = bar.querySelectorAll('button')
  const review = barButtons.find(el => el.textContent === 'Review and restart')
  const discard = barButtons.find(el => el.textContent === 'Discard')
  assert.ok(review && discard)

  h.click(review)
  assert.equal(h.focusedElement, h.byId('draft-review'), 'Review and restart focused the review panel')
  assert.ok(h.scrollCalls.includes(h.byId('draft-review')), 'Review and restart scrolled to the review panel')

  h.click(discard)
  assert.match(h.textOf('draft-review'), /Discard all unsaved file and Git changes\?/)
  assert.equal(h.focusedElement, h.byId('draft-review'), 'Discard asked in the review panel and focused it')
  assert.ok(h.scrollCalls.at(-1) === h.byId('draft-review'))
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/control/draft/discard')), 'the bar discard only asks for confirmation')
})

test('dashboard: a denied-attempt badge in the tree jumps to the denied list', async () => {
  const detail = uiDetail()
  detail.fileOperations = [{ zone: 'project', byOp: { write: ['a.txt'] }, notInView: [], denied: [
    { path: '/tmp/proj/ro.txt', op: 'write', kind: 'refused', rule: 'read-only', fix: 'add write', count: 2 },
  ], omitted: 0 }]
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': detail },
    lists: {
      'sess-1:': {
        entries: [listEntry({ name: 'ro.txt', path: 'ro.txt', rights: { read: true, write: false, delete: false, create: false } })],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const row = h.all('.row').find(el => el.dataset.path === 'ro.txt')
  assert.ok(row)
  const badge = row.querySelector('.denied-badge')
  assert.ok(badge)
  assert.equal(badge.textContent, '2 denied')
  assert.equal(badge.getAttribute('aria-label'), 'Show 2 denied file attempts for ro.txt')
  const rootRow = h.all('.row').find(el => el.dataset.path === '')
  assert.equal(rootRow.querySelector('.denied-badge'), null, 'a rendered path keeps its count off the parent')
  h.click(badge)
  const target = h.byId('files-denied')
  assert.ok(h.scrollCalls.includes(target), 'the badge scrolled to the denied list')
  assert.equal(h.focusedElement, target, 'the badge moved focus to the denied list')
  assert.match(target.textContent, /Blocked attempts/)
  assert.match(target.textContent, /2 blocked attempts \(policy evaluation\)/)
})

test('dashboard: denied attempts without a row roll up to the nearest rendered ancestor', async () => {
  const detail = uiDetail()
  detail.fileOperations = [{ zone: 'project', byOp: {}, notInView: [], denied: [
    { path: '/tmp/proj/docs/x.md', op: 'write', kind: 'refused', rule: 'read-only', fix: 'add write', count: 1 },
    { path: 'missing/deep.txt', op: 'create', kind: 'refused', rule: 'read-only', fix: 'add create', count: 2 },
    { path: '/elsewhere/secret.txt', op: 'write', kind: 'refused', rule: 'outside', fix: 'leave', count: 5 },
  ], omitted: 0 }]
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': detail },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'docs', path: 'docs', isDir: true, expandable: true, rights: { read: true, write: false, delete: false, create: false } }),
          listEntry({ name: 'a.txt', path: 'a.txt', rights: { read: true, write: false, delete: false, create: false } }),
        ],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const rowFor = path => {
    const row = h.all('.row').find(el => el.dataset.path === path)
    assert.ok(row, `row for ${path === '' ? 'project root' : path}`)
    return row
  }
  const docsBadge = rowFor('docs').querySelector('.denied-badge')
  assert.ok(docsBadge, 'the collapsed folder row carries the denial for a path inside it')
  assert.equal(docsBadge.textContent, '1 denied inside')
  assert.match(docsBadge.getAttribute('aria-label'), /inside docs/)
  assert.equal(rowFor('docs').querySelectorAll('.denied-badge').length, 1)
  const rootBadge = rowFor('').querySelector('.denied-badge')
  assert.ok(rootBadge, 'a denial with no folder row rolls up to the project root')
  assert.equal(rootBadge.textContent, '2 denied inside')
  assert.match(rootBadge.getAttribute('aria-label'), /project root/)
  assert.ok(!rootBadge.getAttribute('aria-label').includes('docs'), 'each denial is counted on one row only')
  assert.equal(rootBadge.textContent.includes('5'), false, 'a denial outside the project is ignored')
})

test('dashboard: a denial on a rendered path stays on its own row and not on its parent', async () => {
  const detail = uiDetail()
  detail.fileOperations = [{ zone: 'project', byOp: { write: ['docs/ro.txt'] }, notInView: [], denied: [
    { path: '/tmp/proj/docs/ro.txt', op: 'write', kind: 'refused', rule: 'read-only', fix: 'add write', count: 2 },
  ], omitted: 0 }]
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': detail },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'docs', path: 'docs', isDir: true, expandable: true, rights: { read: true, write: true, delete: false, create: false } }),
        ],
        create: false, read: true,
      },
      'sess-1:docs': {
        entries: [
          listEntry({ name: 'ro.txt', path: 'docs/ro.txt', source: 'inherited', rights: { read: true, write: true, delete: false, create: false } }),
        ],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const docsRow = h.all('.row').find(el => el.dataset.path === 'docs')
  assert.ok(docsRow)
  h.click(docsRow.querySelector('.caret'))
  await h.flush()
  const fileRow = h.all('.row').find(el => el.dataset.path === 'docs/ro.txt')
  assert.ok(fileRow, 'the child row is rendered once the folder expands')
  const badge = fileRow.querySelector('.denied-badge')
  assert.ok(badge)
  assert.equal(badge.textContent, '2 denied')
  assert.equal(badge.getAttribute('aria-label'), 'Show 2 denied file attempts for docs/ro.txt')
  const docsAfter = h.all('.row').find(el => el.dataset.path === 'docs')
  assert.equal(docsAfter.querySelector('.denied-badge'), null, 'the parent does not also count a rendered child')
  const rootRow = h.all('.row').find(el => el.dataset.path === '')
  assert.equal(rootRow.querySelector('.denied-badge'), null, 'the root does not count a rendered path')
})

test('dashboard: row hints sit in the access container and keep the full sentence in their title', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    lists: {
      'sess-1:': {
        entries: [
          listEntry({ name: 'src', path: 'src', isDir: true, expandable: true, source: 'rule', rights: { read: true, write: true, delete: true, create: false } }),
          listEntry({
            name: 'node_modules', path: 'node_modules', isDir: true, expandable: true,
            rights: { read: true, write: true, delete: true, create: false },
            createLocked: 'create is not supported here; use write to allow changes throughout the folder',
          }),
        ],
        create: false, read: true,
      },
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const srcRow = h.all('.row').find(el => el.dataset.path === 'src')
  const srcSelect = srcRow.querySelector('select')
  const srcHint = srcRow.querySelector('.hint')
  assert.ok(srcSelect && srcHint)
  assert.equal(srcHint.parentNode, srcSelect.parentNode, 'the hint shares the access container with the select')
  assert.equal(srcHint.parentNode.className, 'access')
  assert.equal(srcHint.textContent, 'own rule · Reset → Read only')
  assert.equal(srcHint.title, 'own rule; Reset returns to Read only (project default)')
  const lockedRow = h.all('.row').find(el => el.dataset.path === 'node_modules')
  const lockedHint = lockedRow.querySelector('.hint')
  assert.ok(lockedHint)
  assert.equal(lockedHint.textContent, 'use Edit, not Add new files, here')
  assert.equal(lockedHint.title, 'create is not supported here; use write to allow changes throughout the folder')
})

test('dashboard: the review says when a folder gets Edit without delete, which many edit tools cannot use', async () => {
  const right = (path, isDir, write, del) => ({ path, isDir, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write, delete: del, create: false } })
  const review = async rights => {
    const control = { 'sess-1': uiControl({ draft: { rights, git: null, reasons: ['rights changed (a path rule)'], conflict: null }, preview: { agent: 'claude', resume: 'claude --continue', dropped: [], others: [] } }) }
    const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control })
    await h.flush()
    h.click(h.button('Review unsaved changes'))
    await h.flush()
    return h.textOf('draft-review')
  }
  assert.match(await review([right('docs', true, true, false), right('src', true, true, true), right('lib', true, true, false)]), /save by replacing the file, which Edit does not allow: docs\/, lib\/\. Choose Edit and delete/)
  for (const fine of [right('src', true, true, true), right('src', true, false, false), right('a.txt', false, true, false)]) assert.doesNotMatch(await review([fine]), /save by replacing/)
})

test('dashboard: staged changes are reviewed with the restart preview, saved with one action, and discardable as a batch', async () => {
  const draft = {
    rights: [{ path: 'a.txt', isDir: false, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write: true, delete: false, create: false } }],
    git: { from: 'read-only', to: 'commit' },
    reasons: ['rights changed (a path rule)', 'git access changed'],
    conflict: null,
  }
  const control = {
    'sess-1': uiControl({
      draft,
      preview: { agent: 'claude', resume: 'claude --continue', dropped: ['--token'], others: ['vite'] },
    }),
  }
  const boot = () => bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control })

  const { harness: h } = boot()
  await h.flush()
  // Outside the Files tab the staged batch is only pointed at, with the way there, never saved.
  assert.match(h.visibleText(), /Unsaved file or Git changes are waiting/)
  assert.equal(h.buttons('Save changes and restart shell').length, 0)
  h.click(h.button('Review unsaved changes'))
  await h.flush()
  assert.equal(tabButton(h, 'Files').className, 'tab active')

  assert.match(h.textOf('draft-review'), /Unsaved changes \u2014 review before saving/)
  assert.match(h.textOf('draft-review'), /not yet in its pending rules, and the running shell is unchanged/)
  assert.match(h.textOf('draft-review'), /a\.txt \u2014 Read only \u2192 Edit/)
  assert.match(h.textOf('draft-review'), /Git access: Read only \u2192 Allow commits/)
  assert.match(h.textOf('draft-review'), /Why a restart: rights changed \(a path rule\); git access changed\./)
  assert.match(h.textOf('draft-review'), /Restart resumes claude with: claude --continue\./)
  assert.match(h.textOf('draft-review'), /Not carried over: --token\./)
  assert.match(h.textOf('draft-review'), /These will end and are not resumed: vite\./)
  // The staged rights show in the tree itself, and the plain Restart and Apply buttons stand down.
  assert.equal(accessSelect(h, 'a.txt').value, 'edit', 'the staged level shows in the tree')
  assert.equal(h.buttons('Restart session').length, 0)
  assert.equal(h.buttons('Apply and restart shell').length, 0)

  h.click(h.button('Save changes and restart shell'))
  await h.flush()
  const savePost = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/draft/save')
  assert.ok(savePost, 'save-and-restart was posted to the selected session')
  assert.equal(savePost.method, 'POST')
  assert.deepEqual(savePost.body, {})

  // Discarding asks first, then forgets the whole batch without saving any of it.
  const discardBoot = boot()
  await discardBoot.harness.flush()
  await clickTab(discardBoot.harness, 'Files')
  discardBoot.harness.click(discardBoot.harness.button('Discard unsaved changes'))
  await discardBoot.harness.flush()
  assert.match(discardBoot.harness.textOf('draft-review'), /Discard all unsaved file and Git changes\?/)
  assert.ok(!discardBoot.harness.fetchCalls.some(c => c.url.endsWith('/control/draft/discard')), 'nothing discarded before the confirmation')
  discardBoot.harness.click(discardBoot.harness.button('Yes, discard them'))
  await discardBoot.harness.flush()
  const discardPost = discardBoot.harness.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/draft/discard')
  assert.ok(discardPost, 'the discard was posted after confirming')
  assert.ok(!discardBoot.harness.fetchCalls.some(c => c.url.endsWith('/control/draft/save')), 'discarding never saved')
  assert.ok(!discardBoot.harness.fetchCalls.some(c => c.url.endsWith('/control/draft/rights') || c.url.endsWith('/control/draft/git')), 'the discard re-saved nothing')

  // A batch that conflicts with the session's pending rules must be discarded before saving.
  const conflicted = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ draft: { ...draft, conflict: 'The rights for a.txt changed in this session\'s pending policy since these unsaved changes were made.' } }) },
  })
  await conflicted.harness.flush()
  await clickTab(conflicted.harness, 'Files')
  assert.match(conflicted.harness.textOf('draft-review'), /changed in this session's pending policy since these unsaved changes/)
  assert.equal(conflicted.harness.button('Save changes and restart shell').disabled, true, 'saving is refused while the batch conflicts')
  assert.equal(conflicted.harness.button('Discard unsaved changes').disabled, false, 'discarding stays available')
})

test('dashboard: the Network tab shows a status line, grouped hosts, a restart difference box and adds hosts', async () => {
  const policy = (allow, effective) => ({ mode: 'restricted', presets: [], allow, effective })
  const control = {
    'sess-1': uiControl({
      applied: policy(['a.example:443'], ['a.example:443']),
      pending: policy(['a.example:443', 'b.example:443'], ['a.example:443', 'b.example:443']),
      denials: [
        { target: 'refused2.example:443', kind: 'denied', reason: 'not in the allowlist', count: 2, lastSeen: 1_700_000_000_000, offerable: true },
        { target: 'odd.example:8443', kind: 'denied', reason: 'refused', count: 1, lastSeen: 1_700_000_000_000, offerable: false },
      ],
    }),
  }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control })
  await h.flush()
  await clickTab(h, 'Network')
  const text = h.visibleText()
  assert.match(text, /Restricted — the agent can reach 2 hosts/)
  assert.match(text, /Change in Settings/)
  assert.match(text, /Added by you/)
  assert.match(text, /a\.example:443/)
  assert.match(text, /b\.example:443/)
  assert.match(text, /added by you/)
  assert.match(text, /Waiting for restart/)
  assert.match(text, /Hosts added: b\.example:443/)
  assert.match(text, /Blocked hosts/)
  assert.match(text, /not a valid host:443 denial, so it cannot be allowed here/)
  assert.doesNotMatch(text, /Applied: restricted/)
  assert.doesNotMatch(text, /Pending for this session/)
  assert.doesNotMatch(text, /Recent denials from the running shell/)
  assert.equal(h.buttons('Switch to open networking').length, 0, 'the mode switch lives in Settings now')
  assert.equal(h.buttons('Switch to restricted networking').length, 0)
  assert.ok(!h.fetchCalls.some(c => c.url.endsWith('/control/network/mode')))

  h.input(h.byId('ctl-network-add-host'), '  extra.example:443 ')
  await h.flush()
  h.click(h.button('Add host'))
  await h.flush()
  const addPost = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/network/allow')
  assert.ok(addPost, 'the typed host was posted')
  assert.deepEqual(addPost.body, { host: 'extra.example:443' }, 'the host is trimmed')
  assert.equal(h.byId('ctl-network-add-host').value, '', 'the box is cleared after a successful add')

  h.click(h.button('Allow refused2.example:443'))
  await h.flush()
  const allowPost = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/network/allow-denied')
  assert.ok(allowPost, 'the denial was allowed through its own route')
  assert.deepEqual(allowPost.body, { host: 'refused2.example:443' })

  h.click(h.button('Change in Settings'))
  await h.flush()
  assert.equal(tabButton(h, 'Settings').className, 'tab active', 'the status line links to the Settings tab')
})

test('dashboard: a removal that waits for a restart says the host can still be reached', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({
      applied: { mode: 'restricted', presets: ['npm'], allow: [], effective: ['registry.npmjs.org:443'] },
      pending: { mode: 'restricted', presets: [], allow: [], effective: [] },
    }) },
  })
  await h.flush()
  await clickTab(h, 'Network')
  const text = h.visibleText()
  assert.match(text, /Restricted — the agent can reach 1 host/)
  assert.match(text, /Hosts removed: registry\.npmjs\.org:443/)
  assert.match(text, /can still be reached until the restart/)
})

test('dashboard: a host replaced by another counts once until the restart', async () => {
  const rules = host => ({ mode: 'restricted', presets: [], allow: [host], effective: [host] })
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control: { 'sess-1': uiControl({ applied: rules('old.example:443'), pending: rules('new.example:443') }) } })
  await h.flush()
  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /Restricted — the agent can reach 1 host(?!s)/)
})

test('dashboard: a learning run says every host is let through and offers no removal', async () => {
  const rules = { mode: 'restricted', presets: [], allow: ['a.example:443'], effective: ['a.example:443'] }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control: { 'sess-1': uiControl({ applied: rules, pending: rules }) }, networks: { 'sess-1': { learning: true } } })
  await h.flush()
  await clickTab(h, 'Network')
  assert.match(h.visibleText(), /Learning — every host is let through/)
  assert.doesNotMatch(h.visibleText(), /the agent can reach/)
  assert.equal(h.all('button').filter(button => (button.getAttribute('aria-label') ?? '').startsWith('Remove host')).length, 0)
})

test('dashboard: removing a host asks first, then posts it to its own route', async () => {
  const rules = { mode: 'restricted', presets: [], allow: ['a.example:443', 'b.example:443'], effective: ['a.example:443', 'b.example:443'] }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control: { 'sess-1': uiControl({ applied: rules, pending: rules }) } })
  await h.flush()
  await clickTab(h, 'Network')
  const labelled = label => h.all('button').filter(button => button.getAttribute('aria-label') === label)
  const posts = () => h.fetchCalls.filter(c => c.url === '/api/sessions/sess-1/control/network/remove')

  h.click(labelled('Remove host b.example:443')[0])
  await h.flush()
  assert.equal(posts().length, 0, 'the first press only asks')
  assert.match(h.visibleText(), /Open connections to it are closed/)
  assert.equal(labelled('Confirm removing host a.example:443').length, 0)

  h.click(labelled('Keep host b.example:443')[0])
  await h.flush()
  assert.equal(labelled('Confirm removing host b.example:443').length, 0)

  h.click(labelled('Remove host b.example:443')[0])
  await h.flush()
  h.click(labelled('Confirm removing host b.example:443')[0])
  await h.flush()
  assert.deepEqual(posts().map(c => c.body), [{ host: 'b.example:443' }])
})

test('dashboard: identical network rules show the host list directly, without an applied/pending block', async () => {
  const rules = { mode: 'restricted', presets: ['opencode-go'], allow: ['api.example.com:443'], effective: ['api.example.com:443', 'models.opencode.ai:443', 'opencode.ai:443'] }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ applied: rules, pending: rules }) },
  })
  await h.flush()
  await clickTab(h, 'Network')
  const text = h.visibleText()
  assert.match(text, /Restricted — the agent can reach 3 hosts/)
  assert.match(text, /OpenCode Go/, 'presets have friendly names')
  assert.match(text, /models\.opencode\.ai:443/)
  assert.match(text, /opencode\.ai:443/)
  assert.match(text, /api\.example\.com:443/)
  assert.match(text, /added by you/)
  assert.doesNotMatch(text, /Waiting for restart/, 'no restart box when applied and pending match')
  assert.doesNotMatch(text, /Applied: restricted/)
  assert.doesNotMatch(text, /Running shell and pending rules/)
  assert.doesNotMatch(text, /Effective list/)
  assert.doesNotMatch(text, /Explicit entries/)
  assert.equal(h.document.getElementById('network-diff'), null)

  const open = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ applied: { mode: 'open', presets: [], allow: [], effective: [] }, pending: { mode: 'open', presets: [], allow: [], effective: [] } }) },
  })
  await open.harness.flush()
  await clickTab(open.harness, 'Network')
  assert.match(open.harness.visibleText(), /Open — the agent shares your network/)
})

test('dashboard: the Network tab difference box lists a mode change waiting for restart', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: {
      'sess-1': uiControl({
        applied: { mode: 'restricted', presets: ['npm'], allow: ['a.example:443'], effective: ['a.example:443'] },
        pending: { mode: 'open', presets: [], allow: [], effective: [] },
      }),
    },
  })
  await h.flush()
  await clickTab(h, 'Network')
  const diff = h.byId('network-diff')
  assert.match(diff.textContent, /Waiting for restart/)
  assert.match(diff.textContent, /Mode: restricted → open/)
  assert.match(diff.textContent, /Presets removed: npm/)
  assert.match(diff.textContent, /Hosts removed: a\.example:443/)
})

test('dashboard: a pending restart explains itself and applies through the control socket, with overload and problem banners', async () => {
  const control = {
    'sess-1': uiControl({
      change: { kind: 'restart', reasons: ['rights changed'], added: [] },
      preview: { agent: 'claude', resume: 'claude --resume abc', dropped: ['--token'], others: ['vite'] },
      problem: 'the policy file cannot be used',
      overload: { level: 'critical', why: 'the session uses too much memory', actsInMs: 29_500 },
    }),
  }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, control })
  await h.flush()
  assert.match(h.visibleText(), /Why a restart: rights changed\./)
  assert.match(h.visibleText(), /Restart resumes claude with: claude --resume abc\./)
  assert.match(h.visibleText(), /Not carried over: --token\./)
  assert.match(h.visibleText(), /These will end and are not resumed: vite\./)
  assert.match(h.visibleText(), /Overload critical: the session uses too much memory/)
  assert.match(h.visibleText(), /Vajra will act in about 30s if this does not clear\./)
  assert.match(h.visibleText(), /The rules cannot be used: the policy file cannot be used/)

  h.click(h.button('Apply and restart shell'))
  await h.flush()
  const post = h.fetchCalls.find(c => c.url === '/api/sessions/sess-1/control/apply')
  assert.ok(post, 'apply was posted to the selected session')
  assert.equal(post.method, 'POST')
  assert.deepEqual(post.body, {})
})

test('dashboard: headless and stale sessions are read-only in Files and Network, with the reason in one line', async () => {
  for (const [overrides, pattern] of [
    [{ headless: true }, /headless, so its rules cannot be changed here/],
    [{ state: 'stale' }, /stale: its recorded process is gone, so its rules cannot be changed here/],
  ]) {
    const { harness: h } = bootDashboard({
      sessions: [uiSummary('sess-1', overrides)],
      details: { 'sess-1': uiDetail(overrides) },
    })
    await h.flush()
    await clickTab(h, 'Files')
    assert.match(h.visibleText(), pattern)
    assert.equal(h.all('.level').length, 0, 'no access-level selectors when read-only')
    assert.equal(h.document.getElementById('git-mode'), null, 'no Git selector when read-only')
    await clickTab(h, 'Network')
    assert.match(h.visibleText(), pattern)
    assert.equal(h.document.getElementById('ctl-network-add-host'), null, 'no add-host box when read-only')
  }
})

test('dashboard: an edit in flight, an expanded folder and a half-typed host survive a poll', async () => {
  let resolveRights
  const rightsAnswer = new Promise(resolve => { resolveRights = resolve })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    posts: { rights: () => rightsAnswer.then(() => ({ ok: true })) },
  })
  await h.flush()
  await clickTab(h, 'Files')

  const folder = h.all('.name').find(el => el.textContent.includes('src'))
  h.click(folder.children.find(el => el.tagName === 'BUTTON'))
  await h.flush()
  assert.match(h.textOf('perm-tree'), /in\.txt/)

  const aSelect = accessSelect(h, 'a.txt')
  h.change(aSelect, 'edit')

  await h.runIntervals()
  assert.match(h.textOf('perm-tree'), /in\.txt/, 'the expanded folder stays expanded across the poll')
  assert.equal(accessSelect(h, 'a.txt').value, 'edit', 'the edit still in flight is not reverted by the poll')
  assert.equal(accessSelect(h, 'a.txt').disabled, true, 'the same path cannot be submitted twice while the edit is in flight')
  assert.equal(h.buttons('Restart session').length, 0, 'restart waits for the pending edit')
  resolveRights()
  await h.flush()
  assert.deepEqual(h.fetchCalls.find(c => c.url.endsWith('/control/draft/rights')).body, { path: 'a.txt', isDir: false, read: true, write: true, delete: false, create: false })

  await clickTab(h, 'Network')
  h.input(h.byId('ctl-network-add-host'), 'half-typed.example:44')
  await h.flush()
  await h.runIntervals()
  assert.equal(h.byId('ctl-network-add-host').value, 'half-typed.example:44', 'the half-typed host survives the poll rebuild')
  assert.equal(tabButton(h, 'Network').className, 'tab active')
})

test('dashboard: a staged batch cannot be saved or discarded while another edit is in flight', async () => {
  let resolveRights
  const held = new Promise(resolve => { resolveRights = resolve })
  const draft = {
    rights: [{ path: 'a.txt', isDir: false, before: { read: true, write: false, delete: false, create: false }, after: { read: true, write: true, delete: false, create: false } }],
    git: null, reasons: [], conflict: null,
  }
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': uiControl({ draft }) },
    posts: { rights: () => held.then(() => ({ ok: true })) },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const box = accessSelect(h, 'a.txt')
  h.change(box, 'read')
  assert.equal(h.button('Save changes and restart shell').disabled, true)
  assert.equal(h.button('Discard unsaved changes').disabled, true)
  resolveRights()
  await h.flush()
  assert.equal(h.button('Save changes and restart shell').disabled, false)
})

test('dashboard: switching session while requests are in flight never shows the old session answer under the new one', async () => {
  const alpha = uiSummary('sess-a', { name: 'alpha work', project: '/tmp/alpha' })
  const beta = uiSummary('sess-b', { name: 'beta work', project: '/tmp/beta' })
  const { harness: h, routes } = bootDashboard({
    sessions: [alpha, beta],
    details: { 'sess-a': uiDetail({ id: 'sess-a', name: 'alpha work', project: '/tmp/alpha' }), 'sess-b': uiDetail({ id: 'sess-b', name: 'beta work', project: '/tmp/beta' }) },
  })
  await h.flush()
  assert.match(h.textOf('detail-title'), /alpha work/)

  let resolveStatus
  const held = new Promise(resolve => { resolveStatus = resolve })
  h.routes = url => (url === '/api/sessions/sess-a/control/status' ? held.then(() => routes(url)) : routes(url))
  await h.runIntervals()

  h.click(h.all('.session').find(row => row.textContent.includes('beta work')))
  await h.flush()
  assert.match(h.textOf('detail-title'), /beta work/)

  resolveStatus()
  await h.flush()
  assert.match(h.textOf('detail-title'), /beta work/, 'the late alpha answer did not replace beta')
  assert.equal(h.all('.selected').length, 1)
  assert.match(h.all('.selected')[0].textContent, /beta work/)
})

test('dashboard: a rights edit in flight for one session is sent only to that session when the selection moves', async () => {
  const alpha = uiSummary('sess-a', { name: 'alpha work', project: '/tmp/alpha' })
  const beta = uiSummary('sess-b', { name: 'beta work', project: '/tmp/beta' })
  let resolveRights
  const held = new Promise(resolve => { resolveRights = resolve })
  const { harness: h } = bootDashboard({
    sessions: [alpha, beta],
    details: { 'sess-a': uiDetail({ id: 'sess-a', name: 'alpha work' }), 'sess-b': uiDetail({ id: 'sess-b', name: 'beta work' }) },
    posts: { rights: () => held.then(() => ({ ok: true })) },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const writeSelect = accessSelect(h, 'a.txt')
  h.change(writeSelect, 'edit')

  h.click(h.all('.session').find(row => row.textContent.includes('beta work')))
  await h.flush()
  resolveRights()
  await h.flush()

  const rightsPosts = h.fetchCalls.filter(c => c.url.endsWith('/control/draft/rights'))
  assert.equal(rightsPosts.length, 1)
  assert.equal(rightsPosts[0].url, '/api/sessions/sess-a/control/draft/rights', 'the staged edit went to alpha only, never to beta')
  assert.match(h.textOf('detail-title'), /beta work/)
})

test('dashboard: hostile strings from the control socket appear only as text', async () => {
  const hostileControl = uiControl({
    change: { kind: 'restart', reasons: [`why ${HOSTILE}`], added: [] },
    preview: { agent: HOSTILE, resume: HOSTILE, dropped: [HOSTILE], others: [HOSTILE] },
    problem: HOSTILE,
    overload: { level: 'warning', why: HOSTILE },
    applied: { mode: 'restricted', presets: [HOSTILE], allow: [HOSTILE], effective: [HOSTILE] },
    denials: [{ target: HOSTILE, kind: 'denied', reason: HOSTILE, count: 1, lastSeen: 0, offerable: false }],
  })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: { 'sess-1': hostileControl },
    lists: { 'sess-1:': { entries: [listEntry({ name: HOSTILE, path: HOSTILE, locked: HOSTILE })], create: false, read: true } },
  })
  await h.flush()
  await clickTab(h, 'Files')
  assert.ok(h.visibleText().includes(HOSTILE), 'Files shows the hostile text as text')
  await clickTab(h, 'Network')
  assert.ok(h.visibleText().includes(HOSTILE), 'Network shows the hostile text as text')
  assert.ok(h.textWrites.some(w => w.text.includes(HOSTILE)))
  const tags = new Set()
  const collect = el => { tags.add(el.tagName); for (const child of el.childNodes) if (child._isElement) collect(child) }
  collect(h.document.body)
  assert.ok(!tags.has('IMG'), `no IMG element was created (tags: ${[...tags].join(',')})`)
})

// A message that reports work already started or done ends when that work is over; one that describes the present stays.
test('dashboard: "Restarting the shell" ends once the restart is over, and not before it has been on screen long enough to read', async () => {
  let phase = 'pending'
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: () => (phase === 'restarting' ? null : uiControl({ change: { kind: phase === 'pending' ? 'restart' : 'none', reasons: [], added: [] } })),
  })
  await h.flush()
  h.click(h.button('Apply and restart shell'))
  await h.flush()
  assert.match(h.textOf('banner-text'), /Restarting the shell/)

  // The restart is already over and nothing is pending, but the message has only just appeared.
  phase = 'done'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'a message stays on screen long enough to read')

  // While the shell is away the receipt stays, however long it has been.
  h.advanceTime(3000)
  phase = 'restarting'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'the restart is still going on')

  // It is back with nothing pending: the message describes a restart that is over.
  phase = 'done'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true, 'the finished restart is no longer announced')
})

test('dashboard: a restart too quick to show a gap is taken as over after three quiet polls', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  h.click(h.button('Restart session'))
  await h.flush()
  assert.match(h.textOf('banner-text'), /restart requested/)
  // The click itself is followed by one poll, which counts as the first of the three.
  h.advanceTime(3000)
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'two polls are not yet enough')
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true)
})

test('dashboard: a restart message stays while the session still has rules waiting for a restart', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1', { rulesChanged: true })],
    details: { 'sess-1': uiDetail({ rulesChanged: true }) },
  })
  await h.flush()
  h.click(h.button('Restart to apply the new rules'))
  await h.flush()
  h.advanceTime(10_000)
  for (let i = 0; i < 4; i += 1) await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'the new rules are not applied yet, so the message still holds')
})

test('dashboard: "Stopped" ends once the session is no longer running', async () => {
  const sessions = [uiSummary('sess-1')]
  const { harness: h } = bootDashboard({ sessions, details: { 'sess-1': uiDetail() } })
  await h.flush()
  h.click(h.button('Stop session'))
  await h.flush()
  h.click(h.button('Yes, stop it'))
  await h.flush()
  assert.match(h.textOf('banner-text'), /stopped the session/)
  h.advanceTime(3000)
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'the session is still listed as running')
  sessions[0].state = 'ended'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true)
})

test('dashboard: a problem shown after a receipt is not cleared by the polls', async () => {
  const { harness: h, routes } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  h.click(h.button('Restart session'))
  await h.flush()
  h.routes = url => (url === '/api/sessions' ? { networkError: new Error('fetch failed') } : routes(url))
  await h.runIntervals()
  h.advanceTime(10_000)
  assert.match(h.textOf('banner-text'), /Lost the connection/)
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'a lost connection is current state and stays')
  assert.equal(h.byId('banner').className, 'error')
})


test('dashboard: rows show project and human start time, exit 130 is muted stopped, and other non-zero exits are badges', async () => {
  const now = Date.now()
  const day = new Date(now)
  const todayLate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 20, 41).toISOString()
  const todayEarly = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 19, 5).toISOString()
  const older = new Date(day.getFullYear(), (day.getMonth() + 6) % 12, 13, 10, 0)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const olderLabel = months[older.getMonth()] + ' 13'
  const sessions = [
    uiSummary('stopped-1', { name: 'shell@vajra', project: '/tmp/vajra', state: 'ended', exitCode: 130, startedAt: todayLate, endedAt: todayLate }),
    uiSummary('failed-1', { name: 'shell@vajra', project: '/tmp/vajra', state: 'ended', exitCode: 1, startedAt: todayEarly, endedAt: todayEarly }),
    uiSummary('clean-1', { name: 'shell@vajra', project: '/tmp/vajra', state: 'ended', exitCode: 0, startedAt: older.toISOString(), endedAt: older.toISOString() }),
  ]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()
  const rows = h.all('.session')
  assert.equal(rows.length, 3)
  assert.match(rows[0].textContent, /shell@vajra/)
  assert.match(rows[0].textContent, /vajra/)
  assert.match(rows[0].textContent, /today 20:41/)
  assert.match(rows[0].textContent, /stopped/)
  assert.equal(rows[0].querySelectorAll('.badge').length, 0, 'stopped is muted text, not a warning badge')
  assert.ok(!rows[0].textContent.includes('exit 130'))

  assert.match(rows[1].textContent, /today 19:05/, 'identical names are told apart by start time')
  assert.match(rows[1].textContent, /exit 1/)
  const badge = rows[1].querySelector('.badge')
  assert.ok(badge, 'another non-zero exit gets a warning badge')
  assert.equal(badge.textContent, 'exit 1')
  assert.ok(!rows[1].textContent.includes('stopped'))

  assert.match(rows[2].textContent, new RegExp(olderLabel))
  assert.equal(rows[2].querySelectorAll('.badge').length, 0, 'a clean exit needs no badge')
})

test('dashboard: the header shows the running count once, and the switch keeps plain counts', async () => {
  const sessions = [
    uiSummary('run-1', { name: 'runner one', state: 'running' }),
    uiSummary('cmd-run', { name: 'shell@proj', agent: null, command: ['sleep', '9'], state: 'running' }),
    uiSummary('end-1', { name: 'ended one', state: 'ended', endedAt: '2026-01-01T00:05:00.000Z' }),
  ]
  const { harness: h } = bootDashboard({ sessions, details: detailsFor(sessions) })
  await h.flush()
  const header = h.all('header')[0]
  assert.match(header.textContent, /2 running/)
  assert.equal((header.textContent.match(/running/g) ?? []).length, 1, 'the running count appears once in the header')
  assert.equal(h.byId('view-sessions').textContent, 'Sessions 2')
  assert.equal(h.byId('view-commands').textContent, 'Commands 1')
  assert.ok(!h.byId('view-sessions').textContent.includes('running'))
  assert.ok(!h.byId('view-commands').textContent.includes('running'))
})

test('dashboard: the session header shows the folder name, start time, duration, network chip, and the More menu', async () => {
  const now = Date.now()
  const day = new Date(now)
  const startedAt = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 20, 41).toISOString()
  const summary = uiSummary('sess-1', { name: 'my session', project: '/home/me/work/vajra-app', startedAt, durationMs: 12 * 60 * 1000, network: 'restricted' })
  const detail = uiDetail({ name: 'my session', project: '/home/me/work/vajra-app', startedAt, durationMs: 12 * 60 * 1000, network: 'restricted' })
  const { harness: h } = bootDashboard({ sessions: [summary], details: { 'sess-1': detail } })
  await h.flush()
  const projectEl = h.document.querySelectorAll('.project-name')[0]
  assert.ok(projectEl, 'the folder name is shown')
  assert.equal(projectEl.textContent, 'vajra-app')
  assert.equal(projectEl.title, '/home/me/work/vajra-app', 'the full path is kept in the tooltip')
  assert.match(h.visibleText(), /started 20:41 · 12 min/)
  assert.ok(h.all('.chip').some(chip => chip.textContent === 'restricted network'), 'the network mode is a small chip')
  assert.equal(h.button('Restart session').className, 'secondary')
  assert.equal(h.button('Stop session').className, 'danger')
  assert.equal(h.buttons('Export Markdown').length, 0, 'the actions menu starts closed')
  await openMore(h)
  const items = h.byId('session-menu').querySelectorAll('.menu-item').map(el => el.textContent)
  assert.deepEqual(items, ['Export Markdown', 'Export JSON'], 'a running session has exports but no Remove')
})

test('dashboard: exports appear once, in the More menu, and are not repeated under each tab', async () => {
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  assert.equal(h.buttons('Export Markdown').length, 0)
  assert.equal(h.buttons('Export JSON').length, 0)
  await openMore(h)
  assert.equal(h.buttons('Export Markdown').length, 1)
  assert.equal(h.buttons('Export JSON').length, 1)
  await clickTab(h, 'Files')
  assert.equal(h.buttons('Export Markdown').length, 0, 'changing tabs closes the menu and adds no repeat export blocks')
  await openMore(h)
  assert.equal(h.buttons('Export Markdown').length, 1, 'the exports are offered once on the Files tab too')
  await clickTab(h, 'Activity')
  assert.equal(h.buttons('Export Markdown').length, 0)
})

test('dashboard: an empty pane shows the first-run guide with what Vajra is, how to start, and each tab', async () => {
  const { harness: h } = bootDashboard({ sessions: [] })
  await h.flush()
  const text = h.textOf('detail')
  assert.match(text, /Vajra runs a coding agent/)
  assert.match(text, /run vajra in a project folder/)
  for (const label of ['Overview', 'Files', 'Network', 'Activity', 'Settings']) {
    assert.ok(text.includes(label), `the guide names ${label}`)
  }
})

test('dashboard: a missing or rejected sign-in link explains in plain words how to sign in again', async () => {
  const { harness: h, routes } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
  })
  await h.flush()
  h.routes = url => (url === '/api/sessions' ? { status: 401, body: { error: 'missing or wrong token' } } : routes(url))
  await h.runIntervals()
  assert.equal(h.byId('banner').className, 'error')
  assert.equal(h.textOf('banner-text'), 'This page needs its sign-in link. In a terminal run vajra ui, then open the link it prints (it ends in #…). A new tab, another device or a restarted dashboard needs a fresh link.')
  assert.equal(h.textOf('status'), 'No valid link')
})

// ---- The Settings tab ----

const OPEN_SENTENCE = 'Switch to open networking: the network restriction is removed, the shell shares the host network again, and the allowlist is cleared.'
const COMMIT_SENTENCE = 'Allow Git commits: the agent can write commits and move any branch of this repository.'

function settingRow(name, overrides = {}) {
  const defs = {
    network: { label: 'Network', description: 'restricted reaches only the agent model API; open shares the host network.', type: 'enum', values: ['restricted', 'open'], builtIn: 'restricted', confirms: { open: OPEN_SENTENCE } },
    git: { label: 'Git access', description: 'read-only keeps .git unwritable; commit lets the agent write commits.', type: 'enum', values: ['read-only', 'commit'], builtIn: 'read-only', confirms: { commit: COMMIT_SENTENCE }, notDefault: { commit: 'commit mode is chosen for one session, never stored as a default' } },
    tracing: { label: 'Recording', description: 'off records nothing; exec records commands.', type: 'enum', values: ['off', 'exec', 'full', 'reads'], builtIn: 'exec', confirms: {} },
    clipboardImages: { label: 'Clipboard images', description: 'lets the agent receive a pasted image.', type: 'boolean', values: [true, false], builtIn: true, confirms: {}, wired: false, apply: 'live', liveNote: 'Off applies now. On applies now while this session still has its clipboard broker; a session that started with images off needs a restart to get one.', note: 'The clipboard image broker is not in this build yet, so this value is stored and shown but nothing acts on it. It defaults to on.' },
  }
  const def = defs[name]
  const value = overrides.value ?? def.builtIn
  const base = {
    name,
    label: def.label,
    description: def.description,
    type: def.type,
    choices: def.values.map(choice => ({ value: choice, confirm: def.confirms[choice] ?? null, notDefault: def.notDefault?.[choice] ?? null })),
    value,
    source: 'builtIn',
    sourceText: 'built-in',
    from: null,
    layers: { builtIn: def.builtIn },
    overridden: false,
    fallback: def.builtIn,
    fallbackSource: 'builtIn',
    fallbackSourceText: 'built-in',
    applied: value,
    pendingRestart: false,
    apply: def.apply ?? 'restart',
    liveNote: def.liveNote ?? null,
    wired: def.wired ?? true,
    note: def.note ?? null,
  }
  return { ...base, ...overrides }
}

const settingsAnswer = (rows, extra = {}) => ({ settings: rows, pendingRestart: rows.some(row => row.pendingRestart), ...extra })
const defaultRows = () => [settingRow('network'), settingRow('git'), settingRow('tracing'), settingRow('clipboardImages')]

async function openSettings(options) {
  const booted = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, ...options })
  await booted.harness.flush()
  await clickTab(booted.harness, 'Settings')
  return booted.harness
}
const settingsPosts = h => h.fetchCalls.filter(call => call.method === 'POST' && call.url === '/api/sessions/sess-1/control/settings')
const selectFor = (h, labelStart) => {
  const found = h.all('select').filter(select => (select.getAttribute('aria-label') ?? '').startsWith(labelStart))
  assert.equal(found.length, 1, `one select labelled ${labelStart}`)
  return found[0]
}

test('dashboard: the Settings tab lists each setting with its value, where the value comes from, and whether it waits for a restart', async () => {
  const rows = [
    settingRow('network'),
    settingRow('git', { value: 'commit', source: 'session', sourceText: 'this session', overridden: true, applied: 'read-only', pendingRestart: true, layers: { builtIn: 'read-only', session: 'commit' } }),
    settingRow('tracing', { value: 'off', source: 'global', sourceText: 'global default', from: 'agents.claude', layers: { builtIn: 'exec', global: 'off' }, applied: 'off' }),
    settingRow('clipboardImages'),
  ]
  const h = await openSettings({ posts: { settings: settingsAnswer(rows) } })
  const text = h.visibleText()
  assert.match(text, /Git access/)
  assert.match(text, /this session/)
  assert.match(text, /global default \(agents\.claude\)/)
  assert.match(text, /built-in/)
  assert.match(text, /applies on restart/)
  assert.match(text, /applies now when it can/)
  assert.match(text, /Off applies now\./, 'what is live and what is not is spelled out for a live setting')
  assert.match(text, /Now commit \u2014 built-in read-only \u2192 this session commit/, 'the chain of layers is spelled out')
  assert.match(text, /Waiting for a restart: the running shell has read-only\./)
  assert.match(text, /The clipboard image broker is not in this build yet/, 'a placeholder says nothing acts on it')
  assert.equal(h.buttons('Clear: back to read-only (built-in)').length, 1, 'only a setting with this session\'s own choice offers a clear, and says what it falls back to')
  assert.ok(h.fetchCalls.some(call => call.method === 'GET' && call.url === '/api/sessions/sess-1/control/settings'))
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/control/settings') && call.method === 'POST'), 'viewing posts nothing')
})

test('dashboard: the settings are fetched only while the tab is open, and an ended session has none to change', async () => {
  const booted = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, posts: { settings: settingsAnswer(defaultRows()) } })
  const h = booted.harness
  await h.flush()
  assert.ok(!h.fetchCalls.some(call => call.url.endsWith('/control/settings')), 'not asked for until the tab is shown')
  const ended = bootDashboard({ sessions: [uiSummary('sess-1', { state: 'ended', endedAt: '2026-01-01T00:05:00.000Z', pid: null })], details: { 'sess-1': uiDetail({ state: 'ended' }) }, control: null })
  await ended.harness.flush()
  await clickTab(ended.harness, 'Settings')
  assert.match(ended.harness.visibleText(), /vajra session permissions sess-1/)
  assert.ok(!ended.harness.fetchCalls.some(call => call.url.endsWith('/control/settings')))
})

test('dashboard: choosing a value posts the setting\'s name and the value to this session, and the answer says it waits for a restart', async () => {
  const h = await openSettings({ posts: { settings: (id, call) => (call.method === 'POST' ? { ok: true, live: false, ...settingsAnswer([settingRow('tracing', { value: 'off', source: 'session', sourceText: 'this session', overridden: true, applied: 'exec', pendingRestart: true })]) } : settingsAnswer(defaultRows())) } })
  h.change(selectFor(h, 'Recording for this session only'), 'off')
  await h.flush()
  assert.deepEqual(settingsPosts(h).map(call => call.body), [{ name: 'tracing', value: 'off' }])
  assert.match(h.textOf('banner-text'), /Saved recording Off for this session\. It applies when the shell restarts\./)
  h.change(selectFor(h, 'Clipboard images for this session only'), 'false')
  await h.flush()
  assert.deepEqual(settingsPosts(h).at(-1).body, { name: 'clipboardImages', value: false }, 'a switch posts a real boolean')
  assert.match(h.textOf('banner-text'), /nothing acts on it yet|not in this build yet/)
})

test('dashboard: a choice that loosens confinement posts nothing until its sentence is confirmed, and cancelling posts nothing at all', async () => {
  const h = await openSettings({ posts: { settings: settingsAnswer(defaultRows()) } })
  const network = () => selectFor(h, 'Network for this session only')
  h.change(network(), 'open')
  await h.flush()
  assert.equal(settingsPosts(h).length, 0, 'nothing is sent before the person confirms')
  assert.match(h.visibleText(), /Switch to open networking: the network restriction is removed/)
  h.click(h.button('Cancel'))
  await h.flush()
  assert.equal(settingsPosts(h).length, 0)
  assert.doesNotMatch(h.visibleText(), /Switch to open networking/, 'cancelling closes the question')

  h.change(network(), 'open')
  await h.flush()
  h.click(h.button('Confirm'))
  await h.flush()
  assert.deepEqual(settingsPosts(h).map(call => call.body), [{ name: 'network', value: 'open', confirm: OPEN_SENTENCE }], 'the sentence the person read is the one sent back')
})

test('dashboard: clearing this session\'s choice posts null and names what the setting falls back to', async () => {
  const overridden = settingRow('network', { value: 'open', source: 'session', sourceText: 'this session', overridden: true, fallback: 'restricted', fallbackSource: 'cli', fallbackSourceText: 'typed for this run', layers: { builtIn: 'restricted', cli: 'restricted', session: 'open' }, applied: 'restricted', pendingRestart: true })
  const h = await openSettings({ posts: { settings: settingsAnswer([overridden, settingRow('git')]) } })
  h.click(h.button('Clear: back to restricted (typed for this run)'))
  await h.flush()
  assert.deepEqual(settingsPosts(h).map(call => call.body), [{ name: 'network', value: null }])
  assert.match(h.textOf('banner-text'), /Cleared network for this session only\./)
})

test('dashboard: a project or global default is saved for new sessions, not this one, and a value that may not be a default cannot be picked', async () => {
  const rows = [settingRow('git', { layers: { builtIn: 'read-only', project: 'read-only' } }), settingRow('tracing', { layers: { builtIn: 'exec', project: 'full' } })]
  const h = await openSettings({ posts: { settings: settingsAnswer(rows) } })
  h.click(h.button('Project default'))
  await h.flush()
  assert.match(h.visibleText(), /Editing the project default for new sessions\./)
  const tracing = selectFor(h, 'Recording for the project default')
  assert.equal(tracing.value, 'full', 'the select shows the project\'s own value')
  h.change(tracing, 'reads')
  await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url === '/api/sessions/sess-1/defaults').map(call => call.body), [{ scope: 'project', name: 'tracing', value: 'reads' }])
  assert.equal(settingsPosts(h).length, 0, 'nothing was sent to this session')
  assert.match(h.textOf('banner-text'), /as the project default for new sessions\. Running sessions keep what they have until they restart\./)

  const git = selectFor(h, 'Git access for the project default')
  const commit = git.childNodes.filter(option => option.textContent.startsWith('commit'))[0]
  assert.equal(commit.disabled, true, 'Git commit mode cannot be stored as a default')
  assert.match(commit.title, /never stored as a default/)

  h.change(tracing, '')
  await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url === '/api/sessions/sess-1/defaults').at(-1).body, { scope: 'project', name: 'tracing', value: null }, '"not set" clears the default')

  h.click(h.button('Global default'))
  await h.flush()
  h.change(selectFor(h, 'Recording for the global default'), 'off')
  await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url === '/api/sessions/sess-1/defaults').at(-1).body, { scope: 'global', name: 'tracing', value: 'off' })
})

test('dashboard: a default that loosens asks for the same confirmation, and sends the sentence with it', async () => {
  const h = await openSettings({ posts: { settings: settingsAnswer(defaultRows()) } })
  h.click(h.button('Project default'))
  await h.flush()
  h.change(selectFor(h, 'Network for the project default'), 'open')
  await h.flush()
  assert.equal(h.fetchCalls.filter(call => call.url.endsWith('/defaults')).length, 0)
  h.click(h.button('Confirm'))
  await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url.endsWith('/defaults')).map(call => call.body), [{ scope: 'project', name: 'network', value: 'open', confirm: OPEN_SENTENCE }])
})

test('dashboard: a refused change shows the reason and leaves the tab as it was', async () => {
  const h = await openSettings({ posts: { settings: (id, call) => (call.method === 'POST' ? { status: 400, body: { error: 'tracing must be off, exec, full, reads' } } : settingsAnswer(defaultRows())) } })
  h.change(selectFor(h, 'Recording for this session only'), 'off')
  await h.flush()
  assert.match(h.textOf('banner-text'), /tracing must be off, exec, full, reads/)
  assert.equal(h.byId('banner').hidden, false)
})

test('dashboard: Apply and restart in the Settings tab restarts through the session, says so, and the message ends when the restart is over', async () => {
  let phase = 'pending'
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    control: () => (phase === 'restarting' ? null : uiControl({ change: { kind: phase === 'pending' ? 'restart' : 'none', reasons: phase === 'pending' ? ['recording changed (exec to off)'] : [], added: [] } })),
    posts: { settings: () => settingsAnswer(phase === 'pending' ? [settingRow('tracing', { value: 'off', source: 'session', sourceText: 'this session', overridden: true, applied: 'exec', pendingRestart: true })] : [settingRow('tracing', { value: 'off', source: 'session', sourceText: 'this session', overridden: true, applied: 'off' })]) },
  })
  await h.flush()
  await clickTab(h, 'Settings')
  assert.match(h.visibleText(), /recording changed \(exec to off\)/, 'the reason a restart is needed is named')
  const inTab = h.buttons('Apply and restart shell')
  assert.equal(inTab.length, 2, 'one beside the session\'s actions and one in the tab')
  h.click(inTab[1])
  await h.flush()
  assert.ok(h.fetchCalls.some(call => call.url === '/api/sessions/sess-1/control/apply' && call.method === 'POST'))
  assert.match(h.textOf('banner-text'), /Restarting the shell/)
  h.advanceTime(3000)
  phase = 'restarting'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, false, 'the restart is still going on')
  phase = 'done'
  await h.runIntervals()
  assert.equal(h.byId('banner').hidden, true, 'the finished restart is no longer announced')
  assert.doesNotMatch(h.visibleText(), /Waiting for a restart/)
})

test('dashboard: nothing from a settings answer is ever put in the page as HTML', async () => {
  const hostile = '<img src=x onerror=alert(1)>'
  const rows = [settingRow('network', { from: hostile, source: 'global', sourceText: hostile })]
  const h = await openSettings({ posts: { settings: settingsAnswer(rows) } })
  assert.match(h.visibleText(), /<img src=x onerror=alert\(1\)>/, 'shown as text')
  let elements = 0
  const visit = el => { for (const child of el.childNodes) if (child._isElement) { if (child.tagName === 'IMG') elements += 1; visit(child) } }
  visit(h.document.body)
  assert.equal(elements, 0, 'and never built into an element')
})

test('dashboard: recording choices show friendly labels while sending the stored values', async () => {
  const h = await openSettings({ posts: { settings: settingsAnswer([settingRow('tracing')]) } })
  const select = selectFor(h, 'Recording for this session only')
  const options = select.childNodes.filter(node => node.tagName === 'OPTION')
  assert.deepEqual(
    options.map(option => [option.value, option.textContent]),
    [['off', 'Off'], ['exec', 'Commands'], ['full', 'Commands + file changes'], ['reads', 'Everything incl. reads']],
  )
  assert.match(h.visibleText(), /from: built-in · applies on restart/)
  const more = h.all('details').find(el => el.className === 'setting-more')
  assert.ok(more, 'longer explanations sit under More')
  assert.equal(more.open, false)
  h.change(select, 'reads')
  await h.flush()
  assert.deepEqual(settingsPosts(h).map(call => call.body), [{ name: 'tracing', value: 'reads' }], 'the stored value is still reads')
  assert.match(h.textOf('banner-text'), /Saved recording Everything incl\. reads for this session\./)
})

test('dashboard: a change the session applied live says so, and nothing waits for a restart', async () => {
  const h = await openSettings({ posts: { settings: (id, call) => (call.method === 'POST' ? { ok: true, live: true, ...settingsAnswer([settingRow('clipboardImages', { value: false, source: 'session', sourceText: 'this session', overridden: true, applied: false, wired: true, note: null })]) } : settingsAnswer([settingRow('clipboardImages', { wired: true, note: null })])) } })
  h.change(selectFor(h, 'Clipboard images for this session only'), 'false')
  await h.flush()
  assert.deepEqual(settingsPosts(h).map(call => call.body), [{ name: 'clipboardImages', value: false }])
  assert.match(h.textOf('banner-text'), /Applied clipboard images off now, with no restart\./)
  assert.equal(h.buttons('Apply and restart shell').length, 0)
})

test('dashboard: the search above the file tree narrows it to the matches and opens the folders on the way', async () => {
  const asked = []
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail() },
    finds: (_id, q) => {
      asked.push(q)
      if (q !== 'page') return { matches: [], folders: {}, truncated: false }
      return {
        matches: [{ path: 'src/ui/page.ts', isDir: false }],
        folders: {
          src: [listEntry({ name: 'ui', path: 'src/ui', isDir: true, expandable: true, rights: { read: true, write: true, delete: true, create: false } }), listEntry({ name: 'other.ts', path: 'src/other.ts', rights: { read: true, write: true, delete: true, create: false } })],
          'src/ui': [listEntry({ name: 'page.ts', path: 'src/ui/page.ts', rights: { read: true, write: true, delete: true, create: false } })],
        },
        truncated: false,
      }
    },
  })
  await h.flush()
  await clickTab(h, 'Files')
  const box = () => h.document.querySelectorAll('input').find(el => el.placeholder === 'Find a file or folder')
  assert.ok(box(), 'the search box is shown')
  // The box sits above the tree it narrows.
  const tree = h.document.getElementById('perm-tree')
  assert.ok(tree.parentNode.children.indexOf(box().parentNode) < tree.parentNode.children.indexOf(tree))

  const typedInto = box()
  h.input(typedInto, 'page')
  await h.flush()
  // The session is asked only once the typing pauses, and the box being typed in is not replaced meanwhile.
  assert.equal(asked.length, 0)
  assert.equal(box(), typedInto)
  await h.runTimeouts()
  await h.flush()
  assert.deepEqual(asked, ['page'])
  assert.match(h.visibleText(), /1 match\b/)
  const treeText = h.textOf('perm-tree')
  assert.match(treeText, /page\.ts/, 'the match is drawn inside its opened folders')
  assert.match(treeText, /ui\//)
  assert.doesNotMatch(treeText, /a\.txt/, 'rows that do not lead to a match are left out')
  assert.doesNotMatch(treeText, /other\.ts/)
  const matched = h.all('.row').find(row => row.dataset.path === 'src/ui/page.ts')
  assert.match(matched.className, /\bmatch\b/)
  // Depth indents only the name column (d2 for src/ui/page.ts), so access controls stay in one column,
  // and hovering the possibly cut name shows the whole path.
  assert.match(matched.className, /\bd2\b/)
  const matchedName = matched.children.find(el => el.className === 'name')
  assert.equal(matchedName.title, 'src/ui/page.ts')
  assert.equal(h.all('.row').find(row => row.dataset.path === 'src/ui').children.find(el => el.className === 'name').title, 'src/ui/')
  // The found row keeps its access control, so it can be changed in place.
  assert.ok(accessSelect(h, 'src/ui/page.ts'))
  // A poll's rebuild hands focus back to the box being typed in.
  h.document.activeElement = box()
  await h.flush()
  assert.equal(h.focusedElement?.placeholder, 'Find a file or folder')

  h.click(h.button('Clear'))
  await h.flush()
  assert.match(h.textOf('perm-tree'), /a\.txt/, 'clearing shows the whole tree again')
  assert.equal(box().value, '')
})

test('dashboard: All traffic shows how much data went each way, and nothing when it was not recorded', async () => {
  const host = (name, extra) => ({ host: name, port: 443, target: `${name}:443`, allowed: 1, denied: 0, failed: 0, offerable: false, ...extra })
  const { harness: h } = bootDashboard({
    sessions: [uiSummary('sess-1')],
    details: { 'sess-1': uiDetail({}, { hosts: [host('big.example', { sent: 5 * 1024 * 1024, received: 1536 }), host('old.example', { sent: null, received: null })] }) },
  })
  await h.flush()
  await clickTab(h, 'Network')
  const rows = h.all('.rowline').map(row => row.textContent)
  assert.match(rows.find(text => text.includes('big.example')), /sent 5 MiB · received 1\.5 KiB/)
  assert.doesNotMatch(rows.find(text => text.includes('old.example')), /sent|received/)
})

const askedFor = (overrides = {}) => ({
  id: 'abc123', digest: 'd'.repeat(64), commit: 'c'.repeat(40), beyond: [{ what: 'read', value: HOSTILE }], task: 'first\n<b>second</b>',
  agent: 'opencode', model: 'm', read: ['src/', HOSTILE], write: ['src/auth/'], hosts: [], minutes: 5, ...overrides,
})
const delegationButton = (h, label) => {
  const actions = h.byId('delegation').children.at(-1).children
  return actions.find(button => button.textContent === label)
}
const delegationPosts = h => h.fetchCalls.filter(call => call.url.endsWith('/control/delegation'))

test('dashboard: a waiting helper request is shown as text, with what is beyond the ceiling first', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { delegation: askedFor() } } })
  await h.flush()
  const text = h.textOf('delegation')
  assert.ok(text.includes('Read: ' + JSON.stringify(HOSTILE)) && text.includes('<b>second</b>'), 'the agent\'s words are shown as they are')
  assert.ok(text.indexOf('Not in your ceiling') < text.indexOf('The whole request') && text.indexOf('The whole request') < text.indexOf('first'))
  assert.match(text, /Can change, in its own copy: "src\/auth\/"/)
  assert.match(text, /its model only/)
  assert.equal(delegationPosts(h).length, 0)
})

test('dashboard: an answer names the request that was read, and a click as it appears answers nothing', async () => {
  for (const [label, allow] of [['Allow once', true], ['Deny', false]]) {
    const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { delegation: askedFor() } } })
    await h.flush()
    h.click(delegationButton(h, label)); await h.flush()
    assert.equal(delegationPosts(h).length, 0, 'too soon to have been read')
    h.advanceTime(1500)
    h.click(delegationButton(h, label)); await h.flush()
    assert.deepEqual(delegationPosts(h).map(call => call.body), [{ id: 'abc123', digest: 'd'.repeat(64), allow }])
  }
})

test('dashboard: with no request waiting there is no card', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await h.flush()
  assert.doesNotMatch(h.textOf('detail'), /asks for a helper/)
})

test('a helper request in a session that is not selected shows on its row', async () => {
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1'), uiSummary('sess-2', { helperWaiting: true })], details: { 'sess-1': uiDetail() } })
  await h.flush()
  assert.match(h.textOf('session-list'), /helper waiting for your answer/)
  const { harness: quiet } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() } })
  await quiet.flush()
  assert.doesNotMatch(quiet.textOf('session-list'), /helper waiting/)
})

test('dashboard: two requests that differ only in how paths are split do not look the same', async () => {
  const shown = async read => {
    const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { delegation: askedFor({ read }) } } })
    await h.flush()
    return h.textOf('delegation')
  }
  assert.notEqual(await shown(['a, b/']), await shown(['a', 'b/']))
})

test('dashboard: helpers are followed live, as text, and one can be stopped', async () => {
  const run = (id, extra) => ({ id: id.repeat(12), agent: 'opencode', model: 'm', task: HOSTILE, minutes: 5, startedAt: Date.now(), endedAt: null, outcome: null, stopping: false, log: [{ at: 1000, text: 'read: a.txt' }, { at: 2000, text: HOSTILE }], ...extra })
  const status = { helpers: [run('a'), run('b', { agent: 'codex', log: [] }), run('c', { endedAt: Date.now(), outcome: { ok: true, message: 'the helper finished and changed 1 file' } }), run('d', { endedAt: Date.now(), outcome: { ok: false, message: 'it was too slow' } })] }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': status } })
  await h.flush()
  const text = () => h.textOf('helper-runs')
  assert.match(text(), /^2 helpers working/)
  assert.ok(text().includes('OpenCode') && text().includes('Codex') && text().includes(HOSTILE))
  assert.match(text(), /Done: the helper finished and changed 1 file/)
  assert.match(text(), /Ended: it was too slow/)
  assert.ok(!text().includes('read: a.txt'), 'the steps are folded')
  h.click(h.byId('helper-steps-' + 'a'.repeat(12))); await h.flush()
  assert.ok(text().includes('read: a.txt'))
  await h.runIntervals()
  assert.ok(text().includes('read: a.txt'), 'and stay unfolded across a poll')
  h.click(h.byId('helper-stop-' + 'b'.repeat(12))); await h.flush()
  assert.deepEqual(h.fetchCalls.filter(call => call.url.endsWith('/control/helper-stop')).map(call => call.body), [{ id: 'b'.repeat(12) }])
  const none = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { helpers: [] } } }).harness
  await none.flush()
  assert.equal(none.all('.helper-runs').length, 0)
})

test('dashboard: what a session was given at its start is shown beside the rules, which do not hold it', async () => {
  const typed = { allowWrite: ['src', 'a.txt'], allowDelete: ['src', 'old'], denyRead: ['docs', HOSTILE] }
  const { harness: h } = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { typed } } })
  await h.flush()
  const said = 'Edit and delete: src \u00b7 Edit: a.txt \u00b7 Delete: old \u00b7 Hidden: docs, ' + HOSTILE
  assert.ok(h.textOf('overview-can').includes('This session' + said), h.textOf('overview-can'))
  await clickTab(h, 'Files')
  assert.ok(h.textOf('perm-summary').includes('Given to this session when it started, on top of the rules here: ' + said))
  const none = bootDashboard({ sessions: [uiSummary('sess-1')], details: { 'sess-1': uiDetail() }, statuses: { 'sess-1': { typed: { allowWrite: [], allowDelete: [], denyRead: [] } } } }).harness
  await none.flush()
  assert.ok(!none.textOf('overview-can').includes('This session'))
})
