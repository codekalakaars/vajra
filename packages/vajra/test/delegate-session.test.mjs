import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { controlSocketPath } = await load('session/control.js')
const { readCeiling, forgetOldPatches } = await load('delegate/session.js')
const { rightsBeyondSession } = await load('delegate/shown.js')
const { parseCeiling } = await load('delegate/ceiling.js')
const { buildNotice } = await load('session/notice.js')
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }

const put = (root, path, data) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data) }
const ceiling = { version: 1, helpers: { opencode: ['free/model'] }, read: ['src/'], write: ['src/'], maxMinutes: 1, maxRuns: 3 }
const request = { task: 'add a line', agent: 'opencode', model: 'free/model', read: ['src/'], write: ['src/'], minutes: 1 }

function fixture(t, claude, opencode = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-delegation-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of ['project', 'tmp', 'home/.claude', 'home/.local/share/opencode', 'home/.config/opencode']) mkdirSync(join(root, dir), { recursive: true })
  for (const [name, script] of [['claude', claude], ['opencode', opencode]]) { put(root, `bin/${name}`, `#!/bin/sh\n${script}\n`); chmodSync(join(root, 'bin', name), 0o755) }
  put(project, 'src/a.txt', 'one\n')
  put(root, 'ceiling.json', JSON.stringify(ceiling))
  const git = (...args) => execFileSync('git', args, { cwd: project, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one')
  const env = { ...process.env, HOME: home, TMPDIR: join(root, 'tmp'), SHELL: '/bin/bash', PATH: `${join(root, 'bin')}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', VAJRA_DASHBOARD: '0' }
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'VAJRA_GUARD', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR']) delete env[key]
  const run = args => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => resolve({ code, out, err }))
  })
  return { root, project, home, git, run, env }
}

test('claude hands a task to opencode and gets the reply and a patch the developer can apply', options, async t => {
  const f = fixture(t, `
folder=$(vajra-delegate ceiling | sed -n 's/.*"requestFolder": "\\(.*\\)".*/\\1/p')
printf '%s' '${JSON.stringify(request)}' > "$folder/request.json"; echo "write $?"
id=$(vajra-delegate start "$folder/request.json" | cut -d: -f1)
vajra-delegate wait "$id"; echo "wait $?"
cat /tmp/vajra-delegate/results/$id/summary.txt; echo
grep '^+two' /tmp/vajra-delegate/results/$id/changes.patch
echo x > /tmp/vajra-delegate/results/$id/summary.txt; echo "forge $?"
cat src/a.txt
printf '%s' '${JSON.stringify({ ...request, read: ['docs/'], write: [] })}' | vajra-delegate start -; echo "beyond $?"
opencode run hi; echo "direct $?"`, `echo two >> src/a.txt\nprintf '%s\\n' '{"type":"text","part":{"text":"added it"}}'`)
  const { code, out, err } = await f.run(['--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  assert.equal(code, 0, out + err)
  assert.match(out, /ok: the helper finished and changed 1 file/)
  assert.match(out, /^write 0$/m)
  assert.match(out, /^wait 0$/m)
  assert.match(out, /^added it$/m)
  assert.match(out, /^\+two$/m)
  assert.match(out, /^forge [1-9]/m)
  assert.match(out, /^one$/m)
  assert.match(out + err, /beyond the ceiling, and nobody can approve it/)
  assert.match(out, /^beyond 1$/m)
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\n', 'nothing reached the project')
  assert.match(err, /helpers: opencode \(free\/model\); at most 3 runs/)
  const apply = /git apply '([^']+)'/.exec(err)
  assert.ok(apply, err)
  f.git('apply', apply[1])
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\ntwo\n')
  assert.deepEqual(readdirSync(join(f.root, 'tmp')).filter(name => name.startsWith('vajra-delegate-')), [])
})

test('the end of the session ends its helper', options, async t => {
  const f = fixture(t, `printf '%s' '${JSON.stringify(request)}' | vajra-delegate start -; n=0; while [ ! -e "$HOME/.claude/end" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done`, `trap '' TERM INT HUP; echo up > "$HOME/.local/share/opencode/up"; while :; do date +%N > "$HOME/.local/share/opencode/tick"; sleep 0.05; done`)
  const tick = () => { try { return readFileSync(join(f.home, '.local/share/opencode/tick'), 'utf-8') } catch { return null } }
  const session = f.run(['--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  // The session ends only once the helper runs, however long a busy machine takes to start it.
  for (let i = 0; i < 400 && tick() === null; i++) await new Promise(resolve => setTimeout(resolve, 50))
  writeFileSync(join(f.home, '.claude/end'), '')
  const { code, err } = await session
  assert.equal(code, 0, err)
  const first = tick()
  assert.ok(first !== null, 'the helper had started')
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(tick(), first)
})

test('without --delegate there is no command and no socket, and with it only an agent started directly may start', options, async t => {
  const f = fixture(t, `command -v vajra-delegate; echo "command $?"; ls /tmp/vajra-delegate; echo "socket $?"`, 'echo ran')
  const plain = await f.run(['--headless', 'claude'])
  assert.match(plain.out, /^command [1-9]/m)
  assert.match(plain.out, /^socket [1-9]/m)
  const other = await f.run(['run', '--headless', '--delegate', join(f.root, 'ceiling.json'), '--', 'sh', '-c', 'echo ran'])
  assert.equal(other.code, 125, other.out + other.err)
  assert.doesNotMatch(other.out, /ran/)
})

test('a ceiling the agent could change, or that is not a plain file, is refused', async t => {
  const f = fixture(t, '')
  const agent = [join(f.home, '.claude')]
  const read = path => readCeiling(path, f.project, agent)
  assert.match(read(join(f.root, 'ceiling.json')).hash, /^[0-9a-f]{64}$/)
  put(f.project, 'ceiling.json', JSON.stringify(ceiling)); put(f.home, '.claude/ceiling.json', JSON.stringify(ceiling)); put(f.root, 'bad.json', '{'); put(f.root, 'odd.json', '{"version":1}')
  symlinkSync(join(f.root, 'ceiling.json'), join(f.root, 'link.json'))
  symlinkSync(join(f.project, 'ceiling.json'), join(f.root, 'into-project.json'))
  symlinkSync(f.project, join(f.root, 'folder-link'))
  execFileSync('mkfifo', [join(f.root, 'pipe')])
  put(f.root, 'twice.json', JSON.stringify(ceiling)); linkSync(join(f.root, 'twice.json'), join(f.root, 'second-name.json'))
  for (const path of [join(f.project, 'ceiling.json'), join(f.root, 'folder-link/ceiling.json'), join(f.home, '.claude/ceiling.json'), join(f.root, 'link.json'), join(f.root, 'into-project.json'), join(f.root, 'bad.json'), join(f.root, 'odd.json'), join(f.root, 'pipe'), join(f.root, 'twice.json'), join(f.root, 'none'), f.root]) {
    assert.throws(() => read(path), /^Error: --delegate /, path)
  }
})

test('what helpers may do and the session may not is named', () => {
  const made = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/', 'docs/'], write: ['src/'], hide: ['src/gone/'], maxMinutes: 1, maxRuns: 1 })
  const own = { default: { read: true, write: false }, files: { 'src/auth/': { read: true, write: true }, 'src/inner/': { read: false, write: false }, 'src/gone/': { read: false, write: false } } }
  assert.deepEqual(rightsBeyondSession(made, own), ['helpers: may read what this session cannot: src/inner/', 'helpers: may propose changes where this session cannot write: src/'])
  assert.deepEqual(rightsBeyondSession(made, { default: { read: true, write: true }, files: {} }), [])
})

test('the agent is told about helpers only when it can ask for them', () => {
  const base = { writable: [], hidden: [] }
  assert.doesNotMatch(buildNotice(base), /vajra-delegate/)
  assert.match(buildNotice({ ...base, delegate: { node: '/n' } }), /vajra-delegate wait <id>/)
  assert.match(buildNotice({ ...base, delegate: { node: '/n' } }), /requestFolder/)
})

test('what asking for a sign-in left behind is removed after an hour', t => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-left-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['a'.repeat(12) + '-login', 'mine-login']) mkdirSync(join(root, name, 'state'), { recursive: true })
  forgetOldPatches(root)
  assert.equal(readdirSync(root).length, 2)
  forgetOldPatches(root, Date.now() + 2 * 3_600_000)
  assert.deepEqual(readdirSync(root), ['mine-login'])
})

test('only old patches the runner left are forgotten', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-patches-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const made = (name, days, files = ['changes.patch']) => {
    mkdirSync(join(root, name))
    for (const file of files) { writeFileSync(join(root, name, file), 'x'); utimesSync(join(root, name, file), (now - days * 86_400_000) / 1000, (now - days * 86_400_000) / 1000) }
  }
  made('aaaaaaaaaaaa', 31); made('bbbbbbbbbbbb', 29); made('my-own-folder', 99); made('cccccccccccc', 99, ['changes.patch', 'notes.txt']); made('dddddddddddd', 99, ['other'])
  symlinkSync(join(root, 'my-own-folder'), join(root, 'eeeeeeeeeeee'))
  forgetOldPatches(root, now)
  assert.deepEqual(readdirSync(root).sort(), ['bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd', 'eeeeeeeeeeee', 'my-own-folder'])
  assert.deepEqual(readdirSync(join(root, 'cccccccccccc')).length, 2)
  assert.deepEqual(readdirSync(join(root, 'my-own-folder')), ['changes.patch'])
  forgetOldPatches(join(root, 'missing'))
})

test('a request beyond the ceiling is marked in the session list, and runs once the developer allows it', options, async t => {
  const f = fixture(t, `
echo '${JSON.stringify({ ...request, read: ['src/', 'docs/'] })}' > "$TMPDIR/r.json"
id=$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1)
vajra-delegate wait "$id"; vajra-delegate wait "$id"; echo "wait $?"`, `cat docs/d.txt >> src/a.txt
printf '%s\\n' '{"type":"text","part":{"text":"ok"}}'`)
  put(f.project, 'docs/d.txt', 'from docs\n'); f.git('add', '-A'); f.git('commit', '-qm', 'two')
  const list = join(import.meta.dirname, '..', 'dist', 'ui', 'data.js')
  const sessions = () => JSON.parse(execFileSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(list).href)}).then(m => process.stdout.write(JSON.stringify(m.listUiSessions().sessions)))`], { env: f.env }).toString())
  const running = f.run(['--delegate', join(f.root, 'ceiling.json'), 'claude'])
  let row
  for (let i = 0; i < 100 && row === undefined; i++) { await delay(100); row = sessions().find(session => session.helperWaiting) }
  assert.ok(row, 'the list shows it waiting')
  const socket = controlSocketPath(row.pid, f.env)
  const asked = (await (await controlCall(socket, '/api/status')).json()).delegation
  assert.deepEqual(asked.beyond, [{ what: 'read', value: 'docs/' }])
  assert.equal((await controlCall(socket, '/api/delegation', { method: 'POST', body: { id: asked.id, digest: asked.digest, allow: true } })).status, 200)
  assert.equal(sessions().some(session => session.helperWaiting), false, 'answered, so no longer marked')
  const { out, err } = await running
  assert.match(out, /ok: the helper finished and changed 1 file/, out + err)
  f.git('apply', /git apply '([^']+)'/.exec(err)[1])
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\nfrom docs\n')
})

