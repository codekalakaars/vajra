import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const stateDir = mkdtempSync(join(tmpdir(), 'vajra-workflow-state-'))
process.env.XDG_STATE_HOME = stateDir
process.on('exit', () => rmSync(stateDir, { recursive: true, force: true }))

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch, readSessionPolicy } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { auditGitState, formatGitAudit } = await import(pathToFileURL(join(dist, 'session', 'git-audit.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-workflow-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'src', 'tracked.txt'), 'tracked\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'vajra-workflow-fixture', private: true, scripts: { build: 'echo built > dist/out.txt' } }))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'dist/': { write: true } } }))
  const home = join(root, 'test-home')
  mkdirSync(home)
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf-8', env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  assert.equal(git('init', '-q').status, 0)
  assert.equal(git('config', 'user.name', 'Vajra Test').status, 0)
  assert.equal(git('config', 'user.email', 'vajra@example.invalid').status, 0)
  return root
}

// A deliberately supplied file: the fixture's `.vajra.json` reaches the launch only through this explicit import.
const imported = root => ({ sessionPolicy: readSessionPolicy(join(root, '.vajra.json')), sessionPolicySource: 'imported' })

function commitMode(root) {
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  policy.git = 'commit'
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
}

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf-8', env: { ...process.env, HOME: join(root, 'test-home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  assert.equal(result.status, 0, result.stderr)
  return result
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
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, git: 'commit', paths: { 'packages/app/node_modules/': { write: true }, 'target/': { write: true } } }))
  const scratchHome = mkdtempSync(join(tmpdir(), 'vajra-home-'))
  const previousEnv = { HOME: process.env.HOME, GLOBAL: process.env.GIT_CONFIG_GLOBAL, SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = scratchHome
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  const launch = prepareLaunch(root, bwrap, null, { networkMode: 'open', verbose: true, ...imported(root) })
  try {
    assert.equal(launch.messages.filter(line => line.includes('these folders are writable')).length, 1, launch.messages.join(''))
    assert.ok(launch.messages.some(line => /these folders are writable\. Changes there do not show in git diff, and run when you build or test:/.test(line)))
    assert.ok(launch.messages.some(line => line.includes('packages/app/node_modules/')), launch.messages.join(''))
    assert.ok(launch.messages.some(line => line.includes('target/')), launch.messages.join(''))
    assert.ok(launch.messages.some(line => /git commit mode is on.*blocked by policy/.test(line)))
    assert.ok(launch.messages.some(line => /repositories found at startup/.test(line)))
  } finally {
    launch.cleanup()
    if (previousEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = previousEnv.HOME
    if (previousEnv.GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousEnv.GLOBAL
    if (previousEnv.SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = previousEnv.SYSTEM
    rmSync(scratchHome, { recursive: true, force: true })
  }
})

test('a .git/ rule is still refused', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { '.git/': { write: true } } }))
  assert.throws(() => runInView(root, 'true', bwrap), /rules for ".git" and anything inside it are refused/)
})

test('the project .git stays read-only without commit mode', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'git add src && git commit -m x', bwrap)
  assert.notEqual(result.status, 0, 'adding must fail without git commit mode')
  assert.equal(existsSync(join(root, '.git', 'index')), false, 'the real index stays absent')
})

test('commit mode audits a new commondir at shell exit and reports it again on the next start', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const home = join(root, 'test-home')
  const result = runInView(root, `mkdir -p src/attacker/hooks src/attacker/objects src/attacker/refs && printf '#!/bin/sh\\ntouch src/commondir-hook-ran\\n' > src/attacker/hooks/pre-commit && chmod +x src/attacker/hooks/pre-commit && printf 'ref: refs/heads/main\\n' > src/attacker/HEAD && printf '%s\\n' "$PWD/src/attacker" > .git/commondir`, bwrap, { home })
  assert.match(result.stderr, /GIT AUDIT FINDING: .*\.git\/commondir/)
  assert.match(result.stderr, /src\/attacker/)
  assert.match(result.stderr, /Make safe: rm --/)

  const cacheName = readdirSync(join(home, '.cache', 'vajra', 'projects'))[0]
  rmSync(join(home, '.cache', 'vajra', 'projects', cacheName, 'git-audit.json'))
  const next = runInView(root, 'true', bwrap, { home, printLaunchMessages: true })
  assert.match(next.stderr, /GIT AUDIT FINDING: .*\.git\/commondir/)
})

