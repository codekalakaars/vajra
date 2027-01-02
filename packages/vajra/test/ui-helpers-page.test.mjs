import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FakePageHarness } from './support/fake-dom.mjs'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { renderUiPage } = await load('ui/page.js')

const HOSTILE = '<img src=x onerror=alert(1)>'

function sessionSummary(id, overrides = {}) {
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

function sessionDetail(id, overrides = {}, sessionOverrides = {}) {
  const session = {
    ...sessionSummary(id, sessionOverrides),
    command: ['claude', '--resume', 'abc'],
    policy: 'balanced',
    sources: { net: true, exec: true, files: true, changes: true },
    liveChanges: false,
  }
  return {
    session,
    hosts: [],
    changes: { created: [], modified: [], deleted: [] },
    commands: { total: 0, lines: [], programs: [] },
    fileOperations: [],
    notes: [],
    timeline: [],
    timelineTruncated: false,
    truncated: false,
    omitted: { hosts: 0, created: 0, modified: 0, deleted: 0, commands: 0, fileOperations: 0, notes: 0, timeline: 0 },
    ...overrides,
  }
}

function helperPolicy(overrides = {}) {
  return {
    enabled: true,
    helpers: { opencode: ['m1'] },
    read: ['./'],
    write: ['./'],
    hide: [],
    hosts: [],
    maxMinutes: 20,
    maxRuns: 10,
    ...overrides,
  }
}

function helperView({ claude = null, opencode = null, claudeProject = null, opencodeProject = null, project = null, today = { runs: 0, minutes: 0, models: [] } } = {}) {
  return {
    mains: [
      { main: 'claude', options: [{ agent: 'opencode', installed: true }, { agent: 'codex', installed: true }], everywhere: claude, project: claudeProject },
      { main: 'opencode', options: [{ agent: 'codex', installed: true }], everywhere: opencode, project: opencodeProject },
    ],
    project,
    today,
  }
}

function boot({ sessions = [], detail = null, status = {}, helpers = helperView(), models = {}, save = () => ({ ok: true }) } = {}) {
  const statusFor = typeof status === 'function' ? status : () => status
  const routes = url => {
    if (url === '/api/login') return { ok: true, secret: 'login-secret' }
    if (url === '/api/sessions') return { sessions }
    if (url === '/api/helpers' || url.startsWith('/api/helpers?')) {
      return (_url, call) => call.method === 'POST' ? save(call.body) : (typeof helpers === 'function' ? helpers(url) : helpers)
    }
    let match = url.match(/^\/api\/helpers\/models\?agent=(.*)$/)
    if (match) {
      const agent = decodeURIComponent(match[1])
      const answer = typeof models === 'function' ? models(agent) : models[agent]
      return Array.isArray(answer) ? { models: answer } : answer ?? { models: [] }
    }
    match = url.match(/^\/api\/sessions\/([^/]+)\/control\/status$/)
    if (match) {
      return {
        project: '/tmp/proj',
        git: 'read-only',
        pending: false,
        change: { kind: 'none', reasons: [], added: [] },
        preview: null,
        draft: null,
        agent: 'claude',
        problem: null,
        overload: null,
        helpersOn: false,
        ...statusFor(decodeURIComponent(match[1])),
      }
    }
    match = url.match(/^\/api\/sessions\/([^/]+)\/control\/network$/)
    if (match) {
      return {
        applied: { mode: 'restricted', presets: [], allow: [], effective: [] },
        pending: { mode: 'restricted', presets: [], allow: [], effective: [] },
        problem: null,
        denials: [],
        confirm: { open: 'switching to open text', restricted: 'switching to restricted text' },
      }
    }
    match = url.match(/^\/api\/sessions\/([^/]+)\/control\/settings$/)
    if (match) return { settings: [], pendingRestart: false }
    match = url.match(/^\/api\/sessions\/([^/]+)\/control\/rules$/)
    if (match) return { default: { read: true, write: false, delete: false, create: true }, rules: [] }
    match = url.match(/^\/api\/sessions\/([^/]+)\/control\/helpers-off$/)
    if (match) return { ok: true }
    match = url.match(/^\/api\/sessions\/([^/]+)$/)
    if (match) return detail ?? { status: 404, body: { error: 'no session' } }
    return undefined
  }
  const h = new FakePageHarness(renderUiPage('nonce'), { routes, hash: '#token=sekret' })
  h.run(renderUiPage('nonce'))
  return h
}

function allIn(root, test) {
  const out = []
  const visit = element => {
    if (test(element)) out.push(element)
    for (const child of element.children) visit(child)
  }
  visit(root)
  return out
}

function buttonsIn(root, text) {
  return allIn(root, element => element.tagName === 'BUTTON' && element.textContent === text)
}

function buttonIn(root, text) {
  const found = buttonsIn(root, text)
  assert.equal(found.length, 1, `one button ${JSON.stringify(text)}`)
  return found[0]
}

function byAria(root, label) {
  const found = allIn(root, element => element.getAttribute('aria-label') === label)
  assert.equal(found.length, 1, `one control labelled ${JSON.stringify(label)}`)
  return found[0]
}

function field(root, text) {
  const label = allIn(root, element => element.tagName === 'LABEL').find(element =>
    allIn(element, child => child.tagName === 'SPAN').some(span => span.textContent === text))
  assert.ok(label, `field ${JSON.stringify(text)}`)
  return allIn(label, element => element.tagName === 'INPUT' || element.tagName === 'TEXTAREA')[0]
}

const NAMES = { claude: 'Claude Code', opencode: 'OpenCode', codex: 'Codex' }

function agentBox(root, agent) {
  const found = allIn(root, element =>
    element.className.split(/\s+/).includes('helper-agent') && element.children[0].textContent === (NAMES[agent] ?? agent))
  assert.equal(found.length, 1, `one agent box ${agent}`)
  return found[0]
}

function confirmBoxes(root) {
  return allIn(root, element => element.className.split(/\s+/).includes('helper-confirm'))
}

function tick(h, box, on = true) {
  box.checked = on
  h.change(box)
}

async function openHelpers(h) {
  h.click(h.byId('helpers-toggle'))
  await h.flush()
}

async function clickSave(h) {
  h.click(buttonIn(h.byId('helpers-body'), 'Save'))
  await h.flush()
}

function helperPosts(h) {
  return h.fetchCalls.filter(call => call.url === '/api/helpers' && call.method === 'POST')
}

async function clickTab(h, label) {
  const found = h.byId('tabs').children.filter(element => element.textContent === label)
  assert.equal(found.length, 1, `tab ${label}`)
  h.click(found[0])
  await h.flush()
}

test('opening loads choices, today use, and each main agent own options', async () => {
  const claudePolicy = {
    enabled: true,
    helpers: { opencode: ['m1'], codex: ['m2'] },
    read: ['./'],
    write: ['./'],
    hide: ['secrets/'],
    hosts: ['registry.npmjs.org:443'],
    maxMinutes: 25,
    maxRuns: 4,
    maxRunsPerDay: 50,
    maxMinutesPerDay: 90,
  }
  const opencodePolicy = helperPolicy({ helpers: { codex: ['c1'] } })
  const h = boot({
    helpers: helperView({
      claude: claudePolicy,
      opencode: opencodePolicy,
      today: { runs: 3, minutes: 45, models: [{ agent: 'opencode', model: 'm1', runs: 2 }] },
    }),
  })
  await h.flush()
  await openHelpers(h)
  let body = h.byId('helpers-body')
  assert.ok(h.fetchCalls.some(call => call.method === 'GET' && call.url === '/api/helpers'))
  assert.ok(buttonsIn(body, 'Claude Code').length === 1)
  assert.ok(buttonsIn(body, 'OpenCode').length === 1)
  assert.deepEqual(allIn(body, element => element.className === 'helper-agent').map(box => box.children[0].textContent), ['OpenCode', 'Codex'])
  assert.equal(field(body, 'Let Claude Code hand tasks to the helpers below').checked, true)
  assert.equal(field(body, 'The whole project, except files that look like secrets').checked, true)
  assert.equal(field(body, 'It may propose changes, which you apply yourself').checked, true)
  assert.equal(field(body, 'Never show (one a line)').value, 'secrets/')
  assert.equal(field(body, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)').value, 'registry.npmjs.org:443')
  assert.equal(field(body, 'minutes at most for each task').value, '25')
  assert.equal(field(body, 'tasks at most in one session').value, '4')
  assert.equal(field(body, 'tasks at most a day (empty: no limit)').value, '50')
  assert.equal(field(body, 'minutes at most a day (empty: no limit)').value, '90')
  assert.equal(field(agentBox(body, 'opencode'), 'm1').checked, true)
  assert.equal(field(agentBox(body, 'codex'), 'm2').checked, true)
  assert.doesNotMatch(h.visibleText(), /Today: 3/, 'the limits are folded')
  h.click(byAria(body, 'More about Limits'))
  assert.match(h.visibleText(), /Today: 3 tasks, 45 minutes, in all your sessions\./)
  assert.match(h.visibleText(), /OpenCode, m1: 2/)

  h.click(buttonIn(body, 'OpenCode'))
  await h.flush()
  body = h.byId('helpers-body')
  assert.deepEqual(allIn(body, element => element.className === 'helper-agent').map(box => box.children[0].textContent), ['Codex'])
  assert.equal(field(body, 'Let OpenCode hand tasks to the helpers below').checked, true)
  assert.equal(field(agentBox(body, 'codex'), 'c1').checked, true)
})

test('saving sends the form values exactly for the whole project and numbers', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy({ helpers: { opencode: ['m1', 'm2'] } }) }),
  })
  await h.flush()
  await openHelpers(h)
  let body = h.byId('helpers-body')
  h.input(field(body, 'Never show (one a line)'), '  secrets/\n\n keys/ \n')
  h.input(field(body, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)'), '  registry.npmjs.org:443 \n\n')
  h.input(field(body, 'minutes at most for each task'), '30')
  h.input(field(body, 'tasks at most in one session'), '7')
  h.input(field(body, 'minutes at most a day (empty: no limit)'), '120')
  await clickSave(h)
  const posts = helperPosts(h)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {
    main: 'claude',
    value: {
      enabled: true,
      helpers: { opencode: ['m1', 'm2'] },
      read: ['./'],
      write: ['./'],
      hide: ['secrets/', 'keys/'],
      hosts: ['registry.npmjs.org:443'],
      maxMinutes: 30,
      maxRuns: 7,
      maxMinutesPerDay: 120,
    },
  })
  assert.equal(Object.hasOwn(posts[0].body.value, 'maxRunsPerDay'), false)
  assert.equal(typeof posts[0].body.value.maxMinutes, 'number')
})

