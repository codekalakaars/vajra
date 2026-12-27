import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import { FakePageHarness, extractScript } from './support/fake-dom.mjs'

// The sidebar's own module: the list rendering, the collapse toggle/rail and the remembered choice.
// The page still runs in node:vm over the strict fake DOM, so a missing DOM property fails loudly.

const dist = join(import.meta.dirname, '..', 'dist')
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)
const { SIDEBAR_JS } = await import(pathToFileURL(join(dist, 'ui', 'sidebar.js')).href)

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

function uiDetail(summaryOverrides = {}) {
  const session = {
    ...uiSummary('sess-1', summaryOverrides),
    command: ['claude'],
    policy: 'balanced',
    sources: { net: true, exec: true, files: true, changes: true },
    liveChanges: false,
  }
  return {
    session,
    hosts: [],
    changes: { created: [], modified: [], deleted: [] },
    commands: null,
    fileOperations: null,
    notes: [],
    timeline: [],
    timelineTruncated: false,
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, fileOperations: 0, notes: 0, timeline: 0 },
  }
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) { map.set(key, String(value)) },
    removeItem(key) { map.delete(key) },
  }
}

function boot({ sessions = [], details = {}, storage, port = '', narrow = false, throwStorage = false } = {}) {
  const html = renderUiPage('nonce')
  const routes = url => {
    if (url === '/api/login') return { ok: true, secret: 'login-secret' }
    if (url === '/api/sessions') return { sessions }
    const m = url.match(/^\/api\/sessions\/([^/]+)$/)
    if (m) return details[decodeURIComponent(m[1])] ?? uiDetail()
    return undefined
  }
  const harness = new FakePageHarness(html, { routes, hash: '#token=tok', port })
  if (throwStorage) {
    Object.defineProperty(harness._sandbox, 'localStorage', {
      configurable: true,
      get() { throw new Error('localStorage unavailable') },
    })
  } else if (storage !== undefined) {
    harness._sandbox.localStorage = storage
  }
  if (narrow) {
    harness._sandbox.matchMedia = query => ({ matches: query.includes('760') })
    harness._sandbox.innerWidth = 600
  }
  harness.run(html)
  return harness
}

test('sidebar: the toggle collapses and expands the list, updating aria state and labels', async () => {
  const h = boot({ sessions: [uiSummary('sess-1')], port: '7717', storage: memoryStorage() })
  await h.flush()
  const toggle = h.byId('sidebar-toggle')
  assert.equal(toggle.getAttribute('aria-label'), 'Collapse session list')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(toggle.getAttribute('aria-controls'), 'list-pane')
  assert.equal(h.byId('sidebar-body').hidden, false)
  assert.equal(h.byId('sidebar-rail').hidden, true)

  h.click(toggle)
  assert.equal(toggle.getAttribute('aria-label'), 'Expand session list')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(h.byId('sidebar-body').hidden, true, 'the list is hidden from layout and the accessibility tree')
  assert.equal(h.byId('sidebar-body').getAttribute('inert'), '')
  assert.equal(h.byId('list-pane').className, 'collapsed')
  assert.equal(h.byId('sidebar-rail').hidden, false)
  assert.equal(h.byId('sidebar-running-count').textContent, '1', 'the rail shows the running count')
  assert.ok(h.textOf('session-list').includes('proj'), 'the list content stays in the DOM while hidden')
  assert.ok(!h.visibleText().includes('Search sessions'), 'the hidden list is not rendered as visible content')

  h.click(toggle)
  assert.equal(toggle.getAttribute('aria-label'), 'Collapse session list')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(h.byId('sidebar-body').hidden, false)
  assert.equal(h.byId('sidebar-body').getAttribute('inert'), null)
  assert.equal(h.byId('sidebar-rail').hidden, true)
  assert.equal(h.byId('list-pane').className, '')
})