test('commit mode reports rebase todo exec lines and leaves an ordinary in-progress rebase alone', { skip }, t => {
  const root = project(t)
  commitMode(root)
  mkdirSync(join(root, '.git', 'rebase-merge'))
  writeFileSync(join(root, '.git', 'rebase-merge', 'git-rebase-todo'), 'pick deadbeef ordinary change\n')
  const clean = runInView(root, 'true', bwrap)
  assert.doesNotMatch(clean.stderr, /GIT AUDIT FINDING/)

  writeFileSync(join(root, '.git', 'rebase-merge', 'git-rebase-todo'), 'pick deadbeef ordinary change\nexec touch /tmp/outside\n')
  const result = runInView(root, 'true', bwrap)
  assert.match(result.stderr, /GIT AUDIT FINDING: .*git-rebase-todo/)
  assert.match(result.stderr, /exec touch \/tmp\/outside/)
  assert.match(result.stderr, /git .*rebase --abort/)
})

test('commit mode reports a newly planted undeclared module directory without misclassifying it as mount drift', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const result = runInView(root, 'mkdir -p .git/modules/attacker/hooks && printf "[core]\\n\\tfsmonitor = touch\\\\ marker\\n" > .git/modules/attacker/config && printf "#!/bin/sh\\n" > .git/modules/attacker/hooks/post-checkout', bwrap)
  assert.match(result.stderr, /GIT AUDIT FINDING: .*\.git\/modules\/attacker/)
  assert.doesNotMatch(result.stderr, /GIT SECURITY FAILURE/)
})

test('a clean commit-mode session emits no Git audit finding', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const result = runInView(root, 'true', bwrap)
  assert.doesNotMatch(result.stderr, /GIT AUDIT FINDING|GIT SECURITY FAILURE/)
})

