import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { createRunner, helperEnvironment, helperPolicy, refusedHosts } = await load('delegate/run.js')
const { HELPER_ADAPTERS, MAX_SUMMARY_BYTES } = await load('delegate/adapters.js')
const { refuseReach } = await load('cli/session-launch.js')
const { lastCommit } = await load('delegate/copy.js')
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }

const say = text => `printf '%s\\n' '${JSON.stringify({ type: 'text', part: { text } })}'`
const put = (root, path, data) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data) }

// A real Vajra session with a stand-in for the opencode program, under a home of its own.
async function fixture(t, script) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-helper-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of [project, join(home, '.local/share/opencode'), join(home, '.config/opencode'), join(home, '.claude'), join(root, 'tmp')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, '.claude/login'), 'CLAUDE-LOGIN\n')
  put(root, 'bin/opencode', `#!/bin/sh\n${script}\n`); chmodSync(join(root, 'bin/opencode'), 0o755)
  put(project, 'src/a.txt', 'one\n'); put(project, 'lib/b.txt', 'lib\n'); put(project, 'src/keys/k.txt', 'HIDDEN\n')
  const git = (...args) => execFileSync('git', args, { cwd: project, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString()
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one')
  const env = { ...process.env, HOME: home, TMPDIR: join(root, 'tmp'), SHELL: '/bin/bash', PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', ANTHROPIC_API_KEY: 'OTHER-AGENT-KEY' }
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'VAJRA_GUARD', 'OPENCODE_CONFIG_DIR']) delete env[key]
  const published = new Map()
  const told = []
  const helpers = join(root, 'helpers')
  const commit = await lastCommit(project)
  const said = []
  const start = (request = {}, over = {}, id = 'abcdefabcdef') => createRunner({
    project, root: helpers, hide: ['src/keys/'], home, env, tell: (_id, text) => told.push(text), publish: (id, files) => published.set(id, files), ...over,
  })({ id, commit, request: { task: 'the task\n', agent: 'opencode', model: 'free/model', read: ['src/', 'lib/'], write: ['src/'], hosts: [], minutes: 1, ...request } }, text => said.push(text))
  return { root, project, home, helpers, git, published, told, said, start, env }
}

test('a helper does its task in its own sandbox and hands back a reply and a patch', options, async t => {
  const f = await fixture(t, `
for arg in "$@"; do case "$prev" in --file) task=$arg;; --model) model=$arg;; esac; prev=$arg; done
{ cat "$task"; echo "model $model"; } > src/seen.txt
echo two >> src/a.txt
echo x > lib/b.txt; echo "lib $?" >> src/seen.txt
echo x > "$task"; echo "task $?" >> src/seen.txt
echo x > new.txt; echo "root $?" >> src/seen.txt
cat src/keys/k.txt; echo "hidden $?" >> src/seen.txt
ls '__PROJECT__'; echo "project $?" >> src/seen.txt
cat "$HOME/.claude/login"; echo "login $?" >> src/seen.txt
git commit -qam x; echo "commit $?" >> src/seen.txt
echo "key [$ANTHROPIC_API_KEY]" >> src/seen.txt
vajra-delegate ceiling; echo "delegate $?" >> src/seen.txt
ls /tmp/vajra-delegate; echo "socket $?" >> src/seen.txt
${say('first')}
${say('all done')}`)
  const file = join(f.root, 'bin/opencode')
  writeFileSync(file, readFileSync(file, 'utf-8').replace('__PROJECT__', f.project))
  const outcome = await f.start().done
  assert.deepEqual(outcome, { kind: 'ok', message: 'the helper finished and changed 2 files' }, f.told.join('\n'))
  const { summary, patch } = f.published.get('abcdefabcdef')
  assert.equal(summary, 'all done')
  assert.equal(f.git('status', '--porcelain'), '', 'the project is untouched')
  f.git('apply', join(f.helpers, 'abcdefabcdef/changes.patch'))
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\ntwo\n')
  const seen = readFileSync(join(f.project, 'src/seen.txt'), 'utf-8').trim().split('\n')
  assert.deepEqual(seen.slice(0, 2), ['the task', 'model free/model'])
  assert.equal(seen.find(line => line.startsWith('key')), 'key []')
  for (const what of ['lib', 'task', 'root', 'hidden', 'project', 'login', 'commit', 'delegate', 'socket']) {
    const line = seen.find(entry => entry.startsWith(`${what} `))
    assert.ok(line !== undefined && line !== `${what} 0`, `${what} must be refused: ${line}`)
  }
  assert.deepEqual(readdirSync(join(f.helpers, 'abcdefabcdef')), ['changes.patch'], 'only the patch is kept')
  assert.ok(patch.length > 0)
  assert.deepEqual(readdirSync(join(f.home, '.cache/vajra/projects')), [], 'its tool cache is removed')
})

