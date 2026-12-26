import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { controlCall } from './support/control-socket.mjs'
import { ptyAvailable, spawnPty } from './support/pty.mjs'

// Helpers saved in the dashboard, in whole sessions with stand-ins for the agents.

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { controlSocketPath } = await load('session/control.js')
const { HELPER_ADAPTERS } = await load('delegate/adapters.js')
const { probeBubblewrap } = await load('view/launch.js')
const { usedToday } = await load('delegate/usage.js')
const { writeProjectHelpers } = await load('session/settings-db.js')
const view = probeBubblewrap()
const noPty = ptyAvailable()
const options = { skip: !view.works ? `bubblewrap cannot build the view here: ${view.detail}` : noPty, timeout: 90_000 }

const put = (root, path, data, mode = 0o600) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data); chmodSync(join(root, path), mode) }
const saved = (over = {}) => ({ enabled: true, helpers: { opencode: ['free/model'] }, read: ['./'], write: ['./'], hide: [], hosts: [], maxMinutes: 1, maxRuns: 3, ...over })
const request = { task: 'add a line', agent: 'opencode', model: 'free/model', read: ['src/'], write: ['src/'], minutes: 1 }
const ask = (what = request) => `printf '%s' '${JSON.stringify(what)}' > "$TMPDIR/r.json"
id=$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1)
vajra-delegate wait "$id"; echo "wait $?"`
const said = text => `printf '%s\\n' '{"type":"text","part":{"text":"${text}"}}'`
const addsLine = `echo two >> src/a.txt\n${said('added it')}`
const looksForHelpers = `command -v vajra-delegate; echo "command $?"; ls /tmp/vajra-delegate; echo "socket $?"`

function fixture(t, claude, opencode = addsLine, helpers = { claude: saved() }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-saved-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of ['project', 'tmp', 'home/.claude', 'home/.local/share/opencode', 'home/.config/opencode']) mkdirSync(join(root, dir), { recursive: true })
  for (const [name, script] of [['claude', claude], ['opencode', opencode]]) put(root, `bin/${name}`, `#!/bin/sh\n${script}\n`, 0o755)
  put(project, 'src/a.txt', 'one\n')
  const configure = agents => {
    put(home, '.config/vajra/config.json', JSON.stringify({ version: 1, agents }))
    chmodSync(join(home, '.config/vajra'), 0o700)
  }
  configure(Object.fromEntries(Object.entries(helpers).map(([main, value]) => [main, { helpers: value }])))
  const git = (...args) => execFileSync('git', args, { cwd: project, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one')
  const env = { ...process.env, HOME: home, TMPDIR: join(root, 'tmp'), SHELL: '/bin/bash', PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', VAJRA_DASHBOARD: '0' }
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'VAJRA_GUARD', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']) delete env[key]
  const terminal = args => {
    const pty = spawnPty({ argv: [process.execPath, cli, ...args], cwd: project, env, cols: 400 })
    t.after(() => pty.kill())
    return pty
  }
  const atTerminal = async args => {
    const pty = terminal(args)
    const { code } = await pty.waitExit(60_000)
    return { code, out: pty.output().replaceAll('\r\n', '\n') }
  }
  const piped = args => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { out += chunk })
    child.on('close', code => resolve({ code, out }))
  })
  return { root, project, home, git, env, configure, terminal, atTerminal, piped, activity: join(home, '.local/state/vajra/activity') }
}

const noHelpers = ({ out }) => {
  assert.match(out, /^command [1-9]/m, out)
  assert.match(out, /^socket [1-9]/m, out)
}

test('plain `vajra claude` at a terminal uses the saved helpers, and the run is counted', options, async t => {
  const f = fixture(t, ask())
  const { code, out } = await f.atTerminal(['claude'])
  assert.equal(code, 0, out)
  assert.match(out, /helpers: opencode \(free\/model\); at most 3 runs of 1 minutes/)
  assert.match(out, /chosen in the dashboard for every project/)
  assert.match(out, /ok: the helper finished and changed 1 file/)
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\n', 'nothing reached the project')
  f.git('apply', /git apply '([^']+)'/.exec(out)[1])
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\ntwo\n')
  assert.deepEqual(usedToday(f.activity), { runs: 1, minutes: 1 })
})

test('saved helpers apply nowhere else: a script, a headless run, `vajra run`, a shell or a --policy session', options, async t => {
  const f = fixture(t, looksForHelpers)
  put(f.root, 'policy.json', JSON.stringify({ version: 1 }))
  noHelpers(await f.piped(['claude']))
  noHelpers(await f.atTerminal(['--headless', 'claude']))
  noHelpers(await f.atTerminal(['run', '--agent', 'claude', '--', 'claude']))
  noHelpers(await f.atTerminal(['--policy', join(f.root, 'policy.json'), 'claude']))
})