test('a host-side change to protected Git config during the shell is a security failure', { skip }, async t => {
  const root = project(t)
  commitMode(root)
  const saved = { HOME: process.env.HOME, GLOBAL: process.env.GIT_CONFIG_GLOBAL, SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = join(root, 'test-home')
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  let launch
  try {
    launch = prepareLaunch(root, bwrap, null, { networkMode: 'open', ...imported(root) })
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME
    if (saved.GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.GLOBAL
    if (saved.SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = saved.SYSTEM
  }
  launch.env.VAJRA_TEST_COMMAND = 'touch src/audit-running && sleep 2'
  let stderr = ''
  const child = spawn(launch.command, launch.args, { env: launch.env, stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  try {
    {
      const deadline = Date.now() + 15000
      while (!existsSync(join(root, 'src', 'audit-running')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(existsSync(join(root, 'src', 'audit-running')), `the full-stack command started; stderr: ${stderr}`)
    const config = join(root, '.git', 'config')
    writeFileSync(config, `${readFileSync(config, 'utf8')}\n# host changed config mid-session\n`)
    const status = await new Promise(resolve => child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1))))
    assert.equal(status, 0, stderr)
    const audit = formatGitAudit(auditGitState(root, launch.gitAudit))
    assert.ok(audit.some(line => line.includes('GIT SECURITY FAILURE') && line.includes('.git/config')))
  } finally {
    launch.cleanup()
  }
})

test('git commit mode supports measured Git writes and full workflows', { skip }, t => {
  const root = project(t)
  commitMode(root)
  // Git replaces a working file by removing the old one, so switching, merging and restoring need delete on its folder.
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  policy.paths['src/'].delete = true
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const script = [
    'git add src', 'git commit -m initial', 'git commit --amend -m amended',
    'git branch named', 'git checkout -b checkout-branch', 'git switch -c switch-branch',
    'echo stash >> src/tracked.txt', 'git stash', 'git stash pop',
    'git switch -c merge-side', 'echo side > src/side.txt', 'git add src/side.txt', 'git commit -m side',
    'git switch checkout-branch', 'echo main > src/main.txt', 'git add src/main.txt', 'git commit -m main',
    'git merge --no-ff merge-side -m merge',
    'git switch -c conflict-side', 'echo conflict-side > src/tracked.txt', 'git add src/tracked.txt', 'git commit -m conflict-side',
    'git switch checkout-branch', 'echo conflict-main > src/tracked.txt', 'git add src/tracked.txt', 'git commit -m conflict-main',
    'if git merge conflict-side; then exit 71; else test -f .git/MERGE_HEAD; fi',
    'echo resolved > src/tracked.txt', 'git add src/tracked.txt', 'git commit -m conflict-resolution',
    'git switch -c replay-branch', 'echo replay-one > src/replay.txt', 'git add src/replay.txt', 'git commit -m replay-one',
    'echo replay-two >> src/replay.txt', 'git add src/replay.txt', 'git commit -m replay-two',
    'git switch checkout-branch', 'echo base-change > src/base.txt', 'git add src/base.txt', 'git commit -m base-change',
    'git switch replay-branch', 'git rebase checkout-branch',
    'git tag light', 'git tag -a annotated -m annotated',
    'echo restore-me > src/restore.txt', 'git add src/restore.txt', 'git commit -m restore-file',
    'echo dirty > src/restore.txt', 'git restore src/restore.txt',
    'git status --short', 'git log --oneline -3', 'git diff HEAD',
    'git reset --soft HEAD~1', 'git reset --hard HEAD',
    'for i in $(seq 1 15); do echo $i > src/maintenance.txt; git add src/maintenance.txt; git commit -m maintenance-$i; done',
    'git -c gc.auto=1 -c gc.autoDetach=false gc --auto',
    'git gc --prune=now',
  ].join(' && ')
  const result = runInView(root, script, bwrap)
  assert.equal(result.status, 0, result.stderr + '\n' + result.stdout)
  assert.ok(git(root, 'log', '-1', '--pretty=%s').stdout.trim().startsWith('maintenance-'))
  assert.equal(git(root, 'tag', '--list', 'annotated').stdout.trim(), 'annotated')
})

test('git configuration changes fail cleanly and leave no config.lock', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const before = readFileSync(join(root, '.git', 'config'), 'utf-8')
  const result = runInView(root, '! git config --local x y && ! git config --local core.hooksPath /tmp/hooks && ! git config --local core.fsmonitor /tmp/fsmon && ! git config --local alias.pwn !touch && ! git config --local filter.pwn.clean /tmp/filter', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, '.git', 'config'), 'utf-8'), before)
  assert.equal(existsSync(join(root, '.git', 'config.lock')), false)
})

test('root Git config, hooks, attributes, alternates and worktree metadata stay read-only in commit mode', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const hook = join(root, '.git', 'hooks', 'pre-commit')
  const attrs = join(root, '.git', 'info', 'attributes')
  const alternates = join(root, '.git', 'objects', 'info', 'alternates')
  const result = runInView(root, "! echo 'touch /tmp/pwned' > .git/hooks/pre-commit && ! echo x=y > .git/config.worktree && ! mkdir .git/worktrees/new && ! echo '*.txt filter=pwn' > .git/info/attributes && ! echo /tmp/objects > .git/objects/info/alternates && ! echo https://example.invalid > .git/objects/info/http-alternates", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(hook), false)
  assert.equal(readFileSync(attrs, 'utf-8'), '')
  assert.equal(readFileSync(alternates, 'utf-8'), '')
  assert.equal(readFileSync(join(root, '.git', 'objects', 'info', 'http-alternates'), 'utf-8'), '')
  assert.equal(existsSync(join(root, '.git', 'worktrees', 'new')), false)
})

test('submodule gitdir hooks stay read-only in commit mode', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const sub = join(root, '.git', 'modules', 'x')
  mkdirSync(join(root, '.git', 'modules'), { recursive: true })
  const vendor = join(root, 'src', 'vendor')
  mkdirSync(vendor)
  const env = { ...process.env, HOME: join(root, 'test-home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  const init = spawnSync('git', ['init', '-q', '--separate-git-dir', sub, vendor], { cwd: root, encoding: 'utf-8', env })
  assert.equal(init.status, 0, init.stderr)
  mkdirSync(join(root, 'src', 'submodule-hooks'))
  const setHooks = spawnSync('git', ['config', 'core.hooksPath', '../submodule-hooks'], { cwd: vendor, encoding: 'utf-8', env })
  assert.equal(setHooks.status, 0, setHooks.stderr)
  const result = runInView(root, "! echo 'touch /tmp/pwned' > .git/modules/x/hooks/pre-commit && ! echo '#!/bin/sh' > src/submodule-hooks/pre-commit", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(sub, 'hooks', 'pre-commit')), false)
  assert.equal(existsSync(join(root, 'src', 'submodule-hooks', 'pre-commit')), false)
})

test('submodule config cannot point hooks at a writable project folder', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  const subGit = join(root, '.git', 'modules', 'x')
  const vendor = join(root, 'src', 'vendor')
  mkdirSync(dirname(subGit), { recursive: true })
  mkdirSync(vendor, { recursive: true })
  const env = { ...process.env, HOME: join(root, 'test-home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  const init = spawnSync('git', ['init', '-q', '--separate-git-dir', subGit, vendor], { cwd: root, encoding: 'utf-8', env })
  assert.equal(init.status, 0, init.stderr)
  writeFileSync(join(root, '.gitmodules'), '[submodule "x"]\n path = src/vendor\n')
  const setHooks = spawnSync('git', ['-C', vendor, 'config', 'core.hooksPath', '../../src/hooks'], { cwd: root, encoding: 'utf-8', env })
  assert.equal(setHooks.status, 0, setHooks.stderr)
  for (const [key, value] of [['user.name', 'Test User'], ['user.email', 'test@example.invalid']]) {
    const identity = spawnSync('git', ['-C', vendor, 'config', key, value], { cwd: root, encoding: 'utf-8', env })
    assert.equal(identity.status, 0, identity.stderr)
  }
  mkdirSync(join(root, 'src', 'hooks'))
  const hook = join(root, 'src', 'hooks', 'pre-commit')
  const marker = join(root, 'submodule-hook-ran')
  const result = runInView(root, "! printf '#!/bin/sh\\ntouch " + marker + "\\n' > src/hooks/pre-commit", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(hook), false)
  writeFileSync(join(vendor, 'tracked.txt'), 'submodule developer change\n')
  const commit = spawnSync('git', ['-C', vendor, 'add', 'tracked.txt'], { cwd: root, encoding: 'utf-8', env })
  assert.equal(commit.status, 0, commit.stderr)
  const hostCommit = spawnSync('git', ['-C', vendor, 'commit', '-m', 'outside'], { cwd: root, encoding: 'utf-8', env })
  assert.equal(hostCommit.status, 0, hostCommit.stderr)
  assert.equal(existsSync(marker), false)
})

test('include.path files and their core.hooksPath directories stay read-only through the full stack', { skip }, t => {
  const root = project(t)
  commitMode(root)
  git(root, 'add', 'src')
  git(root, 'commit', '-m', 'initial')
  const config = join(root, '.git', 'config')
  writeFileSync(config, readFileSync(config, 'utf-8') + '\n[include]\n path = ../src/include.conf\n')
  writeFileSync(join(root, 'src', 'include.conf'), '[core]\n hooksPath = src/hooks\n')
  mkdirSync(join(root, 'src', 'hooks'))
  const previous = { HOME: process.env.HOME, GLOBAL: process.env.GIT_CONFIG_GLOBAL, SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = join(root, 'test-home')
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  let launch
  try {
    launch = prepareLaunch(root, bwrap, null, { networkMode: 'open', ...imported(root) })
    assert.ok(launch.messages.includes(`vajra: git config points at ${JSON.stringify(join(root, 'src', 'include.conf'))}, kept read-only\n`))
    assert.ok(launch.messages.includes(`vajra: git config points at ${JSON.stringify(join(root, 'src', 'hooks'))}, kept read-only\n`))
  } finally {
    launch?.cleanup()
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME
    if (previous.GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous.GLOBAL
    if (previous.SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = previous.SYSTEM
  }
  const marker = join(root, 'host-hook-ran')
  const hook = join(root, 'src', 'hooks', 'pre-commit')
  const result = runInView(root, "! printf '[core]\\n hooksPath = src/evil\\n' > src/include.conf && ! printf '#!/bin/sh\\ntouch '" + marker + "'\\n' > src/hooks/pre-commit", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'include.conf'), 'utf-8'), '[core]\n hooksPath = src/hooks\n')
  assert.equal(existsSync(hook), false)
  writeFileSync(join(root, 'src', 'tracked.txt'), 'later developer change\n')
  git(root, 'add', 'src/tracked.txt')
  git(root, 'commit', '-m', 'developer commit')
  assert.equal(existsSync(marker), false, 'the developer Git command must not run an agent-planted hook')
})

test('core.hooksPath directly configured to a writable-folder directory is pinned read-only', { skip }, t => {
  const root = project(t)
  commitMode(root)
  git(root, 'config', 'core.hooksPath', 'src/.githooks')
  mkdirSync(join(root, 'src', '.githooks'))
  const marker = join(root, 'host-hook-ran')
  const hook = join(root, 'src', '.githooks', 'pre-commit')
  const result = runInView(root, `! printf '#!/bin/sh\\ntouch ${marker}\\n' > src/.githooks/pre-commit`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(hook), false)
  git(root, 'add', 'src')
  git(root, 'commit', '-m', 'outside')
  assert.equal(existsSync(marker), false)
})

test('includeIf and a two-file relative include chain are pinned read-only', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const config = join(root, '.git', 'config')
  writeFileSync(config, readFileSync(config, 'utf-8') + `\n[includeIf "gitdir:${join(root, '.git')}"]\n path = ../src/first.conf\n`)
  writeFileSync(join(root, 'src', 'first.conf'), '[include]\n path = second.conf\n')
  writeFileSync(join(root, 'src', 'second.conf'), '[core]\n hooksPath = src/hooks\n')
  mkdirSync(join(root, 'src', 'hooks'))
  const result = runInView(root, "! printf '[core]\\n alias.pwn = !touch /tmp/pwned\\n' > src/first.conf && ! printf '[core]\\n hooksPath = src/evil\\n' > src/second.conf", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'first.conf'), 'utf-8'), '[include]\n path = second.conf\n')
  assert.equal(readFileSync(join(root, 'src', 'second.conf'), 'utf-8'), '[core]\n hooksPath = src/hooks\n')
})

