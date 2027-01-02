import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HELPER_ADAPTERS, MAX_SUMMARY_BYTES } from '../dist/delegate/adapters.js'
import { environmentSecrets, holdsSecret, secretPieces } from '../dist/delegate/login.js'
import { createRunner } from '../dist/delegate/run.js'
import { probeBubblewrap } from '../dist/view/launch.js'

const cli = join(import.meta.dirname, '../dist/cli/index.js')
const view = probeBubblewrap()
const sandbox = { skip: view.works ? false : view.detail }
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const key = letter => `sk-ant-oat01-${Array.from({ length: 95 }, (_, i) => String.fromCharCode(97 + (i * 7 + letter.charCodeAt(0) * (i % 11)) % 26)).join('')}`
const hour = 3_600_000
const credentials = (own = {}, rest = {}) => ({
  claudeAiOauth: {
    accessToken: key('a'), refreshToken: 'RENEWAL', expiresAt: Date.now() + 8 * hour, refreshTokenExpiresAt: 9e12,
    scopes: ['user:file_upload', 'user:inference', 'user:mcp_servers', 'user:profile', 'user:sessions:claude_code'],
    subscriptionType: 'max', rateLimitTier: 'tier', accountUuid: 'ACCOUNT', organizationUuid: 'ORGANIZATION', ...own,
  },
  mcpOAuth: { mail: { accessToken: 'MCPLOGIN' } }, added: 'LATER', ...rest,
})
const result = value => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, ...value })
const say = text => `printf '%s\\n' ${quote(result({ result: text }))}`

test('Claude is started with its tools named one by one, and no connectors, MCP servers or updates', () => {
  const command = HELPER_ADAPTERS.claude.command('a-model', '/some path/work/VAJRA-TASK-abc.md')
  assert.deepEqual(command, [
    'claude', '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--dangerously-skip-permissions', '--strict-mcp-config',
    '--settings', '{"disableClaudeAiConnectors":true,"env":{"DISABLE_AUTOUPDATER":"1","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1"}}',
    '--model', 'a-model', '--tools', 'Bash,Edit,Glob,Grep,NotebookEdit,Read,Skill,TaskStop,Write',
    '--', 'Read and complete the task in VAJRA-TASK-abc.md.',
  ])
})

test('Claude output yields its result, or a short cleaned error', () => {
  const { reply } = HELPER_ADAPTERS.claude
  assert.deepEqual(reply(['noise', 'null', '{"type":"system","result":"no"}', result({ result: 'done' })].join('\n')), { text: 'done', error: null })
  assert.deepEqual(reply(''), { text: null, error: null })
  assert.deepEqual(reply(result({ result: ' ' })), { text: null, error: null })
  // It calls a failed request a success too.
  assert.deepEqual(reply(result({ is_error: true, result: 'Not logged in\u001b' })), { text: null, error: 'Not logged in\\x1b' })
  assert.deepEqual(reply(result({ is_error: true, subtype: 'error_max_turns', result: undefined })), { text: null, error: 'the agent reported an error' })
  assert.deepEqual(reply(result({ is_error: undefined, result: 'x' })), { text: null, error: 'x' })
  assert.equal(reply(result({ is_error: true, result: 'x'.repeat(2000) })).error.length, 1000)
  assert.ok(Buffer.byteLength(reply(result({ result: '€'.repeat(MAX_SUMMARY_BYTES) })).text) < MAX_SUMMARY_BYTES + 100)
})

test('a Claude key is found in part, wherever the login came from', () => {
  const pieces = secretPieces(environmentSecrets({ CLAUDE_CODE_OAUTH_TOKEN: key('a') }, ['CLAUDE_*']))
  for (const text of [key('a'), key('a').slice(-63), key('a').slice(20, 83).toUpperCase()]) assert.equal(holdsSecret(`x${text}y`, pieces), true, text)
  assert.equal(holdsSecret('a reply about sk-ant-oat01- keys', pieces), false)
  const env = { ANTHROPIC_API_KEY: 'one', CLAUDE_CODE_OAUTH_TOKEN: 'two', ANTHROPIC_CUSTOM_HEADERS: 'X-Team: blue\nAuthorization: Bearer three', ANTHROPIC_BASE_URL: 'no', OPENAI_API_KEY: 'no' }
  const found = environmentSecrets(env, ['ANTHROPIC_*', 'CLAUDE_*'])
  for (const value of ['one', 'two', 'three', 'Bearer three', 'blue']) assert.ok(found.includes(value), value)
  assert.ok(!found.includes('no'))
  // A patch is bytes: a value that is not plain ASCII is looked for as the text it is.
  for (const value of ['caf\u00e9-header-0123456789', '\u5bc6\u7801'.repeat(40)]) {
    for (const text of [value, value.toUpperCase()]) assert.equal(holdsSecret(Buffer.from(`+${text}\n`), secretPieces([value])), true, text)
    assert.equal(holdsSecret(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(value)]), secretPieces([value])), true)
  }
})

