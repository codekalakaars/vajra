import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HELPER_ADAPTERS, MAX_SUMMARY_BYTES } from '../dist/delegate/adapters.js'
import { probeBubblewrap } from '../dist/view/launch.js'

const cli = join(import.meta.dirname, '../dist/cli/index.js')
const view = probeBubblewrap()
const sandbox = { skip: view.works ? false : view.detail }
const model = 'codex-test-model'
const request = { task: 'add two to the copied file', agent: 'codex', model, read: ['src/'], write: ['src/'], minutes: 1 }
const eventLines = (...events) => events.map(event => typeof event === 'string' ? event : JSON.stringify(event)).join('\n')
const message = text => ({ type: 'item.completed', item: { type: 'agent_message', text } })
const completed = { type: 'turn.completed' }
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'"
const emit = (...events) => `printf '%s\\n' ${quote(eventLines(...events))}`

test('Codex is launched with a fixed prompt naming only the task file', () => {
  assert.deepEqual(HELPER_ADAPTERS.codex.command(model, '/some path/work/VAJRA-TASK-abc.md'), [
    'codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--model', model, '--no-subagents', '--disable', 'multi_agent_v2',
    'Read and complete the task in VAJRA-TASK-abc.md.',
  ])
})

test('Codex output yields the last completed agent message, limited in size', () => {
  const { reply } = HELPER_ADAPTERS.codex
  assert.deepEqual(reply(eventLines(
    { type: 'thread.started' }, { type: 'turn.started' }, 'broken {', 'null', message('first'),
    { type: 'item.completed', item: { type: 'command_execution', text: 'command output' } },
    message('last'), { type: 'item.started', item: { type: 'agent_message', text: 'unfinished' } },
    message(12), message(' '), completed,
  )), { text: 'last', error: null })
  const long = reply(eventLines(message('€'.repeat(MAX_SUMMARY_BYTES)))).text
  assert.ok(Buffer.byteLength(long) < MAX_SUMMARY_BYTES + 100)
  assert.ok(long.endsWith('[cut here: the message was longer]'))
  assert.ok(!long.includes('\ufffd'))
})

const failed = { type: 'turn.failed', error: { message: 'turn failed\u001b', account: 'PRIVATE_ACCOUNT' }, message: 'IGNORED_MESSAGE' }
const warning = { type: 'error', message: 'connection dropped', response: { account: 'PRIVATE_ACCOUNT' } }

test('Codex errors expose only a short, cleaned message', () => {
  const { reply } = HELPER_ADAPTERS.codex
  assert.equal(reply(eventLines(failed)).error, 'turn failed\\x1b')
  assert.equal(reply(eventLines(warning)).error, 'connection dropped')
  assert.equal(reply(eventLines({ type: 'turn.failed', error: { message: 9 }, message: 'top-level' })).error, 'top-level')
  assert.equal(reply(eventLines({ type: 'error', message: {} })).error, 'the agent reported an error')
  assert.equal(reply(eventLines({ type: 'error', message: 'x'.repeat(2000) })).error.length, 1000)
  assert.equal(reply(eventLines(warning, completed)).error, null)
  assert.equal(reply(eventLines(failed, completed, warning)).error, 'turn failed\\x1b')
  assert.equal(reply(eventLines(completed, warning)).error, 'connection dropped')
})