test('a ceiling the agent can write through a grant of the developer\'s own configuration is refused', options, async t => {
  const f = fixture(t, 'echo ran')
  put(f.root, 'shared/ceiling.json', JSON.stringify(ceiling))
  put(f.home, '.config/vajra/config.json', JSON.stringify({ version: 1, agents: { claude: { grants: { write: [join(f.root, 'shared')] } } } }))
  chmodSync(join(f.home, '.config/vajra'), 0o700); chmodSync(join(f.home, '.config/vajra/config.json'), 0o600)
  const { code, out, err } = await f.run(['--headless', '--delegate', join(f.root, 'shared/ceiling.json'), 'claude'])
  assert.equal(code, 125, out + err)
  assert.match(err, /a folder the agent can write/)
  assert.doesNotMatch(out, /ran/)
})

test('the command that applies a patch works when the project is one folder of a bigger repository', options, async t => {
  const f = fixture(t, `
printf '%s' '${JSON.stringify(request)}' > "$TMPDIR/r.json"
id=$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1); vajra-delegate wait "$id"`, `echo two >> src/a.txt\nprintf '%s\\n' '{"type":"text","part":{"text":"ok"}}'`)
  const pkg = join(f.project, "it's a pkg")
  put(pkg, 'src/a.txt', 'one\n'); f.git('add', '-A'); f.git('commit', '-qm', 'two')
  const { out, err } = await f.run(['--project', pkg, '--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  const command = /with: (git apply .*)$/m.exec(err)?.[1]
  assert.ok(command, out + err)
  execFileSync('/bin/sh', ['-c', command], { cwd: pkg })
  assert.equal(readFileSync(join(pkg, 'src/a.txt'), 'utf-8'), 'one\ntwo\n')
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf-8'), 'one\n')
})

test('when the dashboard cannot control the session, a request beyond the ceiling is not left waiting', options, async t => {
  const f = fixture(t, `
printf '%s' '${JSON.stringify({ ...request, read: ['docs/'], write: [] })}' > "$TMPDIR/r.json"
sleep 1
vajra-delegate start "$TMPDIR/r.json"; echo "start $?"`)
  f.env.XDG_STATE_HOME = join(f.root, 'state'.padEnd(120, 'x'))
  const { out, err } = await f.run(['--delegate', join(f.root, 'ceiling.json'), 'claude'])
  assert.match(err, /the dashboard cannot control this session/)
  assert.match(out, /^start 1$/m, out + err)
  assert.match(out + err, /nobody can approve it/)
})

test('a session keeps its helpers away from claude\'s own folder', options, async t => {
  const f = fixture(t, `
printf '%s' '${JSON.stringify(request)}' > "$TMPDIR/r.json"
id=$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1); vajra-delegate wait "$id"; echo "wait $?"`, 'touch src/ran')
  mkdirSync(join(f.home, '.claude/opencode'))
  f.env.XDG_CACHE_HOME = join(f.home, '.claude')
  const { out, err } = await f.run(['--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  assert.match(out, /^wait 1$/m, out + err)
  assert.match(out + err, /not-started: the helper's session could not be started/)
})

test('a session keeps its helpers away from its own request socket', options, async t => {
  const f = fixture(t, `
printf '%s' '${JSON.stringify(request)}' > "$TMPDIR/r.json"
id=$(vajra-delegate start "$TMPDIR/r.json" | cut -d: -f1); vajra-delegate wait "$id"; echo "wait $?"`, 'touch src/ran')
  f.env.TMPDIR = join(f.home, '.cache/opencode/tmp')
  mkdirSync(f.env.TMPDIR, { recursive: true })
  const { out, err } = await f.run(['--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  assert.match(out, /^wait 1$/m, out + err)
  assert.match(out + err, /not-started: the helper's session could not be started/)
})