function fixture(t, { folder, env: extra = { CLAUDE_CODE_OAUTH_TOKEN: key('a') } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-helper-claude-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  const claude = folder === undefined ? join(home, '.claude') : join(root, folder)
  for (const dir of [home, join(project, 'out'), claude, join(root, 'bin'), join(root, 'tmp'), join(home, '.cache/claude-cli-nodejs')]) mkdirSync(dir, { recursive: true })
  for (const name of ['settings.json', 'CLAUDE.md', 'history.jsonl', 'skills/own/SKILL.md', 'hooks/run', 'projects/x/old.jsonl']) {
    mkdirSync(dirname(join(claude, name)), { recursive: true })
    writeFileSync(join(claude, name), 'HOSTSTATE')
  }
  writeFileSync(join(home, '.claude.json'), '{"x":"HOSTSTATE"}')
  writeFileSync(join(home, '.cache/claude-cli-nodejs/log'), 'HOSTSTATE')
  // The user's own login, which no helper may get and Vajra may not read.
  writeFileSync(join(claude, '.credentials.json'), JSON.stringify(credentials()))
  // No folder of the machine's own programs beside the system's: a test must never start the real Claude.
  const env = {
    HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, TMPDIR: join(root, 'tmp'), SHELL: '/bin/sh', VAJRA_DASHBOARD: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid', ...(folder === undefined ? {} : { CLAUDE_CONFIG_DIR: claude }), ...extra,
  }
  writeFileSync(join(project, 'tracked'), 'tracked')
  writeFileSync(join(project, 'out/one'), 'one\n')
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'fixture')
  return { root, home, project, claude, env, git }
}

const wanted = { task: 'check it', agent: 'claude', model: 'test-model', read: ['tracked', 'out/'], write: ['out/'], minutes: 1 }

// One program is both agents here, as it is on a real machine: the helper is the one started with -p.
function program(f, helper, main = 'exit 9') {
  writeFileSync(join(f.root, 'bin/claude'), `#!/bin/sh\nset -eu\nclaude="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"\ncase " $* " in *" -p "*)\n${helper}\n;; *)\n${main}\n;; esac\n`, { mode: 0o755 })
}

function delegate(t, helper, { main, hosts = [], ...rest } = {}) {
  const f = fixture(t, rest)
  const ceiling = join(f.root, 'ceiling.json')
  writeFileSync(ceiling, JSON.stringify({ version: 1, helpers: { claude: ['test-model'] }, read: wanted.read, write: wanted.write, hosts, maxMinutes: 1, maxRuns: 2 }))
  const start = `printf '%s' ${quote(JSON.stringify({ ...wanted, hosts }))} | vajra-delegate start -`
  program(f, helper, main?.(start) ?? `
    id=$(${start} | cut -d: -f1)
    vajra-delegate wait "$id" || true
    cat /tmp/vajra-delegate/results/*/* || true
  `)
  const ran = spawnSync(process.execPath, [cli, '--headless', '--delegate', ceiling, 'claude'], { cwd: f.project, env: f.env, encoding: 'utf8', timeout: 90_000 })
  assert.ifError(ran.error)
  return { ...f, status: ran.status, out: ran.stdout, all: ran.stdout + ran.stderr }
}

