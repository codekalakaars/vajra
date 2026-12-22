import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const { parseNetworkPolicy } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { parseEnvPolicy } = await import(pathToFileURL(join(dist, 'guard', 'env-policy.js')).href)
const { userConfigPath, floorNetwork, floorEnv, patternCovered } = await import(pathToFileURL(join(dist, 'guard', 'user-config.js')).href)

test('userConfigPath: absolute XDG_CONFIG_HOME wins, anything else falls back under home', () => {
  assert.equal(userConfigPath({ XDG_CONFIG_HOME: '/xdg', HOME: '/home/u' }), '/xdg/vajra/config.json')
  assert.equal(userConfigPath({ XDG_CONFIG_HOME: 'relative/xdg', HOME: '/home/u' }), '/home/u/.config/vajra/config.json')
  assert.equal(userConfigPath({ XDG_CONFIG_HOME: '', HOME: '/home/u' }), '/home/u/.config/vajra/config.json')
  assert.equal(userConfigPath({ HOME: '/home/u' }), '/home/u/.config/vajra/config.json')
})

test('the network floor: open is looser, a foreign host is looser, a subset is stricter and honoured', () => {
  const user = parseNetworkPolicy({ mode: 'restricted', allow: ['api.anthropic.com:443', 'registry.npmjs.org:443'] })
  assert.equal(floorNetwork(parseNetworkPolicy({ mode: 'open' }), user).ignored, true)
  assert.deepEqual(floorNetwork(parseNetworkPolicy({ mode: 'open' }), user).effective.effective, user.effective)
  const subset = floorNetwork(parseNetworkPolicy({ mode: 'restricted', allow: ['api.anthropic.com:443'] }), user)
  assert.equal(subset.ignored, false)
  assert.deepEqual(subset.effective.effective, ['api.anthropic.com:443'])
  const superset = floorNetwork(parseNetworkPolicy({ mode: 'restricted', allow: ['api.anthropic.com:443', 'evil.example:443'] }), user)
  assert.equal(superset.ignored, true)
  assert.deepEqual(superset.effective.effective, ['api.anthropic.com:443'])
  const projectRestricted = floorNetwork(parseNetworkPolicy({ mode: 'restricted', allow: ['evil.example:443'] }), parseNetworkPolicy({ mode: 'open' }))
  assert.equal(projectRestricted.ignored, false)
  assert.deepEqual(projectRestricted.effective.effective, ['evil.example:443'])
  assert.equal(floorNetwork(parseNetworkPolicy({ mode: 'open' }), undefined).ignored, false)
})

