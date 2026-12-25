import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap } = await load('view/launch.js')
const { readProjectHelpers, writeProjectHelpers } = await load('session/settings-db.js')
const view = probeBubblewrap()
const skipModels = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const choice = (over = {}) => ({
  enabled: true,
  helpers: { opencode: ['anthropic/claude-sonnet-4'] },
  read: ['./'],
  write: [],
  hide: [],
  hosts: [],
  maxMinutes: 5,
  maxRuns: 3,
  ...over,
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-helpers-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const configHome = join(root, 'config')
  const temp = join(root, 'tmp')
  const bin = join(root, 'bin')
  for (const dir of [project, home, state, configHome, temp, bin, join(home, '.local/share/opencode'), join(home, '.config/opencode'), join(home, '.codex'), join(home, '.claude')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
  const configPath = join(configHome, 'vajra', 'config.json')
  const activity = join(state, 'vajra', 'activity')
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: state,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'BROWSER', 'XAUTHORITY', 'VAJRA_HEADLESS', 'VAJRA_DASHBOARD_PORT', 'VAJRA_DASHBOARD', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'OPENCODE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']) delete env[key]
  const children = []
  t.after(() => {
    for (const child of children) { try { child.kill('SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true })
  })

  const record = (id, meta = {}) => {
    const dir = join(activity, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1,
      id,
      startedAt: Date.now() - 60_000,
      project,
      agent: 'claude',
      policy: 'balanced',
      network: 'restricted',
      allowlistSize: 2,
      headless: false,
      sources: { net: true, exec: true, files: true, changes: true },
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    return id
  }

  const readConfig = () => existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf-8')) : null
  const writeConfig = (value, mode = 0o600) => {
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
    chmodSync(dirname(configPath), 0o700)
    writeFileSync(configPath, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
    chmodSync(configPath, mode)
  }
  const writeProject = (main, value) => writeProjectHelpers(activity, project, main, value)
  const projectChoice = (main = 'claude', path = project) => readProjectHelpers(activity, path, main)?.kept ?? null
  const addScript = (name, body) => {
    const file = join(bin, name)
    writeFileSync(file, `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }
  const modelDirs = () => {
    const cache = join(home, '.cache')
    return existsSync(cache) ? readdirSync(cache).filter(name => name.startsWith('vajra-models-')) : []
  }

  async function startDashboard() {
    const child = spawn(process.execPath, [cli, 'ui', '--foreground'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    let text = ''
    const found = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no dashboard line after 15s; got:\n${text}`)), 15_000)
      const onData = chunk => {
        text += chunk
        const match = text.match(/vajra: dashboard: http:\/\/127\.0\.0\.1:(\d+)\/#([A-Za-z0-9_-]+)/)
        if (match) { clearTimeout(timer); resolve({ port: Number(match[1]), token: match[2] }) }
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`dashboard exited early (${code}):\n${text}`)) })
    })
    const { port, token } = await found
    const base = `http://127.0.0.1:${port}`
    const call = (path, { method = 'GET', body, headers = {}, token: given = token } = {}) => fetch(base + path, {
      method,
      headers: {
        ...(given ? { Authorization: `Bearer ${given}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const raw = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
        let answer = ''
        res.on('data', chunk => { answer += chunk })
        res.on('end', () => resolve({ status: res.statusCode, text: answer }))
      })
      req.on('error', reject)
      if (body !== undefined) req.write(JSON.stringify(body))
      req.end()
    })
    return { child, port, token, base, call, raw }
  }

  return { root, project, home, state, configPath, activity, env, bin, record, readConfig, writeConfig, writeProject, projectChoice, addScript, modelDirs, startDashboard }
}

test('without login every helpers route answers 401 and writes nothing; wrong Host or Origin is refused', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-010000-aaaa')
  const ui = await fx.startDashboard()
  const routes = [
    ['GET', '/api/helpers', undefined],
    ['GET', `/api/helpers?session=${id}`, undefined],
    ['GET', '/api/helpers/models?agent=opencode', undefined],
    ['POST', '/api/helpers', { main: 'claude', value: { enabled: false } }],
    ['POST', '/api/helpers', { main: 'claude', session: id, value: { enabled: false } }],
  ]
  for (const [method, path, body] of routes) {
    const noLogin = await ui.call(path, { method, body, token: null })
    assert.equal(noLogin.status, 401, `${method} ${path} without login`)
    await noLogin.text()
    const wrongToken = await ui.call(path, { method, body, token: 'wrong-token' })
    assert.equal(wrongToken.status, 401, `${method} ${path} with wrong token`)
    await wrongToken.text()
    const auth = { Authorization: `Bearer ${ui.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }
    assert.equal((await ui.raw(path, { method, headers: { ...auth, Host: 'evil.example' }, body })).status, 403, `${method} ${path} wrong Host`)
    assert.equal((await ui.raw(path, { method, headers: { ...auth, Host: `localhost:${ui.port}` }, body })).status, 403, `${method} ${path} localhost Host`)
    assert.equal((await ui.raw(path, { method, headers: { ...auth, Host: `127.0.0.1:${ui.port}`, Origin: 'http://evil.example' }, body })).status, 403, `${method} ${path} wrong Origin`)
  }
  assert.equal(fx.readConfig(), null, 'an unauthenticated request wrote the configuration')
  assert.equal(fx.projectChoice(), null, 'an unauthenticated request wrote a project choice')
  assert.deepEqual(fx.modelDirs(), [], 'an unauthenticated model request started the agent')
})

test('switching helpers on asks for its exact sentence, writes nothing before it, and ignores another or an older sentence', async t => {
  const fx = fixture(t)
  const ui = await fx.startDashboard()
  const first = { main: 'claude', value: choice() }
  const asked = await ui.call('/api/helpers', { method: 'POST', body: first })
  assert.equal(asked.status, 200)
  const ask = await asked.json()
  assert.equal(ask.ok, false)
  assert.match(ask.confirm, /^Allow helpers for claude in every project: /)
  assert.match(ask.confirm, /opencode may help with anthropic\/claude-sonnet-4/)
  assert.match(ask.confirm, /up to 5 minutes for each run/)
  assert.equal(fx.readConfig(), null, 'asking wrote the configuration')

  const wrong = await ui.call('/api/helpers', { method: 'POST', body: { ...first, confirm: 'Allow helpers for claude: no' } })
  assert.equal(wrong.status, 200)
  assert.deepEqual(await wrong.json(), { ok: false, confirm: ask.confirm })
  assert.equal(fx.readConfig(), null, 'a different sentence wrote the configuration')

  const saved = await ui.call('/api/helpers', { method: 'POST', body: { ...first, confirm: ask.confirm } })
  assert.equal(saved.status, 200)
  assert.deepEqual(await saved.json(), { ok: true })
  assert.equal(fx.readConfig().agents.claude.helpers.enabled, true)
  assert.deepEqual(fx.readConfig().agents.claude.helpers.helpers, { opencode: ['anthropic/claude-sonnet-4'] })

  const wider = { main: 'claude', value: choice({ maxRuns: 4 }) }
  const askedAgain = await (await ui.call('/api/helpers', { method: 'POST', body: wider })).json()
  assert.equal(askedAgain.ok, false)
  assert.notEqual(askedAgain.confirm, ask.confirm)
  assert.match(askedAgain.confirm, /up to 4 runs in a session/)
  const stale = await ui.call('/api/helpers', { method: 'POST', body: { ...wider, confirm: ask.confirm } })
  assert.equal(stale.status, 200)
  assert.deepEqual(await stale.json(), { ok: false, confirm: askedAgain.confirm })
  assert.equal(fx.readConfig().agents.claude.helpers.maxRuns, 3, 'the sentence of an earlier value wrote a different value')
  const accepted = await ui.call('/api/helpers', { method: 'POST', body: { ...wider, confirm: askedAgain.confirm } })
  assert.deepEqual(await accepted.json(), { ok: true })
  assert.equal(fx.readConfig().agents.claude.helpers.maxRuns, 4)
})

test('a sentence confirmed for every project does not save the choice for one, or the other way round', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-015000-abcd')
  const ui = await fx.startDashboard()
  const post = async body => (await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', value: choice(), ...body } })).json()
  const everywhere = (await post({})).confirm
  const project = (await post({ session: id })).confirm
  assert.ok(project.includes(JSON.stringify(fx.project)))
  assert.equal((await post({ session: id, confirm: everywhere })).ok, false)
  assert.equal((await post({ confirm: project })).ok, false)
  assert.equal(fx.readConfig(), null)
  assert.equal(fx.projectChoice(), null)
})

test('the longest choice that is accepted can also be confirmed', async t => {
  const fx = fixture(t)
  const ui = await fx.startDashboard()
  const names = what => Array.from({ length: 200 }, (_, i) => `${what}${String(i).padStart(3, '0')}${'x'.repeat(1015)}/`)
  const body = { main: 'claude', value: choice({ read: names('r'), write: names('r'), hide: names('h') }) }
  const { ok, confirm } = await (await ui.call('/api/helpers', { method: 'POST', body })).json()
  assert.equal(ok, false)
  assert.deepEqual(await (await ui.call('/api/helpers', { method: 'POST', body: { ...body, confirm } })).json(), { ok: true })
})

test('a change that only takes away is saved at once', async t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { helpers: choice({ helpers: { opencode: ['a', 'b'] }, maxRuns: 5 }) } } })
  const ui = await fx.startDashboard()
  const narrowed = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', value: choice({ helpers: { opencode: ['a'] }, maxRuns: 2 }) } })
  assert.equal(narrowed.status, 200)
  assert.deepEqual(await narrowed.json(), { ok: true })
  const afterNarrow = fx.readConfig().agents.claude.helpers
  assert.deepEqual(afterNarrow.helpers, { opencode: ['a'] })
  assert.equal(afterNarrow.maxRuns, 2)

  const off = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', value: { enabled: false } } })
  assert.equal(off.status, 200)
  assert.deepEqual(await off.json(), { ok: true })
  assert.deepEqual(fx.readConfig().agents.claude.helpers, { enabled: false })
})

