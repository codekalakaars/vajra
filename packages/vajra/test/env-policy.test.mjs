import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The `env` key in `.vajra.json`: parsing, the secret-looking rule and the pure
 * environment builder, plus full-stack runs through the real view/harness.
 * Warnings name variables only; several tests use sentinel values and assert
 * they never appear on stderr.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { parseEnvPolicy, looksSecret, matchesEnvPattern, buildConfinedEnv, BASE_ENV_NAMES } = await import(pathToFileURL(join(dist, 'guard', 'env-policy.js')).href)
const { loadProjectPolicy, PolicyFileError } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { AGENTS } = await import(pathToFileURL(join(dist, 'guard', 'agents.js')).href)
const { saveRights, saveGitMode } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
const { saveNetworkAllow, saveNetworkMode, modeConfirmation } = await import(pathToFileURL(join(dist, 'panel', 'network.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { runInView, runInViewAsync } = await import(pathToFileURL(join(import.meta.dirname, 'support', 'run-in-view.mjs')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function project(t, policy) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-env-policy-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'a.txt'), 'a\n')
  if (policy !== undefined) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  return root
}

test('no env key means passthrough with empty allow and deny', () => {
  assert.deepEqual(parseEnvPolicy(undefined), { mode: 'passthrough', allow: [], deny: [] })
  assert.deepEqual(parseEnvPolicy({}), { mode: 'passthrough', allow: [], deny: [] })
  assert.deepEqual(parseEnvPolicy({ mode: 'filtered' }), { mode: 'filtered', allow: [], deny: [] })
})

test('filtered mode keeps allow and deny as written, lowercase names included', () => {
  assert.deepEqual(
    parseEnvPolicy({ mode: 'filtered', allow: ['MY_VAR', 'my_other', 'AWS_*'], deny: ['DROP_ME', 'npm_token'] }),
    { mode: 'filtered', allow: ['MY_VAR', 'my_other', 'AWS_*'], deny: ['DROP_ME', 'npm_token'] },
  )
})

test('the same exact name in allow and deny is allowed (deny wins later)', () => {
  assert.deepEqual(parseEnvPolicy({ mode: 'filtered', allow: ['FOO'], deny: ['FOO'] }), { mode: 'filtered', allow: ['FOO'], deny: ['FOO'] })
})

const refusals = [
  ['env is not an object', 'nope', /"env" must be an object/],
  ['env is an array', [], /"env" must be an object/],
  ['env is null', null, /"env" must be an object/],
  ['unknown env key', { mode: 'filtered', hosts: [] }, /unknown key "hosts" in "env"/],
  ['wrong mode value', { mode: 'strict' }, /"env\.mode" must be "passthrough" or "filtered".*"strict"/],
  ['wrong mode type', { mode: 1 }, /"env\.mode" must be "passthrough" or "filtered"/],
  ['allow not an array', { mode: 'filtered', allow: 'FOO' }, /"env\.allow" must be an array/],
  ['deny not an array', { mode: 'filtered', deny: 'FOO' }, /"env\.deny" must be an array/],
  ['non-string allow entry', { mode: 'filtered', allow: [1] }, /"env\.allow\[0\]" must be a string/],
  ['non-string deny entry', { mode: 'filtered', deny: [null] }, /"env\.deny\[0\]" must be a string/],
  ['empty allow name', { mode: 'filtered', allow: [''] }, /"env\.allow\[0\]" entry "" is not a valid/],
  ['bare wildcard', { mode: 'filtered', allow: ['*'] }, /entry "\*" is not a valid/],
  ['double wildcard', { mode: 'filtered', allow: ['FOO**'] }, /entry "FOO\*\*" is not a valid/],
  ['leading wildcard', { mode: 'filtered', allow: ['*_FOO'] }, /entry "\*_FOO" is not a valid/],
  ['wildcard in middle', { mode: 'filtered', deny: ['FO*O'] }, /entry "FO\*O" is not a valid/],
  ['starts with digit', { mode: 'filtered', allow: ['1FOO'] }, /entry "1FOO" is not a valid/],
  ['hyphen', { mode: 'filtered', allow: ['MY-VAR'] }, /entry "MY-VAR" is not a valid/],
  ['space', { mode: 'filtered', deny: ['MY VAR'] }, /entry "MY VAR" is not a valid/],
  ['dot', { mode: 'filtered', allow: ['MY.VAR'] }, /entry "MY\.VAR" is not a valid/],
  ['digit start deny', { mode: 'filtered', deny: ['9LIVES'] }, /"env\.deny\[0\]" entry "9LIVES" is not a valid/],
  ['duplicate allow', { mode: 'filtered', allow: ['FOO', 'FOO'] }, /duplicate env\.allow entry "FOO"/],
  ['duplicate deny', { mode: 'filtered', deny: ['BAR', 'BAR'] }, /duplicate env\.deny entry "BAR"/],
  ['allow with explicit passthrough', { mode: 'passthrough', allow: ['FOO'] }, /"env\.allow" cannot be used with "env\.mode": "passthrough"/],
  ['allow with default passthrough', { allow: ['FOO'] }, /"env\.allow" cannot be used with "env\.mode": "passthrough"/],
]

for (const [name, input, expected] of refusals) {
  test(`refuses ${name}`, () => {
    assert.throws(() => parseEnvPolicy(input), error => error instanceof PolicyFileError && /env/.test(error.message) && expected.test(error.message), name)
  })
}

function policyErrorMessage(run) {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof PolicyFileError)
    return error.message
  }
  assert.fail('expected a PolicyFileError')
}