test('the env floor: passthrough is looser, an uncovered allow entry is looser, deny always survives', () => {
  const user = parseEnvPolicy({ mode: 'filtered', allow: ['KEEP_ME', 'PREFIX_*'], deny: ['USER_DENY'] })
  const loosenedByMode = floorEnv(parseEnvPolicy({ mode: 'passthrough' }), user)
  assert.equal(loosenedByMode.ignored, true)
  assert.equal(loosenedByMode.effective.mode, 'filtered')
  assert.deepEqual(loosenedByMode.effective.allow, ['KEEP_ME', 'PREFIX_*'])
  assert.deepEqual(loosenedByMode.effective.deny, ['USER_DENY'])

  const uncovered = floorEnv(parseEnvPolicy({ mode: 'filtered', allow: ['KEEP_ME', 'OTHER_VAR'] }), user)
  assert.equal(uncovered.ignored, true)
  assert.deepEqual(uncovered.effective.allow, ['KEEP_ME'])

  const stricter = floorEnv(parseEnvPolicy({ mode: 'filtered', allow: ['PREFIX_ONE'] }), user)
  assert.equal(stricter.ignored, true, 'user deny is added back, so a line is printed')
  assert.deepEqual(stricter.effective.allow, ['PREFIX_ONE'])
  assert.deepEqual(stricter.effective.deny, ['USER_DENY'])

  const fine = floorEnv(parseEnvPolicy({ mode: 'filtered', allow: ['PREFIX_TWO'], deny: ['USER_DENY'] }), user)
  assert.equal(fine.ignored, false)

  assert.equal(patternCovered('FOO_BAR', ['FOO_*']), true)
  assert.equal(patternCovered('FOO_*', ['FOO_*']), true)
  assert.equal(patternCovered('FOO_*', ['FOO_BAR']), false)
  assert.equal(patternCovered('FOO_BAR', ['BAR_*']), false)
})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-user-config-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  const xdg = join(root, 'xdg')
  const shared = join(root, 'shared')
  const sharedWrite = join(root, 'shared-write')
  const sharedSecret = join(root, 'shared-secret')
  for (const dir of [project, home, bin, temp, xdg, join(project, 'src'), join(project, 'out'), shared, sharedWrite, sharedSecret, join(home, 'shared-home')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, 'src', 'note.txt'), 'before\n')
  writeFileSync(join(shared, 'read.txt'), 'shared-read\n')
  writeFileSync(join(sharedSecret, 'secret.txt'), 'shared-secret\n')
  writeFileSync(join(home, 'secret-home.txt'), 'home-secret\n')
  writeFileSync(join(home, 'shared-home', 'file.txt'), 'home-shared\n')
  const configDir = join(xdg, 'vajra')
  const configFile = join(configDir, 'config.json')
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_CONFIG_HOME: xdg,
    XDG_DATA_HOME: '',
    XDG_STATE_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    XAUTHORITY: '',
  }
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_PRESET
  // A project's .vajra.json is never read on its own. Once a test writes one with writeProject, every session it starts imports that file with --policy, as a developer who named it would.
  let imports = false
  const withPolicy = args => imports && args.includes('--headless') && !args.includes('--policy') && !args.includes('--preset') ? ['--policy', '.vajra.json', ...args] : args
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...withPolicy(args)], {
    cwd: options.cwd ?? project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: 60_000,
  })
  const fake = (name, body) => {
    const file = join(bin, name)
    writeFileSync(file, body)
    chmodSync(file, 0o755)
    return file
  }
  const writeConfig = (value) => {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    chmodSync(configDir, 0o700)
    writeFileSync(configFile, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    chmodSync(configFile, 0o600)
  }
  const writeProject = (value) => {
    imports = true
    writeFileSync(join(project, '.vajra.json'), JSON.stringify(value, null, 2) + '\n')
  }
  return { root, project, home, bin, temp, xdg, configDir, configFile, shared, sharedWrite, sharedSecret, env, run, fake, writeConfig, writeProject }
}

const flagScript = (names) => `#!/bin/sh\n${names.map(name => `printf "${name}=[%s]\\n" "\${${name}-unset}"`).join('\n')}\n`