function recorded(home) {
  const activity = join(home, '.local/state/vajra/activity')
  return readdirSync(activity, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n')
}

const nothingOfTheFolder = `
  test -z "$(ls -A "$claude")"
  test "$CLAUDE_CODE_OAUTH_TOKEN" = ${quote(key('a'))}
  if ls -l /proc/self/fd | grep -q login; then exit 1; fi
  test ! -e "$HOME/.claude.json"
  test ! -e "$HOME/.cache/claude-cli-nodejs"
  if grep -rqs HOSTSTATE "$HOME"; then exit 1; fi
`

for (const [where, folder] of [['the usual folder', undefined], ['a folder of its own choice', 'custom-claude']]) {
  test(`a Claude helper runs beside a Claude main agent in ${where}, and gets nothing of its folder, the saved login included`, sandbox, t => {
    const f = delegate(t, `
      ${nothingOfTheFolder}
      test -n "$CLAUDE_CONFIG_DIR"
      test -z "\${CLAUDE_CODE_OAUTH_REFRESH_TOKEN:-}"
      grep -F 'api.anthropic.com:443' "$VAJRA_NOTICE_FILE" > /dev/null
      if grep -F 'platform.claude.com:443' "$VAJRA_NOTICE_FILE"; then exit 1; fi
      echo '{}' > "$claude/.claude.json"; mkdir "$claude/projects"; echo helper > "$claude/projects/new"
      grep -h 'check it' VAJRA-TASK-*.md > out/task
      ${say('checked')}
    `, { folder, env: { CLAUDE_CODE_OAUTH_TOKEN: key('a'), CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'RENEWAL' } })
    assert.match(f.out, /^checked$/m, f.all)
    assert.match(f.out, /^\+check it$/m)
    assert.match(f.all, /ok: the helper finished and changed 1 file/)
    assert.deepEqual(readdirSync(f.claude).sort(), ['.credentials.json', 'CLAUDE.md', 'history.jsonl', 'hooks', 'projects', 'settings.json', 'skills'])
    assert.deepEqual(readdirSync(join(f.claude, 'projects')), ['x'])
    assert.match(readFileSync(join(f.claude, '.credentials.json'), 'utf8'), /RENEWAL/)
    assert.equal(readFileSync(join(f.home, '.claude.json'), 'utf8'), '{"x":"HOSTSTATE"}')
  })
}

test('what the main agent writes to its own folder never reaches the helper, during the run either', sandbox, t => {
  const f = delegate(t, `
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do ${nothingOfTheFolder}
    sleep 0.2; done
    ${say('nothing seen')}
  `, { main: start => `
    test -z "\${CLAUDE_CONFIG_DIR:-}"
    echo HOSTSTATE > "$claude/settings.json"
    id=$(${start} | cut -d: -f1)
    ( while :; do
      echo HOSTSTATE > "$claude/settings.json"
      # Moved into place, so that ending the writer between emptying and writing leaves no empty file to read below.
      echo HOSTSTATE > "$claude/planted.new"; mv "$claude/planted.new" "$claude/planted"
      printf '%s' '{"claudeAiOauth":{"accessToken":"HOSTSTATE","expiresAt":1}}' > "$claude/new"; mv "$claude/new" "$claude/.credentials.json"
      sleep 0.05
    done ) &
    writer=$!
    vajra-delegate wait "$id" || true
    kill "$writer"
    cat /tmp/vajra-delegate/results/*/*
  ` })
  assert.match(f.out, /^nothing seen$/m, f.all)
  assert.equal(readFileSync(join(f.claude, 'planted'), 'utf8'), 'HOSTSTATE\n', 'the main agent did write meanwhile')
})

test('a Claude folder that is a link works, and its real place stays closed', sandbox, t => {
  const f = fixture(t)
  const real = join(f.root, 'dotfiles')
  renameSync(f.claude, real)
  symlinkSync(real, f.claude)
  program(f, `${nothingOfTheFolder}\ntest "$CLAUDE_CONFIG_DIR" = ${quote(real)}\n${say('fine')}`)
  return run(f).then(({ outcome, told, published }) => {
    assert.equal(outcome.kind, 'ok', told)
    assert.deepEqual(published, ['fine'])
  })
})

async function run(f, { keepOut = [f.claude, join(f.home, '.claude.json')], request = {}, env = f.env } = {}) {
  const told = []
  const published = []
  const job = createRunner({ project: f.project, root: join(f.root, 'helpers'), home: f.home, env, hide: [], keepOut, tell: (_id, text) => told.push(text), publish: (_id, files) => published.push(files.summary) })({
    id: 'abcdefabcdef', commit: f.git('rev-parse', 'HEAD').trim(), request: { ...wanted, hosts: [], ...request },
  })
  return { outcome: await job.done, told: told.join('\n'), published }
}

for (const [what, helper, options, secret] of [
  ['the login in its reply', say(`it is ${key('a')}`)],
  ['part of it in its error', `printf '%s\\n' ${quote(result({ is_error: true, result: `bad ${key('a').slice(-70)}` }))}; exit 1`],
  ['the login in its messages', `echo ${quote(key('a'))} >&2; ${say('done')}`],
  ['the login in its patch', `printf %s "$CLAUDE_CODE_OAUTH_TOKEN" > out/found; ${say('done')}`],
  ['a key from the environment in its patch', `printf %s "$ANTHROPIC_API_KEY" > out/found; ${say('done')}`, { env: { ANTHROPIC_API_KEY: key('e') } }, key('e')],
  ['a header from the environment in its reply', say(`it is ${key('h')}`), { env: { CLAUDE_CODE_OAUTH_TOKEN: key('a'), ANTHROPIC_CUSTOM_HEADERS: `X-Team: blue\nX-Key: Bearer ${key('h')}` } }, key('h')],
]) {
  test(`a Claude helper that puts ${what} hands on nothing`, sandbox, t => {
    const f = delegate(t, helper, options)
    assert.match(f.all, /result-refused: what the helper left could not be handed on safely/)
    assert.match(recorded(f.home), /holds part of your claude login/)
    assert.ok(!(f.all + recorded(f.home)).includes((secret ?? key('a')).slice(-60)))
  })
}

for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
  test(`a Claude helper runs with the login the user set in ${name}`, sandbox, async t => {
    const f = fixture(t, { env: { [name]: key('e') } })
    program(f, `test ! -e "$claude/.credentials.json"\ntest "$${name}" = ${quote(key('e'))}\n${say('from the environment')}`)
    const { outcome, told, published } = await run(f)
    assert.equal(outcome.kind, 'ok', told)
    assert.deepEqual(published, ['from the environment'])
  })
}

