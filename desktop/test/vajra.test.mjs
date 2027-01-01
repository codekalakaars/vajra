import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { changeable, checkProject, checkSavedProject, choicesFolder, findExecutable, findPrograms, findUsable, grantedPlaces, holdProject, launchArgs, programsFrom, safePath, sessionEnv, versionProblem } from '../dist/main/vajra.js'

const root = mkdtempSync(join(tmpdir(), 'vajra-desktop-'))
after(() => rmSync(root, { recursive: true, force: true }))
const folder = (...parts) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path }
const program = (path, text = '#!/bin/sh\n') => { writeFileSync(path, text); chmodSync(path, 0o755); return path }

const project = folder('a project; $(touch nothing)')
const inside = folder('a project; $(touch nothing)', 'node_modules', '.bin')
const outside = folder('tools')
const vajra = program(join(outside, 'vajra'))
const node = program(join(outside, 'node'))
const app = folder('app')

test('only the four kinds of session start, each with --stop-with-parent and no right granted', () => {
  assert.deepEqual(launchArgs('shell'), ['--stop-with-parent'])
  for (const agent of ['claude', 'opencode', 'codex']) assert.deepEqual(launchArgs(agent), ['--stop-with-parent', agent])
  for (const bad of ['run', '--network', 'claude; rm -rf /', undefined]) assert.throws(() => launchArgs(bad))
})

test('PATH loses empty, relative and in-project entries, also through a link', () => {
  const link = join(root, 'link-into-project')
  symlinkSync(inside, link)
  assert.equal(safePath(['', '.', 'bin', inside, link, project, outside].join(':'), [project]), outside)
})

test('a link counts where it sits, not only where it points', () => {
  const own = folder('own')
  symlinkSync(vajra, join(own, 'vajra'))
  symlinkSync(outside, join(own, 'tools'))
  symlinkSync(own, join(root, 'to-own'))
  assert.throws(() => checkProject(own, { vajra: join(own, 'vajra'), node }), /inside this project/)
  // Through a linked parent, a folder that does not exist yet, and a link that leads out again.
  assert.equal(safePath([join(own, 'tools'), join(root, 'to-own', 'later'), outside].join(':'), [own]), outside)
})

test('".." after a link goes up from where the link points, as the system does', () => {
  const guarded = folder('guarded')
  mkdirSync(join(guarded, 'inner'))
  mkdirSync(join(guarded, 'bin'))
  symlinkSync(join(guarded, 'inner'), join(outside, 'jump'))
  assert.equal(safePath([`${outside}/jump/../bin`, outside].join(':'), [guarded]), outside)
})

test('a project may not overlap the code vajra runs, wherever the command itself is', () => {
  // As a checkout is laid out, with a launcher script elsewhere.
  const checkout = folder('checkout')
  const main = join(folder('checkout', 'packages', 'vajra', 'dist', 'cli'), 'index.js')
  program(main, '#!/usr/bin/env node\n')
  const library = folder('checkout', 'packages', 'sandbox', 'src')
  for (const name of ['vajra', 'sandbox']) writeFileSync(join(checkout, 'packages', name, 'package.json'), '{}')
  symlinkSync(join(checkout, 'packages', 'sandbox'), join(folder('checkout', 'packages', 'vajra', 'node_modules', '@codekalakaars'), 'vajra-sandbox'))
  const launcher = program(join(outside, 'vajra-dev'), `#!/bin/sh\nexec node "${main}" "$@"\n`)
  for (const command of [main, launcher]) {
    for (const bad of [checkout, join(checkout, 'packages', 'vajra', 'dist'), library]) assert.throws(() => checkProject(bad, { vajra: command, node }), /Vajra/, `${command} ${bad}`)
    assert.equal(checkProject(project, { vajra: command, node }), project)
  }
  // As npm installs it.
  const installed = program(join(folder('lib', 'node_modules', '@codekalakaars', 'vajra', 'dist'), 'index.js'), '#!/usr/bin/env node\n')
  writeFileSync(join(root, 'lib', 'node_modules', '@codekalakaars', 'vajra', 'package.json'), '{}')
  assert.throws(() => checkProject(folder('lib', 'node_modules', 'commander'), { vajra: installed, node }), /Vajra/)
})