test('config validate: every malformed shape is refused naming the file, the key and the reason', t => {
  const fx = fixture(t)
  const cases = [
    ['not json at all', /not valid JSON/],
    [{ version: 2 }, /"version" must be 1/],
    [{ version: 1, bogus: true }, /unknown key "bogus"/],
    [{ version: 1, agents: { gemini: {} } }, /unknown agent "gemini"/],
    [{ version: 1, agents: { agy: {} } }, /unknown agent "agy"/],
    [{ version: 1, agents: { antigravity: {} } }, /unknown agent "antigravity"/],
    [{ version: 1, agents: { claude: { bogus: 1 } } }, /unknown key "bogus" in "agents\.claude"/],
    [{ version: 1, agents: { claude: { preset: 'wide' } } }, /preset must be "balanced" or "review"/],
    [{ version: 1, agents: { claude: { network: { mode: 'sometimes' } } } }, /network\.mode/],
    [{ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['EXAMPLE.com:443'] } } } }, /network\.allow/],
    [{ version: 1, agents: { claude: { network: { mode: 'open', allow: ['example.com:443'] } } } }, /"open"/],
    [{ version: 1, agents: { claude: { network: { mode: 'restricted', presets: ['nope'] } } } }, /unknown network preset/],
    [{ version: 1, agents: { claude: { env: { mode: 'sometimes' } } } }, /env\.mode/],
    [{ version: 1, agents: { claude: { env: { mode: 'passthrough', allow: ['FOO'] } } } }, /passthrough/],
    [{ version: 1, agents: { claude: { grants: { read: ['relative/path'] } } } }, /must be an absolute path/],
    [{ version: 1, agents: { claude: { grants: { read: [join(fx.root, 'no-such-place')] } } } }, /does not exist/],
    [{ version: 1, agents: { claude: { grants: { read: [fx.home] } } } }, /home directory itself/],
    [{ version: 1, agents: { claude: { grants: { read: [fx.root] } } } }, /parent of the home directory/],
    [{ version: 1, agents: { claude: { grants: { read: ['/usr'] } } } }, /system directory/],
    [{ version: 1, agents: { claude: { grants: { read: [`${fx.shared}/../shared`] } } } }, /must not contain "\.\."/],
    [{ version: 1, agents: { claude: { grants: { read: ['/'] } } } }, /must not be "\/"/],
    [{ version: 1, agents: { claude: { git: 'force' } } }, /\.git must be/],
  ]
  for (const [value, pattern] of cases) {
    fx.writeConfig(value)
    const result = fx.run(['config', 'validate'])
    assert.equal(result.status, 125, `${JSON.stringify(value)}\n${result.stderr}`)
    assert.match(result.stderr, new RegExp(fx.configFile.replaceAll('/', '\\/')), 'names the file')
    assert.match(result.stderr, pattern, JSON.stringify(value))
  }
  rmSync(fx.configFile)
  const missing = fx.run(['config', 'validate'])
  assert.equal(missing.status, 0, missing.stderr)
  assert.match(missing.stdout, /not present/)
})

test('an unreadable or group/world-writable config file or directory is refused with the reason', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { preset: 'review' } } })
  chmodSync(fx.configFile, 0o666)
  let result = fx.run(['config', 'validate'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /writable by group or other/)
  chmodSync(fx.configFile, 0o600)
  chmodSync(fx.configDir, 0o777)
  result = fx.run(['config', 'validate'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /configuration directory .* writable by group or other/)
  chmodSync(fx.configDir, 0o700)
  assert.equal(fx.run(['config', 'validate']).status, 0)
})

test('a bad user config refuses startup with 125 before anything runs', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { preset: 'wide' } } })
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch started'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /config\.json/)
  assert.match(result.stderr, /preset/)
  assert.equal(existsSync(join(fx.project, 'started')), false)
})

test('precedence: agent preset beats default, an imported policy beats both, --preset beats the user preset', { skip }, t => {
  const fx = fixture(t)
  // Creating a new root file is what tells balanced from review.
  const script = 'echo new > made.txt 2>/dev/null && echo wrote || echo refused'
  fx.writeConfig({
    version: 1,
    default: { preset: 'review' },
    agents: { opencode: { preset: 'balanced' } },
  })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /refused/)
  result = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /wrote/)
  rmSync(join(fx.project, 'made.txt'), { force: true })
  result = fx.run(['run', '--headless', '--preset', 'balanced', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.match(result.stdout, /wrote/)
  rmSync(join(fx.project, 'made.txt'), { force: true })
  fx.writeProject({ version: 1 })
  result = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'sh', '-c', script])
  assert.match(result.stdout, /refused/)
  assert.match(result.stderr, /preset from your configuration ignored because a session policy is in force/)
  assert.equal(readFileSync(join(fx.project, '.vajra.json'), 'utf-8').includes('"version": 1'), true)
})