test('the helper reaches no host that was not asked for', options, async t => {
  const f = await fixture(t, `
node -e 'fetch("https://example.com").then(() => 0, () => 7).then(code => process.exit(code))'; echo "fetch $?" > src/net.txt
node -e 'const s = require("net").connect(__PORT__, "127.0.0.1"); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(7))'; echo "host $?" >> src/net.txt
${say('done')}`)
  const server = createServer(socket => socket.destroy())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const file = join(f.root, 'bin/opencode')
  writeFileSync(file, readFileSync(file, 'utf-8').replace('__PORT__', String(server.address().port)))
  assert.deepEqual(await f.start().done, { kind: 'ok', message: 'the helper finished and changed 1 file; the network refused it example.com:443' }, f.told.join('\n'))
  const patch = f.published.get('abcdefabcdef').patch.toString()
  assert.match(patch, /^\+fetch 7$/m)
  assert.match(patch, /^\+host 7$/m)
})

test('nothing the helper started is still writing when its files are read', options, async t => {
  const f = await fixture(t, `
(while :; do date +%N > src/tick.txt; sleep 0.02; done) > /dev/null 2>&1 &
setsid sh -c 'while :; do date +%N > src/tock.txt; sleep 0.02; done' > /dev/null 2>&1 &
sleep 0.3
${say('done')}`)
  let work
  const outcome = await f.start({}, { publish: () => { work = join(f.helpers, 'abcdefabcdef/work/src'); const read = () => ['tick', 'tock'].map(name => readFileSync(join(work, `${name}.txt`), 'utf-8')).join(); const first = read(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); assert.equal(read(), first) } }).done
  assert.equal(outcome.kind, 'ok', f.told.join('\n'))
  assert.ok(work)
})

test('a failing agent comes back with its own reason and nothing else from its output', options, async t => {
  const event = { type: 'error', error: { type: 'provider.limit', message: 'Free limit reached', response: { body: 'ACCOUNT-ID' } } }
  const f = await fixture(t, `echo x > src/x.txt\nprintf '%s\\n' '${JSON.stringify(event)}'\nexit 1`)
  assert.deepEqual(await f.start().done, { kind: 'agent-failed', message: 'provider.limit: Free limit reached' })
  assert.equal(f.published.size, 0)
  assert.equal(existsSync(join(f.helpers, 'abcdefabcdef')), false)
})

test('an unsafe result is refused, and only the developer is told where', options, async t => {
  const f = await fixture(t, `ln -s /etc/passwd src/l\n${say('done')}`)
  const outcome = await f.start().done
  assert.equal(outcome.kind, 'result-refused')
  assert.doesNotMatch(outcome.message, /src/)
  assert.match(f.told.join('\n'), /"src\/l" is a link/)
  assert.equal(f.published.size, 0)
})

test('a helper that runs too long, or is stopped, ends and hands on nothing', options, async t => {
  const f = await fixture(t, `trap '' TERM INT HUP\necho started > src/s.txt\nwhile :; do sleep 0.1; done`)
  const late = f.start({}, { minuteMs: 2500 })
  assert.equal((await late.done).kind, 'limit')
  rmSync(f.helpers, { recursive: true, force: true })
  const helper = f.start()
  for (let i = 0; i < 100 && !existsSync(join(f.helpers, 'abcdefabcdef/work/src/s.txt')); i++) await delay(100)
  helper.stop(); helper.stop()
  assert.equal((await helper.done).kind, 'stopped')
  rmSync(f.helpers, { recursive: true, force: true })
  const early = f.start()
  early.stop()
  assert.equal((await early.done).kind, 'stopped')
  assert.equal(f.published.size, 0)
})

