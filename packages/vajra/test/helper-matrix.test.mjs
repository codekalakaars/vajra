import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Every agent as the main one, with a helper of each kind running at the same time. Stand-ins for the agents, in real sandboxes.

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap } = await load('view/launch.js')
const { fromOpenCodeExport, helperLogin, loginFileText, onlyProvider } = await load('delegate/login.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 180_000 }

const AGENTS = ['claude', 'opencode', 'codex']
const MODELS = { claude: 'haiku', opencode: 'acme/fast', codex: 'small' }
const jwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString('base64url')}.${'s'.repeat(80)}`
const KEYS = { claude: `sk-ant-oat01-${'c'.repeat(80)}`, opencode: `acme-key-${'o'.repeat(60)}`, codex: jwt }

function fixture(t, { exports = true, fileKey = KEYS.opencode, config } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-matrix-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [home, project] = [join(root, 'home'), join(root, 'project')]
  const put = (path, text, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); chmodSync(path, mode) }
  mkdirSync(join(root, 'tmp'))
  // What each agent keeps, HOSTSTATE where a helper of its kind may not look.
  put(join(home, '.claude/settings.json'), 'HOSTSTATE'); put(join(home, '.claude.json'), '{"a":"HOSTSTATE"}'); put(join(home, '.claude/.credentials.json'), 'HOSTSTATE')
  put(join(home, '.codex/auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: KEYS.codex, id_token: 'id.id.id', account_id: 'acct-1', refresh_token: 'HOSTSTATE' }, last_refresh: '2026-12-27T10:00:00.123Z' }))
  for (const name of ['config.toml', 'AGENTS.md', 'rules/a.rules', 'skills/x/SKILL.md', 'sessions/old.jsonl']) put(join(home, '.codex', name), 'HOSTSTATE')
  put(join(home, '.local/share/opencode/opencode.db'), 'HOSTSTATE'); put(join(home, '.local/share/opencode/auth.json'), JSON.stringify({ acme: { type: 'api', key: fileKey }, other: { type: 'api', key: 'HOSTSTATE' } }))
  put(join(home, '.local/state/opencode/kv.json'), 'HOSTSTATE'); put(join(home, '.cache/opencode/node_modules/plugin/index.js'), 'HOSTSTATE')
  put(join(home, '.config/opencode/opencode.json'), '{"settings":"KEPT"}')
  put(join(home, '.codex/packages/planted'), 'HOSTSTATE')
  if (config !== undefined) { put(join(home, '.config/vajra/config.json'), JSON.stringify(config)); chmodSync(join(home, '.config/vajra'), 0o700) }
  put(join(project, 'src/a.txt'), 'one\n')
  const env = {
    HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, TMPDIR: join(root, 'tmp'), SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', CLAUDE_CODE_OAUTH_TOKEN: KEYS.claude, MY_API_TOKEN: 'of-the-developer',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf-8' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one')

  // What a helper says: that it ran, whether it saw anything of the host's, its login, and when it ran.
  const look = {
    claude: 'test "$CLAUDE_CODE_OAUTH_TOKEN" = "$KEY" && echo LOGIN',
    codex: 'grep -q "$KEY" "$HOME/.codex/auth.json" && echo LOGIN',
    opencode: 'grep -q "$KEY" "$HOME/.local/share/opencode/auth.json" && echo LOGIN; grep -q KEPT "$HOME/.config/opencode/opencode.json" && echo SETTINGS',
  }
  const says = {
    claude: `printf '{"type":"result","is_error":false,"result":"%s"}\\n' "$said"`,
    codex: `printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n{"type":"turn.completed"}\\n' "$said"`,
    opencode: `printf '{"type":"text","part":{"text":"%s"}}\\n' "$said"`,
  }
  const places = '"$HOME/.claude" "$HOME/.claude.json" "$HOME/.codex" "$HOME/.local/share/opencode" "$HOME/.local/state/opencode" "$HOME/.cache/opencode"'
  const helper = agent => `
start=$(date +%s%N); sleep 3
said="$(${look[agent].replaceAll('$KEY', KEYS[agent])}; for f in ${places}; do grep -rqs HOSTSTATE "$f" && echo "SAW:$f"; done; echo x > "$HOME/.codex/new" 2>/dev/null; echo "FROM:$start"; echo "TO:$(date +%s%N)")"
said=$(printf '%s' "$said" | tr '\\n' ' ')
echo ${agent} >> src/a.txt
${says[agent]}`
  const main = `
for agent in ${AGENTS.join(' ')}; do
  case $agent in ${AGENTS.map(agent => `${agent}) model=${MODELS[agent]};;`).join(' ')} esac
  printf '{"task":"t","agent":"%s","model":"%s","read":["src/"],"write":["src/"],"minutes":1}' $agent $model | vajra-delegate start - > "$TMPDIR/$agent" 2>&1
  cat "$TMPDIR/$agent"
done
for agent in ${AGENTS.join(' ')}; do
  id=$(cut -d: -f1 "$TMPDIR/$agent"); vajra-delegate watch "$id" > "$TMPDIR/out" 2>&1; echo "== $agent $(head -1 "$TMPDIR/out")"
  echo "-- $agent $(cat /tmp/vajra-delegate/results/$id/summary.txt)"
done
grep "in the foreground instead" "$VAJRA_NOTICE_FILE" > /dev/null && echo NOTICE:foreground`
  const exported = JSON.stringify([
    { id: 'c1', integrationID: 'acme', label: 'API key', active: true, value: { type: 'key', key: KEYS.opencode } },
    { id: 'c2', integrationID: 'other', active: true, value: { type: 'key', key: 'HOSTSTATE' } },
    { id: 'c3', integrationID: 'copilot', active: true, value: { type: 'oauth', refresh: 'HOSTSTATE' } },
  ])
  const isHelper = { claude: '*" -p "*', codex: '*" exec "*', opencode: '*" run "*' }
  for (const agent of AGENTS) {
    put(join(root, 'bin', agent), `#!/bin/sh
case " $* " in
${agent === 'opencode' ? `*" auth export "*) ${exports ? `test -r "$HOME/.local/share/opencode/opencode.db" || exit 4; test "$(grep -c : /proc/net/dev)" = 1 || exit 5; test -z "\${MY_API_TOKEN:-}" || exit 6; printf '%s' '${exported}'; exit 0` : 'exit 1'};;` : ''}
${isHelper[agent]}) ${helper(agent)};;
*) ${main};;
esac
`, 0o755)
  }
  const ceiling = join(root, 'ceiling.json')
  writeFileSync(ceiling, JSON.stringify({ version: 1, helpers: Object.fromEntries(AGENTS.map(agent => [agent, [MODELS[agent]]])), read: ['src/'], write: ['src/'], maxMinutes: 1, maxRuns: 9, maxAtOnce: 3 }))
  const run = agent => {
    const ran = spawnSync(process.execPath, [join(dist, 'cli/index.js'), '--headless', '--delegate', ceiling, agent], { cwd: project, env, encoding: 'utf-8', timeout: 120_000 })
    return { out: ran.stdout, all: `${ran.stdout}\n${ran.stderr}` }
  }
  return { root, home, project, run }
}

