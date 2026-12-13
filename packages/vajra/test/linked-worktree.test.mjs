import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'
import { trustPolicyFile } from './support/trust.mjs'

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

function world(t, { mainInsideHome = false, gitCommit = false } = {}) {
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
  writeFileSync(join(worktree, '.vajra.json'), JSON.stringify({ version: 1, ...(gitCommit ? { git: 'commit' } : {}), paths: { 'src/': { write: true, delete: true }, 'README.md': { write: true } } }))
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

test('why in a read-only linked worktree names git commit mode for .git writes, with and without --op', t => {
  const { root, home, common, worktree } = world(t)
  const cli = join(dist, 'cli', 'index.js')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  const why = args => spawnSync(process.execPath, [cli, 'why', '--project', worktree, ...args], { cwd: worktree, encoding: 'utf-8', env, timeout: 60_000 })

  const refused = why(['--op', 'write', '.git'])
  assert.equal(refused.status, 1, refused.stdout + refused.stderr)
  assert.match(refused.stdout, /git is read-only in this project/)
  assert.match(refused.stdout, /fix: enable git commit mode for this project: the top-level "git": "commit" in \.vajra\.json/)
  assert.match(refused.stdout, /vajra trust/)
  assert.match(refused.stdout, /dashboard's Git mode/)
  assert.match(refused.stdout, /--git commit for this run/)
  assert.doesNotMatch(refused.stdout, /add a "\.git\/?": \{ "write": true \}/)

  const plain = why(['.git'])
  assert.equal(plain.status, 0, plain.stdout + plain.stderr)
  assert.match(plain.stdout, /git is read-only in this project/)
  assert.match(plain.stdout, /path rules cannot name anything under \.git/)

  const commonWrite = why(['--op', 'write', join(common, 'index.lock')])
  assert.equal(commonWrite.status, 1, commonWrite.stdout + commonWrite.stderr)
  assert.match(commonWrite.stdout, /fix: enable git commit mode for this project: the top-level "git": "commit"/)
  assert.doesNotMatch(commonWrite.stdout, /grants\.write/)
})

test('startup in a read-only linked worktree keeps the linked wording and adds how commit mode is enabled', { skip }, t => {
  const { root, home, worktree } = world(t)
  const cli = join(dist, 'cli', 'index.js')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', VAJRA_DASHBOARD: '0' }
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: worktree, encoding: 'utf-8', env, timeout: 120_000 })

  const quiet = run(['run', '--agent', 'none', '--', 'true'])
  assert.equal(quiet.status, 0, quiet.stderr)
  assert.match(quiet.stderr, /git: read-only \(commits blocked; developer: dashboard Git mode, "git": "commit" \+ vajra trust, or --git commit\)/)

  const verbose = run(['run', '--verbose', '--agent', 'none', '--', 'true'])
  assert.equal(verbose.status, 0, verbose.stderr)
  assert.match(verbose.stderr, /linked worktree: read-only git metadata at .* \(its config is shown scrubbed of credentials\); git commands that write under \.git will fail unless the developer enables git commit mode for this project \(the dashboard's Git mode, "git": "commit" in \.vajra\.json trusted with vajra trust, or --git commit for this run\)\./)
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
    launch = prepareLaunch(worktree, bwrap, null, { networkMode: 'open', networkMode: 'open' })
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

test('commit mode in a linked worktree loads, and a malicious pointer still refuses in commit mode', (t) => {
  const { home, worktree, common } = world(t, { gitCommit: true })
  const loaded = loadProjectPolicy(worktree)
  assert.equal(loaded.git, 'commit')
  assert.equal(loaded.kernel.files['.git/'], undefined, 'no in-project .git rule: the pointer file stays read-only')
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    const launch = prepareLaunch(worktree, bwrap, null, { networkMode: 'open', networkMode: 'open' })
    t.after(() => launch.cleanup())
    assert.ok(launch.view.linkedWorktree, 'the linked worktree was detected')
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`)
  assert.throws(() => loadProjectPolicy(worktree), err => /pointer file/.test(err.message) && /does not belong to this worktree/.test(err.message))
  process.env.HOME = home
  try {
    assert.throws(() => prepareLaunch(worktree, bwrap, null, { networkMode: 'open', networkMode: 'open' }), /does not belong to this worktree/)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('commit mode in a linked worktree: add, commit, amend, branch, tag, stash, restore, merge and rebase', { skip }, t => {
  const { home, main, worktree } = world(t, { gitCommit: true })
  const result = runInView(worktree, [
    'echo one >> src/tracked.txt',
    'git add src/tracked.txt && git commit -qm one',
    'git commit --amend -qm one-amended --allow-empty',
    'git checkout -b side-branch',
    'echo side > src/side.txt && git add src/side.txt && git commit -qm side',
    'git checkout wt1',
    'echo main-change >> README.md && git add README.md && git commit -qm main-change',
    'git merge -q --no-edit side-branch',
    'git tag v1 && git tag -a v2 -m "annotated"',
    'echo stashme >> src/tracked.txt && git stash -q && git stash pop -q && git restore src/tracked.txt',
    'git checkout -b replay',
    'echo replay-one > src/replay.txt && git add src/replay.txt && git commit -qm replay-one',
    'echo replay-two >> src/replay.txt && git add src/replay.txt && git commit -qm replay-two',
    'git checkout wt1',
    'echo base-change > src/base.txt && git add src/base.txt && git commit -qm base-change',
    'git checkout replay && git rebase -q wt1',
    'git checkout wt1',
    'git log --oneline | head -20',
    'echo workflow-done',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /workflow-done/)
  assert.doesNotMatch(result.stderr, /SECURITY FAILURE|AUDIT FINDING/)
  const log = git(main, home, 'log', '--oneline', 'wt1').stdout
  assert.match(log, /one-amended/)
  assert.match(log, /base-change/)
  assert.match(git(main, home, 'log', '--oneline', 'replay').stdout, /replay-two/)
  const fsck = spawnSync('git', ['fsck', '--strict'], { cwd: main, encoding: 'utf-8', env: gitEnv(home) })
  assert.equal(fsck.status, 0, fsck.stdout + fsck.stderr)
})

test('commit mode in a linked worktree: config, hooks, pointers, modules, info and other worktrees stay closed', { skip }, t => {
  const { home, main, common, worktree, other } = world(t, { gitCommit: true })
  const admin = join(common, 'worktrees', 'wt1')
  const configBefore = readFileSync(join(common, 'config'), 'utf-8')
  const packedBefore = existsSync(join(common, 'packed-refs')) ? readFileSync(join(common, 'packed-refs'), 'utf-8') : null
  const result = runInView(worktree, [
    `! echo hacked >> ${common}/config`,
    `! echo hacked > ${admin}/config.worktree`,
    `! echo hacked >> ${admin}/commondir`,
    `! echo hacked > ${admin}/gitdir`,
    `! echo hacked > .git`,
    `! (mkdir ${common}/hooks && echo hacked > ${common}/hooks/pre-commit)`,
    `! echo hacked > ${admin}/hooks/pre-commit`,
    `! echo hacked > ${common}/hooks/pre-commit`,
    `! (mkdir -p ${common}/modules/evil && echo '[core]' > ${common}/modules/evil/config)`,
    `! echo hacked > ${common}/info/attributes`,
    `! echo hacked > ${common}/objects/info/alternates`,
    `! echo hacked > ${join(common, 'worktrees', 'wt2', 'index')}`,
    `! touch ${main}/README.md`,
    `! echo hacked >> ${main}/README.md`,
    `! git -c core.hooksPath=${worktree}/src/hooks config core.hooksPath src/hooks`,
    `! git worktree add ${join(home, 'escape')}`,
    `! git worktree remove ${other}`,
    `! git worktree move ${worktree} ${join(home, 'moved-wt')}`,
    `git worktree prune && test -f ${admin}/HEAD`,
    `! git checkout main && test "$(git branch --show-current)" = wt1`,
    `! git -C ${other} status`,
    `ln -s ${common}/config ${common}/refs/heads/evil-link`,
    `! echo hacked > ${common}/refs/heads/evil-link`,
    `rm ${common}/refs/heads/evil-link`,
    `ln -s ${main}/README.md ${common}/objects/evil-link`,
    `! echo hacked > ${common}/objects/evil-link`,
    `rm ${common}/objects/evil-link`,
    'git -c core.fsmonitor=/bin/true -c alias.x=!true status --short',
    'echo attacks-refused',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /attacks-refused/)
  assert.doesNotMatch(result.stderr, /SECURITY FAILURE/)
  assert.equal(readFileSync(join(common, 'config'), 'utf-8'), configBefore)
  assert.equal(existsSync(join(common, 'hooks', 'pre-commit')), false, 'no common hook was planted')
  assert.equal(existsSync(join(common, 'modules')), false, 'no module gitdir was planted in the common dir')
  assert.equal(readFileSync(join(admin, 'config.worktree'), 'utf-8'), '', 'the absent config.worktree was placeholder-created and stayed empty')
  if (packedBefore !== null) assert.equal(readFileSync(join(common, 'packed-refs'), 'utf-8'), packedBefore)
  assert.doesNotMatch(git(main, home, 'status', '--porcelain').stdout, /ever|hacked/)
  const fsck = spawnSync('git', ['fsck', '--strict'], { cwd: main, encoding: 'utf-8', env: gitEnv(home) })
  assert.equal(fsck.status, 0, fsck.stdout + fsck.stderr)
})

test('commit mode in a linked worktree whose main repository is inside the home directory', { skip }, t => {
  const { home, main, worktree } = world(t, { gitCommit: true, mainInsideHome: true })
  const result = runInView(worktree, 'echo home-main >> src/tracked.txt && git add src/tracked.txt && git commit -qm home-main && echo home-main-done', bwrap, { home })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /home-main-done/)
  assert.match(git(main, home, 'log', '--oneline', 'wt1').stdout, /home-main/)
})

test('commit mode with packed refs: branch deletion and gc fail on the read-only packed-refs, commits do not', { skip }, t => {
  const { home, main, worktree } = world(t, { gitCommit: true })
  git(main, home, 'pack-refs', '--all')
  const result = runInView(worktree, [
    'echo packed >> src/tracked.txt && git add src/tracked.txt && git commit -qm packed-commit',
    'git branch to-delete && git checkout -q to-delete && git checkout -q wt1',
    '! git branch -d to-delete',
    '! git gc',
    'echo packed-done',
  ].join(' && '), bwrap, { home })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /packed-done/)
  assert.match(git(main, home, 'log', '--oneline', 'wt1').stdout, /packed-commit/)
})

test('view mounts and Landlock grants agree in commit mode, with the writable subset named separately', { skip }, t => {
  const { home, main, common, worktree } = world(t, { gitCommit: true })
  const previousHome = process.env.HOME
  const previousState = process.env.XDG_STATE_HOME
  let launch
  process.env.HOME = home
  process.env.XDG_STATE_HOME = join(home, '.local', 'state')
  try {
    trustPolicyFile(worktree, process.env)
    launch = prepareLaunch(worktree, bwrap, null, { networkMode: 'open', networkMode: 'open' })
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousState
  }
  t.after(() => launch.cleanup())
  const linked = launch.view.linkedWorktree
  assert.ok(linked, 'the linked worktree was detected')
  const admin = join(common, 'worktrees', 'wt1')
  assert.deepEqual(new Set(linked.writableBinds), new Set([admin, join(common, 'objects'), join(common, 'refs'), join(common, 'logs', 'refs')]))

  const policy = JSON.parse(launch.args.find(arg => {
    try { return Array.isArray(JSON.parse(arg).readExecute) } catch { return false }
  }))
  const writableMounts = new Set()
  const mounts = new Set()
  for (let index = 0; index < launch.args.length; index++) {
    const flag = launch.args[index]
    if (flag === '--bind') { mounts.add(launch.args[index + 2]); writableMounts.add(launch.args[index + 2]) }
    else if (flag === '--ro-bind') mounts.add(launch.args[index + 2])
    else if (flag === '--tmpfs' || flag === '--dir') mounts.add(launch.args[index + 1])
  }
  for (const path of linked.writableGrants) {
    assert.ok(policy.readWrite.includes(path), `Landlock writes ${path}`)
    assert.ok(writableMounts.has(path), `the view binds ${path} writable`)
    assert.ok(!policy.readExecute.includes(path), `${path} is not also granted read-only`)
  }
  for (const path of [...linked.grants.filter(p => !linked.writableBinds.includes(p)), join(common, 'logs')]) {
    assert.ok(policy.readExecute.includes(path), `Landlock reads ${path}`)
    assert.ok(mounts.has(path), `the view contains ${path}`)
    assert.ok(!policy.readWrite.includes(path), `${path} is not granted write`)
  }
  for (const path of linked.protectedBinds) assert.ok(mounts.has(path), `the view pins ${path} read-only`)
  assert.ok(!policy.readWrite.includes(join(common, 'config')), 'common config is not writable')
  assert.ok(!policy.readWrite.includes(join(common, 'packed-refs')), 'packed-refs is not writable')
  assert.ok(!mounts.has(join(common, 'hooks')), 'common hooks are not in the view')
  assert.ok(!mounts.has(join(common, 'modules')), 'common modules are not in the view')
  assert.ok(!policy.readExecute.includes(join(common, 'worktrees', 'wt2')), 'other worktree is not granted')
  assert.ok(!mounts.has(join(common, 'worktrees', 'wt2')), 'other worktree is not mounted')
  assert.ok(!policy.readWrite.includes(main), 'main working tree is not granted')
})

test('the audit detects commondir and gitdir rewrites, a packed-refs change, a rebase exec and a planted module', (t) => {
  const { worktree, common } = world(t, { gitCommit: true })
  const admin = join(common, 'worktrees', 'wt1')
  const auditAfter = (plant) => {
    const snapshot = snapshotGitState(worktree, [join(admin, 'config.worktree')])
    plant()
    return auditGitState(worktree, snapshot)
  }
  let findings = auditAfter(() => writeFileSync(join(admin, 'commondir'), '../evil\n'))
  assert.ok(findings.some(f => f.kind === 'security-failure' && f.path === join(admin, 'commondir')), JSON.stringify(findings))
  writeFileSync(join(admin, 'commondir'), '../..\n')

  const backBefore = readFileSync(join(admin, 'gitdir'), 'utf-8')
  findings = auditAfter(() => writeFileSync(join(admin, 'gitdir'), '/etc/config\n'))
  assert.ok(findings.some(f => f.kind === 'security-failure' && f.path === join(admin, 'gitdir')), JSON.stringify(findings))
  writeFileSync(join(admin, 'gitdir'), backBefore)

  writeFileSync(join(common, 'packed-refs'), '# pack-refs with: peeled fully-peeled sorted\n')
  findings = auditAfter(() => writeFileSync(join(common, 'packed-refs'), '# pack-refs with: peeled fully-peeled sorted\nhacked refs/heads/wt1 0000000000000000000000000000000000000000\n'))
  assert.ok(findings.some(f => f.kind === 'security-failure' && f.path === join(common, 'packed-refs')), JSON.stringify(findings))
  rmSync(join(common, 'packed-refs'))

  findings = auditAfter(() => {
    mkdirSync(join(admin, 'rebase-merge'), { recursive: true })
    writeFileSync(join(admin, 'rebase-merge', 'git-rebase-todo'), 'pick abc1234 x\nexec touch /tmp/pwned\n')
  })
  assert.ok(findings.some(f => f.kind === 'warning' && f.path === join(admin, 'rebase-merge', 'git-rebase-todo') && /exec touch/.test(f.detail)), JSON.stringify(findings))
  rmSync(join(admin, 'rebase-merge'), { recursive: true, force: true })

  findings = auditAfter(() => {
    mkdirSync(join(common, 'modules', 'evil'), { recursive: true })
    writeFileSync(join(common, 'modules', 'evil', 'config'), '[core]\n\thooksPath = /tmp/evil-hooks\n')
  })
  assert.ok(findings.some(f => f.path === join(common, 'modules', 'evil')), JSON.stringify(findings))
  rmSync(join(common, 'modules'), { recursive: true, force: true })
})

test('user-config git commit applies to a linked worktree, and a malicious pointer refuses the same way', { skip }, t => {
  const { home, main, worktree, common } = world(t)
  writeFileSync(join(worktree, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  mkdirSync(join(home, '.config', 'vajra'), { recursive: true })
  chmodSync(join(home, '.config'), 0o700)
  chmodSync(join(home, '.config', 'vajra'), 0o700)
  writeFileSync(join(home, '.config', 'vajra', 'config.json'), JSON.stringify({ version: 1, default: { git: 'commit' } }), { mode: 0o600 })
  const result = runInView(worktree, 'echo usercfg >> src/tracked.txt && git add src/tracked.txt && git commit -qm user-config-commit && echo usercfg-done', bwrap, { home, env: { XDG_CONFIG_HOME: undefined } })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /usercfg-done/)
  assert.match(git(main, home, 'log', '--oneline', 'wt1').stdout, /user-config-commit/)

  writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`)
  assert.throws(() => runInView(worktree, 'true', bwrap, { home, env: { XDG_CONFIG_HOME: undefined } }), /does not belong to this worktree/)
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
  const evil = join(root, 'evil')
  mkdirSync(evil)
  writeFileSync(join(evil, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(evil, 'config'), '[core]\n fsmonitor = /bin/true\n')
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${evil}\n`), /commondir|cannot be read|does not exist/)

  refuse(() => writeFileSync(join(worktree, '.git'), 'gitdir: /etc\n'), /commondir|HEAD|does not exist/)
  refuse(() => writeFileSync(join(worktree, '.git'), 'gitdir: /\n'), /commondir|HEAD|does not exist/)

  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${join(common, 'worktrees', 'wt2')}\n`), /does not belong to this worktree/)

  const sshFake = join(home, '.ssh', 'worktrees', 'x')
  mkdirSync(sshFake, { recursive: true })
  for (const name of ['HEAD', 'commondir', 'gitdir']) writeFileSync(join(sshFake, name), 'x\n')
  refuse(() => writeFileSync(join(worktree, '.git'), `gitdir: ${sshFake}\n`), /inside \.ssh under the home directory/)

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
    assert.throws(() => prepareLaunch(worktree, bwrap, null, { networkMode: 'open', networkMode: 'open' }), /does not belong to this worktree/)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})