function fixture(t, claude, codex, helpers = { codex: [model] }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-delegate-codex-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  for (const dir of ['bin', 'tmp', 'home/.claude', 'project/src', 'home/.codex/app-server-control', 'home/.codex/app-server-daemon']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  writeFileSync(join(home, '.claude/login'), 'host login\n')
  for (const dir of ['app-server-control', 'app-server-daemon']) {
    writeFileSync(join(home, '.codex', dir, 'host'), 'host service state\n')
  }
  writeFileSync(join(root, 'bin/claude'), `#!/bin/sh\nset -eu\n${claude}\n`, { mode: 0o755 })
  writeFileSync(join(root, 'bin/codex'), `#!/bin/sh\nset -eu\n${codex.replaceAll('__PROJECT__', quote(project))}\n`, { mode: 0o755 })
  writeFileSync(join(project, 'src/a.txt'), 'one\n')
  const ceiling = join(root, 'ceiling.json')
  writeFileSync(ceiling, JSON.stringify({ version: 1, helpers, read: request.read, write: request.write, maxMinutes: 1, maxRuns: 5 }))
  const env = {
    HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, TMPDIR: join(root, 'tmp'),
    SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' })
  git('init', '-q')
  git('add', 'src/a.txt')
  git('commit', '-qm', 'one')
  const run = () => {
    const result = spawnSync(process.execPath, [cli, '--headless', '--delegate', ceiling, 'claude'], {
      cwd: project, env, encoding: 'utf8', timeout: 60_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return { out: result.stdout, err: result.stderr }
  }
  return { git, home, project, run }
}

const start = task => `printf '%s' ${quote(JSON.stringify({ ...request, task }))} | vajra-delegate start -`

test('Claude delegates to Codex in its own sandbox and receives an applicable patch', sandbox, t => {
  const f = fixture(t, `
test -S /tmp/vajra-delegate/ask.sock
test -r "$HOME/.claude/login"
vajra-delegate ceiling
id=$(${start(request.task)} | cut -d: -f1)
vajra-delegate wait "$id"
cat "/tmp/vajra-delegate/results/$id/summary.txt"
`, `
check() {
  description=$1
  shift
  if ! "$@"; then
    printf '{"type":"error","message":"stand-in check failed: %s"}\\n' "$description"
    exit 1
  fi
}
# Vajra's ordinary Codex launcher injects the confinement notice before exec.
check "notice option" test "$1" = "-c"
case "$2" in developer_instructions=*) ;; *) exit 1 ;; esac
shift 2
check "argument count" test "$#" -eq 10
check "command and model" test "$1 $2 $3 $4 $5 $6" = "exec --json --sandbox danger-full-access --model ${model}"
check "no agents of its own" test "$7 $8 $9" = "--no-subagents --disable multi_agent_v2"
shift 3
set -- "$@" VAJRA-TASK-*.md
check "one task file" test "$#" -eq 8
check "fixed prompt" test "$7" = "Read and complete the task in $8."
check "task content" test "$(cat "$8")" = ${quote(request.task)}
check "original project is hidden" test ! -e __PROJECT__
check "Claude login is hidden" test ! -e "$HOME/.claude/login"
check "request socket is hidden" test ! -e /tmp/vajra-delegate/ask.sock
for name in app-server-control app-server-daemon; do
  folder="$HOME/.codex/$name"
  check "$name exists" test -d "$folder"
  listing=$(ls -A "$folder")
  check "$name is empty" test -z "$listing"
done
printf 'two\\n' >> src/a.txt
${emit(message('earlier'), 'broken {', message('Codex added two'), completed)}
`)
  const { out, err } = f.run()
  assert.match(out, /"codex":\s*\[\s*"codex-test-model"/)
  assert.match(out, /ok: the helper finished and changed 1 file/)
  assert.match(out, /^Codex added two$/m)
  assert.equal(f.git('status', '--porcelain'), '')
  const apply = /git apply '([^']+)'/.exec(err)
  assert.ok(apply, err)
  f.git('apply', apply[1])
  assert.equal(readFileSync(join(f.project, 'src/a.txt'), 'utf8'), 'one\ntwo\n')
})

test('Codex failures reach Claude and a recovered error allows a result', sandbox, t => {
  const submissions = ['failed', 'error', 'exit', 'recovered'].map(task => `
id=$(${start(task)} | cut -d: -f1)
vajra-delegate wait "$id" || test "$?" -eq 1
`).join('\n')
  const f = fixture(t, submissions, `
case "$(cat VAJRA-TASK-*.md)" in
  failed) ${emit(failed)} ;;
  error) ${emit(warning)} ;;
  exit) exit 7 ;;
  recovered) ${emit(warning, message('recovered'), completed)} ;;
  *) exit 8 ;;
esac
`)
  const { out, err } = f.run()
  const logs = out + err
  assert.match(logs, /agent-failed: turn failed\\x1b/)
  assert.match(logs, /agent-failed: connection dropped/)
  assert.match(logs, /agent-failed: codex ended with exit code 7/)
  assert.match(logs, /ok: the helper finished and changed nothing/)
  assert.doesNotMatch(logs, /PRIVATE_ACCOUNT|IGNORED_MESSAGE/)
})

test('a headless ceiling naming only OpenCode refuses Codex', sandbox, t => {
  const f = fixture(t, `${start(request.task)} && exit 2
test "$?" -eq 1`, 'touch "$HOME/.codex/ran"; exit 9', { opencode: [model] })
  const { out, err } = f.run()
  assert.match(out + err, /beyond the ceiling, and nobody can approve it/)
  assert.equal(existsSync(join(f.home, '.codex/ran')), false)
  assert.equal(f.git('status', '--porcelain'), '')
})