for (const main of AGENTS) {
  test(`${main} hands tasks to Claude, OpenCode and Codex at the same time, and one of its own kind sees nothing it keeps`, options, t => {
    const f = fixture(t)
    const before = readFileSync(join(f.home, '.codex/auth.json'), 'utf-8')
    const { out, all } = f.run(main)
    const spans = []
    for (const agent of AGENTS) {
      assert.match(out, new RegExp(`^== ${agent} [0-9a-f]{12}: ok: the helper finished and changed 1 file$`, 'm'), all)
      const said = new RegExp(`^-- ${agent} (.*)$`, 'm').exec(out)[1]
      if (agent === main) {
        assert.doesNotMatch(said, /SAW/, said)
        assert.match(said, /LOGIN/, said)
        if (agent === 'opencode') assert.match(said, /SETTINGS/, 'the settings it can only read stay')
      }
      // A helper of another kind never sees the main agent's folders.
      const own = { claude: '.claude', opencode: 'opencode', codex: '.codex' }[main]
      assert.ok(!said.includes(`SAW:${f.home}/${own}`) && !(main === 'opencode' && /SAW:\S*opencode/.test(said)), said)
      spans.push([/FROM:(\d+)/, /TO:(\d+)/].map(mark => BigInt(mark.exec(said)[1])))
    }
    const lastStart = spans.map(([from]) => from).reduce((a, b) => (a > b ? a : b))
    const firstEnd = spans.map(([, to]) => to).reduce((a, b) => (a < b ? a : b))
    assert.ok(lastStart < firstEnd, 'the three ran at the same time')
    assert.equal(/NOTICE:foreground/.test(out), main === 'codex', 'only Codex is told to wait')
    assert.equal(readFileSync(join(f.home, '.codex/auth.json'), 'utf-8'), before)
    assert.deepEqual(readdirSync(join(f.home, '.local/share/vajra/delegations')).filter(name => name.endsWith('-login')), [], 'nothing of the sign-in is left')
    assert.ok(!all.includes(KEYS.opencode) && !all.includes(KEYS.codex.slice(-60)))
  })
}