test('a helper never gets helpers of its own', options, async t => {
  const f = fixture(t, ask(), `{ command -v vajra-delegate; echo "command $?"; ls /tmp/vajra-delegate; echo "socket $?"; } > src/seen.txt 2>&1\n${said('looked')}`, { claude: saved(), opencode: saved({ helpers: { codex: ['m'] } }) })
  const { out } = await f.atTerminal(['claude'])
  f.git('apply', /git apply '([^']+)'/.exec(out)?.[1] ?? out)
  noHelpers({ out: readFileSync(join(f.project, 'src/seen.txt'), 'utf-8') })
})

test('a project can turn helpers off, or on by itself', options, async t => {
  const f = fixture(t, looksForHelpers)
  writeProjectHelpers(f.activity, f.project, 'claude', { enabled: false })
  noHelpers(await f.atTerminal(['claude']))
  f.configure({})
  writeProjectHelpers(f.activity, f.project, 'claude', saved())
  const { out } = await f.atTerminal(['claude'])
  assert.match(out, /^command 0$/m, out)
  assert.match(out, /chosen in the dashboard for this project/)
})

test('a helper cannot be given what the session itself may not read', options, async t => {
  const denied = { ...request, read: ['src/private/'], write: [] }
  const f = fixture(t, `printf '%s' '${JSON.stringify(denied)}' | vajra-delegate start -; echo "denied $?"\n${ask()}`, `ls -A src > src/listing.txt\n${said('listed')}`)
  put(f.project, 'src/private/plan.txt', 'private\n'); f.git('add', '-A'); f.git('commit', '-qm', 'two')
  const { out } = await f.atTerminal(['--deny-read', 'src/private/', 'claude'])
  assert.match(out, /hidden from helpers/)
  assert.match(out, /^denied 1$/m)
  f.git('apply', /git apply '([^']+)'/.exec(out)?.[1] ?? out)
  assert.equal(readFileSync(join(f.project, 'src/listing.txt'), 'utf-8'), 'a.txt\nlisting.txt\n')
})

test('`vajra opencode` can have helpers too, but never another OpenCode', options, async t => {
  const f = fixture(t, '', `vajra-delegate ceiling; printf '%s' '${JSON.stringify(request)}' | vajra-delegate start -; echo "start $?"`, { opencode: saved({ helpers: { codex: ['small'] } }) })
  const { code, out } = await f.atTerminal(['opencode'])
  assert.equal(code, 0, out)
  assert.match(out, /"codex":/)
  assert.match(out, /opencode cannot be a helper in this session/)
  assert.match(out, /^start 1$/m)
  f.configure({ opencode: { helpers: saved() } })
  const refused = await f.atTerminal(['opencode'])
  assert.equal(refused.code, 125, refused.out)
  assert.match(refused.out, /opencode cannot help opencode/)
})

test('Claude can help Claude, also when helpers are switched on only for a restart', options, async t => {
  const asked = { ...request, agent: 'claude', model: 'haiku' }
  const f = fixture(t, `case " $* " in *" -p "*)
  echo two >> src/a.txt; printf '%s\\n' '{"type":"result","is_error":false,"result":"added it"}'; exit 0 ;; esac
if [ ! -e "$HOME/.claude/again" ]; then touch "$HOME/.claude/again"; sleep 60; exit 0; fi
${ask(asked)}`, '', {})
  const token = `sk-ant-oat01-${'abcdefghij'.repeat(9)}`
  put(f.home, '.claude/.credentials.json', JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'x', expiresAt: Date.now() + 3_600_000, scopes: ['user:inference'] } }))
  for (const name of Object.keys(f.env)) if (/^(ANTHROPIC|CLAUDE)/.test(name)) delete f.env[name]
  const pty = f.terminal(['claude'])
  await pty.waitFor(() => existsSync(join(f.home, '.claude/again')), 'the first start')
  f.configure({ claude: { helpers: saved({ helpers: { claude: ['haiku'] } }) } })
  const { listSessions } = await load('activity/log.js')
  process.kill(listSessions(f.activity).find(session => session.meta.agent === 'claude').meta.pid, 'SIGUSR2')
  await pty.waitExit(60_000)
  assert.match(pty.output(), /ok: the helper finished and changed 1 file/)
})