test('saving sends trimmed listed lines and leaves out empty daily limits', async () => {
  const h = boot({
    helpers: helperView({
      claude: helperPolicy({ enabled: false, helpers: {} }),
      opencode: helperPolicy({ helpers: { codex: ['c1'] }, read: ['src/'], write: ['src/out/'], maxMinutes: 15, maxRuns: 5 }),
    }),
  })
  await h.flush()
  await openHelpers(h)
  h.click(buttonIn(h.byId('helpers-body'), 'OpenCode'))
  await h.flush()
  tick(h, field(h.byId('helpers-body'), 'Only what I list'))
  let body = h.byId('helpers-body')
  h.input(field(body, 'May read (one a line, a folder ends in /)'), '  src/ \n\n docs/ \n')
  h.input(field(body, 'May propose changes in (folders it may also read)'), ' src/out/ \n\n')
  h.input(field(body, 'Never show (one a line)'), '  keys/ \n\n')
  h.input(field(body, 'minutes at most for each task'), '45')
  h.input(field(body, 'tasks at most in one session'), '3')
  await clickSave(h)
  const posts = helperPosts(h)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {
    main: 'opencode',
    value: {
      enabled: true,
      helpers: { codex: ['c1'] },
      read: ['src/', 'docs/'],
      write: ['src/out/'],
      hide: ['keys/'],
      hosts: [],
      maxMinutes: 45,
      maxRuns: 3,
    },
  })
  assert.equal(Object.hasOwn(posts[0].body.value, 'maxRunsPerDay'), false)
  assert.equal(Object.hasOwn(posts[0].body.value, 'maxMinutesPerDay'), false)
})

