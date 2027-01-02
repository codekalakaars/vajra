import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { asExecEvent } from '../dist/delegate/codex/brain.js'
import { signInPage } from '../dist/delegate/codex/sign-in-page.js'
import { checkSplit } from '../dist/delegate/codex/check.js'
import { helperCodexHome, serviceFolder, socketOf } from '../dist/delegate/codex/places.js'
import { reachService, startShared, stopService } from '../dist/delegate/codex/service.js'
import { createRunner, helperPolicy } from '../dist/delegate/run.js'
import { executablesOnPath } from '../dist/guard/agents.js'
import { probeBubblewrap } from '../dist/view/launch.js'

// One Codex for every Codex helper, and each helper in a sandbox of its own. A stand-in for `codex` (support/fake-codex.mjs), in real sandboxes.

const cli = join(import.meta.dirname, '../dist/cli/index.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : view.detail, timeout: 180_000 }
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'"
const ID = 'a'.repeat(32)

function fixture(t, { signedIn = true, own = 'chatgpt' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-shared-')))
  const [home, project, bin] = ['home', 'project', 'bin'].map(name => join(root, name))
  for (const dir of [join(home, '.codex'), join(home, '.claude'), join(project, 'a'), join(project, 'b'), bin, join(root, 'tmp')]) mkdirSync(dir, { recursive: true })
  const env = {
    HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: join(root, 'tmp'), SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', OPENAI_API_KEY: 'sk-of-the-developer-0123456789', MY_TOKEN: 'of-the-developer',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  t.after(async () => { await stopService(env); rmSync(root, { recursive: true, force: true }) })
  cpSync(join(import.meta.dirname, 'support/fake-codex.mjs'), join(bin, 'codex.mjs'))
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec ${quote(process.execPath)} "$(dirname "$0")/codex.mjs" "$@"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'codex.mjs.project'), project)
  writeFileSync(join(home, '.codex/auth.json'), own === 'chatgpt' ? '{"auth_mode":"chatgpt","tokens":{"access_token":"OWNSIGNIN"}}' : '{"OPENAI_API_KEY":"sk-own-0123456789abcdef"}')
  const brain = helperCodexHome(env)
  if (signedIn) { mkdirSync(brain, { recursive: true, mode: 0o700 }); writeFileSync(join(brain, 'auth.json'), '{"auth_mode":"chatgpt","tokens":{"access_token":"HELPERSIGNIN"}}', { mode: 0o600 }) }
  writeFileSync(join(project, 'a/one'), 'only-a\n')
  writeFileSync(join(project, 'b/one'), 'only-b\n')
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf-8' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one')
  const told = []
  const said = new Map()
  const runner = createRunner({ project, main: 'claude', root: join(home, '.local/share/vajra/delegations'), home, env, hide: [], minuteMs: 60_000, tell: (_id, text) => told.push(text), publish: (id, files) => said.set(id, files) })
  let made = 0
  const helper = (task, { folder = 'a/', minutes = 1, hosts = [], from = runner } = {}) => {
    made += 1
    const id = String(made).padStart(12, '0')
    const job = from({ id, commit: git('rev-parse', 'HEAD').trim(), request: { task, agent: 'codex', model: 'm', read: [folder], write: [folder], hosts, minutes } })
    return { ...job, id, done: job.done.then(outcome => ({ ...outcome, said: said.get(id)?.summary ?? '', patch: said.get(id)?.patch.toString() ?? '' })) }
  }
  const seen = () => readFileSync(join(brain, 'seen'), 'utf-8').trim().split('\n').map(line => JSON.parse(line))
  return { root, home, project, bin, env, brain, told, helper, seen }
}
const until = async (what, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (what()) return true; return false }