const quoted40 = 'x'.repeat(40)

// The exact tail names what was written in "env.mode": a string as written
// (controls replaced, over 40 characters cut off), anything else by type only.
// A null mode is not here: `?? 'passthrough'` treats it as absent, as before.
const envModeValues = [
  ['bogus', 'not "bogus"'],
  [1, 'not a number'],
  [true, 'not a boolean'],
  [[], 'not an array'],
  [{}, 'not an object'],
  ['a\nb', 'not "a?b"'],
  ['a\rb\tc', 'not "a?b?c"'],
  ['\u001b[31mRED\u001b[0m', 'not "?[31mRED?[0m"'],
  [quoted40, `not "${quoted40}"`],
  ['x'.repeat(41), `not "${quoted40}..."`],
  ['x'.repeat(100), `not "${quoted40}..."`],
]

for (const [value, tail] of envModeValues) {
  test(`env.mode error ends with ${tail}`, () => {
    const message = policyErrorMessage(() => parseEnvPolicy({ mode: value }))
    assert.equal(message, `.vajra.json: "env.mode" must be "passthrough" or "filtered", ${tail}`)
    assert.doesNotMatch(message, /[\u0000-\u001f\u007f-\u009f]/)
    assert.equal(message.includes('x'.repeat(41)), false)
  })
}

// Entry type errors: the entry is never a string here, so it is named by type.
const envEntryValues = [
  [1, 'not a number'],
  [null, 'not null'],
  [true, 'not a boolean'],
  [[], 'not an array'],
  [{}, 'not an object'],
  [undefined, 'not undefined'],
]

for (const field of ['allow', 'deny']) {
  for (const [value, tail] of envEntryValues) {
    test(`env.${field} entry error ends with ${tail}`, () => {
      const message = policyErrorMessage(() => parseEnvPolicy({ mode: 'filtered', [field]: [value] }))
      assert.equal(message, `.vajra.json: "env.${field}[0]" must be a string, ${tail}`)
    })
  }
}

test('deny is allowed in passthrough mode', () => {
  assert.deepEqual(parseEnvPolicy({ mode: 'passthrough', deny: ['MY_TOKEN'] }), { mode: 'passthrough', allow: [], deny: ['MY_TOKEN'] })
})

