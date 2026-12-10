import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * A linked worktree (`git worktree add`, as T3 Code makes per thread) through the full stack:
 * the project's `.git` is a pointer file at metadata outside the project. Read-only git must work
 * there, writes under the main repository's git directory must fail, the main working tree and
 * other worktrees' admin directories must not be visible, and a pointer at anything that is not
 * provably this worktree's admin directory is refused before anything is created.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { detectLinkedWorktree, LinkedWorktreeError } = await import(pathToFileURL(join(dist, 'view', 'linked-worktree.js')).href)
const { snapshotGitState, auditGitState, formatGitAudit } = await import(pathToFileURL(join(dist, 'session', 'git-audit.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

function gitEnv(home) {
  return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
}

function git(cwd, home, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8', env: gitEnv(home) })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result
}

/** A main repository with two commits and two linked worktrees under a throwaway home. */
function world(t, { mainInsideHome = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-linked-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home)
  const main = mainInsideHome ? join(home, 'main') : join(root, 'main')
  mkdirSync(join(main, 'src'), { recursive: true })
  writeFileSync(join(main, 'README.md'), 'hello\n')
  writeFileSync(join(main, 'src', 'tracked.txt'), 'tracked\n')
  git(main, home, 'init', '-q')
  git(main, home, 'config', 'user.name', 'Vajra Test')
  git(main, home, 'config', 'user.email', 'vajra@example.invalid')
  git(main, home, 'add', '.')
  git(main, home, 'commit', '-qm', 'init')
  writeFileSync(join(main, 'README.md'), 'hello\nsecond\n')
  git(main, home, 'commit', '-qam', 'second')
  const worktree = join(home, 'wt1')
  const other = join(home, 'wt2')
  git(main, home, 'worktree', 'add', '-q', '-b', 'wt1', worktree)
  git(main, home, 'worktree', 'add', '-q', '-b', 'wt2', other)
  writeFileSync(join(worktree, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  return { root, home, main, worktree, other, common: join(main, '.git') }
}

function treeHash(dir) {
  const entries = []
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = lstatSync(path)
      if (info.isDirectory()) walk(path)
      else entries.push(`${path.slice(dir.length)}\0${createHash('sha256').update(readFileSync(path)).digest('hex')}`)
    }
  }
  walk(dir)
  return createHash('sha256').update(entries.join('\n')).digest('hex')
}

test('read-only git works in a linked worktree whose main repository is outside the home directory', { skip }, t => {
  const { home, worktree } = world(t)
  writeFileSync(join(worktree, 'README.md'), 'hello\nsecond\nedited in the worktree\n')
  const result = runInView(worktree, [
    'git status --short',
    'git log --oneline',
    'git diff',
    'git show HEAD --stat',
    'git branch -a',
    'git ls-files',
    'git rev-parse --show-toplevel',
    'git blame README.md | head -2',
    'git grep hello',
    'echo GIT_OPTIONAL_LOCKS=$GIT_OPTIONAL_LOCKS',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, / M README\.md/)
  assert.match(result.stdout, /second/)
  assert.match(result.stdout, /edited in the worktree/)
  assert.match(result.stdout, /wt1/)
  assert.match(result.stdout, new RegExp(worktree.replaceAll('/', '\\/')))
  assert.match(result.stdout, /GIT_OPTIONAL_LOCKS=0/)
  assert.doesNotMatch(result.stderr, /SECURITY FAILURE/)
})

test('read-only git works when the main repository is inside the home directory', { skip }, t => {
  const { home, worktree } = world(t, { mainInsideHome: true })
  const result = runInView(worktree, 'git status --short && git log --oneline -1 && git ls-files', bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /second/)
  assert.match(result.stdout, /README\.md/)
})

test('git writes in a linked worktree fail cleanly and leave the main git directory byte-identical', { skip }, t => {
  const { home, main, common, worktree } = world(t)
  writeFileSync(join(worktree, 'README.md'), 'hello\nsecond\nchanged\n')
  const before = treeHash(common)
  const result = runInView(worktree, [
    '! git add README.md',
    '! git commit -m changed',
    '! git branch newbranch',
    '! git checkout -b checkout-branch',
    '! git tag newtag',
    '! git stash',
    'echo writes-refused',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /writes-refused/)
  assert.equal(treeHash(common), before)
  assert.doesNotMatch(git(main, home, 'branch', '--list').stdout, /newbranch|checkout-branch/)
  assert.equal(git(main, home, 'tag', '--list').stdout.trim(), '')
  assert.equal(git(main, home, 'status', '--porcelain').stdout.trim(), '')
})

test('the view has no main working tree, no other worktree admin directory, and no writable git metadata', { skip }, t => {
  const { home, main, common, worktree, other } = world(t)
  const configBefore = readFileSync(join(common, 'config'), 'utf-8')
  const hooksBefore = existsSync(join(common, 'hooks', 'pre-commit'))
  const result = runInView(worktree, [
    `test ! -e ${main}/README.md`,
    `test ! -e ${main}/src/tracked.txt`,
    `test "$(ls ${common}/worktrees)" = wt1`,
    `! touch ${common}/worktrees/wt2/index`,
    `! echo hacked >> ${common}/config`,
    `! echo hacked > ${common}/hooks/pre-commit`,
    `! echo hacked > ${join(common, 'worktrees', 'wt1', 'index')}`,
    `! echo hacked > .git`,
    'echo isolated',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /isolated/)
  assert.equal(readFileSync(join(common, 'config'), 'utf-8'), configBefore)
  assert.equal(existsSync(join(common, 'hooks', 'pre-commit')), hooksBefore)
  assert.equal(existsSync(join(other, '.git')), true)
})

test('view mounts and Landlock grants for a linked worktree are the same list', { skip }, t => {
  const { home, main, common, worktree } = world(t)
  const previousHome = process.env.HOME
  let launch
  process.env.HOME = home
  try {
    launch = prepareLaunch(worktree, bwrap, null)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
  t.after(() => launch.cleanup())
  const linked = launch.view.linkedWorktree
  assert.ok(linked, 'the linked worktree was detected')
  assert.equal(linked.commonDir, common)
  assert.equal(linked.gitdir, join(common, 'worktrees', 'wt1'))
  assert.ok(linked.binds.includes(join(common, 'objects')))
  assert.ok(!linked.binds.some(path => path.startsWith(main) && !path.startsWith(common)), 'no working-tree path is bound')

  const policy = JSON.parse(launch.args.find(arg => {
    try { return Array.isArray(JSON.parse(arg).readExecute) } catch { return false }
  }))
  const mounts = new Set()
  for (let index = 0; index < launch.args.length; index++) {
    const flag = launch.args[index]
    if (flag === '--ro-bind' || flag === '--bind') mounts.add(launch.args[index + 2])
    else if (flag === '--tmpfs' || flag === '--dir') mounts.add(launch.args[index + 1])
  }
  for (const path of linked.grants) {
    assert.ok(policy.readExecute.includes(path), `Landlock grants ${path}`)
    assert.ok(mounts.has(path), `the view contains ${path}`)
  }
  assert.ok(!policy.readExecute.includes(join(common, 'worktrees', 'wt2')))
  assert.ok(!mounts.has(join(common, 'worktrees', 'wt2')))
  assert.ok(!policy.readExecute.includes(main))
})

test('commit mode in a linked worktree is refused, naming read-only as the only support', (t) => {
  const { home, worktree } = world(t)
  writeFileSync(join(worktree, '.vajra.json'), JSON.stringify({ version: 1, git: 'commit', paths: { 'src/': { write: true } } }))
  assert.throws(() => loadProjectPolicy(worktree), /linked worktrees support only read-only git for now/)
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    assert.throws(() => prepareLaunch(worktree, bwrap, null), /linked worktrees support only read-only git for now/)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('the git audit watches a linked worktree admin directory and its common directory', (t) => {
  const { worktree, common } = world(t)
  const snapshot = snapshotGitState(worktree)
  assert.ok(snapshot.gitDirs.includes(join(common, 'worktrees', 'wt1')), 'the per-worktree admin directory is watched')
  assert.ok(snapshot.gitDirs.includes(common), 'the common directory is watched')
  assert.deepEqual(formatGitAudit(auditGitState(worktree, snapshot)), [])
})

test('a relative gitdir pointer resolves against the project', (t) => {
  const { home, worktree } = world(t)
  const absolute = readFileSync(join(worktree, '.git'), 'utf-8')
  const target = absolute.trim().replace('gitdir: ', '')
  writeFileSync(join(worktree, '.git'), `gitdir: ${relative(worktree, target)}\n`)
  const detected = detectLinkedWorktree(worktree, home)
  assert.equal(detected?.gitdir, target)
  assert.equal(detected?.commonDir, join(target, '..', '..'))
})

test('a malicious or mistaken .git pointer is refused before anything is bound', (t) => {
  const { root, home, main, worktree, common } = world(t)
  const refuse = (setup, pattern) => {
    setup()
    assert.throws(() => detectLinkedWorktree(worktree, home), err => err instanceof LinkedWorktreeError && pattern.test(err.message))
  }
  // An arbitrary directory with a hook-looking config: no commondir proof, refused.
  const evil = join(root, 'evil')
  mkdirSync(evil)
  writeFileSync(join(evil, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(evil, 'config'), '[core]\n fsmonitor = /bin/true\n')
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${evil}\n`), /commondir|cannot be read|does not exist/)

  // /etc and the filesystem root have no admin directory proof either.
  refuse(() => writeFileSync(join(worktree, '.git'), 'gitdir: /etc\n'), /commondir|HEAD|does not exist/)
  refuse(() => writeFileSync(join(worktree, '.git'), 'gitdir: /\n'), /commondir|HEAD|does not exist/)

  // Another worktree's admin directory: its gitdir back-pointer names the other worktree.
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`), /does not belong to this worktree/)

  // A perfectly shaped fake inside ~/.ssh is refused on where it lives, before shape is trusted.
  const sshFake = join(home, '.ssh', 'worktrees', 'x')
  mkdirSync(sshFake, { recursive: true })
  for (const name of ['HEAD', 'commondir', 'gitdir']) writeFileSync(join(sshFake, name), 'x\n')
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${sshFake}\n`), /inside \.ssh under the home directory/)

  // More than one line, and a symlinked .git file, are not pointer files git worktrees have.
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt1')}\ngitdir: /etc\n`), /exactly one line/)
  rmSync(join(worktree, '.git'))
  symlinkSync(join(common, 'worktrees', 'wt1'), join(worktree, '.git'))
  refuse(() => {}, /symbolic link/)
})

test('a symlinked path to a real admin directory cannot be pinned and is refused at startup', (t) => {
  const { root, home, common, worktree } = world(t)
  const link = join(root, 'link-to-common')
  symlinkSync(common, link)
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(link, 'worktrees', 'wt1')}\n`)
  assert.throws(() => detectLinkedWorktree(worktree, home), /resolves through a symbolic link/)
})

test('the CLI runs git in a linked worktree, and refuses a bad pointer with exit 125', { skip }, t => {
  const { home, worktree, common } = world(t)
  const cli = join(dist, 'cli', 'index.js')
  const env = { ...gitEnv(home), TMPDIR: join(home, '..', 'tmp') }
  mkdirSync(env.TMPDIR, { recursive: true })
  const ok = spawnSync(process.execPath, [cli, 'run', '--verbose', '--no-browser', '--agent', 'none', '--', 'git', 'status', '--short'], { cwd: worktree, encoding: 'utf-8', env })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout + ok.stderr, /linked worktree/)
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`)
  const refused = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--agent', 'none', '--', 'git', 'status'], { cwd: worktree, encoding: 'utf-8', env })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /does not belong to this worktree/)
})

test('prepareLaunch refuses a project whose .git pointer is not its own admin directory', (t) => {
  const { home, worktree, common } = world(t)
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`)
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    assert.throws(() => prepareLaunch(worktree, bwrap, null), /does not belong to this worktree/)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})