test('global Git config under a throwaway HOME cannot expose a writable included file', { skip }, t => {
  const root = project(t)
  commitMode(root)
  git(root, 'add', 'src')
  git(root, 'commit', '-m', 'initial')
  const home = join(root, 'test-home')
  const global = join(home, '.gitconfig')
  writeFileSync(global, '[include]\n path = ~/../src/global-include.conf\n')
  writeFileSync(join(root, 'src', 'global-include.conf'), '[core]\n hooksPath = src/global-hooks\n')
  mkdirSync(join(root, 'src', 'global-hooks'))
  const marker = join(root, 'global-hook-ran')
  const result = runInView(root, "! printf '[core]\\n hooksPath = src/evil\\n' > src/global-include.conf && ! printf '#!/bin/sh\\ntouch '" + marker + "'\\n' > src/global-hooks/pre-commit", bwrap, { home, gitConfigGlobal: global })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'global-include.conf'), 'utf-8'), '[core]\n hooksPath = src/global-hooks\n')
  assert.equal(existsSync(join(root, 'src', 'global-hooks', 'pre-commit')), false)
  writeFileSync(join(root, 'src', 'tracked.txt'), 'global config developer change\n')
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: '/dev/null' }
  assert.equal(spawnSync('git', ['add', 'src/tracked.txt'], { cwd: root, env }).status, 0)
  assert.equal(spawnSync('git', ['commit', '-m', 'developer commit'], { cwd: root, env }).status, 0)
  assert.equal(existsSync(marker), false)
})

