import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentRules, commandFor, helperSignIn, installed, isAction, isDefault, isOlder, isTool, joinPaths, latestVersion, npmPrefix, readDefaults, readProviders, readRules, readVersion, riskOf, riskOfChange, shownProgram, withAgents, withLatest } from '../dist/main/tools.js'

function setUp(t) {
  const root = mkdtempSync(join(tmpdir(), 'vd-tools-'))
  t.after(() => { chmodSync(join(root), 0o755); rmSync(root, { recursive: true, force: true }) })
  const program = (path, body) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  return { root, program }
}

test('a version is read from what each tool prints, and from nothing else', () => {
  assert.equal(readVersion('2.1.358 (Claude Code)\n'), '2.1.358')
  assert.equal(readVersion('opencode v2.6.7\n'), '2.6.7')
  assert.equal(readVersion('codex-cli 0.180.0\n'), '0.180.0')
  assert.equal(readVersion('0.0.4-rc.1'), '0.0.4-rc.1')
  assert.equal(readVersion('command not found'), null)
  assert.equal(readVersion('listening on 127.0.0.1'), null)
})

test('older, current, and what cannot be ranked', () => {
  assert.equal(isOlder('0.0.2', '0.0.3'), true)
  assert.equal(isOlder('0.9.0', '0.10.0'), true)
  assert.equal(isOlder('0.0.3', '0.0.3'), false)
  assert.equal(isOlder('0.0.3-rc.1', '0.0.3'), true)
  assert.equal(isOlder('2.6.7', '1.19.6'), null, 'newer than the registry: it comes from elsewhere')
  assert.equal(withLatest({ version: null }, '1.0.0').outdated, null)
  assert.equal(withLatest({ version: '1.0.0' }, null).outdated, null)
})

test('only the known tools and actions are accepted', () => {
  assert.ok(isTool('codex') && isAction('update'))
  for (const bad of ['bash', 'toString', '../claude', null, 7, ['claude']]) assert.ok(!isTool(bad) && !isAction(bad))
})

test('a copy npm installed is updated with the npm beside it, in the same place', async t => {
  const { root, program } = setUp(t)
  const real = program(join(root, 'lib/node_modules/@openai/codex/bin/codex.js'), '')
  const npm = program(join(root, 'bin/npm'), '')
  symlinkSync(real, join(root, 'bin/codex'))
  assert.equal(npmPrefix('codex', join(root, 'bin/codex')), root)
  assert.equal(npmPrefix('claude', join(root, 'bin/codex')), null)
  assert.deepEqual(await commandFor('codex', 'update', { PATH: join(root, 'bin') }), {
    file: npm, args: ['install', '-g', '--prefix', root, '@openai/codex@latest'], text: `npm install -g --prefix ${root} @openai/codex@latest`, lock: 'npm',
  })
})

test('nothing in a folder agents work in is run, wherever PATH or a link leads there', async t => {
  const { root, program } = setUp(t)
  const [project, bin, link] = [join(root, 'project'), join(root, 'project/bin'), join(root, 'link')]
  const ran = join(root, 'ran')
  for (const name of ['codex', 'npm', 'brew', 'mise']) program(join(bin, name), `echo ${name} >> '${ran}'; echo 9.9.9`)
  mkdirSync(link)
  for (const name of ['codex', 'npm']) symlinkSync(join(bin, name), join(link, name))
  for (const PATH of [bin, link]) {
    assert.equal((await installed('codex', { PATH }, root, [project])).path, null)
    for (const action of ['install', 'update', 'login']) assert.ok('manual' in await commandFor('codex', action, { PATH }, [project]), `${PATH} ${action}`)
  }
  assert.throws(() => readFileSync(ran), /ENOENT/)
  const own = program(join(root, 'own/codex'), 'echo 1.2.3')
  assert.equal((await installed('codex', { PATH: `${link}:${bin}:${dirname(own)}` }, root, [project])).path, own)
  assert.equal(shownProgram(join(link, 'npm')), `${join(link, 'npm')}, which is ${join(bin, 'npm')}`)
})

