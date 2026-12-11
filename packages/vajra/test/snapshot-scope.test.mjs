import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const { snapshotTree, snapshotForBaseline, changesBetween, diffSnapshots, saveBaseline, loadBaseline, activityWalkLimits, DEFAULT_LIMITS } = await import(pathToFileURL(join(dist, 'activity', 'changes.js')).href)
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
  writeFileSync(join(root, 'src', 'a.js'), 'two\n')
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
  writeFileSync(join(root, 'docs', 'note.md'), 'y\n')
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
})