test('commit mode refuses when it cannot ask Git for the effective config', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const previous = process.env.PATH
  process.env.PATH = join(root, 'no-git-here')
  try {
    assert.throws(() => prepareLaunch(root, bwrap, null, { networkMode: 'open', ...imported(root) }), /cannot read the effective Git configuration/)
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
  }
})

test('missing includes warn and pin their nearest safe parent; an explicit writable conflict refuses startup', { skip }, t => {
  const root = project(t)
  commitMode(root)
  mkdirSync(join(root, 'config'))
  const config = join(root, '.git', 'config')
  writeFileSync(config, readFileSync(config, 'utf-8') + '\n[include]\n path = ../config/missing.conf\n')
  const home = join(root, 'test-home')
  const previous = { HOME: process.env.HOME, GLOBAL: process.env.GIT_CONFIG_GLOBAL, SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  let launch
  try {
    launch = prepareLaunch(root, bwrap, null, { networkMode: 'open', ...imported(root) })
    assert.ok(launch.messages.some(line => /Git config references missing.*missing\.conf/.test(line)))
    assert.ok(launch.args.some((arg, index) => arg === '--ro-bind' && launch.args[index + 1] === join(root, 'config')))
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME
    if (previous.GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous.GLOBAL
    if (previous.SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = previous.SYSTEM
    launch?.cleanup()
  }

  writeFileSync(join(root, 'src', 'include.conf'), '[core]\n hooksPath = src/hooks\n')
  mkdirSync(join(root, 'src', 'hooks'))
  writeFileSync(config, readFileSync(config, 'utf-8') + '\n[include]\n path = ../src/include.conf\n')
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  policy.paths['src/include.conf'] = { write: true }
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  assert.throws(() => runInView(root, 'true', bwrap), /conflicts with writable policy rule src\/include\.conf/)
})

test('a Git config reference that traverses a symlink refuses startup', { skip }, t => {
  const root = project(t)
  commitMode(root)
  const outside = join(dirname(root), 'vajra-config-outside.conf')
  writeFileSync(outside, '[core]\n hooksPath = /tmp/hooks\n')
  t.after(() => rmSync(outside, { force: true }))
  symlinkSync(outside, join(root, 'src', 'linked.conf'))
  const config = join(root, '.git', 'config')
  writeFileSync(config, readFileSync(config, 'utf-8') + '\n[include]\n path = ../src/linked.conf\n')
  assert.throws(() => runInView(root, 'true', bwrap), /passes through a symlink/)
})

test('npm run build works when its script writes dist/', { skip }, t => {
  const root = project(t)
  const result = runInView(root, 'npm run build', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'dist', 'out.txt'), 'utf-8'), 'built\n')
})

test('the project root stays read-only without a create rule', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, 'existing.txt'), 'existing\n')
  const policy = readFileSync(join(root, '.vajra.json'), 'utf-8')
  const result = runInView(root, '! mkdir out && ! touch newfile && ! echo made > redirected.txt && ! echo changed > existing.txt && ! echo tampered > .vajra.json', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(root, 'out')), false)
  assert.equal(existsSync(join(root, 'newfile')), false)
  assert.equal(existsSync(join(root, 'redirected.txt')), false)
  assert.equal(readFileSync(join(root, 'existing.txt'), 'utf-8'), 'existing\n')
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), policy, 'the policy file stays read-only')
})