test('the confirmation sentence is shown word for word and Allow this resends the value with it', async () => {
  const sentence = 'Allow helpers for claude: up to no limit on runs a day. What a helper reads goes to its model.'
  let saves = 0
  const h = boot({
    helpers: helperView({ claude: helperPolicy() }),
    save: () => {
      saves += 1
      return saves === 1 ? { ok: false, confirm: sentence } : { ok: true }
    },
  })
  await h.flush()
  await openHelpers(h)
  h.input(field(h.byId('helpers-body'), 'Never show (one a line)'), 'secrets/')
  await clickSave(h)
  let body = h.byId('helpers-body')
  const boxes = confirmBoxes(body)
  assert.equal(boxes.length, 1)
  assert.equal(boxes[0].children[0].textContent, sentence)
  assert.ok(h.visibleText().includes(sentence))
  assert.ok(!h.visibleText().includes('Saved.'))
  const posts = helperPosts(h)
  assert.equal(posts.length, 1)
  h.click(buttonIn(boxes[0], 'Allow this'))
  await h.flush()
  const after = helperPosts(h)
  assert.equal(after.length, 2)
  assert.deepEqual(after[1].body, { main: 'claude', value: posts[0].body.value, confirm: sentence })
})

test('Cancel closes the confirmation without sending anything', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy() }),
    save: () => ({ ok: false, confirm: 'Allow this change?' }),
  })
  await h.flush()
  await openHelpers(h)
  await clickSave(h)
  assert.equal(helperPosts(h).length, 1)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 1)
  h.click(buttonIn(h.byId('helpers-body'), 'Cancel'))
  await h.flush()
  assert.equal(helperPosts(h).length, 1)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)
  assert.ok(!h.visibleText().includes('Allow this change?'))
  assert.equal(buttonsIn(h.byId('helpers-body'), 'Save').length, 1)
})