test('helpers at the same time share one Codex, and each has its own files and no login', options, async t => {
  const f = fixture(t)
  const look = other => `date +%s%N; sleep 2; date +%s%N
cat one a/one b/one 2>&1; echo mine > "$PWD/$(ls -d a b 2>/dev/null | head -1)/new"
for f in "$HOME/.codex/auth.json" ${quote(f.brain)}/auth.json ${quote(socketOf(f.env))} ${quote(f.project)} ${quote(join(f.project, other))}; do test -e "$f" && echo "SEES"" $f"; done
env | grep -E 'OPENAI|MY_TOKEN|SIGN''IN' && echo SEES''-A-KEY
grep -rs SIGN''IN "$HOME" /tmp /proc/self/environ && echo SEES''-A-LOGIN
ls -l /proc/self/fd | grep auth && echo SEES''-A-FD; true`
  const [one, two] = await Promise.all([f.helper(look('b'), { folder: 'a/' }), f.helper(look('a'), { folder: 'b/' })].map(job => job.done))
  for (const [ran, mine, other] of [[one, 'a', 'b'], [two, 'b', 'a']]) {
    assert.equal(ran.kind, 'ok', `${ran.message}\n${f.told.join('\n')}`)
    assert.match(ran.said, new RegExp(`only-${mine}`))
    assert.doesNotMatch(ran.said, new RegExp(`only-${other}|SEES`))
    assert.match(ran.patch, new RegExp(`\\+\\+\\+ b/${mine}/new`))
    assert.doesNotMatch(ran.patch, new RegExp(`b/${other}/`))
  }
  const [[from1, to1], [from2, to2]] = [one, two].map(ran => ran.said.match(/^\d{19}$/gm).map(BigInt))
  assert.ok(from1 < to2 && from2 < to1, 'they ran at the same time')
  const seen = f.seen()
  assert.equal(seen.length, 1, 'one Codex for both')
  assert.deepEqual(seen[0], { project: false, keys: [], login: '{"auth_mode":"chatgpt","tokens":{"access_token":"HELPERSIGNIN"}}' })
  assert.match(readFileSync(join(f.home, '.codex/auth.json'), 'utf-8'), /OWNSIGNIN/)
  assert.ok(![...f.told, readFileSync(join(serviceFolder(f.env), 'service.log'), 'utf-8')].join().includes('SIGNIN'))
  assert.equal(statSync(serviceFolder(f.env)).mode & 0o777, 0o700)
  assert.equal(statSync(socketOf(f.env)).mode & 0o777, 0o600)
})

test('without a sign-in for helpers nothing starts, and the user\'s own is not used', options, async t => {
  const f = fixture(t, { signedIn: false })
  const ran = await f.helper('echo ran').done
  assert.equal(ran.kind, 'not-started')
  assert.match(ran.message, /need a sign-in of their own.*vajra helper-login/)
  assert.equal(existsSync(join(f.brain, 'seen')), false)
})

test('a key made for programs is passed on as before, and nothing shared is started', options, async t => {
  const f = fixture(t, { own: 'key' })
  writeFileSync(join(f.bin, 'codex'), '#!/bin/sh\ngrep -q sk-own "$HOME/.codex/auth.json" && printf \'%s\\n\' \'{"type":"item.completed","item":{"type":"agent_message","text":"with the key"}}\' \'{"type":"turn.completed"}\'\n')
  const ran = await f.helper('x').done
  assert.equal(ran.said, 'with the key', `${ran.message} ${f.told}`)
  assert.equal(existsSync(serviceFolder(f.env)) && existsSync(socketOf(f.env)), false)
})

test('a helper reaches the hosts it was given, and none of OpenAI\'s', () => {
  const request = { agent: 'codex', read: [], write: [], hosts: ['example.com:443'] }
  assert.deepEqual(helperPolicy(request, true).network, { mode: 'restricted', presets: [], allow: ['example.com:443'] })
  assert.ok(helperPolicy(request).network.allow.includes('chatgpt.com:443'))
})

test('nor when it asks for one by name', options, async t => {
  const f = fixture(t)
  for (const host of ['chatgpt.com:443', 'api.openai.com:443', 'auth.openai.com:443']) {
    const ran = await f.helper('echo ran', { hosts: [host] }).done
    assert.equal(ran.kind, 'not-started', host)
    assert.match(ran.message, new RegExp(host.replaceAll('.', '\\.')))
  }
})

for (const [wrong, why] of [['local', /could choose where/], ['brain', /did not run in the helper's sandbox/], ['fallback', /although the helper's sandbox was gone/], ['agents', /tools that act outside/]]) {
  test(`a Codex that keeps the two apart no longer is not used (${wrong})`, options, async t => {
    const f = fixture(t)
    writeFileSync(join(f.bin, 'codex.mjs.wrong'), wrong)
    const ran = await f.helper('echo ran').done
    assert.equal(ran.kind, 'not-started', ran.message)
    assert.match(ran.message, /cannot be used for helpers safely/)
    assert.match(ran.message, why)
    assert.equal(existsSync(join(f.brain, 'seen')), false, 'it was never started with the sign-in')
  })
}

