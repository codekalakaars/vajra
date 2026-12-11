import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The scoped activity walk: a session's before/after comparison covers what
 * the session could write, a truncated walk never invents deletions or
 * creations, and the walk budget is configurable without refusing a session.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { snapshotTree, snapshotForBaseline, changesBetween, diffSnapshots, saveBaseline, loadBaseline, activityWalkLimits, scopeCoversPath, DEFAULT_LIMITS } = await import(pathToFileURL(join(dist, 'activity', 'changes.js')).href)
const { getOrStartActivityLog, finishActivity } = await import(pathToFileURL(join(dist, 'activity', 'session.js')).href)
const { changeScopeForPolicy } = await import(pathToFileURL(join(dist, 'activity', 'scope.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipReal = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function tmpProject(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-snapshot-scope-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('a scoped walk stamps the writable roots and the root files, and leaves read-only folders unread', t => {
  const root = tmpProject(t)
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.js'), 'one\n')
  writeFileSync(join(root, 'docs', 'note.md'), 'read only\n')
  writeFileSync(join(root, 'package.json'), '{"name":"x"}\n')
  writeFileSync(join(root, 'README.md'), '# hi\n')

  const scope = { roots: ['src/', 'package.json'], createFolders: [''] }
  const before = snapshotTree(root, DEFAULT_LIMITS, scope)
  assert.deepEqual(Object.keys(before.files).sort(), ['README.md', 'package.json', 'src/a.js'])
  // docs/ existed inside the root create folder and was not descended, so
  // it is recorded; src/ was descended as a writable root instead.
  assert.deepEqual(before.scope.createDirs, ['docs'])

  // The session writes in src/, makes a new name at the root, and makes a
  // whole new folder with a file in it (the root create right). A host-side
  // edit to the read-only docs/ file is outside the scoped comparison.
  writeFileSync(join(root, 'src', 'a.js'), 'a longer second version\n')
  writeFileSync(join(root, 'src', 'new.js'), 'new\n')
  writeFileSync(join(root, 'rootnew.txt'), 'new\n')
  mkdirSync(join(root, 'newpkg'))
  writeFileSync(join(root, 'newpkg', 'f.txt'), 'made\n')
  writeFileSync(join(root, 'docs', 'note.md'), 'changed outside\n')

  const changes = changesBetween(before, snapshotForBaseline(root, before))
  assert.deepEqual(
    changes.map(change => `${change.op} ${change.path}`),
    ['created newpkg/f.txt', 'created rootnew.txt', 'modified src/a.js', 'created src/new.js'],
  )
})

test('a scoped walk reaches a writable file through read-only ancestors without descending their other folders', t => {
  const root = tmpProject(t)
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  mkdirSync(join(root, 'a', 'other'), { recursive: true })
  writeFileSync(join(root, 'a', 'top.txt'), 'top\n')
  writeFileSync(join(root, 'a', 'b', 'target.txt'), 'before\n')
  writeFileSync(join(root, 'a', 'other', 'skip.txt'), 'skip\n')

  const before = snapshotTree(root, DEFAULT_LIMITS, { roots: ['a/b/target.txt'], createFolders: [] })
  // Ancestor folders are listed on the way down, so their direct files are
  // stamped; the sibling folder is not descended.
  assert.deepEqual(Object.keys(before.files).sort(), ['a/b/target.txt', 'a/top.txt'])

  writeFileSync(join(root, 'a', 'b', 'target.txt'), 'after\n')
  writeFileSync(join(root, 'a', 'other', 'skip.txt'), 'changed\n')
  assert.deepEqual(changesBetween(before, snapshotForBaseline(root, before)), [{ op: 'modified', path: 'a/b/target.txt' }])
})

test('a whole-tree walk (no scope) is unchanged: every file is stamped', t => {
  const root = tmpProject(t)
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', 'note.md'), 'x\n')
  const before = snapshotTree(root)
  assert.equal(before.scope, undefined)
  assert.deepEqual(Object.keys(before.files), ['docs/note.md'])
  writeFileSync(join(root, 'docs', 'note.md'), 'a longer line\n')
  assert.deepEqual(changesBetween(before, snapshotTree(root)), [{ op: 'modified', path: 'docs/note.md' }])
})

test('changesBetween never invents a deletion or a creation from a truncated walk', () => {
  const stamp = { size: 1, mtimeMs: 1 }
  const later = { size: 2, mtimeMs: 2 }
  const before = { files: { 'kept.txt': stamp, 'gone.txt': stamp, 'mod.txt': stamp }, truncated: false }
  const after = { files: { 'kept.txt': stamp, 'mod.txt': later, 'new.txt': stamp }, truncated: false }
  assert.deepEqual(
    changesBetween(before, after).map(change => `${change.op} ${change.path}`),
    ['deleted gone.txt', 'modified mod.txt', 'created new.txt'],
    'with neither walk truncated the diff is the plain one',
  )
  assert.deepEqual(changesBetween(before, after), diffSnapshots(before.files, after.files))

  const afterTruncated = changesBetween(before, { ...after, truncated: true })
  assert.deepEqual(
    afterTruncated.map(change => `${change.op} ${change.path}`),
    ['modified mod.txt', 'created new.txt'],
    'a truncated later walk cannot prove gone.txt was deleted',
  )

  const beforeTruncated = changesBetween({ ...before, truncated: true }, after)
  assert.deepEqual(
    beforeTruncated.map(change => `${change.op} ${change.path}`),
    ['deleted gone.txt', 'modified mod.txt'],
    'a truncated baseline cannot prove new.txt was created',
  )
})

test('the walk budget comes from VAJRA_ACTIVITY_WALK_MS within bounds, and the default outside them', () => {
  assert.equal(activityWalkLimits({}).maxMs, 5_000)
  assert.equal(activityWalkLimits({ VAJRA_ACTIVITY_WALK_MS: '250' }).maxMs, 250)
  assert.equal(activityWalkLimits({ VAJRA_ACTIVITY_WALK_MS: '100' }).maxMs, 100)
  assert.equal(activityWalkLimits({ VAJRA_ACTIVITY_WALK_MS: '60000' }).maxMs, 60_000)
  for (const raw of ['99', '60001', '0', '-5', '1.5', 'soon', '']) {
    assert.equal(activityWalkLimits({ VAJRA_ACTIVITY_WALK_MS: raw }).maxMs, 5_000, `${JSON.stringify(raw)} falls back to the default`)
  }
})

test('a stored baseline carries its scope, and a malformed scope is refused like a malformed stamp', t => {
  const root = tmpProject(t)
  writeFileSync(join(root, 'a.txt'), 'a\n')
  const baseline = join(root, 'baseline.json')
  saveBaseline(baseline, snapshotTree(root, DEFAULT_LIMITS, { roots: ['src/'], createFolders: [''] }))
  const loaded = loadBaseline(baseline)
  assert.deepEqual(loaded.scope.roots, ['src/'])
  assert.deepEqual(loaded.scope.createFolders, [''])

  const good = JSON.parse(readFileSync(baseline, 'utf-8'))
  for (const scope of [
    { roots: ['../outside'], createFolders: [] },
    { roots: ['/absolute'], createFolders: [] },
    { roots: 'src/', createFolders: [] },
    { roots: [], createFolders: ['a\\b'] },
    'scoped',
  ]) {
    writeFileSync(baseline, JSON.stringify({ ...good, scope }))
    assert.equal(loadBaseline(baseline), null, `malformed scope refused: ${JSON.stringify(scope)}`)
  }
})

test('changeScopeForPolicy names the files and folders the policy lets a session change, and refuses commit mode', () => {
  const policy = (overrides = {}) => ({
    git: 'read-only',
    create: ['', 'notes/'],
    config: {
      version: 1,
      default: { read: true, write: false, edit: false, delete: false },
      files: {
        'src/': { read: true, write: true, edit: true, delete: true },
        'package.json': { read: true, write: true, edit: true, delete: false },
        'docs/': { read: true, write: false, edit: false, delete: false },
        'old/': { read: true, write: false, edit: false, delete: true },
      },
    },
    ...overrides,
  })
  const scope = changeScopeForPolicy(policy())
  assert.deepEqual([...scope.roots].sort(), ['old/', 'package.json', 'src/'])
  assert.deepEqual(scope.createFolders, ['', 'notes/'])

  assert.equal(changeScopeForPolicy(policy({ git: 'commit' })), undefined, 'commit mode walks the whole tree, as before')
  const writableDefault = policy()
  writableDefault.config.default = { ...writableDefault.config.default, write: true }
  assert.equal(changeScopeForPolicy(writableDefault), undefined, 'a writable default walks the whole tree')
})

test('scopeCoversPath names folder roots, file roots and create-folder children', () => {
  const scope = { roots: ['src/', 'package.json'], createFolders: [''] }
  assert.equal(scopeCoversPath(scope, 'src/a/b.js'), true)
  assert.equal(scopeCoversPath(scope, 'src/'), true)
  assert.equal(scopeCoversPath(scope, 'package.json'), true)
  assert.equal(scopeCoversPath(scope, 'rootnew.txt'), true, 'a direct file in the root create folder')
  assert.equal(scopeCoversPath(scope, 'node_modules/'), true, 'a summarised folder that is a direct child of a create folder')
  assert.equal(scopeCoversPath(scope, 'docs/note.md'), false, 'a file inside an existing subfolder of a create folder is not covered')
  assert.equal(scopeCoversPath({ roots: [], createFolders: [] }, 'src/a.js'), false)
  assert.equal(scopeCoversPath({ roots: ['/'], createFolders: [] }, 'src/a.js'), true, 'a root naming the project covers everything')
})

test('a real session records creations under a root create right, through the scoped walk', { skip: skipReal }, t => {
  const root = tmpProject(t)
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'src', 'a.js'), 'one\n')
  writeFileSync(join(project, 'package.json'), '{"name":"x"}\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const run = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo made > rootnew.txt; mkdir newpkg; echo made > newpkg/f.txt; echo new > src/new.js'], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)

  const show = spawnSync(process.execPath, [cli, 'activity', 'show', 'last'], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(show.status, 0, show.stderr)
  for (const path of ['rootnew.txt', 'newpkg/f.txt', 'src/new.js']) {
    assert.ok(show.stdout.includes(path), `the record names ${path}:\n${show.stdout}`)
  }
  // The stored baseline says the comparison was scoped.
  const activityDir = join(state, 'vajra', 'activity')
  const sessionDir = readdirSync(activityDir).map(name => join(activityDir, name)).find(dir => {
    try { return readFileSync(join(dir, 'baseline.json'), 'utf-8').includes('"scope"') } catch { return false }
  })
  assert.ok(sessionDir !== undefined, 'the stored baseline carries its scope')
  const cacheDir = join(state, 'vajra', 'compile-cache')
  assert.ok(existsSync(cacheDir), 'starting a real session created the compile cache directory')
  assert.equal(lstatSync(cacheDir).mode & 0o077, 0, 'the compile cache directory is 0700')
})