test('the loader defaults, parses and refuses the env key', (t) => {
  const absent = project(t, { version: 1 })
  assert.deepEqual(loadProjectPolicy(absent).env, { mode: 'passthrough', allow: [], deny: [] })
  const bad = project(t, { version: 1, env: { mode: 'filtered', allow: ['1BAD'] } })
  assert.throws(() => loadProjectPolicy(bad), error => error instanceof PolicyFileError && /env/.test(error.message) && /1BAD/.test(error.message))
})

test('the loader JSON preserves env and its position', (t) => {
  const env = { mode: 'filtered', allow: ['KEEP_ME'], deny: ['DROP_ME'] }
  const root = project(t, { version: 1, env, paths: { 'a.txt': { write: true } } })
  const parsed = JSON.parse(loadProjectPolicy(root).json)
  assert.deepEqual(Object.keys(parsed), ['version', 'env', 'paths'])
  assert.deepEqual(parsed.env, env)
})

test('agent profiles declare their own env variables', () => {
  const byName = Object.fromEntries(AGENTS.map(agent => [agent.name, agent.env]))
  assert.deepEqual(byName, {
    claude: ['ANTHROPIC_*', 'CLAUDE_*'],
    opencode: ['OPENCODE_*', 'XDG_*'],
    codex: ['OPENAI_*', 'CODEX_*'],
    antigravity: ['ANTIGRAVITY_*', 'AGY_*', 'GEMINI_*', 'GOOGLE_*', 'BROWSER', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PYTHONUNBUFFERED', 'ELECTRON_RUN_AS_NODE', 'SSH_CONNECTION', 'T3CODE_THREAD_ID', 'T3_ACP_MCP_*'],
  })
})

// At least forty names: whole `_`-parts, known prefixes, exact names, and the
// near misses that must not match (MONKEY, KEYBOARD, SECRETARY, ...).
const secretTable = [
  ['API_KEY', true], ['NPM_TOKEN', true], ['MY_SECRET', true], ['DB_PASSWORD', true],
  ['AWS_SECRET_ACCESS_KEY', true], ['AWS_ACCESS_KEY_ID', true], ['GH_TOKEN', true],
  ['GITHUB_TOKEN', true], ['GITLAB_TOKEN', true], ['AZURE_CLIENT_SECRET', true],
  ['SOME_AUTH', true], ['AUTH_TOKEN', true], ['SESSION_COOKIE', true], ['MY_COOKIE', true],
  ['PASSPHRASE', true], ['MY_PASSPHRASE', true], ['CREDENTIALS_FILE', true], ['APP_CREDENTIAL', true],
  ['PASSWD', true], ['PASSWORD', true], ['APIKEY', true], ['MY_APIKEY', true],
  ['SECRET_KEY', true], ['TOKEN', true], ['TOKENS_EAST', true], ['CREDENTIALS', true],
  ['npm_token', true], ['aws_lower_secret', true], ['ANTHROPIC_API_KEY', true],
  ['GPG_AGENT_INFO', true], ['DOCKER_HOST', true], ['KUBECONFIG', true],
  ['DATABASE_URL', true], ['REDIS_URL', true], ['MONGODB_URI', true],
  ['SSH_AUTH_SOCK', true], ['GITHUB_ACTIONS', true],
  ['MONKEY', false], ['KEYBOARD', false], ['TURKEY', false], ['HOCKEY', false],
  ['VALKEY', false], ['KEYS', false], ['SECRETARY', false], ['AUTHORS', false],
  ['COOKIES', false], ['PASS', false], ['PATH', false], ['path', false],
  ['HOME', false], ['EDITOR', false], ['COLORTERM', false], ['LC_ALL', false],
  ['GH', false], ['AWS', false], ['AWSX_FOO', false], ['GITHUB', false],
  ['GITLAB', false], ['DATABASE', false], ['DATABASE_URL_EXTRA', false],
  ['DOCKER_HOST_X', false], ['monkey', false], ['VAJRA', false], ['LANG', false],
]

test('looksSecret table covers edge cases', () => {
  assert.ok(secretTable.length >= 40)
  for (const [name, expected] of secretTable) {
    assert.equal(looksSecret(name), expected, name)
  }
})

test('wildcard matching is a case-sensitive prefix match', () => {
  assert.equal(matchesEnvPattern('AWS_SECRET_ACCESS_KEY', 'AWS_*'), true)
  assert.equal(matchesEnvPattern('AWS', 'AWS_*'), false)
  assert.equal(matchesEnvPattern('aws_secret', 'AWS_*'), false)
  assert.equal(matchesEnvPattern('FOO', 'FOO'), true)
  assert.equal(matchesEnvPattern('FOOBAR', 'FOO'), false)
  assert.equal(matchesEnvPattern('FOOBAR', 'FOO*'), true)
  assert.equal(matchesEnvPattern('_PRIVATE', '_*'), true)
})

const claudePatterns = ['ANTHROPIC_*', 'CLAUDE_*']
const vajra = { HOME: '/private/home', PATH: '/tmp/vajra-shims:/usr/bin', VAJRA: '1', VAJRA_NOTICE_FILE: '/tmp/vajra-shims/notice.md' }

test('passthrough is unchanged except deny and Vajra overrides', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'passthrough', allow: [], deny: ['DROP_ME', 'MY_*'] },
    developerEnv: { PATH: '/usr/bin', HOME: '/real/home', KEEP_ME: 'keep', DROP_ME: 'drop', MY_TOKEN: 'sentinel-drop-value', CUSTOM: 'c' },
    vajraEnv: vajra,
  })
  assert.equal(result.env.CUSTOM, 'c')
  assert.equal(result.env.KEEP_ME, 'keep')
  assert.equal(result.env.DROP_ME, undefined)
  assert.equal(result.env.MY_TOKEN, undefined)
  assert.equal(result.env.HOME, '/private/home')
  assert.equal(result.env.PATH, '/tmp/vajra-shims:/usr/bin')
  assert.equal(result.env.VAJRA, '1')
  assert.deepEqual(result.lines, [])
})