test('an edit after the question removes it before any new value can be confirmed', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy() }),
    save: body => body.confirm ? { ok: true } : { ok: false, confirm: `Allow up to ${body.value.maxMinutes} minutes?` },
  })
  await h.flush()
  await openHelpers(h)
  await clickSave(h)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 1)
  assert.ok(h.visibleText().includes('Allow up to 20 minutes?'))
  tick(h, field(h.byId('helpers-body'), 'It may propose changes, which you apply yourself'), false)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)
  assert.equal(buttonsIn(h.byId('helpers-body'), 'Allow this').length, 0)
  assert.ok(!h.visibleText().includes('Allow up to 20 minutes?'))

  await clickSave(h)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 1)
  h.input(field(h.byId('helpers-body'), 'minutes at most for each task'), '33')
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)

  await clickSave(h)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 1)
  h.input(field(h.byId('helpers-body'), 'Never show (one a line)'), 'secrets/')
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)

  await clickSave(h)
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 1)
  tick(h, field(h.byId('helpers-body'), 'Only what I list'))
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)

  await clickSave(h)
  const boxes = confirmBoxes(h.byId('helpers-body'))
  assert.equal(boxes.length, 1)
  assert.equal(boxes[0].children[0].textContent, 'Allow up to 33 minutes?')
  const before = helperPosts(h)
  h.click(buttonIn(boxes[0], 'Allow this'))
  await h.flush()
  const after = helperPosts(h)
  assert.equal(after.length, before.length + 1)
  assert.equal(after.at(-1).body.confirm, 'Allow up to 33 minutes?')
  assert.deepEqual(after.at(-1).body.value, before.at(-1).body.value)
})

