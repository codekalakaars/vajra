import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { ActivityLog } = await load('activity/log.js')
const { recordPermissions, readPermissions } = await load('session/permissions-db.js')
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-permissions-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [home, join(project, 'docs')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'docs', 'a.txt'), 'one\n')
  writeFileSync(join(project, 'private.txt'), 'PRIVATE\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  const run = (flags, script, cwd) => vajra(['run', '--no-browser', '--headless', '--preset', 'review', '--agent', 'none', ...flags, '--', 'sh', '-c', script], cwd)
  const permissions = selector => JSON.parse(vajra(['session', 'permissions', selector, '--json']).stdout)
  return { root, project, state, activity: join(state, 'vajra', 'activity'), db: join(state, 'vajra', 'vajra.db'), vajra, run, permissions }
}

test('grants given for one session apply to it, are recorded exactly, and do not reach the next', { skip }, t => {
  const fx = fixture(t)
  const first = fx.run(['--name', 'first', '--allow-write', 'docs', '--deny-read', 'private.txt'], 'echo two >> docs/a.txt; cat private.txt || echo HIDDEN')
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /HIDDEN/)
  assert.doesNotMatch(first.stdout, /PRIVATE/)
  assert.equal(readFileSync(join(fx.project, 'docs', 'a.txt'), 'utf-8'), 'one\ntwo\n')

  const second = fx.run(['--name', 'second'], 'echo three >> docs/a.txt || echo REFUSED')
  assert.match(second.stdout, /REFUSED/)

  const [recorded] = fx.permissions('first').permissions
  assert.deepEqual(recorded.record.overrides, { allowWrite: ['docs'], allowDelete: [], denyRead: ['private.txt'], from: null, network: null, git: null })
  assert.deepEqual(recorded.record.view.writable, ['docs'])
  assert.deepEqual(recorded.record.view.hidden, ['private.txt'])
  assert.deepEqual(fx.permissions('second').permissions[0].record.view.writable, [])

  const shown = fx.vajra(['session', 'permissions', 'first'])
  assert.match(shown.stdout, /--allow-write docs --deny-read private\.txt/)
  assert.match(fx.vajra(['activity', 'show', 'first']).stdout, /permissions: vajra session permissions /)
  assert.match(fx.vajra(['activity', 'export', 'first']).stdout, /## Permissions/)
  assert.equal(statSync(fx.db).mode & 0o777, 0o600)
})

test('the confined shell cannot read the permission records', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.run([], 'true').status, 0)
  assert.ok(existsSync(fx.db))
  const attempt = fx.run([], `cat '${fx.db}' || echo UNREADABLE`)
  assert.match(attempt.stdout, /UNREADABLE/)
  assert.doesNotMatch(attempt.stdout, /SQLite format/)
})

test('an earlier session\'s grants can be given again, but only in its own project', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.run(['--name', 'first', '--allow-write', 'docs'], 'true').status, 0)
  const again = fx.run(['--permissions-from', 'first'], 'echo two >> docs/a.txt')
  assert.equal(again.status, 0, again.stderr)
  assert.equal(fx.permissions('last').permissions[0].record.overrides.from, 'first')

  const other = join(fx.root, 'other')
  mkdirSync(join(other, 'docs'), { recursive: true })
  const elsewhere = fx.run(['--permissions-from', 'first'], 'echo ran', other)
  assert.notEqual(elsewhere.status, 0)
  assert.doesNotMatch(elsewhere.stdout, /ran/)
  assert.match(elsewhere.stderr, /not in this project/)
})

test('a grant the kernel cannot express is refused before anything runs', { skip }, t => {
  const fx = fixture(t)
  const run = fx.run(['--allow-delete', 'docs/a.txt'], 'echo ran')
  assert.notEqual(run.status, 0)
  assert.doesNotMatch(run.stdout, /ran/)
  assert.match(run.stderr, /cannot have delete on its own/)
})

test('a session whose permissions cannot be recorded does not start', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(fx.db, { recursive: true })
  const run = fx.run([], 'echo ran')
  assert.notEqual(run.status, 0)
  assert.doesNotMatch(run.stdout, /ran/)
  assert.match(run.stderr, /permissions cannot be recorded/)
})

test('revisions add up, an old session reads as unknown, and pruning removes the rows', t => {
  const fx = fixture(t)
  const start = () => {
    const log = ActivityLog.start({ project: fx.project, agent: null, policy: 'review', network: 'restricted', sources: { net: true, exec: false, files: false, changes: false } }, fx.activity)
    log.end(0)
    return log.id
  }
  const old = start()
  assert.equal(fx.permissions(old).permissions, 'unknown')

  const id = start()
  recordPermissions(fx.activity, id, { marker: 1 })
  recordPermissions(fx.activity, id, { marker: 2 })
  assert.deepEqual(readPermissions(fx.activity, id).map(row => [row.revision, row.record.marker]), [[1, 1], [2, 2]])

  const pruned = fx.vajra(['activity', 'prune', '--keep', '0'])
  assert.equal(pruned.status, 0, pruned.stderr)
  assert.deepEqual(readPermissions(fx.activity, id), [])
})