test('any other copy is updated by its own updater, and Vajra has none', async t => {
  const { root, program } = setUp(t)
  const claude = program(join(root, 'claude'), '')
  program(join(root, 'vajra'), '')
  const env = { PATH: root }
  assert.deepEqual(await commandFor('claude', 'update', env), { file: claude, args: ['update'], text: 'claude update', lock: 'claude' })
  assert.deepEqual((await commandFor('claude', 'login', env)).args, ['auth', 'login'])
  assert.match((await commandFor('vajra', 'update', env)).manual, /not installed with npm/)
  assert.match((await commandFor('vajra', 'login', env)).manual, /no sign-in/)
  assert.match((await commandFor('claude', 'install', env)).manual, /already installed/)
  assert.match((await commandFor('codex', 'update', env)).manual, /not installed/)
  assert.match((await commandFor('codex', 'install', env)).manual, /npm was not found/)
})

test('a missing tool is installed where npm puts programs, and never with sudo', { skip: process.getuid() === 0 }, async t => {
  const { root, program } = setUp(t)
  const prefix = join(root, 'prefix')
  const modules = join(prefix, 'lib', 'node_modules')
  mkdirSync(modules, { recursive: true })
  const npm = program(join(root, 'npm'), `printf '%s\\n' '${prefix}'`)
  assert.deepEqual(await commandFor('vajra', 'install', { PATH: root }), {
    file: npm, args: ['install', '-g', '--prefix', prefix, '@codekalakaars/vajra@latest'], text: `npm install -g --prefix ${prefix} @codekalakaars/vajra@latest`, lock: 'npm',
  })
  chmodSync(modules, 0o555)
  const refused = await commandFor('vajra', 'install', { PATH: root })
  chmodSync(modules, 0o755)
  assert.match(refused.manual, /sudo npm install -g @codekalakaars\/vajra@latest/)
})

test('signed in is said only when the tool says so, and nothing else it prints is kept', async t => {
  const { root, program } = setUp(t)
  const env = { PATH: root }
  const say = (version, status, code = 0) => `[ "$1" = --version ] && { printf '%s\\n' '${version}'; exit 0; }\nprintf '%s\\n' '${status}'\nexit ${code}`
  program(join(root, 'claude'), say('2.0.0 (Claude Code)', '{"loggedIn": true, "email": "someone@example.com"}'))
  const claude = await installed('claude', env, root)
  assert.deepEqual([claude.version, claude.signedIn], ['2.0.0', true])
  assert.ok(!JSON.stringify(claude).includes('someone'))
  program(join(root, 'codex'), say('codex-cli 1.0.0', 'Not logged in', 1))
  assert.equal((await installed('codex', env, root)).signedIn, false)
  program(join(root, 'codex'), say('codex-cli 1.0.0', 'unknown command', 2))
  assert.equal((await installed('codex', env, root)).signedIn, null)
  assert.deepEqual([(await installed('opencode', env, root)).path, (await installed('opencode', env, root)).version], [null, null])
})

test('OpenCode is signed in when a provider is connected, and shows its name but no account or key', async t => {
  const { root, program } = setUp(t)
  const list = [
    { id: 'go', name: 'OpenCode Go', connections: [{ type: 'credential', method: 'key', label: 'someone@example.com' }] },
    { id: 'a', name: 'Odd\u001b[31m\nname', connections: [{ type: 'surprise', label: 'sk-123' }] },
    { id: 'x', name: 'Not connected', connections: [] },
  ]
  const shown = [{ name: 'OpenCode Go', how: 'API key' }, { name: 'Odd name', how: null }]
  assert.deepEqual(readProviders(JSON.stringify(list)), shown)
  assert.deepEqual(readProviders('[]'), [])
  assert.equal(readProviders('{"error":"x"}'), null)
  assert.equal(readProviders('unknown flag'), null)
  const answer = text => { writeFileSync(join(root, 'list.json'), text); program(join(root, 'opencode'), `[ "$1" = --version ] && { echo 'opencode v2.6.7'; exit 0; }\necho 'a warning' >&2\n/bin/cat '${root}/list.json'`) }
  answer(JSON.stringify(list))
  const state = await installed('opencode', { PATH: root }, root)
  assert.deepEqual([state.signedIn, state.providers], [true, shown])
  assert.ok(!/someone|sk-123/.test(JSON.stringify(state)))
  answer('[]')
  assert.equal((await installed('opencode', { PATH: root }, root)).signedIn, null)
})

test('the latest version comes from npm, and a failure is no version', async () => {
  let asked
  const answer = body => async url => { asked = url; return { ok: true, json: async () => body } }
  assert.equal(await latestVersion('claude', answer({ latest: '2.1.0' })), '2.1.0')
  assert.equal(asked, 'https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags')
  assert.equal(await latestVersion('claude', answer({ latest: '<b>x</b>' })), null)
  assert.equal(await latestVersion('claude', async () => ({ ok: false })), null)
  assert.equal(await latestVersion('claude', async () => { throw new Error('offline') }), null)
})