test('a root create rule allows new names, keeps existing ones read-only, and the created folder is read-only on the next launch', { skip }, t => {
  const root = project(t)
  writeFileSync(join(root, 'existing.txt'), 'existing\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, default: { read: true, create: true }, paths: { 'src/': { write: true }, 'dist/': { write: true } } }))
  const policy = readFileSync(join(root, '.vajra.json'), 'utf-8')

  const first = runInView(root, 'mkdir out && touch newfile && echo first > newfile && ! echo changed > existing.txt && ! rm existing.txt && ! echo tampered > .vajra.json && ! mkdir .git/hacked', bwrap)
  assert.equal(first.status, 0, first.stderr)
  assert.equal(existsSync(join(root, 'out')), true, 'a new folder is made at the root')
  assert.equal(readFileSync(join(root, 'newfile'), 'utf-8'), 'first\n', 'a file made in this session can be rewritten')
  assert.equal(readFileSync(join(root, 'existing.txt'), 'utf-8'), 'existing\n', 'an existing root file is pinned read-only')
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), policy, 'the policy file stays read-only')
  assert.equal(existsSync(join(root, '.git', 'hacked')), false, '.git stays untouched')
  git(root, 'status', '--short')

  const second = runInView(root, '! touch out/second && ! echo changed > out/second && ! echo changed > newfile && ! rm newfile && ! rmdir out', bwrap)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(existsSync(join(root, 'out', 'second')), false, 'the created folder is read-only after a restart')
  assert.equal(readFileSync(join(root, 'newfile'), 'utf-8'), 'first\n', 'the created file is read-only after a restart')
})

