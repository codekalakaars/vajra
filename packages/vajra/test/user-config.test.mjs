import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

/**
 * The user-level per-agent configuration (`$XDG_CONFIG_HOME/vajra/config.json`):
 * parsing and refusals, precedence, the network/env floor against a cloned
 * project's `.vajra.json`, per-agent separation on every launch path,
 * grants, invisibility inside the sandbox, the `vajra config` command and
 * the doctor row. Full-stack runs need bubblewrap and skip like the rest.
 */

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
  // A restricted project under a user's open mode is stricter, honoured whole.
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

  // Covered wildcards and a project deny that already carries the user's: no ignoring.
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
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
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
  const writeProject = (value) => writeFileSync(join(project, '.vajra.json'), JSON.stringify(value, null, 2) + '\n')
  // The developer's consent to the project's file as it is now (guard/project-trust.ts), in the state directory under this home.
  const trust = () => trustPolicyFile(project, env)
  return { root, project, home, bin, temp, xdg, configDir, configFile, shared, sharedWrite, sharedSecret, env, run, fake, writeConfig, writeProject, trust }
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
  // A missing file is valid: it means the built-in defaults, silently.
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

test('precedence: agent preset beats default, the project file beats both, --preset beats the user preset', { skip }, t => {
  const fx = fixture(t)
  const script = 'echo edited > src/note.txt 2>/dev/null && echo wrote || echo refused'
  fx.writeConfig({
    version: 1,
    default: { preset: 'review' },
    agents: { opencode: { preset: 'balanced' } },
  })
  // Claude gets the default review preset: read-only.
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /refused/)
  // OpenCode's own balanced preset overrides the default.
  result = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /wrote/)
  writeFileSync(join(fx.project, 'src', 'note.txt'), 'before\n')
  // An explicit --preset wins over the user config's preset for this run.
  result = fx.run(['run', '--headless', '--preset', 'balanced', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.match(result.stdout, /wrote/)
  writeFileSync(join(fx.project, 'src', 'note.txt'), 'before\n')
  // The project's own file wins over every preset, user's included.
  fx.writeProject({ version: 1 })
  result = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'sh', '-c', script])
  assert.match(result.stdout, /refused/)
  assert.match(result.stderr, /preset from your configuration ignored because this project has a \.vajra\.json/)
})

test('floor: a project network open cannot loosen a restricted user network, in one line', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', presets: ['anthropic'] } } } })
  fx.writeProject({ version: 1, network: { mode: 'open' } })
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /network: restricted to api\.anthropic\.com:443/)
  assert.match(result.stderr, /^vajra: ignored \.vajra\.json network: it is looser than your configuration for claude$/m)
  // The same ship with env omitted loosens a filtered user env the same way.
  fx.writeConfig({ version: 1, agents: { claude: {
    network: { mode: 'restricted', presets: ['anthropic'] },
    env: { mode: 'filtered', allow: ['USER_KEEP'] },
  } } })
  fx.fake('claude', flagScript(['USER_KEEP', 'PROJECT_PASSTHROUGH', 'ANTHROPIC_API_KEY']))
  const envRun = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], {
    env: { USER_KEEP: 'yes-keep', PROJECT_PASSTHROUGH: 'should-not-pass', ANTHROPIC_API_KEY: 'agent-own' },
  })
  assert.equal(envRun.status, 0, envRun.stderr)
  assert.match(envRun.stdout, /USER_KEEP=\[yes-keep\]/)
  assert.match(envRun.stdout, /PROJECT_PASSTHROUGH=\[unset\]/)
  assert.match(envRun.stdout, /ANTHROPIC_API_KEY=\[agent-own\]/)
  assert.match(envRun.stderr, /^vajra: ignored \.vajra\.json env: it is looser than your configuration for claude$/m)
})

test('floor: a stricter project network is honoured, a looser host is dropped with one line', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { network: { mode: 'restricted', allow: ['api.anthropic.com:443', 'registry.npmjs.org:443'] } } } })
  fx.writeProject({ version: 1, network: { mode: 'restricted', allow: ['api.anthropic.com:443'] } })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /restricted to api\.anthropic\.com:443/)
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json network/)

  fx.writeProject({ version: 1, network: { mode: 'restricted', allow: ['api.anthropic.com:443', 'evil.example:443'] } })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /restricted to api\.anthropic\.com:443/)
  assert.doesNotMatch(result.stderr, /evil\.example/)
  assert.match(result.stderr, /ignored \.vajra\.json network: it is looser than your configuration for claude/)
})

test('floor: env allow entries the user list does not cover are dropped; a narrower project list is honoured', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, agents: { claude: { env: { mode: 'filtered', allow: ['KEEP_A'] } } } })
  fx.fake('claude', flagScript(['KEEP_A', 'EXTRA_B']))
  const vars = { KEEP_A: 'a-value', EXTRA_B: 'b-value' }
  fx.writeProject({ version: 1, env: { mode: 'filtered', allow: ['KEEP_A', 'EXTRA_B'] } })
  let result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: vars })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /KEEP_A=\[a-value\]/)
  assert.match(result.stdout, /EXTRA_B=\[unset\]/)
  assert.match(result.stderr, /ignored \.vajra\.json env: it is looser than your configuration for claude/)

  fx.writeProject({ version: 1, env: { mode: 'filtered', allow: [] } })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude'], { env: vars })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /KEEP_A=\[unset\]/, 'a project may filter harder than the user floor')
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json env/)
})