test('passthrough warning names sorted secret variables and no values', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'passthrough', allow: [], deny: [] },
    developerEnv: { Z_TOKEN: 'sentinel-z-value', A_SECRET: 'sentinel-a-value', PLAIN: 'plain', ANTHROPIC_API_KEY: 'sentinel-anthropic-value', VAJRA_TOKEN: 'sentinel-vajra-value' },
    vajraEnv: vajra,
    agentEnvPatterns: claudePatterns,
  })
  // ANTHROPIC_API_KEY is claude's own for this session and VAJRA_TOKEN is Vajra's: neither is reported.
  assert.deepEqual(result.lines, ['vajra: env: passing through 2 secret-looking variables: A_SECRET, Z_TOKEN (values are not shown); see docs/project-policy.md to filter them'])
  for (const line of result.lines) assert.doesNotMatch(line, /sentinel-/)
})

test('passthrough warning reports other agents variables, not the chosen ones', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'passthrough', allow: [], deny: [] },
    developerEnv: { OPENAI_API_KEY: 'sentinel-openai-value', ANTHROPIC_API_KEY: 'sentinel-anthropic-value' },
    vajraEnv: vajra,
    agentEnvPatterns: claudePatterns,
  })
  assert.deepEqual(result.lines, ['vajra: env: passing through 1 secret-looking variables: OPENAI_API_KEY (values are not shown); see docs/project-policy.md to filter them'])
})