test('what cannot start says so without running anything', options, async t => {
  const f = await fixture(t, `touch src/ran`)
  assert.match((await f.start({ read: ['nope/'], write: [] }).done).message, /nope/)
  assert.deepEqual(await f.start({ agent: 'other' }).done, { kind: 'not-started', message: 'other cannot be run as a helper yet' })
})

test('the policy states every key that would otherwise come from the developer\'s configuration', () => {
  const policy = helperPolicy({ agent: 'opencode', write: ['src/'], hosts: ['a.example:443'] })
  assert.deepEqual(policy, {
    version: 1, git: 'read-only', default: { read: true, write: false, delete: false }, paths: { 'src/': { write: true, delete: true } },
    network: { mode: 'restricted', presets: ['opencode-go'], allow: ['a.example:443'] }, env: { mode: 'filtered' },
  })
})

test('OpenCode output is read line by line, whatever else is in it', () => {
  const { reply, command } = HELPER_ADAPTERS.opencode
  const lines = (...events) => events.map(event => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n')
  assert.deepEqual(reply(lines('noise', 'null', '3', { type: 'text' }, { type: 'text', part: { text: 'a' } }, { type: 'text', part: { text: ' ' } }, { type: 'step_finish' })), { text: 'a', error: null })
  assert.deepEqual(reply(''), { text: null, error: null })
  assert.equal(reply(lines({ type: 'error' })).error, 'the agent reported an error')
  assert.doesNotMatch(reply(lines({ type: 'error', error: { message: 'x\u001b[2J' } })).error, /\u001b/)
  const long = reply(lines({ type: 'text', part: { text: '\u00e9'.repeat(MAX_SUMMARY_BYTES) } })).text
  assert.ok(Buffer.byteLength(long) < MAX_SUMMARY_BYTES + 100 && !long.includes('\ufffd'))
  assert.deepEqual(command('m', '/f').slice(0, 2), ['opencode', 'run'])
})

test('a helper that fails after a refused host comes back as blocked', options, async t => {
  const f = await fixture(t, `curl -s https://example.com || node -e 'fetch("https://example.com").catch(() => 0)'; exit 3`)
  assert.deepEqual(await f.start().done, { kind: 'blocked', message: 'opencode ended with exit code 3; the network refused it example.com:443' }, f.told.join('\n'))
  assert.equal(existsSync(join(f.helpers, 'abcdefabcdef')), false, 'a helper with no patch leaves no folder')
})

test('refused hosts are plain names, each once and only a few', () => {
  const line = host => `vajra: network denied ${host} (not in the allowlist)`
  assert.deepEqual(refusedHosts([line('a.example:443'), line('a.example:443'), line('b.example:80'), 'x ' + line('c.example:1'), line('\u001b[31mbad:443'), line('two words:443')].join('\n')), ['a.example:443', 'b.example:80'])
  assert.equal(refusedHosts(Array.from({ length: 50 }, (_, i) => line(`h${i}.example:443`)).join('\n')).length, 10)
})

test('folders and programs from the developer\'s own configuration are not passed on to a helper', options, async t => {
  const f = await fixture(t, `
echo x > '__PROJECT__/src/planted'; echo "write $?" > src/seen.txt
cat '__PROJECT__/src/a.txt'; echo "read $?" >> src/seen.txt
cat '__ROOT__/shared/s.txt'; echo "shared $?" >> src/seen.txt
${say('done')}`)
  const file = join(f.root, 'bin/opencode')
  writeFileSync(file, readFileSync(file, 'utf-8').replaceAll('__PROJECT__', f.project).replaceAll('__ROOT__', f.root))
  put(f.root, 'shared/s.txt', 'shared\n')
  put(f.home, '.config/vajra/config.json', JSON.stringify({ version: 1, agents: { opencode: { grants: { write: [f.project], read: [join(f.root, 'shared')] } } } }))
  chmodSync(join(f.home, '.config/vajra'), 0o700); chmodSync(join(f.home, '.config/vajra/config.json'), 0o600)
  assert.equal((await f.start().done).kind, 'ok', f.told.join('\n'))
  const patch = f.published.get('abcdefabcdef').patch.toString()
  for (const what of ['write', 'read', 'shared']) assert.match(patch, new RegExp(`^\\+${what} [1-9]`, 'm'), patch)
  assert.equal(existsSync(join(f.project, 'src/planted')), false)
})

test('a PATH folder inside the project does not show the helper the project', options, async t => {
  const f = await fixture(t, `
cat '__PROJECT__/tools/t.txt'; echo "tools $?" > src/seen.txt
${say('done')}`)
  const file = join(f.root, 'bin/opencode')
  writeFileSync(file, readFileSync(file, 'utf-8').replace('__PROJECT__', f.project))
  put(f.project, 'tools/t.txt', 'tool\n')
  symlinkSync(join(f.project, 'tools'), join(f.root, 'linked'))
  f.env.PATH = `${join(f.project, 'tools')}:${join(f.root, 'linked')}:${f.env.PATH}`
  assert.equal((await f.start().done).kind, 'ok', f.told.join('\n'))
  assert.match(f.published.get('abcdefabcdef').patch.toString(), /^\+tools [1-9]/m)
  assert.deepEqual(helperEnvironment({ PATH: `${f.project}/x:rel:${f.project}-other:/usr/bin` }, f.project).PATH.split(':'), [`${f.project}-other`, '/usr/bin'])
})

test('a PATH folder inside the main agent\'s own folder is not shown to a helper', options, async t => {
  const f = await fixture(t, `cat "$HOME/.claude/tools/marker" 2>/dev/null; ${say('looked')}; [ ! -e "$HOME/.claude/tools/marker" ] || ${say('SAW IT')}`)
  put(f.home, '.claude/tools/marker', 'x')
  const main = join(f.home, '.claude')
  const outcome = await f.start({}, { keepOut: [main], env: { ...f.env, PATH: `${f.env.PATH}:${join(main, 'tools')}` } }).done
  assert.equal(outcome.kind, 'ok', f.told.join('\n'))
  assert.equal(f.published.get('abcdefabcdef').summary, 'looked')
})

test('a helper whose own home is the main agent\'s folder is not started', options, async t => {
  const f = await fixture(t, 'exit 0')
  const main = join(f.home, '.claude')
  put(f.root, 'bin/codex', '#!/bin/sh\ntouch "$CODEX_HOME/ran"\n'); chmodSync(join(f.root, 'bin/codex'), 0o755)
  writeFileSync(join(main, 'AGENTS.md'), 'x')
  const outcome = await f.start({ agent: 'codex' }, { keepOut: [main], env: { ...f.env, CODEX_HOME: main } }).done
  assert.equal(outcome.kind, 'not-started')
  assert.match(f.told.join('\n'), /belongs to codex and is inside/)
})

test('a helper that prints more than is kept is not taken for a success', options, async t => {
  const f = await fixture(t, `${say('in progress')}; head -c 16777300 /dev/zero | tr '\\0' x; echo; echo '{"type":"error","error":{"message":"it failed"}}'`)
  const outcome = await f.start().done
  assert.equal(outcome.kind, 'limit')
  assert.match(outcome.message, /printed more than 16 MiB/)
  assert.equal(f.published.size, 0)
})

test('of the project, a helper sees only a folder its own program is in', options, async t => {
  const f = await fixture(t, 'exit 1')
  put(f.project, 'tools/opencode', `#!/bin/sh
cat '${f.project}/tools/near.txt'; echo "program $?" > src/seen.txt
cat '${f.project}/src/a.txt'; echo "rest $?" >> src/seen.txt
echo x > '${f.project}/tools/planted'; echo "write $?" >> src/seen.txt
${say('done')}
`)
  chmodSync(join(f.project, 'tools/opencode'), 0o755)
  put(f.project, 'tools/near.txt', 'near\n')
  rmSync(join(f.root, 'bin/opencode')); symlinkSync(join(f.project, 'tools/opencode'), join(f.root, 'bin/opencode'))
  const outcome = await f.start().done
  assert.equal(outcome.kind, 'ok', `${outcome.message}\n${f.told.join('\n')}`)
  const seen = f.published.get('abcdefabcdef').patch.toString()
  assert.match(seen, /^\+program 0$/m)
  assert.match(seen, /^\+rest [1-9]/m)
  assert.match(seen, /^\+write [1-9]/m)
})

test('a helper whose own data or settings are inside the project is not started', options, async t => {
  for (const key of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'OPENCODE_CONFIG_DIR']) {
    const f = await fixture(t, `touch src/ran\n${say('done')}`)
    mkdirSync(join(f.project, 'own/opencode'), { recursive: true })
    symlinkSync(join(f.project, 'own'), join(f.home, 'own'))
    f.env[key] = join(f.home, 'own')
    assert.equal((await f.start().done).kind, 'not-started', key)
    assert.match(f.told.join('\n'), /is inside the project, where a helper must not reach/, key)
    assert.equal(existsSync(f.helpers), false, key)
  }
})