test('a copy from pnpm, bun, yarn, Volta, mise or Homebrew is updated with that manager', async t => {
  const { root, program } = setUp(t)
  const pkg = '@anthropic-ai/claude-code@latest'

  const pnpm = program(join(root, 'pnpm-bin/pnpm'), '')
  const pnpmTool = program(join(root, 'pnpm-home/.local/share/pnpm/claude'), '')
  assert.deepEqual(await commandFor('claude', 'update', { PATH: `${dirname(pnpmTool)}:${dirname(pnpm)}` }), {
    file: pnpm, args: ['add', '-g', pkg], text: `pnpm add -g ${pkg}`, lock: 'pnpm',
  })

  const bun = program(join(root, 'bun-bin/bun'), '')
  const bunTool = program(join(root, 'bun-home/.bun/bin/claude'), '')
  assert.deepEqual(await commandFor('claude', 'update', { PATH: `${dirname(bunTool)}:${dirname(bun)}` }), {
    file: bun, args: ['i', '-g', pkg], text: `bun i -g ${pkg}`, lock: 'bun',
  })

  const yarn = program(join(root, 'yarn-bin/yarn'), '')
  const yarnReal = program(join(root, 'yarn-home/yarn/global/node_modules/@anthropic-ai/claude-code/cli.js'), '')
  symlinkSync(yarnReal, join(root, 'yarn-bin/claude'))
  assert.deepEqual(await commandFor('claude', 'update', { PATH: join(root, 'yarn-bin') }), {
    file: yarn, args: ['global', 'add', pkg], text: `yarn global add ${pkg}`, lock: 'yarn',
  })

  const voltaHome = join(root, 'volta-home')
  const volta = program(join(voltaHome, 'bin/volta'), '')
  program(join(voltaHome, 'bin/claude'), '')
  mkdirSync(join(voltaHome, 'tools/image/packages/@anthropic-ai/claude-code'), { recursive: true })
  assert.deepEqual(await commandFor('claude', 'update', { PATH: join(voltaHome, 'bin') }), {
    file: volta, args: ['install', pkg], text: `volta install ${pkg}`, lock: 'volta',
  })

  const brewPrefix = join(root, 'brew')
  const brew = program(join(brewPrefix, 'bin/brew'), `printf '%s\\n' '${brewPrefix}'`)
  const brewReal = program(join(brewPrefix, 'Cellar/claude/1.2.3/bin/claude'), '')
  mkdirSync(join(root, 'brew-bin'), { recursive: true })
  symlinkSync(brewReal, join(root, 'brew-bin/claude'))
  assert.deepEqual(await commandFor('claude', 'update', { PATH: join(root, 'brew-bin') }), {
    file: brew, args: ['upgrade', 'claude'], text: 'brew upgrade claude', lock: 'brew',
  })

  const caskPrefix = join(root, 'brew-cask')
  const caskBrew = program(join(caskPrefix, 'bin/brew'), `printf '%s\\n' '${caskPrefix}'`)
  const caskReal = program(join(caskPrefix, 'Caskroom/claude-code/1.0.0/bin/claude'), '')
  mkdirSync(join(root, 'cask-bin'), { recursive: true })
  symlinkSync(caskReal, join(root, 'cask-bin/claude'))
  assert.deepEqual(await commandFor('claude', 'update', { PATH: join(root, 'cask-bin') }), {
    file: caskBrew, args: ['upgrade', '--cask', 'claude-code'], text: 'brew upgrade --cask claude-code', lock: 'brew',
  })

  const miseBin = join(root, 'mise-bin')
  const mise = program(join(miseBin, 'mise'), '')
  const miseTool = program(join(root, 'mise-home/mise/installs/claude/1.0.0/claude'), '')
  assert.deepEqual(await commandFor('claude', 'update', { PATH: `${dirname(miseTool)}:${miseBin}` }), {
    file: mise, args: ['upgrade', 'claude'], text: 'mise upgrade claude', lock: 'mise',
  })
  const renamed = program(join(root, 'mise-home/mise/installs/npm-anthropic-ai-claude-code/1.0.0/claude'), '')
  assert.match((await commandFor('claude', 'update', { PATH: `${dirname(renamed)}:${miseBin}` })).manual, /under another name/)
})