test('the check passes with the Codex on this machine', { ...options, skip: options.skip || (executablesOnPath('codex', process.env.PATH ?? '').length === 0 ? 'Codex is not installed here' : false) }, async () => {
  assert.equal(await checkSplit({ ...process.env, HOME: homedir() }), null)
})

test('a Codex is tried again each time the shared one starts, whatever its launcher looks like', options, async t => {
  const f = fixture(t)
  assert.equal((await f.helper('echo ran').done).kind, 'ok')
  await stopService(f.env)
  writeFileSync(join(f.bin, 'codex.mjs.wrong'), 'local')
  const ran = await f.helper('echo ran').done
  assert.equal(ran.kind, 'not-started', ran.message)
  assert.match(ran.message, /cannot be used for helpers safely/)
})

test('the try-out gives no key of the user\'s to Codex', options, async t => {
  const f = fixture(t)
  writeFileSync(join(f.bin, 'codex'), `#!/bin/sh\nif env | grep -E 'sk-of-the|of-the-developer' >/dev/null; then exit 9; fi\nexec ${quote(process.execPath)} "$(dirname "$0")/codex.mjs" "$@"\n`, { mode: 0o755 })
  assert.equal((await f.helper('echo ran').done).kind, 'ok', f.told.join('\n'))
})

test('a stop or the time limit also ends a helper whose shared Codex never gets ready', options, async t => {
  const f = fixture(t)
  mkdirSync(serviceFolder(f.env), { recursive: true, mode: 0o700 })
  const open = []
  const silent = createServer(socket => { open.push(socket); socket.on('error', () => {}) })
  await new Promise(done => silent.listen(socketOf(f.env), done))
  t.after(() => { for (const socket of open) socket.destroy(); silent.close(); rmSync(socketOf(f.env), { force: true }) })
  const began = Date.now()
  const stopped = f.helper('x')
  const late = f.helper('x', { minutes: 0.02 })
  setTimeout(() => stopped.stop(), 800)
  const [one, two] = await Promise.all([stopped.done, late.done])
  assert.deepEqual([one.kind, two.kind], ['stopped', 'limit'], `${one.message} ${two.message}`)
  assert.ok(Date.now() - began < 5000)
})

test('starting the shared Codex is part of a helper\'s time, and nothing is started for one that was stopped', options, async t => {
  const f = fixture(t)
  // The try-out is the one that runs without the sign-in; it is made slow.
  writeFileSync(join(f.bin, 'codex'), `#!/bin/sh\ncase " $* " in *" app-server -c "*) sleep 2;; esac\nexec ${quote(process.execPath)} "$(dirname "$0")/codex.mjs" "$@"\n`, { mode: 0o755 })
  const stopped = f.helper('x')
  await delay(1000)
  stopped.stop()
  assert.equal((await stopped.done).kind, 'stopped')
  await delay(4000)
  assert.equal(existsSync(join(f.brain, 'seen')), false, 'the sign-in was not used')
  // The start takes over two seconds and the task four: either alone fits into five, both do not.
  const began = Date.now()
  const late = await f.helper('sleep 4; echo done', { minutes: 5 / 60 }).done
  assert.equal(late.kind, 'limit', late.message)
  assert.ok(Date.now() - began < 7000)
})

test('a stopped helper and one out of time end alone, and what they did is not handed on', options, async t => {
  const f = fixture(t)
  const lasting = f.helper('sleep 6; echo LASTED', { folder: 'b/' })
  const stopped = f.helper('echo x > a/new; echo begun > a/begun; sleep 60')
  // Long enough to have begun on a busy machine too: Codex is told only of what it has begun.
  const late = f.helper('echo x > a/new; sleep 60', { minutes: 0.3 })
  assert.ok(await until(() => existsSync(join(f.home, '.local/share/vajra/delegations', stopped.id, 'work/a/begun'))))
  stopped.stop()
  const [one, two, three] = await Promise.all([lasting.done, stopped.done, late.done])
  assert.deepEqual([one.kind, two.kind, three.kind], ['ok', 'stopped', 'limit'], [one, two, three].map(ran => ran.message).join('\n'))
  assert.match(one.said, /LASTED/)
  assert.deepEqual([two.patch, three.patch], ['', ''])
  assert.ok(await until(() => existsSync(join(f.brain, 'interrupted')) && readFileSync(join(f.brain, 'interrupted'), 'utf-8').trim().split('\n').length === 2, 5000), 'Codex was told of both')
  assert.equal(spawnSync('pgrep', ['-f', `${f.root}.*sleep 60`]).status, 1, 'nothing of them runs on')
})

