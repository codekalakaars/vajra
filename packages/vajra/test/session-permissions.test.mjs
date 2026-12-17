import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { ActivityLog } = await load('activity/log.js')
const { recordPermissions, readPermissions, finishPermissions } = await load('session/permissions-db.js')
const { grantsOfSession, pruneAuditOnly } = await load('session/permissions-select.js')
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
  const permissions = selector => {
    const result = vajra(['session', 'permissions', selector, '--json'])
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { env, root, project, state, activity: join(state, 'vajra', 'activity'), db: join(state, 'vajra', 'vajra.db'), vajra, run, permissions }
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
  assert.match(fx.vajra(['activity', 'show', 'first']).stdout, /permissions: .*vajra session permissions /)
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

test('a user-config grant cannot expose the permissions database', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.run([], 'true').status, 0)
  const configDir = join(fx.root, 'config', 'vajra')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ version: 1, default: { grants: { read: [fx.db] } } }), { mode: 0o600 })
  const result = fx.run([], 'echo ran')
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr.replace(/\s+/g, ' '), /covers Vajra's private state/)
  assert.doesNotMatch(result.stdout, /ran/)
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

test('an explicit policy records the hash of the imported bytes and applies only to that session', { skip }, t => {
  const fx = fixture(t)
  const text = '{ "version": 1, "paths": { "docs/": { "write": true } } }\n'
  writeFileSync(join(fx.project, '.vajra.json'), text)
  const imported = fx.vajra(['run', '--headless', '--agent', 'none', '--name', 'imported', '--policy', '.vajra.json', '--', 'sh', '-c', 'echo imported >> docs/a.txt'])
  assert.equal(imported.status, 0, imported.stderr)
  const first = fx.permissions('imported').permissions[0].record
  assert.equal(first.consent.fileHash, createHash('sha256').update(text).digest('hex'))
  assert.deepEqual(first.view.writable, ['docs'])
  const next = fx.run([], 'echo ordinary >> docs/a.txt || echo REFUSED')
  assert.match(next.stdout, /REFUSED/)
})

test('an imported policy that says nothing about env gets the filtered default; only an explicit passthrough lets host secrets in', { skip }, t => {
  const fx = fixture(t)
  const secret = { ...fx.env, VAJRA_TEST_SECRET_TOKEN: 'host-secret' }
  const go = name => spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--policy', name, '--', 'sh', '-c', 'echo "token=${VAJRA_TEST_SECRET_TOKEN:-unset}"'], { cwd: fx.project, env: secret, encoding: 'utf-8', timeout: 60_000 })
  writeFileSync(join(fx.project, 'silent.json'), '{ "version": 1 }\n')
  const silent = go('silent.json')
  assert.equal(silent.status, 0, silent.stderr)
  assert.match(silent.stdout, /token=unset/)
  writeFileSync(join(fx.project, 'open.json'), '{ "version": 1, "env": { "mode": "passthrough" } }\n')
  const open = go('open.json')
  assert.equal(open.status, 0, open.stderr)
  assert.match(open.stdout, /token=host-secret/)
})

test('a real session can be looked up and pruned when the activity directory is unavailable', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.state, 'vajra'), { recursive: true })
  writeFileSync(fx.activity, '')
  const run = fx.run(['--name', 'audit-only', '--allow-write', 'docs'], 'exit 7')
  assert.equal(run.status, 7, run.stderr)
  const entry = fx.permissions('audit-only')
  assert.equal(entry.activityRecord, false)
  assert.equal(entry.exitCode, 7)
  assert.ok(entry.endedAt >= entry.startedAt)
  assert.deepEqual(entry.permissions[0].record.overrides.allowWrite, ['docs'])
  const prune = fx.vajra(['activity', 'prune', '--keep', '0'])
  assert.equal(prune.status, 0, prune.stderr)
  assert.match(prune.stdout, /Removed 1 permission-only session/)
  assert.deepEqual(readPermissions(fx.activity, entry.id), [])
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
  // The stored defaults live in the same file, so an unusable file is refused as soon as they are read, before the rights could be recorded.
  assert.match(run.stderr, /stored defaults for this project cannot be read|permissions cannot be recorded/)
  assert.match(run.stderr, /is not a regular file/)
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

const rec = (project, extra = {}) => ({
  project, name: null, agent: null, command: null, policySource: 'review',
  overrides: { allowWrite: [], allowDelete: [], denyRead: [], from: null, network: null, git: null },
  rules: { version: 1 }, network: { mode: 'restricted', hosts: [] }, env: { mode: 'filtered', allow: [], deny: [] }, git: 'read-only',
  view: { writable: [], creatable: [], hidden: [] }, kernel: { readOnly: [], readWrite: [], cache: '', tmp: '', project: {} },
  ignored: [], consent: { trusted: false, fileHash: null, looser: [] }, ...extra,
})