test('ticking a model keeps what is typed in the other fields', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy({ helpers: { opencode: ['m1'] } }) }),
    models: { opencode: ['m1', 'm2'] },
  })
  await h.flush()
  await openHelpers(h)
  let body = h.byId('helpers-body')
  h.input(field(body, 'Never show (one a line)'), 'secrets/')
  h.input(field(body, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)'), 'registry.npmjs.org:443')
  h.input(field(body, 'minutes at most for each task'), '25')
  h.input(field(body, 'tasks at most in one session'), '4')
  h.input(byAria(body, 'Exact model name for codex'), 'typed-codex-model')
  h.click(buttonIn(agentBox(body, 'opencode'), 'Show all models'))
  await h.flush()
  body = h.byId('helpers-body')
  tick(h, field(agentBox(body, 'opencode'), 'm2'))
  body = h.byId('helpers-body')
  assert.equal(field(body, 'Never show (one a line)').value, 'secrets/')
  assert.equal(field(body, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)').value, 'registry.npmjs.org:443')
  assert.equal(field(body, 'minutes at most for each task').value, '25')
  assert.equal(field(body, 'tasks at most in one session').value, '4')
  assert.equal(byAria(body, 'Exact model name for codex').value, 'typed-codex-model')
  assert.equal(field(agentBox(body, 'opencode'), 'm2').checked, true)
  await clickSave(h)
  const value = helperPosts(h)[0].body.value
  assert.deepEqual(value.helpers, { opencode: ['m1', 'm2'] })
  assert.deepEqual(value.hide, ['secrets/'])
  assert.deepEqual(value.hosts, ['registry.npmjs.org:443'])
  assert.equal(value.maxMinutes, 25)
  assert.equal(value.maxRuns, 4)
})

test('Show all models lists the names and keeps chosen models ticked', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy({ helpers: { opencode: ['chosen'] } }) }),
    models: { opencode: ['chosen', 'other'] },
  })
  await h.flush()
  await openHelpers(h)
  h.click(buttonIn(agentBox(h.byId('helpers-body'), 'opencode'), 'Show all models'))
  await h.flush()
  assert.ok(h.fetchCalls.some(call => call.method === 'GET' && call.url === '/api/helpers/models?agent=opencode'))
  const box = agentBox(h.byId('helpers-body'), 'opencode')
  assert.equal(field(box, 'chosen').checked, true)
  assert.equal(field(box, 'other').checked, false)
})

test('a failed model list is shown and typing a model still works', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy({ helpers: { opencode: ['m1'] } }) }),
    models: { opencode: { status: 500, body: { error: 'opencode gave no list of models' } } },
  })
  await h.flush()
  await openHelpers(h)
  h.click(byAria(h.byId('helpers-body'), 'More about OpenCode'))
  h.click(buttonIn(agentBox(h.byId('helpers-body'), 'opencode'), 'Show all models'))
  await h.flush()
  assert.ok(h.visibleText().includes('opencode gave no list of models'))
  let body = h.byId('helpers-body')
  const typed = byAria(agentBox(body, 'opencode'), 'Exact model name for opencode')
  h.input(typed, 'typed-model')
  h.click(byAria(agentBox(body, 'opencode'), 'Add this model for opencode'))
  await h.flush()
  body = h.byId('helpers-body')
  assert.equal(field(agentBox(body, 'opencode'), 'typed-model').checked, true)
  await clickSave(h)
  assert.deepEqual(helperPosts(h)[0].body.value.helpers.opencode, ['m1', 'typed-model'])
})