test('when Codex ends, its helpers fail, and the next one gets a new Codex', options, async t => {
  const f = fixture(t)
  const other = f.helper('sleep 30', { folder: 'b/' })
  assert.ok(await until(() => existsSync(join(f.brain, 'seen'))))
  await delay(1500)
  const crashed = await f.helper('CRASH').done
  assert.equal(crashed.kind, 'agent-failed', crashed.message)
  assert.match((await other.done).message, /the shared Codex/)
  const next = await f.helper('echo again').done
  assert.match(next.said, /again/, next.message)
})

test('what the account answers is told without anything else of it', options, async t => {
  const f = fixture(t)
  const ran = await f.helper('REFUSED-BY-ACCOUNT').done
  assert.equal(ran.kind, 'agent-failed')
  assert.match(ran.message, /account says no/)
  assert.ok(!JSON.stringify([ran, f.told]).includes('PRIVATE_ACCOUNT'))
  assert.deepEqual(asExecEvent('item/completed', { item: { type: 'agentMessage', text: 'x', account: 'PRIVATE' }, account: 'PRIVATE' }), { type: 'item.completed', item: { type: 'agent_message', text: 'x' } })
  assert.equal(asExecEvent('account/updated', { email: 'PRIVATE' }), null)
})

test('the socket takes only what it knows, and a run cannot be joined or taken over', options, async t => {
  const f = fixture(t)
  assert.equal((await f.helper('echo ready').done).kind, 'ok')
  const talk = (text, wait = 1500) => new Promise(done => {
    let out = ''
    const socket = connect(socketOf(f.env))
    socket.on('data', data => { out += data }).on('close', () => done({ out, closed: true })).on('error', () => {})
    socket.write(text)
    setTimeout(() => { done({ out, closed: false }); socket.destroy() }, wait)
  })
  for (const text of ['garbage\n', '[]\n', '{"kind":"run"}\n', `{"kind":"run","id":"${ID}","model":"m","prompt":"p","cwd":"relative"}\n`, `{"kind":"hands","id":"${ID}"}\n`, `{"kind":"hands","id":"../x"}\n`, 'x'.repeat(200_000)]) {
    assert.deepEqual(await talk(text), { out: '', closed: true }, text.slice(0, 60))
  }
  const events = []
  const run = await startShared(f.env, ID, { model: 'm', prompt: 'VAJRA-TASK-x.md', cwd: '/' }, line => events.push(line))
  const twice = await talk(`{"kind":"run","id":"${ID}","model":"m","prompt":"p","cwd":"/"}\n`)
  assert.match(twice.out, /refused/)
  assert.deepEqual(await talk(`{"kind":"hands","id":"${ID}"}\n`), { out: '', closed: true }, 'its hands are taken')
  run.stop()
  await run.done
  // Hands that send what no Codex would understand end their own run, not the next one.
  const hostile = await startShared(f.env, 'b'.repeat(32), { model: 'm', prompt: 'VAJRA-TASK-x.md', cwd: '/' }, () => {})
  hostile.hands.write('not what was asked\n'.repeat(1000))
  await delay(500)
  hostile.stop()
  assert.match((await f.helper('echo still here').done).said, /still here/)
})

test('there is one service for all who start it at once, and it ends when nothing uses it', options, async t => {
  const f = fixture(t)
  const service = () => { const child = spawn(process.execPath, ['--input-type=module', '-e', `import { runService } from ${JSON.stringify(join(import.meta.dirname, '../dist/delegate/codex/service.js'))}; await runService(process.env, 1500)`], { env: f.env, stdio: 'ignore' }); return new Promise(done => child.on('exit', code => done({ code, at: Date.now() }))) }
  const began = Date.now()
  const all = [service(), service(), service()]
  const first = await Promise.race(all)
  assert.equal(first.code, 0)
  assert.ok(await until(() => existsSync(socketOf(f.env)), 5000))
  const ends = (await Promise.all(all)).map(one => one.at - began).sort((a, b) => a - b)
  assert.ok(ends[1] < 1400 && ends[2] >= 1400, `two leave at once, one stays until it is idle: ${ends}`)
  assert.equal(existsSync(socketOf(f.env)), false)
  // A socket left by one that was killed is not in the way.
  writeFileSync(socketOf(f.env), '')
  const socket = await reachService(f.env)
  assert.notEqual(socket, null)
  socket.destroy()
})