test('deny beats allow and removes base and agent variables in filtered mode', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'filtered', allow: ['MY_TOKEN', 'KEEP_ME'], deny: ['MY_*', 'TERM', 'ANTHROPIC_*'] },
    developerEnv: { PATH: '/usr/bin', HOME: '/home/x', TERM: 'xterm', MY_TOKEN: 'sentinel-my-value', KEEP_ME: 'keep', ANTHROPIC_API_KEY: 'sentinel-anthropic-value', CUSTOM_DROP: 'drop' },
    vajraEnv: vajra,
    agentEnvPatterns: claudePatterns,
  })
  assert.equal(result.env.MY_TOKEN, undefined)
  assert.equal(result.env.TERM, undefined)
  assert.equal(result.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(result.env.KEEP_ME, 'keep')
  assert.equal(result.env.CUSTOM_DROP, undefined)
  assert.doesNotMatch(result.lines.join('\n'), /MY_TOKEN/)
})

test('filtered keeps the base set, every LC_*, the chosen agent variables and allow', () => {
  const developerEnv = { CUSTOM_DROP: 'drop', LC_ALL: 'en_US.UTF-8', LANGUAGE: 'en', CI: 'true', ANTHROPIC_API_KEY: 'anthropic-value', OPENAI_API_KEY: 'openai-value', CLAUDE_CONFIG_DIR: '/cfg', CODEX_HOME: '/codex' }
  for (const name of BASE_ENV_NAMES) developerEnv[name] = `dev-${name}`
  const claude = buildConfinedEnv({ policy: { mode: 'filtered', allow: [], deny: [] }, developerEnv, vajraEnv: vajra, agentEnvPatterns: claudePatterns })
  for (const name of BASE_ENV_NAMES) assert.equal(claude.env[name], name === 'HOME' || name === 'PATH' ? vajra[name] : `dev-${name}`, name)
  assert.equal(claude.env.LC_ALL, 'en_US.UTF-8')
  assert.equal(claude.env.ANTHROPIC_API_KEY, 'anthropic-value')
  assert.equal(claude.env.CLAUDE_CONFIG_DIR, '/cfg')
  assert.equal(claude.env.OPENAI_API_KEY, undefined)
  assert.equal(claude.env.CODEX_HOME, undefined)
  assert.equal(claude.env.CUSTOM_DROP, undefined)

  const codex = buildConfinedEnv({ policy: { mode: 'filtered', allow: [], deny: [] }, developerEnv, vajraEnv: vajra, agentEnvPatterns: ['OPENAI_*', 'CODEX_*'] })
  assert.equal(codex.env.OPENAI_API_KEY, 'openai-value')
  assert.equal(codex.env.ANTHROPIC_API_KEY, undefined)

  const none = buildConfinedEnv({ policy: { mode: 'filtered', allow: [], deny: [] }, developerEnv, vajraEnv: vajra, agentEnvPatterns: [] })
  assert.equal(none.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(none.env.OPENAI_API_KEY, undefined)

  const all = buildConfinedEnv({ policy: { mode: 'filtered', allow: [], deny: [] }, developerEnv, vajraEnv: vajra, agentEnvPatterns: AGENTS.flatMap(a => a.env) })
  assert.equal(all.env.ANTHROPIC_API_KEY, 'anthropic-value')
  assert.equal(all.env.OPENAI_API_KEY, 'openai-value')
})

test('Vajra variables keep Vajra values in filtered mode, even under deny', () => {
  const vajraEnv = {
    ...vajra,
    PS1: 'vajra:$ ',
    TMPDIR: '/tmp/private-tmp', TMP: '/tmp/private-tmp', TEMP: '/tmp/private-tmp',
    HTTPS_PROXY: 'http://127.0.0.1:9999', https_proxy: 'http://127.0.0.1:9999', NODE_USE_ENV_PROXY: '1',
    npm_config_cache: '/cache/npm', CARGO_HOME: '/cache/cargo',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    VAJRA_GUARD: '/project',
  }
  const result = buildConfinedEnv({
    policy: { mode: 'filtered', allow: [], deny: ['VAJRA*', 'HTTPS_PROXY', 'npm_config_cache', 'GIT_CONFIG_GLOBAL', 'TMPDIR', 'PS1', 'PATH', 'HOME'] },
    developerEnv: {
      PATH: '/evil/bin', HOME: '/evil/home', VAJRA: 'evil', VAJRA_CUSTOM: 'evil',
      PS1: 'evil', TMPDIR: '/evil', HTTPS_PROXY: 'http://evil', npm_config_cache: '/evil', CARGO_HOME: '/evil',
      GIT_CONFIG_GLOBAL: '/evil/gitconfig', GIT_CONFIG_SYSTEM: '/evil/gitconfig',
    },
    vajraEnv,
  })
  for (const [name, value] of Object.entries(vajraEnv)) assert.equal(result.env[name], value, name)
  for (const line of result.lines) assert.doesNotMatch(line, /evil/)
})

test('a developer Vajra, proxy, cache or Git variable Vajra did not compute is dropped in filtered mode', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'filtered', allow: [], deny: [] },
    developerEnv: { PATH: '/usr/bin', VAJRA_CUSTOM: 'evil', HTTPS_PROXY: 'http://evil', npm_config_cache: '/evil', CARGO_HOME: '/evil', GIT_CONFIG_GLOBAL: '/evil', TMPDIR: '/evil' },
    vajraEnv: vajra,
  })
  assert.equal(result.env.VAJRA_CUSTOM, undefined)
  assert.equal(result.env.HTTPS_PROXY, undefined)
  assert.equal(result.env.npm_config_cache, undefined)
  assert.equal(result.env.CARGO_HOME, undefined)
  assert.equal(result.env.GIT_CONFIG_GLOBAL, undefined)
  assert.equal(result.env.TMPDIR, undefined)
})

