import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Startup routing: the entry point loads only the command tree an
 * invocation needs — the light session tree for `--version` and session
 * help, the named subcommand's own module for `doctor`, `status` and the
 * rest — and the full tree for everything that prints the whole shape.
 * The routing reads options the way the parser does, so a value option's
 * argument is never mistaken for the command.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { firstCommandWord, hasRootVersionFlag, isSessionHelpInvocation } = await import(pathToFileURL(join(dist, 'cli', 'session-program.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-routing-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state'), DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  return { root, project, home, run }
}

test('firstCommandWord skips root options and their values, and stops at -- and at root print flags', () => {
  assert.equal(firstCommandWord([]), undefined)
  assert.equal(firstCommandWord(['doctor']), 'doctor')
  assert.equal(firstCommandWord(['--project', 'somewhere', 'status']), 'status')
  assert.equal(firstCommandWord(['--project=somewhere', 'status']), 'status')
  assert.equal(firstCommandWord(['--agent', 'claude', 'doctor']), 'doctor')
  assert.equal(firstCommandWord(['--no-browser', 'why']), 'why')
  assert.equal(firstCommandWord(['run', '--', 'status']), 'run')
  assert.equal(firstCommandWord(['--', 'status']), undefined)
  assert.equal(firstCommandWord(['--help', 'doctor']), undefined)
  assert.equal(firstCommandWord(['--version', 'doctor']), undefined)
  assert.equal(firstCommandWord(['-V']), undefined)
})

test('hasRootVersionFlag is true only before the command word', () => {
  assert.equal(hasRootVersionFlag(['--version']), true)
  assert.equal(hasRootVersionFlag(['-V']), true)
  assert.equal(hasRootVersionFlag(['--project', 'x', '--version']), true)
  assert.equal(hasRootVersionFlag(['--version', 'doctor']), true)
  assert.equal(hasRootVersionFlag(['doctor', '--version']), false)
  assert.equal(hasRootVersionFlag(['--project', '--version', '--', 'true']), false, 'a value option\'s argument is not the flag')
  assert.equal(hasRootVersionFlag(['run', '--', '--version']), false)
  assert.equal(hasRootVersionFlag([]), false)
})

test('isSessionHelpInvocation needs the help flag after a session word and before --', () => {
  assert.equal(isSessionHelpInvocation(['run', '--help']), true)
  assert.equal(isSessionHelpInvocation(['claude', '--help']), true)
  assert.equal(isSessionHelpInvocation(['--no-browser', 'run', '-h']), true)
  assert.equal(isSessionHelpInvocation(['--help', 'run']), false, 'root help before the word lists every command')
  assert.equal(isSessionHelpInvocation(['doctor', '--help']), false)
  assert.equal(isSessionHelpInvocation(['run', '--', '--help']), false, 'after -- the flag belongs to the command run')
  assert.equal(isSessionHelpInvocation(['run']), false)
})

test('--version and session help are answered without a home directory, from the light tree', t => {
  const fx = fixture(t)
  const noHome = { HOME: undefined, XDG_STATE_HOME: undefined }
  const version = fx.run(['--version'], noHome)
  assert.equal(version.status, 0, version.stderr)
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/)
  const runHelp = fx.run(['run', '--help'], noHome)
  // `run --help` is a session command's own help (HOME is needed to start
  // anything, not to print it), when the pure-print sniff lets it through;
  // either way it must not start a session.
  assert.ok(runHelp.status === 0 || runHelp.status === 125, runHelp.stderr)
  assert.ok(!runHelp.stderr.includes('bubblewrap'))
})

test('a named subcommand runs through its own lazy tree, value options included', t => {
  const fx = fixture(t)
  const status = fx.run(['--project', fx.project, 'status', '--json'])
  assert.equal(status.status, 0, status.stderr)
  assert.deepEqual(JSON.parse(status.stdout).sessions, [])

  const doctorHelp = fx.run(['doctor', '--help'])
  assert.equal(doctorHelp.status, 0, doctorHelp.stderr)
  assert.match(doctorHelp.stdout, /Usage: vajra doctor/)

  const uiHelp = fx.run(['ui', '--help'])
  assert.equal(uiHelp.status, 0, uiHelp.stderr)
  assert.match(uiHelp.stdout, /Usage: vajra ui/)

  const bogus = fx.run(['doctor', '--bogus'])
  assert.equal(bogus.status, 125)
  assert.match(bogus.stderr, /^vajra: unknown option '--bogus'\nUsage: vajra doctor/)

  const unknown = fx.run(['frobnicate'])
  assert.equal(unknown.status, 125)
  assert.match(unknown.stderr, /unknown command 'frobnicate'/)
})

test('activity export still renders through its lazily loaded module', t => {
  const fx = fixture(t)
  const missing = fx.run(['activity', 'export', 'last'])
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /no recorded session|not found|no session/i)
})