test('clearing a project choice asks to confirm only when the general choice allows more', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-020000-bbbb')
  const ui = await fx.startDashboard()
  const clear = () => ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: id, value: null } })

  fx.writeConfig({ version: 1, agents: { claude: { helpers: choice({ helpers: { opencode: ['a', 'b'] }, maxRuns: 5 }) } } })
  fx.writeProject('claude', choice({ helpers: { opencode: ['a'] }, maxRuns: 2 }))
  const asked = await clear()
  assert.equal(asked.status, 200)
  const ask = await asked.json()
  assert.equal(ask.ok, false)
  assert.match(ask.confirm, /opencode may help with b/)
  assert.match(ask.confirm, /up to 5 runs in a session/)
  assert.equal(fx.projectChoice().maxRuns, 2, 'asking to clear wrote the project choice')
  const cleared = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: id, value: null, confirm: ask.confirm } })
  assert.deepEqual(await cleared.json(), { ok: true })
  assert.equal(fx.projectChoice(), null, 'the confirmed clear did not remove the project choice')

  for (const everywhere of [choice({ maxRuns: 1 }), choice()]) {
    fx.writeConfig({ version: 1, agents: { claude: { helpers: everywhere } } })
    fx.writeProject('claude', choice({ maxRuns: everywhere.maxRuns === 1 ? 3 : everywhere.maxRuns }))
    const saved = await clear()
    assert.equal(saved.status, 200)
    assert.deepEqual(await saved.json(), { ok: true }, `general maxRuns ${everywhere.maxRuns} needed a confirmation to clear`)
    assert.equal(fx.projectChoice(), null)
  }
})