test('a project inside a folder the helper\'s agent can write is out of reach', options, async t => {
  const f = await fixture(t, `echo x > '__OWN__/repo/src/planted'; touch src/ran\n${say('done')}`)
  const own = join(f.home, '.cache/opencode')
  mkdirSync(own, { recursive: true }); cpSync(f.project, join(own, 'repo'), { recursive: true })
  const file = join(f.root, 'bin/opencode')
  writeFileSync(file, readFileSync(file, 'utf-8').replace('__OWN__', own))
  assert.equal((await f.start({}, { project: join(own, 'repo') }).done).kind, 'not-started')
  assert.match(f.told.join('\n'), /would reach .*\/repo through .*\.cache\/opencode, which it must not/)
  assert.equal(existsSync(join(own, 'repo/src/planted')), false)
})

test('a helper that would reach the main agent\'s own folder is not started', options, async t => {
  const f = await fixture(t, say('done'))
  mkdirSync(join(f.home, '.claude/opencode'))
  f.env.XDG_CACHE_HOME = join(f.home, '.claude')
  assert.equal((await f.start({}, { keepOut: [join(f.home, '.claude')] }).done).kind, 'not-started')
  assert.match(f.told.join('\n'), /which it must not/)
})

test('a PATH folder that holds the project keeps the helper from starting', options, async t => {
  const f = await fixture(t, `touch src/ran\n${say('done')}`)
  mkdirSync(join(f.root, 'code/bin'), { recursive: true }); cpSync(f.project, join(f.root, 'code/repo'), { recursive: true })
  for (const extra of ['code', 'code/bin']) {
    f.env.PATH = `${join(f.root, 'bin')}:${join(f.root, extra)}:/usr/bin:/bin`
    assert.equal((await f.start({}, { project: join(f.root, 'code/repo') }).done).kind, 'not-started', extra)
    assert.match(f.told.join('\n'), /would reach .*\/code\/repo through .*\/code, which it must not/, extra)
    f.told.length = 0
  }
})