test('a nested repository hook cannot be planted', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'vendor'))
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: join(root, 'src', 'vendor'), encoding: 'utf-8' }).status, 0)
  const hook = join(root, 'src', 'vendor', '.git', 'hooks', 'pre-commit')
  const result = runInView(root, "echo 'touch /tmp/pwned' > src/vendor/.git/hooks/pre-commit", bwrap)
  assert.notEqual(result.status, 0, 'the write must be refused')
  assert.equal(existsSync(hook), false, 'the hook must not be in the real repository')
})

test('a nested .git pointer file in a writable folder stays read-only', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'vendor'))
  const pointer = 'gitdir: ../../.git/modules/vendor\n'
  writeFileSync(join(root, 'src', 'vendor', '.git'), pointer)
  const result = runInView(root, "! echo 'gitdir: /tmp/evil' > src/vendor/.git", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'vendor', '.git'), 'utf-8'), pointer)
})

test('a nested repository config cannot redirect hooks into its writable worktree', { skip }, t => {
  const root = project(t)
  const vendor = join(root, 'src', 'vendor')
  mkdirSync(vendor)
  const home = join(root, 'test-home')
  const initialized = spawnSync('git', ['init', '-q'], { cwd: vendor, env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  assert.equal(initialized.status, 0, initialized.stderr)
  const local = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: vendor, env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  assert.equal(local.status, 0, local.stderr)
  mkdirSync(join(vendor, '.githooks'))
  const result = runInView(root, "! echo '#!/bin/sh' > src/vendor/.githooks/pre-commit", bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(vendor, '.githooks', 'pre-commit')), false)
})

test('a write to src/node_modules/ succeeds inside a writable src/', { skip }, t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'node_modules', 'dep'), { recursive: true })
  const result = runInView(root, 'echo changed > src/node_modules/dep/x.js', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'node_modules', 'dep', 'x.js'), 'utf-8'), 'changed\n')
})

test('a normal launch ignores the legacy .vajra.json in the project and applies balanced root creation', { skip }, t => {
  const root = project(t)
  // The fixture's file grants src/ and dist/; nothing was imported, so none of it applies.
  const home = mkdtempSync(join(tmpdir(), 'vajra-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const saved = { HOME: process.env.HOME, GLOBAL: process.env.GIT_CONFIG_GLOBAL, SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' })
  let launch
  try {
    launch = prepareLaunch(root, bwrap, null, { networkMode: 'open' })
  } finally {
    for (const [key, value] of [['HOME', saved.HOME], ['GIT_CONFIG_GLOBAL', saved.GLOBAL], ['GIT_CONFIG_SYSTEM', saved.SYSTEM]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
  try {
    launch.env.VAJRA_TEST_COMMAND = '! echo made > src/new.txt && ! echo made > dist/out.txt && touch newfile'
    const result = spawnSync(launch.command, launch.args, { encoding: 'utf-8', env: launch.env })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(join(root, 'src', 'new.txt')), false)
    assert.equal(existsSync(join(root, 'dist', 'out.txt')), false)
    assert.equal(existsSync(join(root, 'newfile')), true)
  } finally {
    launch.cleanup()
  }
})
