import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * The build and test workflows a developer actually runs, through the full stack: bubblewrap's view,
 * Landlock and seccomp. Each case starts from the same policy (src/ and dist/ writable), so the
 * differences are the behaviour of the guard, not the rules.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

/** A throwaway project with a git repository, a package script and the policy the workflow needs. */
function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-workflow-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'src', 'tracked.txt'), 'tracked\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'vajra-workflow-fixture', private: true, scripts: { build: 'echo built > dist/out.txt' } }))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'dist/': { write: true } } }))
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf-8' })
  assert.equal(git('init', '-q').status, 0)
  assert.equal(git('config', 'user.name', 'Vajra Test').status, 0)
  assert.equal(git('config', 'user.email', 'vajra@example.invalid').status, 0)
  return root
}

test('a write to the granted src/ works', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'echo made > src/new.txt', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'new.txt'), 'utf-8'), 'made\n')
})

test('a write to the granted dist/ works', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'echo made > dist/out.txt', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'dist', 'out.txt'), 'utf-8'), 'made\n')
})

// Package managers write here, so the folder itself can receive one uniform recursive rule.
test('a node_modules/ folder rule allows write and delete while src/ and the policy stay read-only', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'original\n')
  writeFileSync(join(root, 'node_modules', 'dep', 'remove.js'), 'remove me\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'node_modules/': { write: true, delete: true } } }))
  const policy = readFileSync(join(root, '.vajra.json'), 'utf-8')
  const result = runInView(root, 'echo changed > node_modules/dep/x.js && rm node_modules/dep/remove.js && ! echo changed > src/tracked.txt && ! echo changed > .vajra.json', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
  assert.equal(existsSync(join(root, 'node_modules', 'dep', 'remove.js')), false)
  assert.equal(readFileSync(join(root, 'src', 'tracked.txt'), 'utf-8'), 'tracked\n')
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), policy)
  assert.equal(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths['node_modules/'].delete, true)
})

test('node_modules/ remains read-only without its own rule', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'original\n')
  const result = runInView(root, '! echo changed > node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'utf-8'), 'original\n')
})

test('a rule inside node_modules/ is refused with the reason', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'original\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'node_modules/dep/': { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /may name the node_modules\/ folder itself.*not a path inside it/)
  mkdirSync(join(root, 'node_modules', 'dep', 'node_modules'), { recursive: true })
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'node_modules/dep/node_modules/': { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /may name the node_modules\/ folder itself.*not a path inside it/)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'node_modules/': { create: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /create.*not supported on "node_modules\/"/)
})

test('a file named node_modules or target cannot have a folder rule', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, 'node_modules'), 'file\n')
  writeFileSync(join(root, 'target'), 'file\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { node_modules: { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /a rule may name the node_modules\/ folder itself.*not a path inside it or a file named node_modules/)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { target: { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /a rule may name the target\/ folder itself.*not a path inside it or a file named target/)
})

test('target/ accepts a folder rule and gets write and delete', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'target', 'debug'), { recursive: true })
  writeFileSync(join(root, 'target', 'debug', 'old.o'), 'old\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'target/': { write: true, delete: true } } }))
  const result = runInView(root, 'echo built > target/debug/new.o && rm target/debug/old.o', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'target', 'debug', 'new.o'), 'utf-8'), 'built\n')
  assert.equal(existsSync(join(root, 'target', 'debug', 'old.o')), false)
})

test('a nested packages/app/node_modules/ folder rule works', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'packages', 'app', 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'packages', 'app', 'node_modules', 'dep', 'x.js'), 'original\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'packages/app/node_modules/': { write: true } } }))
  const result = runInView(root, 'echo changed > packages/app/node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'packages', 'app', 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
})

test('a dependency-folder rule remains reachable beyond the general walker depth limit', { skip }, t => {
  const root = project(t)
  const folder = 'a/b/c/d/e/f/g/h/i/node_modules'
  mkdirSync(join(root, folder, 'dep'), { recursive: true })
  writeFileSync(join(root, folder, 'dep', 'x.js'), 'original\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { [`${folder}/`]: { write: true } } }))
  const result = runInView(root, `echo changed > ${folder}/dep/x.js`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, folder, 'dep', 'x.js'), 'utf-8'), 'changed\n')
})

test('a writable dependency or build folder gets the startup warning', t => {
  const root = project(t)
  mkdirSync(join(root, 'packages', 'app', 'node_modules'), { recursive: true })
  mkdirSync(join(root, 'target'), { recursive: true })
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'packages/app/node_modules/': { write: true }, 'target/': { write: true } } }))
  const launch = prepareLaunch(root, bwrap, null)
  try {
    assert.ok(launch.messages.includes('vajra: warning: packages/app/node_modules/ is writable. Changes there do not show in git diff, and run when you build or test.\n'))
    assert.ok(launch.messages.includes('vajra: warning: target/ is writable. Changes there do not show in git diff, and run when you build or test.\n'))
  } finally {
    launch.cleanup()
  }
})

test('a .git/ rule is still refused', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { '.git/': { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /rules for ".git" and anything inside it are refused/)
})

// A commit writes .git/index and .git/objects. Today .git is read-only, so it is a todo until git
// commit mode makes only the parts git needs writable.
test('git add and commit should work', { skip, todo: 'git commit writes .git/index, which the policy keeps read-only until git commit mode exists' }, t => {
  const root = project(t)
  const result = runInView(root, 'git add src && git commit -m x', bwrap)
  assert.equal(result.status, 0, result.stderr)
  const log = spawnSync('git', ['log', '-1', '--pretty=%s'], { cwd: root, encoding: 'utf-8' })
  assert.equal(log.stdout.trim(), 'x')
})

test('npm run build works when its script writes dist/', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'npm run build', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'dist', 'out.txt'), 'utf-8'), 'built\n')
})

// Output folders such as `out/` or `coverage/` are made at the project root. Today the root is
// read-only, so it is a todo until the root can get a create rule in this policy.
test('a new folder at the project root should work', { skip, todo: 'the project root is read-only, so a build cannot make an output folder there without a create rule' }, t => {
  const root = project(t)
  const result = runInView(root, 'mkdir out', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(root, 'out')), true)
})

// A nested repository lives under a writable src/, so its .git is writable today. A hook planted
// there runs outside the sandbox the next time the developer uses git: it must be refused.
test('a nested repository hook cannot be planted', { skip, todo: 'a nested .git under a writable folder is writable; hooks there would run outside the sandbox' }, t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'vendor'))
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: join(root, 'src', 'vendor'), encoding: 'utf-8' }).status, 0)
  const hook = join(root, 'src', 'vendor', '.git', 'hooks', 'pre-commit')
  const result = runInView(root, "echo 'touch /tmp/pwned' > src/vendor/.git/hooks/pre-commit", bwrap)
  assert.notEqual(result.status, 0, 'the write must be refused')
  assert.equal(existsSync(hook), false, 'the hook must not be in the real repository')
})

// Landlock grants add up, so an existing skipped folder inside writable src/ inherits its parent's write grant.
test('a write to src/node_modules/ succeeds inside a writable src/', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'node_modules', 'dep'), { recursive: true })
  const result = runInView(root, 'echo changed > src/node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
})