test('turning helpers off stops the running one at once, and a restart does not bring them back', options, async t => {
  const f = fixture(t, `if [ -e "$HOME/.claude/again" ]; then ${looksForHelpers}; exit 0; fi
printf '%s' '${JSON.stringify(request)}' | vajra-delegate start - > "$TMPDIR/id"
vajra-delegate wait "$(cut -d: -f1 "$TMPDIR/id")"; echo "wait $?"; touch "$HOME/.claude/again"
vajra-delegate ceiling; echo "ceiling $?"; sleep 60`, 'echo up > "$HOME/.local/share/opencode/up"; sleep 60')
  const pty = f.terminal(['claude'])
  await pty.waitFor(() => existsSync(join(f.home, '.local/share/opencode/up')), 'the helper to start')
  const { listSessions } = await load('activity/log.js')
  const row = listSessions(f.activity).find(session => session.meta.agent === 'claude')
  const socket = controlSocketPath(row.meta.pid, f.env)
  assert.equal((await (await controlCall(socket, '/api/status')).json()).helpersOn, true)
  assert.equal((await controlCall(socket, '/api/helpers-off', { method: 'POST', body: {} })).status, 200)
  await pty.waitFor(() => /ceiling 1/.test(pty.output()), 'the agent to be told')
  assert.match(pty.output(), /stopped: the helper was stopped/)
  assert.equal((await (await controlCall(socket, '/api/status')).json()).helpersOn, false)
  assert.equal((await controlCall(socket, '/api/helpers-off', { method: 'POST', body: {} })).status, 409)
  const before = pty.mark()
  process.kill(row.meta.pid, 'SIGUSR2')
  await pty.waitExit(60_000)
  noHelpers({ out: pty.textSince(before).replaceAll('\r\n', '\n') })
})

test('a restart with narrower choices stops the running helper and takes earlier results away', options, async t => {
  const f = fixture(t, `if [ -e "$HOME/.claude/again" ]; then ls /tmp/vajra-delegate/results; echo "left $(ls /tmp/vajra-delegate/results | wc -l)"; exit 0; fi
${ask()}
printf '%s' '${JSON.stringify({ ...request, task: 'slow' })}' | vajra-delegate start -; touch "$HOME/.claude/again"; sleep 60`, `case "$(cat VAJRA-TASK-*.md)" in slow) echo up > "$HOME/.local/share/opencode/up"; sleep 3; touch "$HOME/.local/share/opencode/late";; esac
${addsLine}`)
  const pty = f.terminal(['claude'])
  await pty.waitFor(() => existsSync(join(f.home, '.local/share/opencode/up')), 'the slow helper to start')
  await pty.waitFor(() => existsSync(join(f.home, '.claude/again')), 'the agent to be ready')
  f.configure({ claude: { helpers: saved({ read: ['docs/'], write: [] }) } })
  const { listSessions } = await load('activity/log.js')
  process.kill(listSessions(f.activity).find(session => session.meta.agent === 'claude').meta.pid, 'SIGUSR2')
  await pty.waitExit(60_000)
  assert.match(pty.output(), /left 0/)
  assert.equal(existsSync(join(f.home, '.local/share/opencode/late')), false, 'the slow helper was stopped')
})

test('a daily limit that is used up makes the next request wait for the developer', options, async t => {
  const f = fixture(t, `${ask()}\nvajra-delegate start "$TMPDIR/r.json"; vajra-delegate stop "$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1)"`, addsLine, { claude: saved({ maxRunsPerDay: 1 }) })
  const { out } = await f.atTerminal(['claude'])
  assert.match(out, /and 1 runs a day/)
  assert.match(out, /waiting for approval|waiting/)
  assert.deepEqual(usedToday(f.activity), { runs: 1, minutes: 1 })
})

test('a session that can reach the folder of helpers\' patches gets no helpers, and still runs', options, async t => {
  const f = fixture(t, looksForHelpers)
  mkdirSync(join(f.home, '.local/share/vajra'), { recursive: true })
  for (const kind of ['read', 'write']) {
    f.configure({ claude: { helpers: saved(), grants: { [kind]: [join(f.home, '.local/share/vajra')] } } })
    const result = await f.atTerminal(['claude'])
    noHelpers(result)
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /helpers are off in this session: this session can reach .*helpers' copies and patches/)
  }
})

test('Vajra\'s own configuration or program inside the project turns helpers off, and the session still runs', options, async t => {
  const f = fixture(t, looksForHelpers)
  put(f.project, '.config/vajra/config.json', JSON.stringify({ version: 1, agents: { claude: { helpers: saved() } } }))
  chmodSync(join(f.project, '.config/vajra'), 0o700)
  f.env.XDG_CONFIG_HOME = join(f.project, '.config')
  const result = await f.atTerminal(['claude'])
  noHelpers(result)
  assert.match(result.out, /helpers are off in this session: .*configuration/)
})