test('an imported policy states its own network and env as given; the user configuration fills only what it omits', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: {
    network: { mode: 'restricted', presets: ['anthropic'] },
    env: { mode: 'filtered', allow: ['USER_KEEP'] },
  } } })
  fx.fake('claude', flagScript(['USER_KEEP', 'PROJECT_PASSTHROUGH', 'ANTHROPIC_API_KEY']))
  const vars = { USER_KEEP: 'yes-keep', PROJECT_PASSTHROUGH: 'file-allowed', ANTHROPIC_API_KEY: 'agent-own' }

  // A file that is silent on network and env takes the configuration's.
  fx.writeProject({ version: 1 })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: vars })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /network: restricted to api\.anthropic\.com:443/)
  assert.match(result.stdout, /USER_KEEP=\[yes-keep\]/)
  assert.match(result.stdout, /PROJECT_PASSTHROUGH=\[unset\]/)
  assert.match(result.stdout, /ANTHROPIC_API_KEY=\[agent-own\]/)

  // A file that states them is the developer's own choice for this run: nothing is dropped or floored, and nothing says a file was ignored.
  fx.writeProject({ version: 1, env: { mode: 'filtered', allow: ['PROJECT_PASSTHROUGH'] }, network: { mode: 'restricted', allow: ['api.anthropic.com:443', 'registry.npmjs.org:443'] } })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: vars })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /restricted to api\.anthropic\.com:443, registry\.npmjs\.org:443/)
  assert.match(result.stdout, /PROJECT_PASSTHROUGH=\[file-allowed\]/)
  assert.match(result.stdout, /USER_KEEP=\[unset\]/, 'the policy\'s own env list replaces the configuration\'s')
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json/)
})

test('without --policy the user network and env still floor the in-memory default, and a project file beside it changes nothing', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: {
    network: { mode: 'restricted', presets: ['anthropic'], allow: ['user.example:443'] },
    env: { mode: 'filtered', deny: ['USER_DROP'] },
  } } })
  // A looser checkout file beside the run asks for an open network and passthrough env; neither applies without --policy.
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'open' }, env: { mode: 'passthrough' } }))
  fx.fake('claude', flagScript(['USER_DROP', 'USER_KEEP', 'ANTHROPIC_API_KEY']))
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], {
    env: { USER_DROP: 'should-not-pass', USER_KEEP: 'should-not-pass', ANTHROPIC_API_KEY: 'agent-own' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /network: restricted to .*user\.example:443/)
  assert.match(result.stdout, /USER_DROP=\[unset\]/, 'the user env deny applies to the in-memory default')
  assert.match(result.stdout, /USER_KEEP=\[unset\]/, 'the ignored file\'s passthrough mode does not apply')
  assert.match(result.stdout, /ANTHROPIC_API_KEY=\[agent-own\]/)
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json/, 'a file that is never read is never reported on')
})

test('a user env deny still applies when the imported policy omits env', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { env: { mode: 'passthrough', deny: ['DROP_ME'] } } } })
  fx.writeProject({ version: 1 })
  fx.fake('claude', flagScript(['DROP_ME', 'KEEP_ME_TOO']))
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: { DROP_ME: 'gone', KEEP_ME_TOO: 'kept' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /DROP_ME=\[unset\]/)
  assert.match(result.stdout, /KEEP_ME_TOO=\[kept\]/)
})

test('per-agent separation: one file gives claude, opencode and codex different network, env and preset', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({
    version: 1,
    agents: {
      claude: {
        preset: 'review',
        network: { mode: 'restricted', presets: ['anthropic'] },
        env: { mode: 'filtered', allow: ['CLAUDE_ONLY_VAR'] },
      },
      opencode: {
        preset: 'balanced',
        network: { mode: 'restricted', allow: ['registry.npmjs.org:443'] },
        env: { mode: 'filtered', allow: ['OPENCODE_ONLY_VAR'] },
      },
      codex: { env: { mode: 'filtered', allow: ['CODEX_ONLY_VAR'] } },
    },
  })
  fx.writeProject({ version: 1, paths: { 'src/': { write: true } } })
  for (const name of ['claude', 'opencode', 'codex']) {
    fx.fake(name, `#!/bin/sh\nprintf "CLAUDE_ONLY_VAR=[%s] OPENCODE_ONLY_VAR=[%s] CODEX_ONLY_VAR=[%s]\\n" "\${CLAUDE_ONLY_VAR-unset}" "\${OPENCODE_ONLY_VAR-unset}" "\${CODEX_ONLY_VAR-unset}"\n`)
  }
  const vars = { CLAUDE_ONLY_VAR: 'c', OPENCODE_ONLY_VAR: 'o', CODEX_ONLY_VAR: 'x' }

  const claude = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: vars })
  assert.equal(claude.status, 0, claude.stderr)
  assert.match(claude.stdout, /CLAUDE_ONLY_VAR=\[c\] OPENCODE_ONLY_VAR=\[unset\] CODEX_ONLY_VAR=\[unset\]/)
  assert.match(claude.stderr, /network: restricted to api\.anthropic\.com:443, platform\.claude\.com:443/)
  assert.match(claude.stderr, /^ {2}config: claude$/m)

  const opencode = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'opencode'], { env: vars })
  assert.equal(opencode.status, 0, opencode.stderr)
  assert.match(opencode.stdout, /CLAUDE_ONLY_VAR=\[unset\] OPENCODE_ONLY_VAR=\[o\] CODEX_ONLY_VAR=\[unset\]/)
  assert.match(opencode.stderr, /network: restricted to models\.opencode\.ai:443, opencode\.ai:443, registry\.npmjs\.org:443/)
  assert.match(opencode.stderr, /^ {2}config: opencode$/m)

  for (const args of [
    ['run', '--headless', '--agent', 'codex', '--', 'codex'],
    ['--headless', 'codex'],
    ['run', '--headless', '--', 'codex'],
  ]) {
    const codex = fx.run(args, { env: vars })
    assert.equal(codex.status, 0, `${args.join(' ')}\n${codex.stderr}`)
    assert.match(codex.stdout, /CODEX_ONLY_VAR=\[x\]/, args.join(' '))
    assert.match(codex.stderr, /config: codex/, args.join(' '))
  }
})

