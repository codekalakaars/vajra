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

// npm install, and pnpm install, write here. Today the folder is read-only, so it is a todo until a
// rule on node_modules/ itself is allowed.
test('a write into node_modules/ should work', { skip, todo: 'node_modules is read-only: the policy refuses a rule inside it and the walker grants it read and run only' }, t => {
  const root = project(t)
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'original\n')
  const result = runInView(root, 'echo changed > node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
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

// This is today's behaviour: the walker only marks the toolchain folders that exist when the shell
// starts, and a new src/node_modules/ created afterwards inherits the write grant on src/. That is why
// the docs have to say a writable folder covers everything beneath it.
test('a write to src/node_modules/ succeeds inside a writable src/', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'mkdir -p src/node_modules/dep && echo changed > src/node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
})