test('a project saved earlier is refused once it leads somewhere else', () => {
  const outer = folder('mono')
  const saved = checkProject(folder('mono', 'site'), { vajra, node })
  assert.equal(checkSavedProject(saved, { vajra, node }), saved)
  // What an agent working in the outer folder could do.
  const secret = folder('keys')
  rmSync(saved, { recursive: true })
  symlinkSync(secret, saved)
  assert.throws(() => checkSavedProject(saved, { vajra, node }), /is now a link to .*keys/)
  rmSync(outer, { recursive: true })
  symlinkSync(root, outer)
  folder('site')
  assert.throws(() => checkSavedProject(saved, { vajra, node }), /is now a link to/)
})

test('a session gets no dashboard tab, no app variables and no in-project PATH', () => {
  const env = sessionEnv({ PATH: `${inside}:${outside}`, HOME: '/h', ELECTRON_RUN_AS_NODE: '1', npm_config_x: '1', APPIMAGE: '/a', APPDIR: '/b', ARGV0: 'c', OWD: '/d', VAJRA_DESKTOP_VAJRA: vajra, VAJRA_DASHBOARD: '1' }, { vajra, node }, project, app)
  assert.equal(env.VAJRA_DASHBOARD, '0')
  assert.equal(env.PATH, `${outside}:${outside}`)
  assert.equal(env.HOME, '/h')
  assert.deepEqual(Object.keys(env).filter(name => /^(ELECTRON_|npm_|VAJRA_DESKTOP_|APPIMAGE$|APPDIR$|ARGV0$|OWD$)/.test(name)), [])
})

test('the dashboard works in no project, so only the app and unsafe entries leave its PATH', () => {
  const env = sessionEnv({ PATH: `.:${inside}:${app}:${outside}` }, { vajra, node }, null, app)
  assert.equal(env.PATH, `${outside}:${inside}:${outside}`)
})

test('vajra is found by absolute PATH entries only', async () => {
  assert.equal(findExecutable('vajra', `.:${outside}`), vajra)
  assert.equal(findExecutable('vajra', '.'), null)
  assert.deepEqual(await findPrograms({ PATH: outside, SHELL: '/bin/false' }), { vajra, node })
  assert.equal(programsFrom('vajra', node), null)
  const script = program(join(folder('alone'), 'vajra'), '#!/usr/bin/env node\n')
  assert.equal(programsFrom(script, null), null, 'a node script with no node cannot be started')
})

test('an old or unreadable vajra is not used', async () => {
  for (const good of ['0.0.3', '0.0.10', '0.1.0', '1.0.0\n']) assert.equal(versionProblem(good), null, good)
  for (const bad of ['0.0.1', '0.0.2', '', 'command not found']) assert.notEqual(versionProblem(bad), null, bad)
  const old = folder('old')
  program(join(old, 'vajra'), '#!/bin/sh\necho 0.0.1\n')
  program(join(old, 'node'))
  const found = await findUsable({ PATH: old, SHELL: '/bin/false' })
  assert.equal(found.programs, null)
  assert.match(found.problem, /is 0\.0\.1; the app needs 0\.0\.3/)
})

test('a folder that overlaps the app itself is refused', () => {
  const inner = folder('app', 'dist', 'preload')
  for (const bad of [app, inner]) assert.throws(() => checkProject(bad, { vajra, node }, app), /this app/)
  assert.throws(() => checkProject(root, { vajra, node }, app))
  // An AppImage is one file, and replaces itself when it updates.
  const file = join(folder('downloads'), 'Vajra.AppImage')
  writeFileSync(file, '')
  assert.throws(() => checkProject(folder('downloads'), { vajra, node }, app, undefined, [file]), /Agents could change this app/)
  assert.throws(() => checkProject(folder('downloads'), { vajra, node }, app, undefined, ['/elsewhere', file]), /Agents could change this app/)
  assert.equal(checkProject(folder('beside'), { vajra, node }, app, undefined, [file]), folder('beside'))
  assert.equal(checkProject(project, { vajra, node }, app), project)
})

test('a vajra from a project is passed over', async () => {
  const other = folder('other')
  const theirs = program(join(other, 'vajra'), '#!/bin/sh\necho 1.0.0\n')
  program(join(other, 'node'))
  assert.equal((await findUsable({ PATH: other, SHELL: '/bin/false' })).programs.vajra, theirs)
  assert.equal((await findUsable({ PATH: other, SHELL: '/bin/false' }, [other])).programs, null)
})