test('the headless wrapper form (--headless --no-notice --agent) picks up that agent section and nothing else', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { env: { mode: 'filtered', allow: ['WRAPPER_VAR'] } } } })
  fx.writeProject({ version: 1 })
  fx.fake('claude', '#!/bin/sh\nfor a in "$@"; do printf "ARG:%s\\n" "$a"; done\nprintf "WRAPPER_VAR=[%s]\\n" "${WRAPPER_VAR-unset}"\n')
  const result = fx.run(['run', '--headless', '--no-notice', '--agent', 'claude', '--', 'claude', '--model', 'x'], { env: { WRAPPER_VAR: 'wrapped' } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ARG:--model\nARG:x\nWRAPPER_VAR=[wrapped]\n')
  assert.match(result.stderr, /config: claude/)
})

test('grants reach the view and Landlock: a granted outside path reads and writes, its sibling does not', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({
    version: 1,
    agents: { claude: { grants: { read: [fx.shared, join(fx.home, 'shared-home')], write: [fx.sharedWrite, join(fx.home, 'shared-home')] } } },
  })
  fx.writeProject({ version: 1 })
  const script = [
    `cat ${fx.shared}/read.txt`,
    `cat ${join(fx.home, 'shared-home/file.txt')}`,
    `echo made > ${fx.sharedWrite}/made.txt && echo wrote-grant`,
    `echo edited > ${join(fx.home, 'shared-home/file.txt')} && echo wrote-home-grant`,
    `cat ${fx.sharedSecret}/secret.txt 2>/dev/null && echo secret-readable || echo secret-unreadable`,
    `cat ${join(fx.home, 'secret-home.txt')} 2>/dev/null && echo home-secret-readable || echo home-secret-unreadable`,
    `echo x > ${fx.shared}/new.txt 2>/dev/null && echo wrote-readonly || echo readonly-refused`,
  ].join('; ')
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /shared-read/)
  assert.match(result.stdout, /home-shared/)
  assert.match(result.stdout, /wrote-grant/)
  assert.match(result.stdout, /wrote-home-grant/)
  assert.match(result.stdout, /secret-unreadable/)
  assert.match(result.stdout, /home-secret-unreadable/)
  assert.match(result.stdout, /readonly-refused/)
  assert.equal(readFileSync(join(fx.sharedWrite, 'made.txt'), 'utf-8'), 'made\n')
})