test('a package manager path that needs an administrator, or a missing manager, shows the command', { skip: process.getuid() === 0 }, async t => {
  const { root, program } = setUp(t)
  const pnpm = program(join(root, 'pnpm-bin/pnpm'), '')
  const place = join(root, 'admin/.local/share/pnpm')
  const tool = program(join(place, 'claude'), '')
  chmodSync(place, 0o555)
  try {
    const refused = await commandFor('claude', 'update', { PATH: `${dirname(tool)}:${dirname(pnpm)}` })
    assert.match(refused.manual, /only an administrator can change/)
    assert.match(refused.manual, /pnpm add -g @anthropic-ai\/claude-code@latest/)
  } finally {
    chmodSync(place, 0o755)
  }
  const missing = await commandFor('claude', 'update', { PATH: dirname(tool) })
  assert.match(missing.manual, /pnpm was not found/)
  assert.match(missing.manual, /pnpm add -g @anthropic-ai\/claude-code@latest/)
})

test('OpenCode 2.x comes from @opencode/cli and 1.x from opencode-ai', async t => {
  const { root, program } = setUp(t)
  const asked = []
  const answer = async url => { asked.push(url); return { ok: true, json: async () => ({ latest: '3.0.0' }) } }
  await latestVersion('opencode', answer)
  await latestVersion('opencode', answer, { version: '1.19.6' })
  await latestVersion('opencode', answer, { version: '2.0.0' })
  await latestVersion('opencode', answer, { version: '1.19.6', path: '/opt/lib/node_modules/@opencode/cli/bin/opencode' })
  assert.deepEqual(asked.map(url => url.split('/-/package/')[1]), [
    '@opencode/cli/dist-tags',
    'opencode-ai/dist-tags',
    '@opencode/cli/dist-tags',
    '@opencode/cli/dist-tags',
  ])

  const prefix = join(root, 'prefix')
  mkdirSync(join(prefix, 'lib', 'node_modules'), { recursive: true })
  const npm = program(join(root, 'npm'), `printf '%s\\n' '${prefix}'`)
  assert.deepEqual(await commandFor('opencode', 'install', { PATH: root }), {
    file: npm, args: ['install', '-g', '--prefix', prefix, '@opencode/cli@latest'], text: `npm install -g --prefix ${prefix} @opencode/cli@latest`, lock: 'npm',
  })

  const oldPrefix = join(root, 'old')
  const oldReal = program(join(oldPrefix, 'lib/node_modules/opencode-ai/bin/opencode.js'), "printf 'opencode v1.19.6\\n'")
  const oldNpm = program(join(oldPrefix, 'bin/npm'), '')
  symlinkSync(oldReal, join(oldPrefix, 'bin/opencode'))
  assert.deepEqual(await commandFor('opencode', 'update', { PATH: join(oldPrefix, 'bin') }), {
    file: oldNpm, args: ['install', '-g', '--prefix', oldPrefix, 'opencode-ai@latest'], text: `npm install -g --prefix ${oldPrefix} opencode-ai@latest`, lock: 'npm',
  })

  const newPrefix = join(root, 'new')
  const newReal = program(join(newPrefix, 'lib/node_modules/@opencode/cli/bin/opencode.js'), "printf 'opencode v1.19.6\\n'")
  const newNpm = program(join(newPrefix, 'bin/npm'), '')
  symlinkSync(newReal, join(newPrefix, 'bin/opencode'))
  assert.deepEqual(await commandFor('opencode', 'update', { PATH: join(newPrefix, 'bin') }), {
    file: newNpm, args: ['install', '-g', '--prefix', newPrefix, '@opencode/cli@latest'], text: `npm install -g --prefix ${newPrefix} @opencode/cli@latest`, lock: 'npm',
  })

  const own = program(join(root, 'own/opencode'), "printf 'opencode v1.19.6\\n'")
  assert.deepEqual(await commandFor('opencode', 'update', { PATH: dirname(own) }), {
    file: own, args: ['upgrade'], text: 'opencode upgrade', lock: 'opencode',
  })
})

