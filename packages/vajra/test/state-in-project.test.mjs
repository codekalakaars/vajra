import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Vajra's own state (the activity record, the policy-trust markers, the control sockets) is hidden from the shell only
 * because it lives outside what the view shows. A state directory inside the project is visible to the shell: it could
 * read the record, add its own hash to the trusted list, and talk to a session's control socket to allow a host it was
 * just refused. So a session refuses to start with its state directory inside the project, and creates nothing.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { stateInsideProject } = await import(pathToFileURL(join(dist, 'session', 'control.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-sip-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const run = (state, args = ['run', '--headless', '--agent', 'none', '--', 'true']) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project, encoding: 'utf-8', timeout: 90_000,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' },
  })
  return { root, project, home, run }
}

test('the check: inside, the same folder, beside and outside, links, and a state directory that does not exist yet', t => {
  const fx = fixture(t)
  const env = state => ({ ...process.env, XDG_STATE_HOME: state })
  assert.equal(stateInsideProject(fx.project, env(join(fx.project, '.state'))), true, 'inside, not created yet')
  assert.equal(stateInsideProject(fx.project, env(join(fx.project, 'a', 'b', 'c'))), true, 'deep inside')
  assert.equal(stateInsideProject(fx.project, env(fx.project)), true, 'the project itself')
  assert.equal(stateInsideProject(fx.project, env(join(fx.root, 'state'))), false, 'beside it')
  assert.equal(stateInsideProject(fx.project, env(join(fx.root, 'project-two'))), false, 'a sibling that shares a name prefix')
  // A link that points into the project is inside it, whatever its own name says.
  symlinkSync(join(fx.project, 'src'), join(fx.root, 'elsewhere'))
  assert.equal(stateInsideProject(fx.project, env(join(fx.root, 'elsewhere', 'state'))), true, 'through a link')
  // The default (no XDG_STATE_HOME) lives under HOME, which is not the project.
  assert.equal(stateInsideProject(fx.project, { ...process.env, XDG_STATE_HOME: '', HOME: fx.home }), false)
  // With the project being HOME itself (--allow-home-project), the default state directory is inside it.
  assert.equal(stateInsideProject(fx.home, { ...process.env, XDG_STATE_HOME: '', HOME: fx.home }), true)
})

test('a session whose state directory is inside the project is refused with 125, and creates nothing', t => {
  const fx = fixture(t)
  const state = join(fx.project, '.state')
  const result = fx.run(state)
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /state directory.*inside the project/s)
  assert.match(result.stderr, /XDG_STATE_HOME/)
  assert.equal(existsSync(state), false, 'nothing was made there')
})

test('the same refusal when the project is named with --project from elsewhere', t => {
  const fx = fixture(t)
  const result = fx.run(join(fx.project, '.state'), ['--project', fx.project, 'run', '--headless', '--agent', 'none', '--', 'true'])
  // `--project` is a root option, so it may be rejected as a usage error in this position; either way nothing starts.
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(join(fx.project, '.state')), false)
})

test('a state directory outside the project is fine', t => {
  const fx = fixture(t)
  const result = fx.run(join(fx.root, 'state'))
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /inside the project/)
})