test('a restart that widens write rights stamps the newly writable parts at the restart and keeps earlier changes', t => {
  // The recording is a process singleton, so this is the last test in the
  // file: it starts the one recording and finishes it.
  const root = tmpProject(t)
  const project = join(root, 'project')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(project, 'docs'), { recursive: true })
  writeFileSync(join(project, 'src', 'a.js'), 'one\n')
  writeFileSync(join(project, 'docs', 'note.md'), 'before\n')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const previousHome = process.env.HOME
  const previousState = process.env.XDG_STATE_HOME
  process.env.HOME = home
  process.env.XDG_STATE_HOME = join(home, 'state')
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
    if (previousState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousState
  })
  const init = {
    project,
    agent: null,
    policy: 'balanced',
    network: 'open',
    sources: { net: false, exec: false, files: false, changes: true },
    command: null,
    headless: true,
  }
  const log = getOrStartActivityLog(init, () => {}, { scope: { roots: ['src/'], createFolders: [''] } })
  assert.ok(log !== null)

  // First leg: the session changes a file it may write.
  writeFileSync(join(project, 'src', 'a.js'), 'a longer second version\n')

  // Restart with docs/ now writable: entering the recording again with the
  // wider scope stamps docs/ as it stands at the restart.
  const again = getOrStartActivityLog(init, () => {}, { scope: { roots: ['src/', 'docs/'], createFolders: [''] } })
  assert.equal(again, log)

  // Second leg: both files change, and a new file appears in the newly
  // writable folder.
  writeFileSync(join(project, 'src', 'a.js'), 'three\n')
  writeFileSync(join(project, 'docs', 'note.md'), 'after restart\n')
  writeFileSync(join(project, 'docs', 'new.md'), 'new\n')

  const finished = finishActivity(0)
  assert.ok(finished !== null)
  const changes = readEventsForRescopeTest(log.dir)
  const byPath = new Map(changes.map(change => [change.path, change.op]))
  assert.equal(byPath.get('src/a.js'), 'modified', 'the first leg\'s change is still there')
  assert.equal(byPath.get('docs/note.md'), 'modified', 'a change in the newly writable folder is compared from the restart')
  assert.equal(byPath.get('docs/new.md'), 'created')
})

function readEventsForRescopeTest(dir) {
  return readFileSync(join(dir, 'events.jsonl'), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(event => event.kind === 'change')
    .map(event => ({ op: event.op, path: event.path }))
}