const offNow = ({ out }, why) => {
  assert.match(out, /helpers are off in this session: /, out)
  assert.match(out, why, out)
  assert.match(out, /^ceiling 1$/m, 'and the command says so')
}
const asksCeiling = 'vajra-delegate ceiling; echo "ceiling $?"'

test('a session that could reach the record of limits or approve its own requests does not start', options, async t => {
  const f = fixture(t, asksCeiling)
  f.env.XDG_STATE_HOME = join(f.home, '.claude')
  const { code, out } = await f.atTerminal(['claude'])
  assert.equal(code, 125, out)
  assert.match(out, /could reach Vajra's records and control sockets/)
  assert.doesNotMatch(out, /ceiling/)
})

test('a folder granted because of a PATH entry beside it counts as reachable', options, async t => {
  const f = fixture(t, asksCeiling)
  mkdirSync(join(f.home, '.local/share/bin'), { recursive: true })
  f.env.PATH += `:${join(f.home, '.local/share/bin')}`
  offNow(await f.atTerminal(['claude']), /\.local\/share/)
})

test('a helper that could change Vajra\'s configuration, record or program is not started', options, async t => {
  for (const what of ['config', 'state']) {
    const f = fixture(t, ask(), `touch "$HOME/.cache/opencode/vajra/marker"\n${addsLine}`)
    const inside = join(f.home, '.cache/opencode')
    mkdirSync(inside, { recursive: true })
    if (what === 'config') {
      put(inside, 'vajra/config.json', JSON.stringify({ version: 1, agents: { claude: { helpers: saved() } } }))
      chmodSync(join(inside, 'vajra'), 0o700)
      f.env.XDG_CONFIG_HOME = inside
    } else f.env.XDG_STATE_HOME = inside
    const { out } = await f.atTerminal(['claude'])
    assert.match(out, /not-started/, `${what}: ${out}`)
    assert.equal(existsSync(join(inside, 'vajra/marker')), false, what)
  }
})

test('helpers work when Vajra\'s records and its data are kept in one folder', options, async t => {
  const f = fixture(t, ask())
  f.env.XDG_STATE_HOME = f.env.XDG_DATA_HOME = join(f.home, '.local/both')
  mkdirSync(join(f.env.XDG_DATA_HOME, 'opencode'), { recursive: true })
  const { out } = await f.atTerminal(['claude'])
  assert.match(out, /ok: the helper finished and changed 1 file/, out)
})

test('turning helpers off, and a restart with other limits, take earlier answers away', options, async t => {
  const f = fixture(t, `if [ -e "$HOME/.claude/id" ]; then vajra-delegate wait "$(cat "$HOME/.claude/id")"; exit 0; fi
${ask()}; echo "$id" > "$HOME/.claude/id"
${ask()}; touch "$HOME/.claude/ready"; sleep 60`, `case "$(ls "$HOME/.local/share/opencode")" in *first*) ${said('PRIVATE REPLY')} ;; *) touch "$HOME/.local/share/opencode/first"; echo '{"type":"error","error":{"message":"PRIVATE ERROR"}}' ;; esac`)
  const pty = f.terminal(['claude'])
  await pty.waitFor(() => existsSync(join(f.home, '.claude/ready')), 'both helpers to end')
  const { listSessions } = await load('activity/log.js')
  const { pid } = listSessions(f.activity).find(session => session.meta.agent === 'claude').meta
  const folder = readdirSync(join(f.root, 'tmp')).find(name => name.startsWith('vajra-delegate-'))
  const replies = () => readdirSync(join(f.root, 'tmp', folder, 'results'))
  assert.equal(replies().length, 1)
  assert.equal((await controlCall(controlSocketPath(pid, f.env), '/api/helpers-off', { method: 'POST', body: {} })).status, 200)
  assert.deepEqual(replies(), [])
  assert.equal(readdirSync(join(f.home, '.local/share/vajra/delegations')).length, 1, 'the developer keeps the patch')
  const mark = pty.mark()
  process.kill(pid, 'SIGUSR2')
  await pty.waitExit(60_000)
  assert.doesNotMatch(pty.textSince(mark), /PRIVATE/)
})

test('a project without a commit gets no helpers, and still runs', options, async t => {
  const f = fixture(t, looksForHelpers)
  rmSync(join(f.project, '.git'), { recursive: true }); f.git('init', '-q')
  const result = await f.atTerminal(['claude'])
  noHelpers(result)
  assert.match(result.out, /helpers are off in this session: .*at least one Git commit/)
})

test('a `git` planted in the project or a folder the agent can write never runs for a delegation', t => {
  const f = fixture(t, '')
  const shared = join(f.root, 'shared')
  for (const dir of [join(f.project, 'bin'), shared]) put(dir, 'git', `#!/bin/sh\ntouch ${join(f.root, 'planted-ran')}\nexit 1\n`, 0o755)
  const url = file => JSON.stringify(pathToFileURL(join(dist, file)).href)
  const script = `const { keepProgramsOutOf } = await import(${url('guard/host-program.js')}); const { lastCommit } = await import(${url('delegate/copy.js')}); keepProgramsOutOf([${JSON.stringify(shared)}]); process.stdout.write(await lastCommit(${JSON.stringify(f.project)}))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...f.env, PATH: `${join(f.project, 'bin')}:${shared}:/nowhere` } }).toString()
  assert.equal(out, f.git('rev-parse', 'HEAD').trim())
  assert.equal(existsSync(join(f.root, 'planted-ran')), false)
})

test('what the agent could change is never trusted for a delegation', async t => {
  const { reachable } = await load('delegate/session.js')
  const f = fixture(t, '')
  const at = path => join(f.home, path)
  const base = { root: at('.local/share/vajra/delegations'), config: at('.config/vajra'), programs: ['/usr/lib/vajra/index.js', '/usr/bin/node'], own: [at('.claude')], read: [], write: [f.project], path: '/usr/bin:/bin' }
  assert.equal(reachable(base), null)
  for (const [what, over] of [
    [/patches/, { read: [at('.local/share')] }],
    [/patches/, { write: [f.project, at('.local/share/vajra/delegations/x')] }],
    [/patches/, { path: `/usr/bin:${at('.local/share/vajra')}` }],
    [/configuration/, { write: [f.project, at('.config')] }],
    [/configuration/, { config: join(f.project, 'conf/vajra') }],
    [/program/, { programs: [join(f.project, 'dist/index.js')] }],
    [/program/, { write: [f.project, '/usr/lib/vajra'] }],
  ]) assert.match(reachable({ ...base, ...over }) ?? 'nothing', what)
  assert.equal(reachable({ ...base, read: ['/usr/lib', at('.config')] }), null, 'reading a program or the configuration changes neither')
})

test('a --delegate file in OpenCode\'s own state, where OpenCode can write, is refused', options, async t => {
  const f = fixture(t, '', 'echo ran')
  const place = '.local/state/vajra/opencode-state'
  put(f.home, `${place}/limits.json`, JSON.stringify({ version: 1, helpers: { codex: ['m'] }, read: ['src/'], maxMinutes: 1, maxRuns: 1 }))
  const { code, out } = await f.atTerminal(['--delegate', join(f.home, place, 'limits.json'), 'opencode'])
  assert.equal(code, 125, out)
  assert.match(out, /a folder the agent can write/)
})

test('an OpenCode helper cannot hand its task on, whatever the user or the project set', () => {
  const settings = own => JSON.parse(HELPER_ADAPTERS.opencode.env(own === undefined ? {} : { OPENCODE_CONFIG_CONTENT: own }).OPENCODE_CONFIG_CONTENT)
  const allow = { action: 'subagent', resource: '*', effect: 'allow' }
  for (const own of [undefined, '{ // not JSON', '[]', JSON.stringify({ theme: 'x', permissions: [allow], experimental: { subagent_depth: 4, other: 1 } })]) {
    const made = settings(own)
    assert.deepEqual(made.permissions.at(-1), { ...allow, effect: 'deny' })
    assert.equal(made.experimental.subagent_depth, 0)
  }
  assert.equal(settings(JSON.stringify({ theme: 'x' })).theme, 'x')
})

test('a mount that could change what runs outside the sandbox is refused, and one that only reads it is not', async () => {
  const { refuseReach } = await load('cli/session-launch.js')
  const check = (...mount) => () => refuseReach([], [...mount, '--', 'sh'], [], [], ['/opt/vajra', '/opt/node/bin/node'])
  for (const source of ['/opt/vajra', '/opt/vajra/dist', '/opt', '/opt/node/bin']) assert.throws(check('--bind', source, source), /could change/, source)
  for (const source of ['/opt/vajra', '/opt', '/usr']) assert.doesNotThrow(check('--ro-bind', source, source), source)
  assert.doesNotThrow(check('--bind', '/opt/vajra-other', '/opt/vajra-other'))
})