test('a project choice is compared with what its sessions get now: its own choice, or the general one when it has none', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-030000-cccc')
  const ui = await fx.startDashboard()
  const post = value => ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: id, value } })

  fx.writeConfig({ version: 1, agents: { claude: { helpers: choice({ helpers: { opencode: ['a'] }, maxRuns: 2 }) } } })
  fx.writeProject('claude', choice({ helpers: { opencode: ['a'] }, maxRuns: 10 }))
  const lower = await post(choice({ helpers: { opencode: ['a'] }, maxRuns: 6 }))
  assert.equal(lower.status, 200)
  assert.deepEqual(await lower.json(), { ok: true }, 'compared with the general choice instead of the project own')
  assert.equal(fx.projectChoice().maxRuns, 6)

  fx.writeProject('claude', null)
  fx.writeConfig({ version: 1, agents: { claude: { helpers: choice({ helpers: { opencode: ['a'] }, maxRuns: 2 }) } } })
  const raised = await post(choice({ helpers: { opencode: ['a'] }, maxRuns: 3 }))
  assert.equal(raised.status, 200)
  const ask = await raised.json()
  assert.equal(ask.ok, false, 'a project without its own choice was not compared with the general one')
  assert.match(ask.confirm, /up to 3 runs in a session/)
  assert.equal(fx.projectChoice(), null, 'asking wrote the project choice')
  const confirmed = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: id, value: choice({ helpers: { opencode: ['a'] }, maxRuns: 3 }), confirm: ask.confirm } })
  assert.deepEqual(await confirmed.json(), { ok: true })
  assert.equal(fx.projectChoice().maxRuns, 3)
})