test('what the configuration lets agents write is found, so no program is taken from there', () => {
  const home = realpathSync(folder('home'))
  const config = folder('home', '.config', 'vajra')
  assert.deepEqual(grantedPlaces({}, home), [])
  writeFileSync(join(config, 'config.json'), JSON.stringify({ version: 1, default: { grants: { read: ['/r'], write: ['~/bin', '~', '/', 'relative', 3] } }, agents: { codex: { grants: { write: ['/opt/x'] } }, claude: {} } }))
  assert.deepEqual(grantedPlaces({}, home), [join(home, 'bin'), '/opt/x'])
  const tool = program(join(folder('home', 'bin'), 'codex'))
  assert.equal(findExecutable('codex', dirname(tool)), tool)
  assert.equal(findExecutable('codex', dirname(tool), grantedPlaces({}, home)), null)
  assert.deepEqual(grantedPlaces({ XDG_CONFIG_HOME: '/none' }, home), [])
  writeFileSync(join(config, 'config.json'), '{')
  assert.deepEqual(grantedPlaces({}, home), [])
})

test('a held project stays that folder, whatever takes its place', () => {
  const place = realpathSync(folder('held'))
  writeFileSync(join(place, 'mine'), '')
  const { at, release } = holdProject(place)
  renameSync(place, `${place}-moved`)
  symlinkSync(folder('keys'), place)
  // As the app starts programs there: another process, by this path.
  assert.equal(execFileSync('/bin/sh', ['-c', 'ls; pwd -P'], { cwd: at, encoding: 'utf-8' }), `mine\n${place}-moved\n`)
  release()
  release()
  assert.throws(() => execFileSync('/bin/true', { cwd: at }))
  assert.throws(() => holdProject(place), /cannot be opened/)
  symlinkSync(root, join(root, 'around'))
  assert.throws(() => holdProject(join(realpathSync(root), 'around', 'held-moved')), /leads somewhere else/)
})

test('the app keeps its choices beside the records Vajra keeps from every session', () => {
  assert.equal(choicesFolder({}, '/home/dev'), '/home/dev/.local/state/vajra/desktop')
  assert.equal(choicesFolder({ XDG_STATE_HOME: '/s' }, '/home/dev'), '/s/vajra/desktop')
  assert.equal(choicesFolder({ XDG_STATE_HOME: 'relative' }, '/home/dev'), '/home/dev/.local/state/vajra/desktop')
})

test('a folder is resolved, and one holding Vajra itself is refused', () => {
  assert.equal(checkProject(project, { vajra, node }), project)
  assert.throws(() => checkProject('relative', { vajra, node }))
  assert.throws(() => checkProject(join(root, 'nothing'), { vajra, node }))
  assert.throws(() => checkProject(vajra, { vajra, node }))
  assert.throws(() => checkProject(root, { vajra, node }), /inside this project/)
})

test('Vajra itself is asked whether a session could change the app, and no answer counts as yes', async () => {
  const at = folder('asked')
  const says = (name, body) => { const file = join(at, name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
  const own = ['/apps/Vajra.AppImage']
  const ask = file => changeable(file, { PATH: '/usr/bin:/bin' }, at, own)
  // --json, the path, --op and what follows it, as the app asks.
  const no = (more = '') => `printf '{"operation":"%s","allowed":false${more}}' "$5"; exit 1`
  assert.equal(await ask(says('no', no())), null)
  assert.equal(await ask(says('readonly', no(',"visible":true,"readable":true'))), null)
  assert.equal(await ask(says('unsure', no(',"uncertain":true'))), own[0])
  assert.equal(await ask(says('another', `printf '{"operation":"read","allowed":false}'; exit 1`)), own[0])
  assert.equal(await ask(says('odd', `printf '{"operation":"%s","allowed":true}' "$5"; exit 1`)), own[0])
  assert.equal(await ask(says('yes', 'exit 0')), own[0])
  assert.equal(await ask(says('broken', 'exit 125')), own[0])
  assert.equal(await ask(says('silent', 'exit 1')), own[0])
  assert.equal(await ask(join(at, 'missing')), own[0])
  // What the person allowed one agent counts for that one only, and is not in the answer for all of them.
  for (const agent of ['claude', 'opencode', 'codex', 'none']) assert.equal(await ask(says(agent, `case "$*" in *"--agent ${agent}") exit 0;; esac; ${no()}`)), own[0], agent)
  // The file is replaced as well as written to.
  assert.equal(await ask(says('folder', `case "$*" in *create*) exit 0;; esac; ${no()}`)), own[0])
})