test('grants are refused inside the project, inside another agent state, over read-only profile dirs and over the config', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.home, '.codex'), { recursive: true })
  mkdirSync(join(fx.xdg, 'opencode'), { recursive: true })

  fx.writeConfig({ version: 1, agents: { claude: { grants: { read: [join(fx.project, 'src')] } } } })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /grants\.read .* overlaps the project/)

  fx.writeConfig({ version: 1, agents: { claude: { grants: { read: [join(fx.home, '.codex')] } } } })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /another agent|inside codex's state/)
  assert.match(result.stderr, /\.codex/)

  fx.writeConfig({ version: 1, agents: { codex: { grants: { read: [join(fx.home, '.codex')] } } } })
  result = fx.run(['run', '--headless', '--agent', 'codex', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)

  fx.writeConfig({ version: 1, agents: { opencode: { grants: { write: [join(fx.xdg, 'opencode')] } } } })
  result = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /read-only/)

  fx.writeConfig({ version: 1, agents: { claude: { grants: { read: [fx.configDir] } } } })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /configuration directory/)
})

test('the user config file itself is invisible inside the sandbox, by XDG and by home fallback alike', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { preset: 'review' } } })
  fx.writeProject({ version: 1 })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c',
    `if [ -e ${fx.configFile} ]; then echo config-visible; else echo config-absent; fi; cat ${fx.configFile} 2>/dev/null || echo config-unreadable`])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /config-absent/)
  assert.match(result.stdout, /config-unreadable/)

  const homeConfigDir = join(fx.home, '.config', 'vajra')
  mkdirSync(homeConfigDir, { recursive: true, mode: 0o700 })
  chmodSync(homeConfigDir, 0o700)
  writeFileSync(join(homeConfigDir, 'config.json'), JSON.stringify({ version: 1, agents: { claude: { preset: 'review' } } }), { mode: 0o600 })
  chmodSync(join(homeConfigDir, 'config.json'), 0o600)
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c',
    `if [ -e ${join(homeConfigDir, 'config.json')} ]; then echo config-visible; else echo config-absent; fi`],
    { env: { XDG_CONFIG_HOME: 'relative' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /config-absent/)
})

test('no user file: a file no looser than the defaults changes nothing, and the status line carries no config segment', { skip }, t => {
  const fx = fixture(t)
  fx.writeProject({ version: 1, env: { mode: 'filtered' } })
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo ran'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ran\n')
  assert.doesNotMatch(result.stderr, /config:/)
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json/)
})

test('a default-only user file names itself config: default in the status line', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { preset: 'review' } })
  fx.writeProject({ version: 1 })
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /config: default/)
})

test('user git commit opt-in applies only where the project file is silent, and linked worktrees refuse as today', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, '.git'), { recursive: true })
  writeFileSync(join(fx.project, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fx.writeConfig({ version: 1, agents: { claude: { git: 'commit' } } })
  fx.writeProject({ version: 1 })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /commit-wrote/)

  rmSync(join(fx.project, '.git', 'session-marker'), { force: true })
  fx.writeProject({ version: 1, git: 'read-only' })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused'])
  assert.match(result.stdout, /commit-refused/)

  rmSync(join(fx.project, '.git'), { recursive: true, force: true })
  writeFileSync(join(fx.project, '.git'), `gitdir: ${join(fx.root, 'elsewhere-git')}\n`)
  fx.writeProject({ version: 1 })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /git commit mode/)
})

test('git precedence: an imported commit opt-in applies as given over a user read-only; the default and a silent file stay read-only', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, '.git'), { recursive: true })
  writeFileSync(join(fx.project, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fx.writeConfig({ version: 1, agents: { claude: { git: 'read-only' } } })
  const probe = ['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused']
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, env: { mode: 'filtered' }, git: 'commit' }))
  const unnamed = fx.run(probe)
  assert.equal(unnamed.status, 0, unnamed.stderr)
  assert.match(unnamed.stdout, /commit-refused/, 'a file nobody named is never read')
  assert.doesNotMatch(unnamed.stderr, /vajra trust/)
  const named = fx.run(['run', '--headless', '--policy', '.vajra.json', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused'])
  assert.equal(named.status, 0, named.stderr)
  assert.match(named.stdout, /commit-wrote/, 'naming the file is the consent to its git mode')
  rmSync(join(fx.project, '.git', 'session-marker'), { force: true })
  fx.writeProject({ version: 1, env: { mode: 'filtered' } })
  const silent = fx.run(probe)
  assert.match(silent.stdout, /commit-refused/)
})