test('sidebar: the choice is saved per port as only collapsed/expanded and restored on boot', async () => {
  const storage = memoryStorage()
  const h = boot({ sessions: [uiSummary('sess-1')], port: '7717', storage })
  await h.flush()
  h.click(h.byId('sidebar-toggle'))
  assert.deepEqual([...storage.map.entries()], [['vajra-ui-sidebar:7717', 'collapsed']])
  assert.ok([...storage.map.values()].every(value => value === 'collapsed' || value === 'expanded'))
  assert.ok(![...storage.map.values()].some(value => /secret|token|login-secret/.test(value)), 'no credential is kept beside the preference')

  const restored = boot({ sessions: [uiSummary('sess-1')], port: '7717', storage })
  await restored.flush()
  assert.equal(restored.byId('sidebar-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(restored.byId('sidebar-toggle').getAttribute('aria-label'), 'Expand session list')
  assert.equal(restored.byId('sidebar-body').hidden, true)
  assert.equal(restored.byId('list-pane').className, 'collapsed')

  restored.click(restored.byId('sidebar-toggle'))
  assert.equal(storage.map.get('vajra-ui-sidebar:7717'), 'expanded')

  // A different dashboard port starts from its own choice (expanded by default).
  const otherPort = boot({ sessions: [uiSummary('sess-1')], port: '7718', storage })
  await otherPort.flush()
  assert.equal(otherPort.byId('sidebar-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(otherPort.byId('sidebar-body').hidden, false)
})

test('sidebar: throwing localStorage does not break the page and keeps the choice in memory', async () => {
  const h = boot({ sessions: [uiSummary('sess-1')], throwStorage: true })
  await h.flush()
  assert.equal(h.byId('banner').hidden, true)
  assert.equal(h.byId('sidebar-toggle').getAttribute('aria-expanded'), 'true')
  h.click(h.byId('sidebar-toggle'))
  assert.equal(h.byId('sidebar-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(h.byId('sidebar-body').hidden, true)
  h.click(h.byId('sidebar-toggle'))
  assert.equal(h.byId('sidebar-toggle').getAttribute('aria-expanded'), 'true')
  assert.equal(h.byId('sidebar-body').hidden, false)

  const throwingMethods = {
    getItem() { throw new Error('denied') },
    setItem() { throw new Error('denied') },
    removeItem() { throw new Error('denied') },
  }
  const h2 = boot({ sessions: [uiSummary('sess-1')], storage: throwingMethods })
  await h2.flush()
  h2.click(h2.byId('sidebar-toggle'))
  assert.equal(h2.byId('sidebar-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(h2.byId('banner').hidden, true)
})

test('sidebar: [ toggles the sidebar, but not while typing in a field', async () => {
  const h = boot({ sessions: [uiSummary('sess-1')], storage: memoryStorage() })
  await h.flush()
  const toggle = h.byId('sidebar-toggle')

  h.keydown('[')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(h.lastKeydownPrevented, true)
  h.keydown('[')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')

  const search = h.byId('search')
  search.focus()
  h.keydown('[')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'typing [ in the search box must not collapse the list')
  assert.equal(h.lastKeydownPrevented, false)
  assert.equal(search.value, '')

  h.keydown('[', { target: h.byId('status-filter') })
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'a select also keeps the shortcut for itself')
  h.keydown('[', { ctrlKey: true })
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'a modified [ is not the shortcut')
  h.keydown('[', { target: h.document.body })
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
})

test('sidebar: on a narrow screen the collapsed bar names the list and selecting a session auto-collapses', async () => {
  const h = boot({
    sessions: [uiSummary('sess-1'), uiSummary('sess-2', { name: 'second', state: 'ended', exitCode: 0 })],
    details: { 'sess-1': uiDetail(), 'sess-2': uiDetail({ id: 'sess-2', name: 'second', state: 'ended' }) },
    storage: memoryStorage(),
    narrow: true,
  })
  await h.flush()
  const toggle = h.byId('sidebar-toggle')
  const narrowLabel = h.byId('sidebar-narrow-label')
  assert.equal(narrowLabel.textContent, 'Sessions (2) \u25be')
  h.click(toggle)
  assert.equal(narrowLabel.textContent, 'Sessions (2) \u25b8')
  assert.equal(h.byId('sidebar-body').hidden, true)

  h.click(toggle)
  assert.equal(narrowLabel.textContent, 'Sessions (2) \u25be')
  // Selecting from the expanded list on a narrow screen folds the list so the detail is visible.
  const row = h.all('.session').find(element => element.title.includes('sess-1'))
  assert.ok(row, 'the session row exists in the expanded list')
  h.click(row)
  await h.flush()
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(h.byId('sidebar-body').hidden, true)
  assert.ok(h.all('.session').find(element => element.title.includes('sess-1')).className.includes('selected'))
})

test('sidebar: SIDEBAR_JS has no backtick and the assembled page script still parses', () => {
  assert.ok(!SIDEBAR_JS.includes('`'), 'SIDEBAR_JS is embedded in a template literal and must have no backtick of its own')
  const script = extractScript(renderUiPage('nonce'))
  assert.doesNotThrow(() => new Script(script))
  assert.match(script, /vajra-ui-sidebar/)
  assert.match(script, /Expand session list/)
})

test('sidebar: side by side, the list and the session scroll on their own and the page does not', () => {
  const html = renderUiPage('nonce')
  const wide = html.slice(html.indexOf('@media (min-width: 761px) {'))
  assert.match(wide, /^@media \(min-width: 761px\) \{\s*body:not\(\.stopped\) \{[^}]*height: 100dvh;[^}]*overflow: hidden; \}/)
  assert.match(wide, /#layout \{ flex: 1; min-height: 0; \}/)
  assert.match(wide, /#list-pane, #detail-pane \{ min-height: 0; \}/)
  assert.match(html, /#session-list \{ overflow-y: auto; flex: 1;/)
})

test('sidebar: a poll keeps the place in the session being read, and another session starts at its top', async () => {
  const h = boot({
    sessions: [uiSummary('sess-1'), uiSummary('sess-2')],
    details: { 'sess-1': uiDetail(), 'sess-2': uiDetail({ id: 'sess-2' }) },
    storage: memoryStorage(),
  })
  await h.flush()
  const detail = h.byId('detail')
  const row = id => h.all('.session').find(element => element.title.includes(id))
  detail.scrollTop = 300
  h.click(row('sess-1'))
  await h.flush()
  assert.equal(detail.scrollTop, 300, 'the same session drawn again stays where it was')
  h.click(row('sess-2'))
  await h.flush()
  assert.equal(detail.scrollTop, 0)
})