test('filtered warnings count kept developer variables and name allow-kept secrets only', () => {
  const result = buildConfinedEnv({
    policy: { mode: 'filtered', allow: ['MY_TOKEN', 'KEEP_ME'], deny: [] },
    developerEnv: { PATH: '/usr/bin', HOME: '/home/x', MY_TOKEN: 'sentinel-my-token-value', OTHER_SECRET: 'sentinel-other-value', KEEP_ME: 'keep', CUSTOM_DROP: 'drop' },
    vajraEnv: vajra,
    agentEnvPatterns: claudePatterns,
  })
  assert.equal(result.total, 6)
  assert.equal(result.kept, 4)
  assert.deepEqual(result.lines, [
    'vajra: env: filtered; kept 4 of 6 variables',
    'vajra: env: secret-looking variables kept by allow: MY_TOKEN',
  ])
  for (const line of result.lines) assert.doesNotMatch(line, /sentinel-/)
})

test('saving rights, Git mode and network edits preserves env and key order', (t) => {
  const env = { mode: 'filtered', allow: ['KEEP_ME'], deny: ['DROP_ME'] }
  const root = project(t, { version: 1, network: { mode: 'restricted', allow: ['example.com:443'] }, env, paths: { 'a.txt': { read: true } } })
  saveRights(root, 'a.txt', false, { read: true, write: true, delete: false, create: false })
  let saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'network', 'env', 'paths'])
  assert.deepEqual(saved.env, env)
})

test('saving Git mode (read-only) and network edits preserves env and key order', (t) => {
  const env = { mode: 'filtered', allow: ['KEEP_ME'], deny: ['DROP_ME'] }
  const root = project(t, { version: 1, env, network: { mode: 'restricted', allow: ['example.com:443'] }, paths: {} })
  saveGitMode(root, 'read-only')
  let saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'env', 'network', 'paths'])
  assert.deepEqual(saved.env, env)

  saveNetworkAllow(root, 'api.example.com:443')
  saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'env', 'network', 'paths'])
  assert.deepEqual(saved.env, env)
  assert.deepEqual(saved.network.allow, ['example.com:443', 'api.example.com:443'])

  saveNetworkMode(root, 'open', modeConfirmation('open'))
  saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'env', 'network', 'paths'])
  assert.deepEqual(saved.env, env)
})