test('config set/show/unset round trip: adds, sources, atomic private file, unrelated content kept', t => {
  const fx = fixture(t)
  const set = (args) => fx.run(['config', 'set', ...args])
  const show = (agent) => fx.run(['config', 'show', ...(agent ? ['--agent', agent] : [])])

  let out = show('claude')
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /not present/)
  assert.match(out.stdout, /preset: balanced \(source: built-in\)/)
  assert.match(out.stdout, /network\.mode: restricted \(built-in default\) \(source: built-in\)/)
  assert.match(out.stdout, /network\.built-in-hosts: api\.anthropic\.com:443/)
  assert.match(out.stdout, /network\.effective-hosts: api\.anthropic\.com:443, platform\.claude\.com:443/)
  assert.match(out.stdout, /env\.mode: filtered \(source: built-in\)/)
  out = fx.run(['config', 'show', '--agent', 'claude'], { env: { MY_SECRET_VALUE: 'sentinel-value-never-printed' } })
  assert.doesNotMatch(out.stdout, /sentinel-value-never-printed/)

  assert.equal(set(['claude', 'network.mode', 'restricted']).status, 0)
  assert.equal(lstatSync(fx.configFile).mode & 0o777, 0o600)
  assert.equal(lstatSync(fx.configDir).mode & 0o777, 0o700)
  assert.equal(set(['claude', 'network.preset', 'anthropic']).status, 0)
  assert.equal(set(['claude', 'network.allow', 'registry.npmjs.org:443']).status, 0)
  assert.equal(set(['claude', 'network.allow', 'registry.npmjs.org:443']).status, 0, 'adding twice adds once')
  assert.equal(set(['claude', 'env.allow', 'WRAPPER_VAR']).status, 0)
  assert.equal(set(['claude', 'env.deny', 'DROP_ME']).status, 0)
  assert.equal(set(['codex', 'preset', 'review']).status, 0)
  assert.equal(set(['default', 'env.mode', 'filtered']).status, 0)

  const saved = JSON.parse(readFileSync(fx.configFile, 'utf-8'))
  assert.equal(saved.agents.codex.preset, 'review', 'unrelated sections are kept')
  assert.deepEqual(saved.agents.claude.network.allow, ['registry.npmjs.org:443'])
  assert.equal(saved.agents.claude.env.mode, 'filtered', 'adding an allow implies filtered')

  out = show('claude')
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /network\.mode: restricted \(source: agents\.claude\)/)
  assert.match(out.stdout, /network\.presets: anthropic \(source: agents\.claude\)/)
  assert.match(out.stdout, /env\.allow: WRAPPER_VAR/)
  assert.match(out.stdout, /env\.deny: DROP_ME/)
  assert.match(out.stdout, /preset: balanced \(source: built-in\)/)

  out = show('codex')
  assert.match(out.stdout, /agent: codex/)
  out = show('agy')
  assert.equal(out.status, 125, out.stderr)
  assert.match(out.stderr, /expected claude, opencode, codex, or default/)
  out = show()
  assert.match(out.stdout, /agent: \(default\)/)
  assert.match(out.stdout, /env\.mode: filtered \(source: default\)/)

  assert.equal(set(['claude', 'grants.read', fx.shared]).status, 0)
  out = show('claude')
  assert.match(out.stdout, new RegExp(`grants\\.read: ${fx.shared.replaceAll('/', '\\/')} \\(source: agents\\.claude\\)`))

  assert.equal(fx.run(['config', 'unset', 'claude', 'network.allow', 'registry.npmjs.org:443']).status, 0)
  const before = readFileSync(fx.configFile, 'utf-8')
  const refused = fx.run(['config', 'unset', 'claude', 'network.allow', 'registry.npmjs.org:443'])
  assert.equal(refused.status, 125, refused.stderr)
  assert.equal(readFileSync(fx.configFile, 'utf-8'), before)
  assert.equal(fx.run(['config', 'unset', 'claude', 'env.deny']).status, 0)
  assert.equal(fx.run(['config', 'unset', 'codex', 'preset']).status, 0)
  out = show('codex')
  assert.match(out.stdout, /preset: balanced \(source: built-in\)/)
})

