import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { auditGitStateAgainstPrevious, auditGitState, snapshotGitState } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'git-audit.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-submodules-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  const [library, project] = [join(root, 'library'), join(root, 'project')]
  for (const repo of [library, project]) {
    mkdirSync(repo)
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one')
  }
  for (const at of ['plain', 'src/deep/lib', 'src/other']) git(project, 'submodule', 'add', '-q', library, at)
  return { root, library, git, project, modules: join(project, '.git/modules') }
}
const paths = findings => findings.map(one => one.path)

test('submodules in folders are known by their whole name, so nothing advises deleting them', t => {
  const { project } = fixture(t)
  assert.deepEqual(auditGitStateAgainstPrevious(project, null), [])
})

test('a repository planted beside or above them is still found, whichever part of one it has', t => {
  const { project, modules } = fixture(t)
  const before = snapshotGitState(project)
  mkdirSync(join(modules, 'src/evil/hooks'), { recursive: true })
  writeFileSync(join(modules, 'src/evil/hooks/post-checkout'), '#!/bin/sh\n')
  mkdirSync(join(modules, 'new/one'), { recursive: true })
  writeFileSync(join(modules, 'new/one/config'), '[core]\n')
  mkdirSync(join(modules, 'empty'))
  const planted = [join(modules, 'empty'), join(modules, 'new/one'), join(modules, 'src/evil')]
  assert.deepEqual(paths(auditGitStateAgainstPrevious(project, null)).sort(), planted)
  assert.deepEqual(paths(auditGitState(project, before)).sort(), planted)
  // One that cannot be read is named itself, and does not end the search.
  mkdirSync(join(modules, 'a-closed/x'), { recursive: true })
  chmodSync(join(modules, 'a-closed'), 0)
  try {
    assert.deepEqual(paths(auditGitStateAgainstPrevious(project, null)).sort(), [join(modules, 'a-closed'), ...planted])
  } finally { chmodSync(join(modules, 'a-closed'), 0o700) }
  // A folder on the way that becomes a repository itself is judged as one.
  writeFileSync(join(modules, 'src/config'), '[core]\n\thooksPath = /tmp/x\n')
  assert.ok(paths(auditGitStateAgainstPrevious(project, null)).includes(join(modules, 'src')))
})

// Git uses these names inside a repository, and a developer may use them for folders.
test('submodules in folders called like a part of a repository are no reason to delete anything either', t => {
  const { project, library, git } = fixture(t)
  for (const at of ['src/info', 'src/hooks/one', 'objects/two', 'modules/three']) git(project, 'submodule', 'add', '-q', library, at)
  assert.deepEqual(auditGitStateAgainstPrevious(project, null), [])
})

test('the advice is never to delete right away, whatever the folder looks like', t => {
  const { root, project, modules, library, git } = fixture(t)
  // Something beside submodules makes the folder above them look like a repository.
  writeFileSync(join(modules, 'src/config'), '[core]\n')
  const [found] = auditGitStateAgainstPrevious(project, null)
  assert.equal(found.path, join(modules, 'src'))
  assert.match(found.remedy, /^inspect/)
  rmSync(join(modules, 'src/config'))
  // One that lost its HEAD still holds its commits.
  renameSync(join(modules, 'plain/HEAD'), join(modules, 'plain/HEAD.saved'))
  rmSync(join(project, '.gitmodules'))
  const damaged = auditGitStateAgainstPrevious(project, null)
  assert.ok(paths(damaged).includes(join(modules, 'plain')))
  for (const { remedy } of damaged) assert.match(remedy, /^inspect/)
  renameSync(join(modules, 'plain/HEAD.saved'), join(modules, 'plain/HEAD'))
  git(project, 'checkout', '-q', '--', '.gitmodules')
  // A submodule of a submodule, and the submodules of a linked worktree.
  git(library, 'submodule', 'add', '-q', library, 'inner/one'); git(library, 'commit', '-qm', 'two')
  git(project, 'submodule', 'add', '-q', library, 'outer')
  git(project, 'submodule', 'update', '--init', '--recursive', '-q'); git(project, 'commit', '-qam', 'two')
  git(project, 'worktree', 'add', '-q', join(root, 'tree'))
  git(join(root, 'tree'), 'submodule', 'update', '--init', '--recursive', '-q')
  for (const at of [project, join(root, 'tree')]) for (const { path, remedy } of auditGitStateAgainstPrevious(at, null)) assert.doesNotMatch(remedy, /rm -rf/, path)
})
