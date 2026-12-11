import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, release } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Exec recording by default: an interactive session records the commands it
 * ran without `--trace` being remembered, `--no-trace` turns that off, a
 * headless run stays off unless tracing was asked for, and a tracer that
 * cannot start degrades to one stderr line with the record saying so.
 * These run the whole stack in a throwaway HOME and skip where bubblewrap
 * or the kernel cannot support them, like activity-trace.test.mjs.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const [kernelMajor, kernelMinor] = release().split('.').map(part => Number.parseInt(part, 10))
const kernelOk = kernelMajor > 5 || (kernelMajor === 5 && kernelMinor >= 5)
const skip = !view.works
  ? `bubblewrap cannot build the view here: ${view.detail}`
  : !kernelOk
    ? 'this kernel has no seccomp user notification (needs 5.5+)'
    : false

/** A throwaway world: HOME and the project are siblings, so the project is never under HOME. */
function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-trace-default-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(project, 'box'), { recursive: true })
  writeFileSync(join(project, 'box', 'a.txt'), 'hello\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'box/': { write: true, delete: true } } }))
  return { root, home, project }
}

function run({ home, project }, args, envExtra = {}) {
  const env = { ...process.env, HOME: home, ...envExtra }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_TEST_COMMAND
  if (envExtra.VAJRA_HEADLESS !== undefined) env.VAJRA_HEADLESS = envExtra.VAJRA_HEADLESS
  if (envExtra.VAJRA_TEST_TRACE_FAIL === undefined) delete env.VAJRA_TEST_TRACE_FAIL
  return spawnSync(process.execPath, [cli, 'run', ...args, '--agent', 'none', '--', 'sh', '-c', 'echo hi; ls'], {
    cwd: project,
    encoding: 'utf-8',
    env,
    timeout: 120_000,
  })
}

function recorded(home) {
  const root = join(home, '.local', 'state', 'vajra', 'activity')
  const sessions = readdirSync(root)
  assert.equal(sessions.length, 1, `expected one recorded session, saw ${sessions.join(', ')}`)
  const dir = join(root, sessions[0])
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8'))
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf-8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line))
  return { meta, events }
}

const execEvents = events => events.filter(e => e.kind === 'exec')

test('trace default: an interactive run records exec events without --trace', { skip }, t => {
  const { home, project } = world(t)
  const result = run({ home, project }, [])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /hi/)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, true, 'the record says exec was recorded')
  assert.equal(meta.sources.files, false, 'the default is exec-only, not file operations')
  const execs = execEvents(events)
  assert.ok(execs.some(e => /sh$/.test(e.argv[0] ?? '')), 'the sh exec is recorded')
  assert.ok(execs.some(e => e.argv[0] === 'ls'), 'what the session ran is recorded without a flag')
  assert.equal(events.some(e => e.kind === 'file'), false, 'the default records no file operations')
})

test('trace default: --no-trace records no exec events and says so', { skip }, t => {
  const { home, project } = world(t)
  const result = run({ home, project }, ['--no-trace'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /hi/)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, false)
  assert.equal(meta.sources.files, false)
  assert.equal(execEvents(events).length, 0)
})

test('trace default: a headless run stays off unless tracing was asked for', { skip }, t => {
  const { home, project } = world(t)
  const result = run({ home, project }, ['--headless'])
  assert.equal(result.status, 0, result.stderr)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, false)
  assert.equal(meta.sources.files, false)
  assert.equal(execEvents(events).length, 0)
})

test('trace default: --trace-exec asks for exec-only recording when headless', { skip }, t => {
  const { home, project } = world(t)
  const result = run({ home, project }, ['--headless', '--trace-exec'])
  assert.equal(result.status, 0, result.stderr)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, true)
  assert.equal(meta.sources.files, false)
  assert.ok(execEvents(events).some(e => e.argv[0] === 'ls'), 'the ls exec is recorded')
  assert.equal(events.some(e => e.kind === 'file'), false)
})

test('trace default: a tracer that cannot start degrades quietly and the record says so', { skip }, t => {
  const { home, project } = world(t)
  const result = run({ home, project }, [], { VAJRA_TEST_TRACE_FAIL: '1' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /hi/)
  const notes = result.stderr.split('\n').filter(line => line.includes('tracing could not start'))
  assert.equal(notes.length, 1, `exactly one stderr note, saw: ${result.stderr}`)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, false, 'exec is claimed only when it really recorded')
  assert.equal(meta.sources.files, false)
  assert.equal(execEvents(events).length, 0)
})