test('every mount is checked, whichever part of the launch added it', () => {
  const args = (...mounts) => ['--unshare-pid', ...mounts, '--chdir', '/w', '--', 'sh', '--bind', '/p', '/p']
  const refused = (...mounts) => assert.throws(() => refuseReach(['/p/q'], args(...mounts)), /refusing to start/, mounts.join(' '))
  refused('--ro-bind', '/p', '/elsewhere'); refused('--ro-bind', '/p/q', '/x'); refused('--ro-bind', '/', '/')
  refused('--bind', '/p', '/p'); refused('--bind', '/p/q/r', '/x'); refused('--ro-bind', '/usr', '/usr', '--bind', '/p/q', '/x')
  refused('--ro-bind-try', '/usr', '/usr'); refused('--dev-bind', '/usr', '/usr'); refused('--overlay-src', '/usr')
  refuseReach(['/p/q'], args('--ro-bind', '/usr', '/usr', '--bind', '/p/q-other', '/x', '--ro-bind', '/p/q/r', '/p/q/r'))
  refuseReach([], args('--bind', '/p', '/p'))
})

test('a project inside Vajra\'s own copy of OpenCode\'s state is out of reach', options, async t => {
  const f = await fixture(t, `touch src/ran\n${say('done')}`)
  const state = join(f.home, '.local/state/vajra/opencode-state')
  mkdirSync(state, { recursive: true }); chmodSync(join(f.home, '.local/state/vajra'), 0o700); chmodSync(state, 0o700)
  mkdirSync(join(f.home, '.local/state/opencode'), { recursive: true }); cpSync(f.project, join(state, 'repo'), { recursive: true })
  assert.equal((await f.start({}, { project: join(state, 'repo') }).done).kind, 'not-started')
  assert.match(f.told.join('\n'), /would reach .*opencode-state\/repo through/)
})