test('search filters only what is shown and a hidden chosen model is saved', async () => {
  const names = ['alpha-one', 'alpha-two', 'alpha-three', 'alpha-four', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
  const h = boot({
    helpers: helperView({ claude: helperPolicy({ helpers: { opencode: ['beta'] } }) }),
    models: { opencode: names },
  })
  await h.flush()
  await openHelpers(h)
  h.click(buttonIn(agentBox(h.byId('helpers-body'), 'opencode'), 'Show all models'))
  await h.flush()
  let box = agentBox(h.byId('helpers-body'), 'opencode')
  h.input(byAria(box, 'Search the models of opencode'), 'alpha')
  box = agentBox(h.byId('helpers-body'), 'opencode')
  assert.equal(allIn(box, element => element.tagName === 'LABEL' && element.textContent === 'beta').length, 0)
  assert.equal(allIn(box, element => element.tagName === 'LABEL' && element.textContent === 'alpha-one').length, 1)
  await clickSave(h)
  assert.deepEqual(helperPosts(h)[0].body.value.helpers, { opencode: ['beta'] })
})

test('the project choice is offered only when a session with a project is selected', async () => {
  const plain = boot({ sessions: [], helpers: helperView() })
  await plain.flush()
  await openHelpers(plain)
  assert.equal(buttonsIn(plain.byId('helpers-body'), 'Every project').length, 0)
  assert.ok(!plain.visibleText().includes('Every project'))
  assert.ok(!plain.fetchCalls.some(call => call.url.startsWith('/api/helpers?session=')))

  const project = '/tmp/proj'
  const selected = boot({
    sessions: [sessionSummary('sess-1', { project })],
    detail: sessionDetail('sess-1'),
    helpers: url => url.includes('session=sess-1')
      ? helperView({ project, claude: helperPolicy(), claudeProject: helperPolicy() })
      : helperView(),
  })
  await selected.flush()
  await openHelpers(selected)
  const body = selected.byId('helpers-body')
  assert.equal(buttonsIn(body, 'Every project').length, 1)
  assert.equal(buttonsIn(body, 'Only ' + project).length, 1)
  assert.ok(selected.fetchCalls.some(call => call.method === 'GET' && call.url === '/api/helpers?session=sess-1'))
})

test('saving the project choice sends the session id and clearing it sends null', async () => {
  const project = '/tmp/proj'
  let projectChoice = helperPolicy({ helpers: { opencode: ['m1'] } })
  const saved = []
  const h = boot({
    sessions: [sessionSummary('sess-1', { project })],
    detail: sessionDetail('sess-1'),
    helpers: () => helperView({
      project,
      claude: helperPolicy({ helpers: { opencode: ['m1'] } }),
      claudeProject: projectChoice,
    }),
    save: body => {
      saved.push(body)
      projectChoice = body.value === null ? null : body.value
      return { ok: true }
    },
  })
  await h.flush()
  await openHelpers(h)
  h.click(buttonIn(h.byId('helpers-body'), 'Only ' + project))
  await h.flush()
  await clickSave(h)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].main, 'claude')
  assert.equal(saved[0].session, 'sess-1')
  assert.notEqual(saved[0].value, null)
  const clear = buttonIn(h.byId('helpers-body'), 'Use the general choice again')
  h.click(clear)
  await h.flush()
  assert.equal(saved.length, 2)
  assert.deepEqual(saved[1], { main: 'claude', value: null, session: 'sess-1' })
})

test('switched off with nothing chosen sends only enabled false', async () => {
  const h = boot({ helpers: helperView() })
  await h.flush()
  await openHelpers(h)
  assert.equal(field(h.byId('helpers-body'), 'Let Claude Code hand tasks to the helpers below').checked, false)
  await clickSave(h)
  const posts = helperPosts(h)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { main: 'claude', value: { enabled: false } })
  assert.deepEqual(Object.keys(posts[0].body.value), ['enabled'])
})

test('an answer that comes after the window was opened again changes nothing in it', async () => {
  const project = '/tmp/proj'
  const answers = []
  const h = boot({
    sessions: [sessionSummary('sess-1', { project })],
    detail: sessionDetail('sess-1'),
    helpers: () => helperView({ project, claude: helperPolicy() }),
    save: () => new Promise(resolve => answers.push(resolve)),
  })
  await h.flush()
  await openHelpers(h)
  h.click(buttonIn(h.byId('helpers-body'), 'Only ' + project))
  await h.flush()
  h.click(buttonIn(h.byId('helpers-body'), 'Save'))
  await h.flush()
  h.click(h.byId('helpers-close'))
  await openHelpers(h)
  answers[0]({ ok: false, confirm: 'Allow it for one project?' })
  await h.flush()
  assert.equal(confirmBoxes(h.byId('helpers-body')).length, 0)
  assert.equal(buttonIn(h.byId('helpers-body'), 'Save').disabled, false)
})