test('project routes use only a recorded session\'s project and ignore a path in the request', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-040000-dddd')
  const noProject = fx.record('20260101-040001-eeee', { project: undefined })
  const other = join(fx.root, 'other-project')
  mkdirSync(other, { recursive: true })
  const ui = await fx.startDashboard()

  assert.equal((await ui.call('/api/helpers?session=no-such-session')).status, 404)
  assert.equal((await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: 'no-such-session', value: { enabled: false } } })).status, 404)
  assert.equal((await ui.call(`/api/helpers?session=${noProject}`)).status, 409)
  assert.equal((await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: noProject, value: { enabled: false } } })).status, 409)
  assert.equal(fx.readConfig(), null)
  assert.equal(fx.projectChoice(), null)

  const withSession = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', session: id, value: { enabled: false }, project: other, path: other } })
  assert.equal(withSession.status, 200)
  assert.deepEqual(await withSession.json(), { ok: true })
  assert.deepEqual(fx.projectChoice(), { enabled: false }, 'the recorded session project was not used')
  assert.equal(fx.projectChoice('claude', other), null, 'a path in the request chose another project')
  assert.equal(fx.readConfig(), null, 'a request with a session wrote the general choice')
  const view = await (await ui.call(`/api/helpers?session=${id}`)).json()
  assert.equal(view.project, fx.project)
  assert.deepEqual(view.mains.find(entry => entry.main === 'claude').project, { enabled: false })

  const withoutSession = await ui.call('/api/helpers', { method: 'POST', body: { main: 'claude', value: { enabled: false }, project: other, path: other } })
  assert.equal(withoutSession.status, 200)
  assert.deepEqual(await withoutSession.json(), { ok: true })
  assert.deepEqual(fx.readConfig().agents.claude.helpers, { enabled: false })
  assert.equal(fx.projectChoice('claude', other), null, 'a path in the request chose another project')
})

test('a wrong value, main or missing value answers 400 and writes nothing', async t => {
  const fx = fixture(t)
  const id = fx.record('20260101-050000-ffff')
  const ui = await fx.startDashboard()
  const invalid = [
    ['unknown helper agent', { main: 'claude', value: choice({ helpers: { gemini: ['m'] } }) }],
    ['opencode helping opencode', { main: 'opencode', value: choice({ helpers: { opencode: ['m'] } }) }],
    ['bad model name', { main: 'claude', value: choice({ helpers: { opencode: ['--bad'] } }) }],
    ['model name with a space', { main: 'claude', value: choice({ helpers: { opencode: ['bad model'] } }) }],
    ['dot dot in a path', { main: 'claude', value: choice({ read: ['../secret'] }) }],
    ['zero maxMinutes', { main: 'claude', value: choice({ maxMinutes: 0 }) }],
    ['zero maxRuns', { main: 'claude', value: choice({ maxRuns: 0 }) }],
    ['zero maxRunsPerDay', { main: 'claude', value: choice({ maxRunsPerDay: 0 }) }],
    ['zero maxMinutesPerDay', { main: 'claude', value: choice({ maxMinutesPerDay: 0 }) }],
    ['codex as main', { main: 'codex', value: choice() }],
    ['unknown main', { main: 'nonsense', value: choice() }],
    ['missing main', { value: choice() }],
    ['missing value', { main: 'claude' }],
  ]
  for (const [what, body] of invalid) {
    const res = await ui.call('/api/helpers', { method: 'POST', body: { session: id, ...body } })
    assert.equal(res.status, 400, what)
    const answer = await res.json()
    assert.equal(typeof answer.error, 'string', what)
    assert.ok(answer.error.length > 0, what)
  }
  assert.equal(fx.readConfig(), null, 'an invalid request wrote the configuration')
  assert.equal(fx.projectChoice(), null, 'an invalid request wrote a project choice')
})

test('a configuration file other users could write, or that is not valid, gives an error and is left as it was', async t => {
  const fx = fixture(t)
  const ui = await fx.startDashboard()
  const body = { main: 'claude', value: { enabled: false } }
  const cases = [
    ['world-writable', JSON.stringify({ version: 1 }), 0o666, /writable by group or other/],
    ['invalid JSON', '{ not json', 0o600, /not valid JSON/i],
    ['invalid helpers value', JSON.stringify({ version: 1, agents: { claude: { helpers: { enabled: true, helpers: { gemini: ['m'] } } } } }), 0o600, /gemini|helpers/],
  ]
  for (const [what, content, mode, why] of cases) {
    fx.writeConfig(content, mode)
    const before = readFileSync(fx.configPath, 'utf-8')
    const get = await ui.call('/api/helpers')
    assert.equal(get.status, 400, `${what}: GET`)
    assert.match((await get.json()).error, why, `${what}: GET reason`)
    const post = await ui.call('/api/helpers', { method: 'POST', body })
    assert.equal(post.status, 400, `${what}: POST`)
    assert.match((await post.json()).error, why, `${what}: POST reason`)
    assert.equal(readFileSync(fx.configPath, 'utf-8'), before, `${what}: file content changed`)
    assert.equal(statSync(fx.configPath).mode & 0o777, mode, `${what}: file mode changed`)
  }
})