function envNames(stdout) {
  const names = new Map()
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) names.set(line.slice(0, eq), line.slice(eq + 1))
  }
  return names
}

test('full stack: passthrough is unchanged and warns without values', { skip }, (t) => {
  const root = project(t, { version: 1 })
  const secret = 'sentinel-fullstack-token-value'
  const result = runInView(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: { MY_TOKEN: secret, CUSTOM_PLAIN: 'plain-value' },
  })
  assert.equal(result.status, 0, result.stderr)
  const names = envNames(result.stdout)
  assert.equal(names.get('MY_TOKEN'), secret)
  assert.equal(names.get('CUSTOM_PLAIN'), 'plain-value')
  assert.match(result.stderr, /vajra: env: passing through \d+ secret-looking variables: .*MY_TOKEN/)
  assert.doesNotMatch(result.stderr, new RegExp(secret))
})

test('full stack: filtered keeps only the chosen agent variables', { skip }, (t) => {
  const filtered = { version: 1, env: { mode: 'filtered' } }
  const base = { ANTHROPIC_API_KEY: 'anthropic-value', OPENAI_API_KEY: 'openai-value', CLAUDE_THING: 'claude-value', CODEX_THING: 'codex-value', CUSTOM_DROP: 'drop-value' }
  const run = (options) => {
    const root = project(t, filtered)
    // The detailed env counts line is a `--verbose` line now; the quiet
    // status line folds it into `env: filtered`.
    return runInView(root, 'env', view.path ?? 'bwrap', { printLaunchMessages: true, verbose: true, env: base, ...options })
  }
  let result = run({ agent: 'claude' })
  assert.equal(result.status, 0, result.stderr)
  let names = envNames(result.stdout)
  assert.equal(names.get('ANTHROPIC_API_KEY'), 'anthropic-value')
  assert.equal(names.get('CLAUDE_THING'), 'claude-value')
  assert.equal(names.has('OPENAI_API_KEY'), false)
  assert.equal(names.has('CODEX_THING'), false)
  assert.equal(names.has('CUSTOM_DROP'), false)
  assert.match(result.stderr, /vajra: env: filtered; kept \d+ of \d+ variables/)
  assert.doesNotMatch(result.stderr, /anthropic-value|openai-value/)

  result = run({ agent: 'codex' })
  names = envNames(result.stdout)
  assert.equal(names.get('OPENAI_API_KEY'), 'openai-value')
  assert.equal(names.has('ANTHROPIC_API_KEY'), false)

  result = run({ agent: 'none' })
  names = envNames(result.stdout)
  assert.equal(names.has('ANTHROPIC_API_KEY'), false)
  assert.equal(names.has('OPENAI_API_KEY'), false)

  // Every agent granted keeps the union of their variables.
  result = run({ agent: 'all' })
  names = envNames(result.stdout)
  assert.equal(names.get('ANTHROPIC_API_KEY'), 'anthropic-value')
  assert.equal(names.get('OPENAI_API_KEY'), 'openai-value')
})

test('full stack: allow keeps a variable and deny with a wildcard beats allow', { skip }, (t) => {
  const root = project(t, { version: 1, env: { mode: 'filtered', allow: ['KEEP_ME', 'MY_TOKEN', 'DROP_BY_DENY'], deny: ['MY_*', 'DROP_*'] } })
  const result = runInView(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: { KEEP_ME: 'keep-value', MY_TOKEN: 'sentinel-allow-token-value', DROP_BY_DENY: 'drop-value', TERM: 'xterm-keep' },
  })
  assert.equal(result.status, 0, result.stderr)
  const names = envNames(result.stdout)
  assert.equal(names.get('KEEP_ME'), 'keep-value')
  assert.equal(names.has('MY_TOKEN'), false)
  assert.equal(names.has('DROP_BY_DENY'), false)
  assert.equal(names.get('TERM'), 'xterm-keep')
  assert.doesNotMatch(result.stderr, /sentinel-allow-token-value|keep-value/)
  assert.doesNotMatch(result.stderr, /secret-looking variables kept by allow/)
})