test('the defaults shown are the ones for every project, and only known values are taken', () => {
  const rows = readDefaults(JSON.stringify({ settings: [
    { name: 'network', layers: { builtIn: 'restricted', global: 'open', project: 'restricted' } },
    { name: 'clipboardImages', layers: { builtIn: false } },
    { name: 'env', layers: { builtIn: 'surprise' } },
    { name: 'git', layers: { builtIn: 'read-only' } },
  ] }))
  assert.deepEqual(rows.map(row => [row.name, row.value]), [['network', 'open'], ['clipboardImages', 'off']])
  assert.deepEqual(rows.map(row => row.risk), [riskOf('network', 'open'), null], 'a loosened default says what it gives up')
  assert.equal(readDefaults('not json'), null)
  assert.ok(isDefault('network', 'open'))
  assert.ok(!isDefault('git', 'commit') && !isDefault('network', '--project') && !isDefault('toString', 'open'))
})

test('an agent whose own section or preset differs from the defaults is named', async t => {
  const { root, program } = setUp(t)
  const shown = (preset, env) => `config: x\npreset: ${preset} (source: default)\ntracing: exec (source: built-in)\nclipboardImages: off (source: built-in)\nnetwork.mode: restricted (built-in default) (source: built-in)\nenv.mode: ${env} (source: built-in)\noverload.enabled: false (source: claude)\n`
  const review = readRules(shown('review', 'passthrough'))
  assert.deepEqual(review, { preset: 'review', values: { network: 'restricted', env: 'passthrough', clipboardImages: 'off', tracing: 'exec', overloadGuard: 'off' } })
  assert.equal(readRules('preset: review (source: x)\n'), null, 'half an answer is none')
  assert.equal(readRules(shown('review', 'something-new')), null)
  assert.equal(readRules('vajra: refusing'), null)
  const row = (name, value, own = null) => ({ name, label: name, about: '', values: [], value, risk: null, own, inherited: value })
  const rules = [{ name: 'Claude Code', rules: review }, { name: 'Codex', rules: review }, { name: 'Shell', rules: readRules(shown('balanced', 'filtered')) }]
  const rows = withAgents([row('env', 'filtered'), row('network', 'restricted'), row('env', 'filtered', 'filtered')], rules)
  assert.deepEqual(rows.map(one => one.usual.map(two => [two.agents, two.value, two.risk !== null])), [[[['Claude Code', 'Codex'], 'passthrough', true]], [], [[['Claude Code', 'Codex'], 'passthrough', true]]])
  // Taking the project's own "filtered" away loosens it for those two.
  assert.match(riskOfChange(rows[2], null), /^Claude Code, Codex: .*secrets included/)
  assert.deepEqual([riskOfChange(rows[0], null), riskOfChange(rows[1], null), riskOfChange(rows[2], 'filtered')], [null, null, null])
  assert.match(riskOfChange(rows[0], 'passthrough'), /secrets included/)
  assert.match(riskOfChange({ ...row('env', 'passthrough', 'filtered'), value: 'filtered', inherited: 'passthrough', usual: [] }, null), /secrets included/)
  const vajra = program(join(root, 'vajra'), `cat <<END\n${shown('$4', 'filtered')}END`)
  assert.deepEqual([(await agentRules(vajra, {}, root, 'shell')).preset, (await agentRules(vajra, {}, root, 'codex')).preset], ['default', 'codex'])
  assert.equal(await agentRules(program(join(root, 'bad'), 'echo "preset: review"; exit 125'), {}, root, 'codex'), null)
})

test('whether Codex helpers have a sign-in comes from Vajra, and an older one has none to tell of', async t => {
  const { root, program } = setUp(t)
  const vajra = text => program(join(root, 'vajra'), text)
  assert.equal(await helperSignIn(vajra('test "$*" = "helper-login --status" && echo "Codex helpers have a sign-in of their own."'), {}, root), true)
  assert.equal(await helperSignIn(vajra('echo "Codex helpers have no sign-in yet."'), {}, root), false)
  assert.equal(await helperSignIn(vajra('echo "unknown command"; exit 125'), {}, root), null)
  assert.ok('manual' in await commandFor('claude', 'helper-login', { PATH: root }))
})

test('every default that loosens a session is asked about', () => {
  for (const [name, value] of [['network', 'open'], ['env', 'passthrough'], ['clipboardImages', 'on'], ['overloadGuard', 'off']]) assert.ok(riskOf(name, value), name)
  for (const [name, value] of [['network', 'restricted'], ['env', 'filtered'], ['clipboardImages', 'off'], ['overloadGuard', 'on'], ['tracing', 'off']]) assert.equal(riskOf(name, value), null, name)
})

test('paths are joined once each, in order, without relative ones', () => {
  assert.equal(joinPaths('/a:/b', '/b:.:/c:'), '/a:/b:/c')
})