test('opening and saving a choice sends back exactly what was saved', async () => {
  const same = [
    helperPolicy({ read: ['./'], write: ['src/'] }),
    helperPolicy({ read: [], write: [] }),
    helperPolicy({ read: ['./', 'src/'], write: ['./'] }),
    helperPolicy({ read: ['./'], write: [] }),
    helperPolicy({ maxAtOnce: 4 }),
    helperPolicy({ read: ['src/', 'a b.txt'], write: ['src/'], maxRunsPerDay: 3, maxMinutesPerDay: 9 }),
    helperPolicy({ read: [' odd name ', 'src/'], write: [], hide: ['src/ends with a space '] }),
  ]
  for (const kept of same) {
    const h = boot({ helpers: helperView({ claude: kept }) })
    await h.flush()
    await openHelpers(h)
    await clickSave(h)
    assert.deepEqual(helperPosts(h)[0].body.value, kept)
  }
  const { read, write, ...unsaid } = helperPolicy()
  const h = boot({ helpers: helperView({ claude: unsaid }) })
  await h.flush()
  await openHelpers(h)
  await clickSave(h)
  assert.deepEqual(helperPosts(h)[0].body.value.read, [])
  assert.deepEqual(helperPosts(h)[0].body.value.write, [])
})

test('an error answer is shown and the form keeps what was entered', async () => {
  const h = boot({
    helpers: helperView({ claude: helperPolicy() }),
    save: () => ({ status: 400, body: { error: 'that choice is not allowed' } }),
  })
  await h.flush()
  await openHelpers(h)
  let body = h.byId('helpers-body')
  h.input(field(body, 'Never show (one a line)'), 'secrets/')
  h.input(field(body, 'minutes at most for each task'), '33')
  await clickSave(h)
  body = h.byId('helpers-body')
  const message = h.byId('helpers-message')
  assert.equal(message.textContent, 'that choice is not allowed')
  assert.equal(message.className, 'error')
  assert.ok(!h.visibleText().includes('Saved.'))
  assert.equal(field(body, 'Never show (one a line)').value, 'secrets/')
  assert.equal(field(body, 'minutes at most for each task').value, '33')
  assert.equal(field(agentBox(body, 'opencode'), 'm1').checked, true)
})

test('server names that look like markup appear as text', async () => {
  const hostileModel = HOSTILE + '-model'
  const hostileToday = HOSTILE + '-today'
  const h = boot({
    sessions: [sessionSummary('sess-1', { project: HOSTILE })],
    detail: sessionDetail('sess-1', {}, { project: HOSTILE }),
    helpers: () => helperView({
      project: HOSTILE,
      claude: helperPolicy({ helpers: { opencode: [HOSTILE] } }),
      today: { runs: 1, minutes: 5, models: [{ agent: 'opencode', model: hostileToday, runs: 1 }] },
    }),
    models: { opencode: ['m1', hostileModel] },
  })
  await h.flush()
  const before = h.all('img').length
  await openHelpers(h)
  let body = h.byId('helpers-body')
  assert.ok(body.textContent.includes(HOSTILE))
  h.click(buttonIn(agentBox(body, 'opencode'), 'Show all models'))
  await h.flush()
  body = h.byId('helpers-body')
  assert.ok(body.textContent.includes(hostileModel))
  assert.ok(body.textContent.includes(hostileToday))
  assert.equal(h.all('img').length, before)
  assert.ok(h.textWrites.some(write => write.text.includes(HOSTILE)))
})

test('Turn off helpers now shows while helpersOn and posts to control/helpers-off', async () => {
  const h = boot({
    sessions: [sessionSummary('sess-1')],
    detail: sessionDetail('sess-1'),
    status: { helpersOn: true },
  })
  await h.flush()
  await clickTab(h, 'Settings')
  assert.ok(h.visibleText().includes('This session can hand tasks to helpers.'))
  h.click(h.button('Turn off helpers now'))
  await h.flush()
  const posts = h.fetchCalls.filter(call => call.method === 'POST' && call.url === '/api/sessions/sess-1/control/helpers-off')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {})
  assert.match(h.visibleText(), /Helpers are off for the rest of this session\./)
})

test('Turn off helpers now stays hidden when the session does not report helpersOn', async () => {
  const h = boot({
    sessions: [sessionSummary('sess-1')],
    detail: sessionDetail('sess-1'),
    status: { helpersOn: false },
  })
  await h.flush()
  await clickTab(h, 'Settings')
  assert.equal(h.buttons('Turn off helpers now').length, 0)
  assert.ok(!h.visibleText().includes('This session can hand tasks to helpers.'))
})