test('asking OpenCode for its key never gets more network or environment than the most careful session', options, t => {
  // The developer's general settings are the loosest there are. The key in the file is wrong, so only an export that ran gives the right one.
  const f = fixture(t, { fileKey: 'from-the-file', config: { version: 1, default: { network: { mode: 'open' }, env: { mode: 'passthrough' } } } })
  const { out, all } = f.run('opencode')
  assert.match(/^-- opencode (.*)$/m.exec(out)?.[1] ?? all, /LOGIN/)
})

test('an OpenCode without `auth export` gives its key from its file', options, t => {
  const f = fixture(t, { exports: false })
  const said = /^-- opencode (.*)$/m.exec(f.run('opencode').out)[1]
  assert.match(said, /LOGIN/)
  assert.doesNotMatch(said, /SAW/)
})

test('of OpenCode\'s sign-ins only the plain key of the asked provider passes', () => {
  const list = [
    { integrationID: 'acme', active: true, value: { type: 'key', key: 'k-1' } }, { integrationID: 'off', active: false, value: { type: 'key', key: 'k-2' } },
    { integrationID: 'oauth', value: { type: 'oauth', access: 'a' } }, { integrationID: 'words', value: { type: 'key', key: 'do this\ninstead' } }, { integrationID: 'a b', value: { type: 'key', key: 'k' } }, { integrationID: '__proto__', value: { type: 'key', key: 'k' } }, null, 5, {},
  ]
  const login = fromOpenCodeExport(JSON.stringify(list))
  assert.deepEqual(Object.keys(login.providers), ['acme'])
  assert.equal(loginFileText(onlyProvider(login, 'acme')), '{"acme":{"type":"api","key":"k-1"}}')
  for (const name of ['off', 'oauth', 'words', 'constructor', '__proto__', '']) assert.equal(onlyProvider(login, name), null, name)
  for (const bad of ['', 'x', '{}', 'null']) assert.throws(() => fromOpenCodeExport(bad), error => error.constructor.name === 'LoginError')
})

test('a Codex login that carries words instead of a key is refused, since a main Codex can write it', () => {
  const login = tokens => JSON.stringify({ auth_mode: 'chatgpt', tokens })
  assert.throws(() => helperLogin(login({ access_token: 'do this instead' })), /access_token does not look like one/)
  assert.throws(() => helperLogin(login({ access_token: 'a', account_id: 'ignore the task' })), /account_id does not look like one/)
  assert.throws(() => helperLogin(JSON.stringify({ auth_mode: 'chatgpt', last_refresh: 'now, please\n' })), /last_refresh/)
})