test('the model list returns the names the agents print and drops lines that are not model names', { skip: skipModels }, async t => {
  const fx = fixture(t)
  fx.addScript('opencode', `printf '%s\\n' 'anthropic/claude-sonnet-4' 'not a model line' '--bad/model' 'anthropic/claude-sonnet-4' 'with space/model name' 'openai/gpt-5.1'`)
  fx.addScript('codex', `printf '%s' '{"models":[{"slug":"gpt-5","visibility":"list"},{"slug":"hidden-model","visibility":"hide"},{"slug":"bad slug"},{"slug":"gpt-5.1-codex"}]}'`)
  const ui = await fx.startDashboard()

  const opencode = await ui.call('/api/helpers/models?agent=opencode')
  assert.equal(opencode.status, 200)
  assert.deepEqual(await opencode.json(), { models: ['anthropic/claude-sonnet-4', 'openai/gpt-5.1'] })
  const codex = await ui.call('/api/helpers/models?agent=codex')
  assert.equal(codex.status, 200)
  assert.deepEqual(await codex.json(), { models: ['gpt-5', 'gpt-5.1-codex'] })
  assert.deepEqual(fx.modelDirs(), [], 'a vajra-models- folder was left behind in the home cache')
  const caches = join(fx.home, '.cache', 'vajra', 'projects')
  assert.deepEqual(existsSync(caches) ? readdirSync(caches) : [], [], 'the cache of a listing was left behind')
})

test('the model list gives an error with a reason when the agent command fails and leaves no cache folder', { skip: skipModels }, async t => {
  const fx = fixture(t)
  fx.addScript('opencode', `echo 'model service unavailable' >&2\nexit 7`)
  const ui = await fx.startDashboard()
  const res = await ui.call('/api/helpers/models?agent=opencode')
  assert.equal(res.status, 400)
  const answer = await res.json()
  assert.match(answer.error, /gave no list of models/)
  assert.match(answer.error, /model service unavailable/)
  assert.deepEqual(fx.modelDirs(), [], 'a vajra-models- folder was left behind in the home cache')
})

test('the model list starts the agent once for two requests made together', { skip: skipModels }, async t => {
  const fx = fixture(t)
  fx.addScript('opencode', `echo call >> "$HOME/.local/share/opencode/chatty-calls"\nsleep 0.5\nprintf '%s\\n' 'provider/model-one'`)
  const ui = await fx.startDashboard()
  const [one, two] = await Promise.all([
    ui.call('/api/helpers/models?agent=opencode'),
    ui.call('/api/helpers/models?agent=opencode'),
  ])
  assert.equal(one.status, 200)
  assert.equal(two.status, 200)
  assert.deepEqual(await one.json(), { models: ['provider/model-one'] })
  assert.deepEqual(await two.json(), { models: ['provider/model-one'] })
  const callsFile = join(fx.home, '.local/share/opencode/chatty-calls')
  const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf-8').split('\n').filter(line => line !== '') : []
  assert.equal(calls.length, 1, `the agent was started ${calls.length} times`)
  assert.deepEqual(fx.modelDirs(), [], 'a vajra-models- folder was left behind in the home cache')
})

test('Claude, which cannot list its models, is offered by the names Vajra knows, and is not started', async t => {
  const fx = fixture(t)
  fx.addScript('claude', `touch ${join(fx.root, 'claude-ran')}`)
  const ui = await fx.startDashboard()
  const { models } = await (await ui.call('/api/helpers/models?agent=claude')).json()
  assert.ok(models.includes('haiku'))
  assert.equal(new Set(models).size, models.length)
  assert.equal(existsSync(join(fx.root, 'claude-ran')), false)
  assert.deepEqual(fx.modelDirs(), [])
})

test('a model list for an agent that cannot be a helper is refused and starts nothing', async t => {
  const fx = fixture(t)
  const ui = await fx.startDashboard()
  for (const query of ['agent=made-up', 'agent=gemini', 'agent=', '']) {
    const res = await ui.call(`/api/helpers/models${query === '' ? '' : `?${query}`}`)
    assert.equal(res.status, 400, query)
    assert.match((await res.json()).error, /cannot be a helper/)
  }
  assert.deepEqual(fx.modelDirs(), [], 'a refused agent still started something')
})