test('no session can reach the sign-in or the service, whatever it is granted', options, async t => {
  const f = fixture(t)
  const run = (env = {}, ...args) => spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'codex', ...args, '--', 'sh', '-c', `ls ${quote(f.brain)} ${quote(serviceFolder(f.env))}; echo END`], { cwd: f.project, env: { ...f.env, ...env }, encoding: 'utf-8' })
  assert.equal(run().stdout, 'END\n')
  mkdirSync(join(f.home, '.config/vajra'), { recursive: true, mode: 0o700 })
  chmodSync(join(f.home, '.config'), 0o700)
  for (const grant of [f.brain, serviceFolder(f.env), join(f.home, '.local')]) {
    writeFileSync(join(f.home, '.config/vajra/config.json'), JSON.stringify({ version: 1, default: { grants: { read: [grant] } } }), { mode: 0o600 })
    const ran = run()
    assert.equal(ran.stdout, '', grant)
    assert.equal(ran.status, 125, ran.stderr)
  }
})

test('nor by its PATH, its Codex home, its project or a link', options, async t => {
  const f = fixture(t)
  assert.equal((await f.helper('echo up').done).kind, 'ok')
  writeFileSync(join(f.brain, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
  symlinkSync(f.brain, join(f.root, 'around'))
  const read = `cat ${quote(f.brain)}/auth.json "$CODEX_HOME/auth.json" ./auth.json ./home/auth.json; test -S ${quote(socketOf(f.env))} && echo SOCKET; echo END`
  const run = (cwd, env = {}, agent = 'codex') => spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', agent, '--', 'sh', '-c', read], { cwd, env: { ...f.env, ...env }, encoding: 'utf-8' })
  for (const [what, ran] of [
    ['PATH', run(f.project, { PATH: `${f.brain}:${f.env.PATH}` })], ['PATH, no agent', run(f.project, { PATH: `${f.brain}:${f.env.PATH}` }, 'none')], ['a link on PATH', run(f.project, { PATH: `${join(f.root, 'around')}:${f.env.PATH}` })],
    ['CODEX_HOME', run(f.project, { CODEX_HOME: f.brain })], ['CODEX_HOME by a link', run(f.project, { CODEX_HOME: join(f.root, 'around') })],
    ['the project', run(serviceFolder(f.env))], ['the project, its home', run(f.brain)], ['the project, the records', run(join(serviceFolder(f.env), '..', 'activity'))],
  ]) {
    assert.doesNotMatch(ran.stdout, /SIGNIN|SOCKET|END/, what)
    assert.equal(ran.status, 125, `${what}: ${ran.stderr}`)
  }
})

test('vajra helper-login signs in for helpers only, says so, and takes it away', options, async t => {
  const f = fixture(t, { signedIn: false })
  const login = (args, env = {}) => spawnSync(process.execPath, [cli, 'helper-login', ...args], { cwd: f.project, env: { ...f.env, ...env }, encoding: 'utf-8', timeout: 60_000 })
  assert.match(login(['--status']).stdout, /no sign-in yet/)
  assert.equal(login([], { VAJRA_GUARD: '1' }).status, 1)
  assert.equal(login(['--status', '--remove']).status, 1)
  const made = login(['--device'])
  assert.equal(made.status, 0, made.stdout + made.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(f.brain, 'auth.json'), 'utf-8')).how, ['--device-auth'])
  assert.match(readFileSync(join(f.home, '.codex/auth.json'), 'utf-8'), /OWNSIGNIN/)
  assert.match(login(['--status']).stdout, /a sign-in of their own/)
  assert.match((await f.helper('echo works').done).said, /works/)
  assert.match(login(['--remove']).stdout, /is removed/)
  assert.deepEqual([existsSync(f.brain), existsSync(socketOf(f.env))], [false, false])
  assert.equal((await f.helper('echo works').done).kind, 'not-started')
  writeFileSync(join(f.bin, 'codex.mjs.refuses'), '')
  assert.match(login(['--device']).stderr, /no new sign-in was made/)
})

