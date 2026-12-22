import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { readCeiling } = await load('delegate/session.js')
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
  return { root, project, home, git, run }
}

test('claude hands a task to opencode and gets the reply and a patch the developer can apply', options, async t => {
  const f = fixture(t, `
id=$(printf '%s' '${JSON.stringify(request)}' | vajra-delegate start - | cut -d: -f1)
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
  const f = fixture(t, `printf '%s' '${JSON.stringify(request)}' | vajra-delegate start -; sleep 1.5`, `trap '' TERM INT HUP; echo up > "$HOME/.local/share/opencode/up"; while :; do date +%N > "$HOME/.local/share/opencode/tick"; sleep 0.05; done`)
  const { code, err } = await f.run(['--headless', '--delegate', join(f.root, 'ceiling.json'), 'claude'])
  assert.equal(code, 0, err)
  const tick = () => { try { return readFileSync(join(f.home, '.local/share/opencode/tick'), 'utf-8') } catch { return null } }
  const first = tick()
  assert.ok(first !== null, 'the helper had started')
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(tick(), first)
})

test('without --delegate there is no command and no socket, and with it only claude may start', options, async t => {
  const f = fixture(t, `command -v vajra-delegate; echo "command $?"; ls /tmp/vajra-delegate; echo "socket $?"`, 'echo ran')
  const plain = await f.run(['--headless', 'claude'])
  assert.match(plain.out, /^command [1-9]/m)
  assert.match(plain.out, /^socket [1-9]/m)
  for (const args of [['opencode'], ['run', '--', 'true']]) {
    const file = ['--headless', '--delegate', join(f.root, 'ceiling.json')]
    const other = await f.run(args[0] === 'run' ? ['run', ...file, '--', 'true'] : [...file, ...args])
    assert.equal(other.code, 125, other.out + other.err)
    assert.doesNotMatch(other.out, /ran/)
  }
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
  for (const path of [join(f.project, 'ceiling.json'), join(f.root, 'folder-link/ceiling.json'), join(f.home, '.claude/ceiling.json'), join(f.root, 'link.json'), join(f.root, 'into-project.json'), join(f.root, 'bad.json'), join(f.root, 'odd.json'), join(f.root, 'pipe'), join(f.root, 'none'), f.root]) {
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
})
