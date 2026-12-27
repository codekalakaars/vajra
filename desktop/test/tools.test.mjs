import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { commandFor, installed, isAction, isDefault, isOlder, isTool, joinPaths, latestVersion, npmPrefix, readDefaults, readVersion, riskOf, withLatest } from '../dist/main/tools.js'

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
    file: npm, args: ['install', '-g', '--prefix', root, '@openai/codex@latest'], text: 'npm install -g @openai/codex@latest',
  })
})

test('any other copy is updated by its own updater, and Vajra has none', async t => {
  const { root, program } = setUp(t)
  const claude = program(join(root, 'claude'), '')
  program(join(root, 'vajra'), '')
  const env = { PATH: root }
  assert.deepEqual(await commandFor('claude', 'update', env), { file: claude, args: ['update'], text: 'claude update' })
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
    file: npm, args: ['install', '-g', '--prefix', prefix, '@codekalakaars/vajra@latest'], text: 'npm install -g @codekalakaars/vajra@latest',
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

test('the latest version comes from npm, and a failure is no version', async () => {
  let asked
  const answer = body => async url => { asked = url; return { ok: true, json: async () => body } }
  assert.equal(await latestVersion('claude', answer({ latest: '2.1.0' })), '2.1.0')
  assert.equal(asked, 'https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags')
  assert.equal(await latestVersion('claude', answer({ latest: '<b>x</b>' })), null)
  assert.equal(await latestVersion('claude', async () => ({ ok: false })), null)
  assert.equal(await latestVersion('claude', async () => { throw new Error('offline') }), null)
})

test('the defaults shown are the ones for every project, and only known values are taken', () => {
  const rows = readDefaults(JSON.stringify({ settings: [
    { name: 'network', layers: { builtIn: 'restricted', global: 'open', project: 'restricted' } },
    { name: 'clipboardImages', layers: { builtIn: false } },
    { name: 'env', layers: { builtIn: 'surprise' } },
    { name: 'git', layers: { builtIn: 'read-only' } },
  ] }))
  assert.deepEqual(rows.map(row => [row.name, row.value]), [['network', 'open'], ['clipboardImages', 'off']])
  assert.equal(readDefaults('not json'), null)
  assert.ok(isDefault('network', 'open'))
  assert.ok(!isDefault('git', 'commit') && !isDefault('network', '--project') && !isDefault('toString', 'open'))
})

test('every default that loosens a session is asked about', () => {
  for (const [name, value] of [['network', 'open'], ['env', 'passthrough'], ['clipboardImages', 'on'], ['overloadGuard', 'off']]) assert.ok(riskOf(name, value), name)
  for (const [name, value] of [['network', 'restricted'], ['env', 'filtered'], ['clipboardImages', 'off'], ['overloadGuard', 'on'], ['tracing', 'off']]) assert.equal(riskOf(name, value), null, name)
})

test('paths are joined once each, in order, without relative ones', () => {
  assert.equal(joinPaths('/a:/b', '/b:.:/c:'), '/a:/b:/c')
})