test('full stack: filtered allow-kept secret is named on stderr without its value', { skip }, (t) => {
  const root = project(t, { version: 1, env: { mode: 'filtered', allow: ['MY_TOKEN'] } })
  const secret = 'sentinel-allowed-token-value'
  const result = runInView(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: { MY_TOKEN: secret },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(envNames(result.stdout).get('MY_TOKEN'), secret)
  assert.match(result.stderr, /vajra: env: secret-looking variables kept by allow: MY_TOKEN/)
  assert.doesNotMatch(result.stderr, new RegExp(secret))
})

test('full stack: passthrough deny with a wildcard removes matching variables', { skip }, (t) => {
  const root = project(t, { version: 1, env: { mode: 'passthrough', deny: ['MY_*'] } })
  const result = runInView(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: { MY_TOKEN: 'sentinel-denied-value', MY_OTHER: 'other-value', KEEP_ME: 'keep-value' },
  })
  assert.equal(result.status, 0, result.stderr)
  const names = envNames(result.stdout)
  assert.equal(names.has('MY_TOKEN'), false)
  assert.equal(names.has('MY_OTHER'), false)
  assert.equal(names.get('KEEP_ME'), 'keep-value')
  assert.doesNotMatch(result.stderr, /sentinel-denied-value/)
})

test('full stack: Vajra variables survive filtered mode with Vajra values', { skip }, (t) => {
  const root = project(t, { version: 1, env: { mode: 'filtered', deny: ['VAJRA*', 'npm_config_cache', 'CARGO_HOME', 'TMPDIR'] } })
  const result = runInView(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: {
      VAJRA: 'evil-vajra', npm_config_cache: '/evil/npm-cache', CARGO_HOME: '/evil/cargo',
      TMPDIR: '/evil/tmp', HTTPS_PROXY: 'http://evil-proxy.invalid', GIT_CONFIG_GLOBAL: '/evil/gitconfig',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  const names = envNames(result.stdout)
  assert.equal(names.get('VAJRA'), '1')
  assert.match(names.get('VAJRA_NOTICE_FILE') ?? '', /vajra-shims\/notice\.md/)
  assert.notEqual(names.get('npm_config_cache'), '/evil/npm-cache')
  assert.match(names.get('npm_config_cache') ?? '', /vajra\/projects\//)
  assert.notEqual(names.get('CARGO_HOME'), '/evil/cargo')
  assert.match(names.get('CARGO_HOME') ?? '', /cargo$/)
  assert.notEqual(names.get('TMPDIR'), '/evil/tmp')
  assert.match(names.get('TMPDIR') ?? '', /^\/tmp\//)
  assert.equal(names.has('HTTPS_PROXY'), false, 'open mode sets no proxy, so the developer proxy is not kept')
  assert.equal(names.get('GIT_CONFIG_GLOBAL'), '/dev/null', 'the harness sets this as Vajra would, never the developer value')
  assert.doesNotMatch(result.stderr, /evil-/)
})

test('full stack: restricted mode keeps the relay proxy variables in filtered mode', { skip }, async (t) => {
  const root = project(t, { version: 1, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['example.com:443'] } })
  const result = await runInViewAsync(root, 'env', view.path ?? 'bwrap', {
    printLaunchMessages: true,
    env: { HTTPS_PROXY: 'http://evil-proxy.invalid', CUSTOM_DROP: 'drop-value' },
  })
  assert.equal(result.status, 0, result.stderr)
  const names = envNames(result.stdout)
  assert.match(names.get('HTTPS_PROXY') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(names.get('https_proxy') ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(names.get('NODE_USE_ENV_PROXY'), '1')
  assert.equal(names.get('NO_PROXY'), '127.0.0.1,localhost,::1')
  assert.equal(names.has('CUSTOM_DROP'), false)
  assert.doesNotMatch(result.stderr, /evil-proxy/)
})
