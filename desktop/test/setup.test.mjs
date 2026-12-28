import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { busyPorts, gitAbove, hasGit, listEntries, nothing, readHidden, readPorts, setupFlags, withAccess } from '../dist/main/setup.js'
import { readProjectDefaults } from '../dist/main/tools.js'
import { checkProject, launchArgs } from '../dist/main/vajra.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-setup-')))
after(() => rmSync(root, { recursive: true, force: true }))
for (const folder of ['app/src/deep', 'app/docs', 'app/.git', 'outside']) mkdirSync(join(root, folder), { recursive: true })
for (const file of ['app/package.json', 'app/.env', 'app/.vajra.json']) writeFileSync(join(root, file), '')
symlinkSync(join(root, 'outside'), join(root, 'app/link'))
const app = join(root, 'app')

test('the page lists the project itself, without links, Git or a choice about what Vajra hides', () => {
  const rows = listEntries(app, { ...nothing(), edit: ['src/', 'docs/gone/'], hide: ['package.json'] }, ['.env'])
  assert.deepEqual(rows.map(one => [one.path, one.access, one.choices.length, one.missing]), [
    ['docs/', 'read', 3, false], ['src/', 'edit', 3, false], ['.env', 'hidden', 1, false], ['package.json', 'hidden', 3, false], ['docs/gone/', 'edit', 2, true],
  ])
})

test('a choice for a folder replaces those inside it, since Vajra refuses both together', () => {
  let setup = withAccess(withAccess(nothing(), 'src/deep/', 'edit'), 'docs/', 'hidden')
  assert.deepEqual([setup.edit, setup.hide], [['src/deep/'], ['docs/']])
  setup = withAccess(setup, 'src/', 'edit')
  assert.deepEqual(setup.edit, ['src/'])
  assert.deepEqual(withAccess(setup, 'src/deep/', 'hidden'), setup, 'nothing inside a folder already chosen')
  assert.deepEqual(withAccess(setup, 'src/', 'hidden'), { ...setup, edit: [], hide: ['docs/', 'src/'] })
  assert.deepEqual(withAccess(withAccess(nothing(), 'src/deep/', 'edit'), 'src/', 'read').edit, ['src/deep/'])
  assert.deepEqual(withAccess(withAccess(nothing(), 'src-old/', 'edit'), 'src/', 'edit').edit, ['src-old/', 'src/'])
})

test('only what is still there reaches the command line, before the agent and never as an option of its own', () => {
  const setup = { edit: ['src/', 'gone/', 'link/', 'package.json', 'docs'], hide: ['docs/'], publish: [3000], reach: [5432] }
  const flags = setupFlags(app, setup, false)
  assert.deepEqual(flags, ['--allow-edit', 'src/', '--allow-edit', 'package.json', '--deny-read', 'docs/', '--publish', '3000', '--allow-loopback', '5432'])
  assert.deepEqual(setupFlags(app, nothing(), true), ['--git', 'commit'])
  assert.deepEqual(launchArgs('claude', ['--git', 'commit']), ['--stop-with-parent', '--git', 'commit', 'claude'])
  assert.deepEqual(launchArgs('shell'), ['--stop-with-parent'])
})

test('for a preset that hides nothing, what the page shows as hidden is asked for by name', () => {
  const setup = { ...nothing(), hide: ['docs/'] }
  const hidden = ['.env', 'docs/key.pem', 'gone.pem']
  assert.deepEqual(setupFlags(app, setup, false, hidden), ['--deny-read', 'docs/'])
  assert.deepEqual(setupFlags(app, setup, false, hidden, true), ['--deny-read', 'docs/', '--deny-read', '.env', '--deny-read', 'gone.pem'])
})

test('a folder with a secret inside is opened by its parts, all but the secret', () => {
  for (const folder of ['app/api/lib/deep', 'app/api/.git']) mkdirSync(join(root, folder), { recursive: true })
  for (const file of ['app/api/.env', 'app/api/index.js', 'app/api/lib/a.js', 'app/api/lib/key.pem']) writeFileSync(join(root, file), '')
  symlinkSync(join(root, 'outside'), join(root, 'app/api/link'))
  const setup = { ...nothing(), edit: ['api/', 'src/'] }
  const opened = hidden => setupFlags(app, setup, false, hidden).filter(one => one !== '--allow-edit').sort()
  assert.deepEqual(opened([]), ['api/', 'src/'])
  assert.deepEqual(opened(['api/.env']), ['api/index.js', 'api/lib/', 'src/'])
  assert.deepEqual(opened(['api/.env', 'api/lib/key.pem']), ['api/index.js', 'api/lib/a.js', 'api/lib/deep/', 'src/'])
  assert.deepEqual(listEntries(app, setup, ['api/.env']).find(one => one.path === 'api/').secrets, ['api/.env'])
  rmSync(join(app, 'api'), { recursive: true })
})

test('a port in use is found, and asking leaves the others free', async () => {
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const taken = server.address().port
  const free = createServer()
  await new Promise(done => free.listen(0, '127.0.0.1', done))
  const open = free.address().port
  await new Promise(done => free.close(done))
  assert.deepEqual(await busyPorts([open, taken]), [taken])
  assert.deepEqual(await busyPorts([open]), [])
  server.close()
})

test('ports are read as a person types them, and anything else is refused whole', () => {
  assert.deepEqual(readPorts(' 3000, 5173 3000'), [3000, 5173])
  assert.deepEqual(readPorts(''), [])
  for (const bad of ['0', '65536', '-1', '80;rm', '3000 x', '1e3', '123456']) assert.equal(readPorts(bad), null, bad)
})

test('what Vajra hides comes from its own proposal, and a damaged answer hides nothing here', () => {
  assert.deepEqual(readHidden('{"paths":{".env":{"read":false},"dist/":{"write":true}}}'), ['.env'])
  assert.deepEqual(readHidden('{}'), [])
  assert.equal(readHidden('vajra: no'), null)
})

test('a project setting is its own, or follows the others', () => {
  const rows = readProjectDefaults(JSON.stringify({ settings: [
    { name: 'network', layers: { builtIn: 'restricted', project: 'open' } },
    { name: 'clipboardImages', layers: { builtIn: false, global: true } },
    { name: 'tracing', layers: { builtIn: 'exec', project: 'nonsense' } },
  ] }))
  assert.deepEqual(rows.map(one => [one.name, one.value, one.own, one.inherited, one.risk !== null]), [['network', 'open', 'open', 'restricted', true], ['clipboardImages', 'on', null, 'on', true], ['tracing', 'exec', null, 'exec', false]])
  assert.equal(readProjectDefaults('no'), null)
})

test('a project may not hold what the app remembers of projects', () => {
  const programs = { vajra: process.execPath, node: process.execPath }
  const kept = join(root, 'app/kept')
  assert.throws(() => checkProject(app, programs, undefined, kept), /remembers of your projects/)
  assert.equal(checkProject(join(root, 'outside'), programs, undefined, kept), join(root, 'outside'))
})

test('committing is offered where there is a repository', () => {
  assert.deepEqual([hasGit(app), hasGit(join(root, 'outside'))], [true, false])
  assert.deepEqual([gitAbove(join(app, 'src/deep')), gitAbove(join(root, 'outside'))], [true, false])
})