test('a session with no activity record is found by id, name and last, and shows when it started and ended', t => {
  const fx = fixture(t)
  const id = '20260101-000000-abcd'
  recordPermissions(fx.activity, id, rec(fx.project, { name: 'audit-only', overrides: { allowWrite: ['docs'], allowDelete: [], denyRead: [], from: null, network: null, git: null } }), 1_000)
  recordPermissions(fx.activity, id, rec(fx.project, { name: 'audit-only' }), 500)
  finishPermissions(fx.activity, id, { exitCode: 3 }, 2_000)
  assert.deepEqual(readPermissions(fx.activity, id).map(row => row.recordedAt), [1_000, 1_000], 'a clock step back never reorders revisions')
  for (const selector of [id, 'audit-only', 'audit', 'last']) {
    const shown = fx.permissions(selector)
    assert.equal(shown.id, id)
    assert.equal(shown.activityRecord, false)
    assert.equal(shown.endedAt, 2_000)
    assert.equal(shown.exitCode, 3)
  }
  const text = fx.vajra(['session', 'permissions', id]).stdout
  assert.match(text, /ended 1970-01-01T00:00:02\.000Z, exit code 3/)
  assert.match(text, /activity record: none/)
})

test('a historical activity-only session reads as unknown, and a session that never started claims no rights', t => {
  const fx = fixture(t)
  const log = ActivityLog.start({ project: fx.project, agent: null, policy: 'review', network: 'restricted', sources: { net: true, exec: false, files: false, changes: false } }, fx.activity)
  log.end(0)
  const shown = fx.permissions(log.id)
  assert.equal(shown.permissions, 'unknown')
  assert.equal(shown.activityRecord, true)

  const id = '29990101-000000-beef'
  recordPermissions(fx.activity, id, rec(fx.project, { name: 'refused' }), 5_000)
  finishPermissions(fx.activity, id, { outcome: 'not-started' }, 5_100)
  const refused = fx.permissions(id)
  assert.equal(refused.started, false)
  assert.equal(refused.permissions[0].inForce, false)
  assert.match(fx.vajra(['session', 'permissions', id]).stdout, /never started/)
})

test('a database made before session ends existed still opens, and its rows are kept', t => {
  const fx = fixture(t)
  mkdirSync(join(fx.state, 'vajra'), { recursive: true })
  const { DatabaseSync } = require_sqlite()
  const db = new DatabaseSync(fx.db)
  db.exec('CREATE TABLE session_permissions (session_id TEXT NOT NULL, revision INTEGER NOT NULL, recorded_at INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (session_id, revision))')
  db.prepare('INSERT INTO session_permissions VALUES (?, 1, 10, ?)').run('20250101-000000-0001', JSON.stringify(rec(fx.project, { name: 'old' })))
  db.close()
  const shown = fx.permissions('old')
  assert.equal(shown.id, '20250101-000000-0001')
  assert.equal(shown.endedAt, null)
  assert.equal(shown.permissions.length, 1)
})

function require_sqlite() {
  const emit = process.emitWarning
  process.emitWarning = () => {}
  try { return createRequire(import.meta.url)('node:sqlite') } finally { process.emitWarning = emit }
}

test('grants are reused from an audit-only session of the same project, and audit-only rows are pruned', t => {
  const fx = fixture(t)
  const id = '20260101-000000-cafe'
  recordPermissions(fx.activity, id, rec(fx.project, { name: 'earlier', overrides: { allowWrite: ['docs'], allowDelete: [], denyRead: ['private.txt'], from: null, network: null, git: null } }), 1_000)
  assert.deepEqual(grantsOfSession('earlier', fx.project, fx.activity), { id, grants: { allowWrite: ['docs'], allowDelete: [], denyRead: ['private.txt'] } })
  assert.throws(() => grantsOfSession('earlier', join(fx.root, 'other'), fx.activity), /not in this project/)
  assert.deepEqual(pruneAuditOnly(fx.activity, { keep: 0 }), [], 'keep sessions whose end is unknown')
  finishPermissions(fx.activity, id, { exitCode: 0 }, 2_000)
  assert.deepEqual(pruneAuditOnly(fx.activity, { dryRun: true, now: 1_000 + 40 * 86_400_000 }), [id])
  assert.equal(readPermissions(fx.activity, id).length, 1, 'a dry run removes nothing')
  assert.deepEqual(pruneAuditOnly(fx.activity, { now: 1_000 + 40 * 86_400_000 }), [id])
  assert.deepEqual(readPermissions(fx.activity, id), [])
})