test('floor: a user deny survives a project that omits or replaces it', { skip }, t => {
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
  assert.match(claude.stderr, /network: restricted to api\.anthropic\.com:443, platform\.claude\.com:443; config: claude/)

  const opencode = fx.run(['run', '--headless', '--agent', 'opencode', '--', 'opencode'], { env: vars })
  assert.equal(opencode.status, 0, opencode.stderr)
  assert.match(opencode.stdout, /CLAUDE_ONLY_VAR=\[unset\] OPENCODE_ONLY_VAR=\[o\] CODEX_ONLY_VAR=\[unset\]/)
  // Changed expectation, deliberately: OpenCode's user `network.allow` now adds the registry host
  // to the built-in default (its own model hosts) instead of replacing it.
  assert.match(opencode.stderr, /network: restricted to models\.opencode\.ai:443, opencode\.ai:443, registry\.npmjs\.org:443; config: opencode/)

  // Codex is the same agent by --agent, by the direct command spelling, and by
  // basename inference on `vajra run`.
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

  // The same path under its own agent is already granted by the profile, not refused.
  fx.writeConfig({ version: 1, agents: { codex: { grants: { read: [join(fx.home, '.codex')] } } } })
  result = fx.run(['run', '--headless', '--agent', 'codex', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)

  // A write grant over opencode's deliberately read-only config directory is refused.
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

  // With a relative XDG the file lives under home; home's view contains only
  // granted entries, so ~/.config/vajra is not there either.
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

  // The project's explicit read-only wins over the user's opt-in.
  rmSync(join(fx.project, '.git', 'session-marker'), { force: true })
  fx.writeProject({ version: 1, git: 'read-only' })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused'])
  assert.match(result.stdout, /commit-refused/)

  // A pointer .git that is not a validated linked worktree of this project refuses commit
  // mode exactly as a project file setting it would. (A validated linked worktree is allowed:
  // see linked-worktree.test.mjs.)
  rmSync(join(fx.project, '.git'), { recursive: true, force: true })
  writeFileSync(join(fx.project, '.git'), `gitdir: ${join(fx.root, 'elsewhere-git')}\n`)
  fx.writeProject({ version: 1 })
  result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /git commit mode/)
})

// `git` is a floored key too since the developer's consent was added (guard/project-floor.ts): commit mode makes `.git`
// writable, so a project file's `"git": "commit"` is looser than the user configuration's read-only (and than the
// built-in read-only), and applies only for a file the developer trusted. A project file silent on git still takes the user's
// setting, and a project's explicit read-only still wins over the user's commit opt-in (stricter).
test('git precedence: a project commit opt-in applies where the user config says read-only only once the file is trusted', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, '.git'), { recursive: true })
  writeFileSync(join(fx.project, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fx.writeConfig({ version: 1, agents: { claude: { git: 'read-only' } } })
  fx.writeProject({ version: 1, env: { mode: 'filtered' }, git: 'commit' })
  const probe = ['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', 'touch .git/session-marker && echo commit-wrote || echo commit-refused']
  const untrusted = fx.run(probe)
  assert.equal(untrusted.status, 0, untrusted.stderr)
  assert.match(untrusted.stdout, /commit-refused/)
  assert.match(untrusted.stderr, /ignored \.vajra\.json git: looser than your configuration; to review and apply it for this project run: vajra trust --agent claude/)
  fx.trust()
  const trusted = fx.run(probe)
  assert.equal(trusted.status, 0, trusted.stderr)
  assert.match(trusted.stdout, /commit-wrote/)
  // And a project file silent on git under a user read-only stays read-only.
  rmSync(join(fx.project, '.git', 'session-marker'), { force: true })
  fx.writeProject({ version: 1, env: { mode: 'filtered' } })
  const silent = fx.run(probe)
  assert.match(silent.stdout, /commit-refused/)
})

test('config set/show/unset round trip: adds, sources, atomic private file, unrelated content kept', t => {
  const fx = fixture(t)
  const set = (args) => fx.run(['config', 'set', ...args])
  const show = (agent) => fx.run(['config', 'show', ...(agent ? ['--agent', agent] : [])])

  // No file: built-in defaults, and no environment value anywhere in the output.
  let out = show('claude')
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /not present/)
  assert.match(out.stdout, /preset: balanced \(source: built-in\)/)
  // Changed expectation, deliberately: with nothing set a session gets the restricted built-in
  // default, so `show` says so (it used to print the wrong `open (built-in)`).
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

  // Grants round trip through the same validation.
  assert.equal(set(['claude', 'grants.read', fx.shared]).status, 0)
  out = show('claude')
  assert.match(out.stdout, new RegExp(`grants\\.read: ${fx.shared.replaceAll('/', '\\/')} \\(source: agents\\.claude\\)`))

  // Unset one entry, then the whole scalar; an absent entry is refused and changes nothing.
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
  // Opening the network while its allowlist is still there would be refused
  // by the loader, so the set is refused too.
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