test('config set refuses agy and antigravity sections: they are not known agents', t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { agy: { preset: 'balanced' } } })
  const before = readFileSync(fx.configFile, 'utf-8')
  for (const section of ['agy', 'antigravity']) {
    const result = fx.run(['config', 'set', section, 'preset', 'review'])
    assert.equal(result.status, 125, `${section}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /expected default, claude, opencode or codex/)
  }
  assert.equal(readFileSync(fx.configFile, 'utf-8'), before, 'a refused set leaves the file untouched')
})

test('config set refuses off-whitelist keys, bad values and symlinks, leaving the file untouched', t => {
  const fx = fixture(t)
  const set = (args) => fx.run(['config', 'set', ...args])
  assert.equal(set(['claude', 'network.mode', 'restricted']).status, 0)
  const before = readFileSync(fx.configFile, 'utf-8')
  for (const args of [
    ['claude', 'bogus.key', 'x'],
    ['claude', 'preset', 'wide'],
    ['claude', 'network.mode', 'sometimes'],
    ['claude', 'network.allow', 'EXAMPLE.com:443'],
    ['claude', 'network.allow', 'example.com:80'],
    ['claude', 'network.preset', 'nope'],
    ['claude', 'env.allow', 'not a name'],
    ['claude', 'grants.read', 'relative/path'],
    ['claude', 'grants.read', join(fx.root, 'no-such-place')],
    ['claude', 'grants.write', fx.home],
    ['gemini', 'preset', 'review'],
  ]) {
    const result = set(args)
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.equal(readFileSync(fx.configFile, 'utf-8'), before, `${args.join(' ')} changed the file`)
  }
  assert.equal(set(['claude', 'network.allow', 'registry.npmjs.org:443']).status, 0)
  const withAllow = readFileSync(fx.configFile, 'utf-8')
  assert.equal(set(['claude', 'network.mode', 'open']).status, 125)
  assert.equal(readFileSync(fx.configFile, 'utf-8'), withAllow)

  // A symlink at the config path is never followed or replaced through.
  rmSync(fx.configFile)
  const target = join(fx.root, 'real-config.json')
  writeFileSync(target, '{"version":1}\n')
  symlinkSync(target, fx.configFile)
  const linked = set(['claude', 'preset', 'review'])
  assert.equal(linked.status, 125, linked.stderr)
  assert.match(linked.stderr, /symbolic link/)
  assert.equal(readFileSync(target, 'utf-8'), '{"version":1}\n')
})

test('config unset on a missing file refuses with 125', t => {
  const fx = fixture(t)
  const result = fx.run(['config', 'unset', 'claude', 'preset'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /no configuration file/)
  assert.equal(existsSync(fx.configFile), false)
})

test('config path prints the XDG path, and the home fallback when XDG is relative', t => {
  const fx = fixture(t)
  let result = fx.run(['config', 'path'])
  assert.equal(result.stdout.trim(), fx.configFile)
  result = fx.run(['config', 'path'], { env: { XDG_CONFIG_HOME: 'relative' } })
  assert.equal(result.stdout.trim(), join(fx.home, '.config', 'vajra', 'config.json'))
})

test('doctor prints one Config row: not present, valid, and the refusal reason', t => {
  const fx = fixture(t)
  let result = fx.run(['doctor'])
  assert.match(result.stdout, new RegExp(`Config\\s+${fx.configFile.replaceAll('/', '\\/')} not present`))
  fx.writeConfig({ version: 1, agents: { claude: { preset: 'review' } } })
  result = fx.run(['doctor'])
  assert.match(result.stdout, new RegExp(`Config\\s+${fx.configFile.replaceAll('/', '\\/')} valid`))
  fx.writeConfig({ version: 1, agents: { claude: { preset: 'wide' } } })
  result = fx.run(['doctor'])
  assert.match(result.stdout, /Config .*preset/)
  assert.equal(result.status, 1, 'a config that startup would refuse is a doctor failure')
})
