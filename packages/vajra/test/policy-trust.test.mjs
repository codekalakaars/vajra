import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * A `.vajra.json` written by a confined command must never become the policy of a later session.
 *
 * With no policy file, the default policy lets the command create new names in the project root, `.vajra.json`
 * among them; the kernel cannot refuse one name there. So Vajra checks outside the sandbox: a policy file that
 * appeared while a session ran without one, and whose text Vajra did not write itself, is moved aside.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const trust = await import(pathToFileURL(join(dist, 'guard', 'policy-trust.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const PLANTED = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' }, env: { mode: 'inherit' } })

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-policy-trust-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, state, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const env = { XDG_STATE_HOME: state }
  const markerDir = join(state, 'vajra', 'policy-trust', createHash('sha256').update(project).digest('hex').slice(0, 32))
  const run = (script) => {
    const childEnv = {
      ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '',
    }
    delete childEnv.VAJRA_HEADLESS
    delete childEnv.VAJRA_PRESET
    return spawnSync(process.execPath, [cli, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', script], {
      cwd: project, env: childEnv, encoding: 'utf-8', timeout: 60_000,
    })
  }
  const untrusted = () => readdirSync(project).filter(name => name.startsWith('.vajra.json.untrusted-'))
  return { project, env, markerDir, run, untrusted }
}

test('a policy file the confined command writes in a session without one is moved aside when it ends', { skip }, t => {
  const { project, markerDir, run, untrusted } = fixture(t)
  const result = run(`printf '%s' '${PLANTED}' > .vajra.json && echo planted`)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /planted/)
  assert.match(result.stderr, /\.vajra\.json appeared while a session ran here without one/)
  assert.equal(existsSync(join(project, '.vajra.json')), false, 'the planted policy must not stay in place')
  assert.equal(untrusted().length, 1)
  assert.equal(readFileSync(join(project, untrusted()[0]), 'utf-8'), PLANTED, 'the text is kept for the developer to review')
  // The marker is gone after a normal end, so a later hand-written policy is used as it is.
  assert.deepEqual(readdirSync(markerDir).filter(name => name.startsWith('session-')), [])
})

test('a session that leaves no policy file behind changes nothing', { skip }, t => {
  const { project, run, untrusted } = fixture(t)
  const result = run('echo hi > src/x.txt')
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /appeared while/)
  assert.deepEqual(untrusted(), [])
  assert.equal(readFileSync(join(project, 'src', 'x.txt'), 'utf-8'), 'hi\n')
})

test('a session started with a policy file keeps it, and the developer\'s own file is never touched', { skip }, t => {
  const { project, run, untrusted } = fixture(t)
  const own = JSON.stringify({ version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  writeFileSync(join(project, '.vajra.json'), own)
  const result = run('echo hi > src/x.txt')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), own)
  assert.deepEqual(untrusted(), [])
})

test('a policy file found after a killed no-policy session is moved aside before the next one starts', t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  // A session that was killed leaves its marker; pid 0's start time never matches a live process.
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  const message = trust.rejectPlantedPolicy(project, { env })
  assert.match(message, /moved to \.vajra\.json\.untrusted-/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
  // The dead marker is cleared once the project is in a known state; a later hand-written file is left alone.
  assert.deepEqual(readdirSync(markerDir).filter(name => name.startsWith('session-')), [])
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), PLANTED)
})

test('a policy file whose text Vajra wrote itself is kept, and a link or folder is never trusted', t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  const text = JSON.stringify({ version: 1, default: { create: true } }, null, 2) + '\n'
  trust.recordTrustedPolicy(project, text, env)
  writeFileSync(join(project, '.vajra.json'), text)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), text)

  // Same text through a link: still not a file Vajra wrote.
  rmSync(join(project, '.vajra.json'))
  writeFileSync(join(project, 'src', 'p.json'), text)
  symlinkSync('src/p.json', join(project, '.vajra.json'))
  writeFileSync(join(markerDir, 'session-999999999-2'), `${project}\n`)
  assert.match(trust.rejectPlantedPolicy(project, { env }), /moved to/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
})

test('a session that is itself running without a policy file counts its own marker', t => {
  const { project, env } = fixture(t)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null, 'no marker and no own session: a developer\'s file')
  assert.match(trust.rejectPlantedPolicy(project, { env, ownSession: true }), /moved to/)
})

test('the control page and vajra init record what they write as trusted', async t => {
  const { project, env, markerDir } = fixture(t)
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const { savePolicy } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  savePolicy(project, { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(existsSync(join(project, '.vajra.json')), true)
})

test('a policy file inside a folder an enclosing project lets its sessions write is named, and nothing else is', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-enclosing-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const outer = join(home, 'app')
  for (const dir of ['src/inner', 'docs/sub', 'ro/sub', 'drop']) mkdirSync(join(outer, dir), { recursive: true })
  writeFileSync(join(outer, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'drop/': { create: true } } }))
  for (const dir of ['src/inner', 'ro/sub', 'drop', 'docs/sub']) writeFileSync(join(outer, dir, '.vajra.json'), JSON.stringify({ version: 1 }))

  const warned = dir => trust.enclosingPolicyWarnings(join(outer, dir), home)
  assert.equal(warned('src/inner').length, 1)
  assert.match(warned('src/inner')[0], /lets its sessions write src\/inner\//)
  assert.match(warned('drop')[0], /create new names in drop\//)
  assert.deepEqual(warned('ro/sub'), [], 'a read-only folder of the enclosing project cannot have been written')
  assert.deepEqual(warned('docs/sub'), [])
  // No policy file here: nothing to warn about. The walk stops at home, which is never a project.
  rmSync(join(outer, 'src', 'inner', '.vajra.json'))
  assert.deepEqual(warned('src/inner'), [])
  writeFileSync(join(home, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'app/': { write: true } } }))
  assert.deepEqual(trust.enclosingPolicyWarnings(join(outer, 'ro', 'sub'), home), [])
})