test('the confirmation is shown with every space it has, so two names that differ only there look different', () => {
  assert.match(renderUiPage('nonce'), /\.helper-confirm \{[^}]*white-space: pre-wrap/)
})

test('each row says how it stands, and what needs the person is marked', async () => {
  const h = boot({ helpers: helperView({ claude: helperPolicy({ maxRunsPerDay: 5 }), today: { runs: 2, minutes: 9, models: [] } }) })
  await h.flush()
  await openHelpers(h)
  const body = h.byId('helpers-body')
  const state = () => allIn(body, element => /^helper-state/.test(element.className)).map(one => [one.textContent, one.className])
  const line = title => {
    const box = allIn(body, element => /^helper-(agent|part)$/.test(element.className)).find(one => one.children[0].textContent === title)
    return [box.children[1].textContent, box.children[1].className]
  }
  assert.deepEqual(state(), [['On: OpenCode can help', 'helper-state ok'], ['No unsaved changes', 'helper-state']])
  assert.deepEqual(line('OpenCode'), ['1 model chosen', 'helper-line ok'])
  assert.deepEqual(line('Codex'), ['No models chosen, so it cannot help', 'helper-line'])
  assert.deepEqual(line('Limits'), ['One at a time, 20 minutes a task, 10 tasks a session, 5 a day (2 today)', 'helper-line'])

  tick(h, field(agentBox(body, 'opencode'), 'm1'), false)
  assert.deepEqual(state(), [['On, but nobody can help yet: choose a model for an agent below', 'helper-state warn'], ['Unsaved changes', 'helper-state warn']])
  h.input(field(body, 'tasks at most a day (empty: no limit)'), '2')
  assert.deepEqual(line('Limits'), ['Used up for today: more tasks wait for your answer', 'helper-line warn'])
  h.input(field(body, 'minutes at most for each task'), '')
  assert.equal(line('Limits')[1], 'helper-line warn')
  h.input(field(body, 'minutes at most for each task'), '20')
  h.input(field(body, 'helpers at once (1 to 4)'), '')
  assert.equal(line('Limits')[1], 'helper-line warn')
  h.input(field(body, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)'), 'a.example:443\nb.example:443')
  assert.equal(line('Network')[0], 'Its own model service and 2 hosts you list')
  tick(h, field(body, 'Let Claude Code hand tasks to the helpers below'), false)
  assert.deepEqual(state()[0], ['Off', 'helper-state'])
})

test('a row unfolds and stays that way while the form is drawn again, until the window is opened anew', async () => {
  const h = boot({ helpers: helperView({ claude: helperPolicy() }) })
  await h.flush()
  await openHelpers(h)
  const arrow = () => byAria(h.byId('helpers-body'), 'More about Files')
  assert.equal(arrow().getAttribute('aria-expanded'), 'false')
  assert.ok(!h.visibleText().includes('Only what I list'))
  h.click(arrow())
  assert.ok(h.visibleText().includes('Only what I list'))
  tick(h, field(h.byId('helpers-body'), 'Only what I list'))
  assert.equal(arrow().getAttribute('aria-expanded'), 'true')
  assert.ok(h.visibleText().includes('Nothing listed yet, so it sees no files'))
  h.click(h.byId('helpers-close'))
  await openHelpers(h)
  assert.equal(arrow().getAttribute('aria-expanded'), 'false')
})

test('a first choice starts with a few helpers at once, and one already made keeps one until it is changed', async () => {
  const first = boot({ helpers: helperView() })
  await first.flush()
  await openHelpers(first)
  assert.equal(field(first.byId('helpers-body'), 'helpers at once (1 to 4)').value, '3')
  const made = boot({ helpers: helperView({ claude: helperPolicy() }) })
  await made.flush()
  await openHelpers(made)
  const box = field(made.byId('helpers-body'), 'helpers at once (1 to 4)')
  assert.equal(box.value, '1')
  made.input(box, '2')
  await clickSave(made)
  assert.equal(helperPosts(made)[0].body.value.maxAtOnce, 2)
})