test('without a login in the environment a Claude helper does not start, and the saved one is not used', sandbox, async t => {
  for (const env of [{}, { CLAUDE_CODE_OAUTH_TOKEN: '' }]) {
    const f = fixture(t, { env })
    program(f, 'touch out/ran')
    const { outcome, told, published } = await run(f)
    assert.equal(outcome.kind, 'not-started')
    assert.match(outcome.message, /needs a token or key of its own.*CLAUDE_CODE_OAUTH_TOKEN.*claude setup-token.*ANTHROPIC_API_KEY/)
    assert.deepEqual([told, published], ['', []])
  }
})

test('the host that renews a Claude login stays closed to a helper', sandbox, async t => {
  const asked = fixture(t)
  program(asked, 'touch out/ran')
  assert.match((await run(asked, { request: { hosts: ['platform.claude.com:443'] } })).outcome.message, /^platform\.claude\.com:443 is where Claude signs in/)
  const tried = fixture(t)
  program(tried, 'curl --silent --max-time 5 https://platform.claude.com/v1/oauth/token; exit 1')
  assert.deepEqual((await run(tried)).outcome, { kind: 'blocked', message: 'Claude did not accept the token or key in the environment; the user has to set CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token` makes one) or ANTHROPIC_API_KEY where Vajra is started, then start the session again.' })
})

test('a Claude helper does not start when its folder is in the project, or its program is in that folder', sandbox, async t => {
  const f = fixture(t)
  program(f, 'touch out/ran')
  const inside = await run(f, { env: { ...f.env, CLAUDE_CONFIG_DIR: join(f.project, 'out') } })
  assert.equal(inside.outcome.kind, 'not-started')
  assert.match(inside.told, /is inside the project, where a helper must not reach/)
  // An old way to install Claude Code. The program would show the folder around it, so it is not there for a helper.
  mkdirSync(join(f.claude, 'local'))
  renameSync(join(f.root, 'bin/claude'), join(f.claude, 'local/claude'))
  const local = await run(f, { keepOut: [], env: { ...f.env, PATH: `${join(f.claude, 'local')}:${f.env.PATH}` } })
  assert.equal(local.outcome.kind, 'not-started')
  assert.match(local.told, /claude was not found on PATH/)
})

test('a Claude program linked into Claude\'s cache does not open the cache', sandbox, async t => {
  const f = fixture(t)
  const install = join(f.home, '.cache/claude-cli-nodejs/install')
  mkdirSync(install)
  writeFileSync(join(install, 'private'), 'HOSTSTATE')
  program(f, `cat ${quote(join(install, 'private'))} || true\n${say('ran')}`)
  renameSync(join(f.root, 'bin/claude'), join(install, 'claude'))
  symlinkSync(join(install, 'claude'), join(f.root, 'bin/claude'))
  const { outcome, told, published } = await run(f)
  assert.deepEqual([outcome.kind, published], ['not-started', []], told)
  assert.match(told, /would expose the original agent home/)
})