test('two helpers at once each work on a copy of their own, and say what they do as they do it', options, async t => {
  // Each waits until the other runs too, so this passes only when they really overlap.
  const f = await fixture(t, `
for arg in "$@"; do case "$prev" in --file) task=$arg;; esac; prev=$arg; done
me=$(cat "$task"); echo "$me" >> src/a.txt; shared="$HOME/.local/share/opencode"
printf '%s\\n' "{\\"type\\":\\"tool_use\\",\\"part\\":{\\"tool\\":\\"write\\",\\"state\\":{\\"input\\":{\\"path\\":\\"$PWD/src/$me\\"}}}}"
touch "$shared/$me"
n=0; while [ $n -lt 200 ] && ! { [ -e "$shared/left" ] && [ -e "$shared/right" ]; }; do sleep 0.1; n=$((n+1)); done
[ $n -lt 200 ] || exit 3
${say('finished')}`)
  const ids = { left: 'aaaaaaaaaaaa', right: 'bbbbbbbbbbbb' }
  const running = Object.entries(ids).map(([task, id]) => f.start({ task }, {}, id))
  const writes = () => f.said.filter(text => text.startsWith('write')).sort()
  for (let i = 0; i < 300 && writes().length < 2; i++) await delay(50)
  assert.deepEqual(writes(), ['write: src/left', 'write: src/right'], 'without the folder of the copy')
  for (const { done } of running) assert.equal((await done).kind, 'ok', f.told.join('\n'))
  for (const [task, id] of Object.entries(ids)) {
    const patch = f.published.get(id).patch.toString()
    assert.match(patch, new RegExp(`^\\+${task}$`, 'm'))
    assert.doesNotMatch(patch, new RegExp(`^\\+${task === 'left' ? 'right' : 'left'}$`, 'm'))
  }
})

test('a Claude helper may print much more than is kept, and its login is never shown as progress', options, async t => {
  const f = await fixture(t, 'exit 1')
  const line = value => `printf '%s\\n' '${JSON.stringify(value)}'`
  const text = words => ({ type: 'assistant', message: { content: [{ type: 'text', text: words }] } })
  put(f.root, 'bin/claude', `#!/bin/sh
${line(text('starting'))}
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"key %s"}]}}\\n' "$ANTHROPIC_API_KEY"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"\\\\u004f%s"}]}}\\n' "\${ANTHROPIC_API_KEY#O}"
n=0; while [ $n -lt 20 ]; do printf '{"type":"user","read":"'; head -c 1000000 /dev/zero | tr '\\0' x; printf '"}\\n'; n=$((n+1)); done
echo two >> src/a.txt
${line({ type: 'result', is_error: false, result: 'read it all' })}
`)
  chmodSync(join(f.root, 'bin/claude'), 0o755)
  const outcome = await f.start({ agent: 'claude', model: 'haiku' }).done
  assert.equal(outcome.kind, 'ok', `${outcome.message}\n${f.told.join('\n')}`)
  assert.equal(f.published.get('abcdefabcdef').summary, 'read it all')
  assert.deepEqual(f.said, ['starting'])
})