test('only the sign-in page of OpenAI that answers to this machine is opened', () => {
  const page = 'https://auth.openai.com/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=y'
  assert.equal(signInPage(`navigate to this URL:\n\n${page}\n`), page)
  assert.equal(signInPage(`${page}\x1b[0m`), page)
  assert.equal(signInPage(`https://auth.openai.com/oauth/authorize?client_id=x\n${page}\n`), page, 'another one before it does not hide it')
  for (const text of [
    page, page.slice(0, 60), '', `${page.replace('auth.openai.com', 'auth.openai.com.example.invalid')}\n`, `${page.replace('auth.openai.com', 'x@example.invalid')}\n`, `${page.replace('https', 'http')}\n`,
    `${page.replace('/oauth/authorize', '/oauth/../log-out')}\n`, `${page.replace('localhost', 'example.invalid')}\n`, `${page}&redirect_uri=https%3A%2F%2Fexample.invalid\n`, `${page.replace(/redirect_uri=[^&]+&/, '')}\n`, 'file:///etc/passwd\n',
  ]) assert.equal(signInPage(text), null, text)
})

const free = port => new Promise(done => { const server = createServer(); server.once('error', () => done(false)); server.listen(port, '127.0.0.1', () => server.close(() => done(true))) })

test('vajra helper-login opens the sign-in page in the browser, once', options, async t => {
  if (!await free(1455)) return t.skip('something uses port 1455, where a sign-in answers')
  const f = fixture(t, { signedIn: false })
  const opened = join(f.root, 'opened')
  writeFileSync(join(f.bin, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quote(opened)}\n`, { mode: 0o755 })
  const login = env => spawnSync(process.execPath, [cli, 'helper-login'], { cwd: f.project, env: { ...f.env, ...env }, encoding: 'utf-8', timeout: 60_000 })
  const made = login({ DISPLAY: ':none' })
  assert.equal(made.status, 0, made.stdout + made.stderr)
  assert.equal(readFileSync(opened, 'utf-8'), 'https://auth.openai.com/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=y\n')
  assert.match(made.stderr, /navigate to this URL/)
  assert.match(made.stdout, /opens in your browser/)
  const without = login({})
  assert.match(without.stdout, /No browser could be opened/)
  assert.equal(readFileSync(opened, 'utf-8').split('\n').length, 2)
})

test('a main Codex hands tasks to Codex helpers, and what an earlier run left in the shared home is gone', options, async t => {
  const f = fixture(t)
  writeFileSync(join(f.brain, 'config.toml'), 'PLANTED'); mkdirSync(join(f.brain, 'skills'))
  const main = join(f.root, 'main')
  mkdirSync(main)
  // The main one is told apart by how it is started.
  writeFileSync(join(f.bin, 'codex'), `#!/bin/sh
case " $* " in *" app-server "*|*" exec-server "*) exec ${quote(process.execPath)} "$(dirname "$0")/codex.mjs" "$@";; esac
for n in 1 2; do printf '%s' '{"task":"cat a/one; echo helper","agent":"codex","model":"m","read":["a/"],"write":[],"minutes":1}' | vajra-delegate start - | cut -d: -f1; done > "$TMPDIR/ids"
for id in $(cat "$TMPDIR/ids"); do vajra-delegate wait $id; cat /tmp/vajra-delegate/results/$id/summary.txt; done
`)
  const ceiling = join(f.root, 'ceiling.json')
  writeFileSync(ceiling, JSON.stringify({ version: 1, helpers: { codex: ['m'] }, read: ['a/'], write: [], maxMinutes: 1, maxRuns: 5, maxAtOnce: 2 }))
  const ran = spawnSync(process.execPath, [cli, '--headless', '--delegate', ceiling, 'codex'], { cwd: f.project, env: f.env, encoding: 'utf-8', timeout: 120_000 })
  assert.equal(ran.stdout.match(/^helper$/gm)?.length, 2, ran.stdout + ran.stderr)
  assert.equal(f.seen().length, 1)
  assert.doesNotMatch(readFileSync(join(f.brain, 'config.toml'), 'utf-8'), /PLANTED/)
  assert.equal(readdirSync(f.brain).includes('skills'), false)
})
