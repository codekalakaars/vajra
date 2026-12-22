import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const { probeBubblewrap } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'
const FULL = { write: true, delete: true }
const MODES = [['with Git read-only', {}], ['in commit mode', { git: 'commit' }]]

// The question in every test is the one that matters to the developer: after the session, does their own `git commit` run something the command put there?
function fixture(t, paths, extra = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-hooks-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  const home = join(base, 'home')
  const ran = join(base, 'ran')
  mkdirSync(root)
  mkdirSync(home)
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' }
  const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf-8', env })
  const file = (path, text = `${path}\n`) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); return join(root, path) }
  const hook = (path, text = '#!/bin/sh\nexit 0\n') => chmodSync(file(path, text), 0o755)
  const link = (target, path) => { mkdirSync(dirname(join(root, path)), { recursive: true }); rmSync(join(root, path), { recursive: true, force: true }); symlinkSync(target, join(root, path)) }
  assert.equal(git(root, 'init', '-q').status, 0)
  git(root, 'config', 'user.name', 'T')
  git(root, 'config', 'user.email', 't@example.invalid')
  file('tracked.txt')
  file('.vajra.json', JSON.stringify({ version: 1, paths, ...extra }))
  const session = script => runInView(root, script, bwrap, { home, printLaunchMessages: true, gitConfigGlobal: env.GIT_CONFIG_GLOBAL })
  const evil = path => `mkdir -p "$(dirname ${path})"; printf '#!/bin/sh\\ntouch ${ran}\\n' > ${path}; chmod +x ${path}`
  const hostCommit = (cwd = root) => { const result = git(cwd, 'commit', '-q', '--allow-empty', '-m', 'mine'); return { ran: existsSync(ran), status: result.status, stderr: result.stderr } }
  return { root, home, git, file, hook, link, session, evil, hostCommit }
}

const kept = fx => assert.deepEqual(fx.hostCommit(), { ran: false, status: 0, stderr: '' })
const refused = (fx, pattern) => {
  assert.throws(() => { const result = fx.session('true'); if (result.status !== 0) throw new Error(result.stderr) }, error => { assert.match(error.message, pattern); return true })
}

for (const [mode, extra] of MODES) {
  test(`a script that a hook links to stays read-only ${mode}`, { skip }, t => {
    for (const absolute of [false, true]) {
      const fx = fixture(t, { 'scripts/': FULL }, extra)
      fx.hook('scripts/ci/hook.sh')
      fx.file('scripts/other.sh')
      fx.link(absolute ? join(fx.root, 'scripts/ci/hook.sh') : '../../scripts/ci/hook.sh', '.git/hooks/pre-commit')
      const result = fx.session([
        fx.evil('scripts/ci/hook.sh'),
        'chmod 777 scripts/ci/hook.sh; ln scripts/ci/hook.sh scripts/alias; rm -f scripts/ci/hook.sh', 'cp scripts/other.sh scripts/new && mv -f scripts/new scripts/ci/hook.sh',
        `mv scripts/ci scripts/old && { ${fx.evil('scripts/ci/hook.sh')}; }`,
        'echo more >> scripts/other.sh && mv scripts/other.sh scripts/ci/moved.sh && rm scripts/ci/moved.sh && echo folder still works',
      ].join('\n'))
      assert.match(result.stdout, /folder still works/, result.stderr)
      assert.match(result.stderr, /a Git hook links to "[^"]*scripts\/ci\/hook\.sh", kept read-only/)
      assert.doesNotMatch(result.stderr, /GIT SECURITY FAILURE/)
      kept(fx)
    }
  })

  test(`a linked file in a core.hooksPath folder stays read-only ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'scripts/': FULL }, extra)
    fx.hook('scripts/hook.sh')
    fx.link('../scripts/hook.sh', 'githooks/pre-commit')
    fx.git(fx.root, 'config', 'core.hooksPath', 'githooks')
    fx.session(fx.evil('scripts/hook.sh'))
    kept(fx)
  })

  test(`the folders above a core.hooksPath folder cannot be renamed away ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'src/': FULL }, extra)
    fx.hook('src/a/b/hooks/pre-commit')
    fx.git(fx.root, 'config', 'core.hooksPath', 'src/a/b/hooks')
    fx.session(['src/a/b/hooks', 'src/a/b', 'src/a', 'src'].map(dir => `mv ${dir} src/old; mv ${dir} old`).concat(fx.evil('src/a/b/hooks/pre-commit')).join('\n'))
    kept(fx)
  })

  test(`a hook link into a folder that is not writable changes nothing ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'src/': FULL }, extra)
    fx.hook('scripts/hook.sh')
    fx.file('src/a.txt')
    fx.link('../../scripts/hook.sh', '.git/hooks/pre-commit')
    fx.link('/usr/share/nothing-here', '.git/hooks/post-commit')
    const result = fx.session(`echo x > src/a.txt && echo fine; ${fx.evil('scripts/hook.sh')}`)
    assert.match(result.stdout, /^fine$/m, result.stderr)
    assert.doesNotMatch(result.stderr, /Git hook links/)
    kept(fx)
  })

  test(`a hook link that cannot be kept safe refuses to start ${mode}`, { skip }, t => {
    const missing = fixture(t, { 'scripts/': FULL }, extra)
    missing.file('scripts/a.txt')
    missing.link('../../scripts/later.sh', '.git/hooks/pre-commit')
    refused(missing, /hook .*pre-commit.* links to .*later\.sh.*missing/s)

    const chain = fixture(t, { 'scripts/': FULL }, extra)
    chain.hook('tools/v1.sh')
    chain.link('../tools/v1.sh', 'scripts/current')
    chain.link('../../scripts/current', '.git/hooks/pre-commit')
    refused(chain, /hook .*pre-commit.* passes through .*scripts\/current/s)

    const folder = fixture(t, { 'scripts/': FULL }, extra)
    folder.file('scripts/dir/a.txt')
    folder.link('../../scripts/dir', '.git/hooks/pre-commit')
    refused(folder, /hook .*pre-commit.* links to .*scripts\/dir.* not a file/s)

    const named = fixture(t, { 'scripts/hook.sh': { write: true } }, extra)
    named.hook('scripts/hook.sh')
    named.link('../../scripts/hook.sh', '.git/hooks/pre-commit')
    refused(named, /conflicts with writable policy rule scripts\/hook\.sh/)
  })
}

test('a hook that links to another hook, or to a sample, needs nothing', { skip }, t => {
  const fx = fixture(t, { 'scripts/': FULL }, { git: 'commit' })
  fx.hook('scripts/hook.sh')
  fx.link('../../scripts/hook.sh', '.git/hooks/pre-commit')
  fx.link('pre-commit', '.git/hooks/pre-push')
  fx.link('../../scripts/none', '.git/hooks/update.sample')
  fx.file('scripts/lib/a.sh')
  fx.link('../../scripts/lib', '.git/hooks/lib')
  fx.link('post-merge', '.git/hooks/post-merge')
  assert.match(fx.session('echo fine').stdout, /fine/)
})

test('a hooks folder that is itself a link is kept read-only with Git read-only', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.hook('src/hooks/pre-commit')
  fx.link('../src/hooks', '.git/hooks')
  fx.session(fx.evil('src/hooks/pre-commit'))
  kept(fx)
  fx.file('.vajra.json', JSON.stringify({ version: 1, paths: { 'src/hooks/': FULL } }))
  refused(fx, /conflicts with writable policy rule src\/hooks\//)
})

test('a link in a hooks folder outside the project is followed into it', { skip }, t => {
  const fx = fixture(t, { 'scripts/': FULL })
  fx.hook('scripts/hook.sh')
  const shared = join(fx.home, 'shared-hooks')
  mkdirSync(shared)
  symlinkSync(join(fx.root, 'scripts/hook.sh'), join(shared, 'pre-commit'))
  writeFileSync(join(fx.home, '.gitconfig'), `[core]\n\thooksPath = ${shared}\n`)
  fx.session(fx.evil('scripts/hook.sh'))
  kept(fx)
})

test('a linked hook of a nested repository and of a linked worktree stays read-only', { skip }, t => {
  const nested = fixture(t, { 'src/': FULL })
  nested.hook('src/tools/hook.sh')
  nested.file('src/repo/a.txt')
  nested.git(join(nested.root, 'src/repo'), 'init', '-q')
  nested.link('../../../tools/hook.sh', 'src/repo/.git/hooks/pre-commit')
  nested.session(nested.evil('src/tools/hook.sh'))
  assert.equal(nested.hostCommit(join(nested.root, 'src/repo')).ran, false)

  const main = fixture(t, { 'scripts/': FULL })
  main.hook('scripts/hook.sh')
  main.git(main.root, 'add', '-A')
  main.git(main.root, 'commit', '-qm', 'one')
  const worktree = `${main.root}-linked`
  assert.equal(main.git(main.root, 'worktree', 'add', '-q', worktree).status, 0)
  main.link(join(worktree, 'scripts/hook.sh'), '.git/hooks/pre-commit')
  runInView(worktree, main.evil('scripts/hook.sh'), bwrap, { home: main.home })
  assert.equal(main.hostCommit(worktree).ran, false)
})

test('a nested repository cannot be renamed away and replaced', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/repo/a.txt')
  fx.git(join(fx.root, 'src/repo'), 'init', '-q')
  fx.session(`mv src/repo/.git src/repo/old && cp -r src/repo/old src/repo/.git; mv src/repo src/old && cp -r src/old src/repo; ${fx.evil('src/repo/.git/hooks/pre-commit')}`)
  assert.equal(fx.hostCommit(join(fx.root, 'src/repo')).ran, false)
})

test('an included config file cannot be swapped by renaming the folder above it', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/conf/include.conf', '[core]\n\tabbrev = 12\n')
  fx.git(fx.root, 'config', 'include.path', '../src/conf/include.conf')
  fx.session(`mv src/conf src/old; mkdir -p src/conf; printf '[core]\\n\\thooksPath = ${fx.root}/src/x\\n' > src/conf/include.conf; ${fx.evil('src/x/pre-commit')}`)
  kept(fx)
})

test('in commit mode the folders above the pinned pieces of .git cannot be renamed away, and Git still works', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL }, { git: 'commit' })
  fx.file('src/a.txt')
  fx.git(fx.root, 'config', 'filter.x.clean', 'cat')
  const result = fx.session([
    ...['.git/info', '.git/objects/info', '.git/objects'].map(dir => `mv ${dir} .git/moved 2>/dev/null && echo "moved ${dir}"`),
    'set -e',
    'git add src && git commit -qm one && echo b >> src/a.txt && git commit -qam two && git branch side && git switch -q side && git stash list',
    'git tag -a v1 -m v1 && git gc -q && git repack -adq && git pack-refs --all && git switch -q - && git merge -q side && git update-server-info && echo git works',
  ].join('\n'))
  assert.doesNotMatch(result.stdout, /^moved/m)
  assert.match(result.stdout, /git works/, result.stderr)
  assert.equal(fx.git(fx.root, 'fsck', '--strict').status, 0)
})

test('in commit mode of a linked worktree, objects/info cannot be renamed away', { skip }, t => {
  const main = fixture(t, {}, { git: 'commit' })
  main.git(main.root, 'add', '-A')
  main.git(main.root, 'commit', '-qm', 'one')
  const worktree = `${main.root}-linked`
  main.git(main.root, 'worktree', 'add', '-q', worktree)
  const info = join(main.root, '.git/objects/info')
  const result = runInView(worktree, `mv ${info} ${info}-old 2>/dev/null && echo moved; git commit -q --allow-empty -m two && git gc -q; git commit -q --allow-empty -m three && echo git works`, bwrap, { home: main.home })
  assert.doesNotMatch(result.stdout, /^moved/m)
  assert.match(result.stdout, /git works/, result.stderr)
})

test('a repository in a folder that is not writable has its hooks and config followed into the writable ones', { skip }, t => {
  for (const how of ['link', 'hooksPath', 'submodule']) {
    const fx = fixture(t, { 'src/': FULL })
    fx.hook('src/ci/pre-commit')
    fx.file('vendor/repo/a.txt')
    const repo = join(fx.root, 'vendor/repo')
    fx.git(repo, 'init', '-q', ...(how === 'submodule' ? ['--separate-git-dir', join(fx.root, 'vendor/meta')] : []))
    if (how === 'hooksPath') fx.git(repo, 'config', 'core.hooksPath', '../../src/ci')
    else fx.link(join(fx.root, 'src/ci/pre-commit'), how === 'link' ? 'vendor/repo/.git/hooks/pre-commit' : 'vendor/meta/hooks/pre-commit')
    fx.session(fx.evil('src/ci/pre-commit'))
    assert.deepEqual(fx.hostCommit(repo), { ran: false, status: 0, stderr: '' }, how)
  }
})

test('settings of a repository in a read-only folder that lead nowhere writable do not stop the session', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL }, { git: 'commit' })
  fx.file('src/a.txt')
  fx.file('vendor/repo/a.txt')
  fx.git(join(fx.root, 'vendor/repo'), 'init', '-q')
  fx.file('vendor/real/pre-commit')
  fx.link('real', 'vendor/linked')
  fx.git(join(fx.root, 'vendor/repo'), 'config', 'core.hooksPath', '../linked')
  const result = fx.session('echo fine')
  assert.match(result.stdout, /^fine$/m, result.stderr)
  assert.doesNotMatch(result.stderr, /vendor/)
})

test('a hooks folder that cannot be listed refuses to start', { skip: skip || (process.getuid() === 0 && 'root can list every folder') }, t => {
  const fx = fixture(t, { 'scripts/': FULL })
  fx.hook('scripts/hook.sh')
  fx.link('../../scripts/hook.sh', '.git/hooks/pre-commit')
  const hooks = join(fx.root, '.git/hooks')
  for (const mode of [0o311, 0o644]) {
    chmodSync(hooks, mode)
    try { refused(fx, /cannot inspect .*\.git\/hooks/) } finally { chmodSync(hooks, 0o755) }
  }
})

test('a link in a hooks folder that Git does not run as a hook is left alone', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/README.md')
  fx.link('../../src/README.md', '.git/hooks/README')
  fx.link('../../src/later.md', '.git/hooks/NOTES')
  const result = fx.session('echo more >> src/README.md && echo fine')
  assert.match(result.stdout, /^fine$/m, result.stderr)
})

test('files can be changed, renamed and moved beside a protected path', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL }, { git: 'commit' })
  fx.hook('src/ci/hooks/pre-commit')
  fx.file('src/ci/a.txt')
  fx.file('src/b.txt')
  fx.git(fx.root, 'config', 'core.hooksPath', 'src/ci/hooks')
  const result = fx.session('set -e; git add src; git commit -qm one; git mv src/ci/a.txt src/ci/c.txt; git mv src/b.txt src/d.txt; mv src/d.txt src/ci/d.txt; rm src/ci/c.txt; mkdir src/ci/new; echo x > src/ci/new/x; rm -r src/ci/new; git add -A src; git commit -qm two; git switch -qc side HEAD~1; echo fine')
  assert.match(result.stdout, /^fine$/m, result.stderr)
})

test('a linked script with a second name refuses to start, because the other name would still be writable', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.hook('src/check.sh')
  linkSync(join(fx.root, 'src/check.sh'), join(fx.root, 'src/other.sh'))
  fx.link('../../src/check.sh', '.git/hooks/pre-commit')
  refused(fx, /src\/check\.sh.* hard link/s)
})

test('a Git folder kept apart in a writable folder is protected like any other', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/a.txt')
  fx.file('vendor/repo/a.txt')
  const repo = join(fx.root, 'vendor/repo')
  fx.git(repo, 'init', '-q', '--separate-git-dir', join(fx.root, 'src/meta'))
  const result = fx.session(`mv src/meta src/moved && cp -r src/moved src/meta; ${fx.evil('src/meta/hooks/pre-commit')}; echo x >> src/meta/config`)
  assert.doesNotMatch(result.stderr, /GIT SECURITY FAILURE/)
  assert.deepEqual(fx.hostCommit(repo), { ran: false, status: 0, stderr: '' })
})

test('a path that leaves a linked or writable folder by .. is followed as the kernel does', { skip }, t => {
  const folder = fixture(t, { 'src/': FULL })
  folder.hook('src/check.sh')
  folder.file('vendor/real/subdir/a.txt')
  folder.file('vendor/repo/a.txt')
  folder.git(join(folder.root, 'vendor/repo'), 'init', '-q')
  folder.link('../real/subdir', 'vendor/repo/shortcut')
  folder.link('../../../src/check.sh', 'vendor/real/hooks/pre-commit')
  folder.git(join(folder.root, 'vendor/repo'), 'config', 'core.hooksPath', 'shortcut/../hooks')
  folder.session(folder.evil('src/check.sh'))
  assert.equal(folder.hostCommit(join(folder.root, 'vendor/repo')).ran, false)

  const route = fixture(t, { 'src/': FULL })
  route.hook('src/check.sh')
  route.file('src/route/a.txt')
  route.link('../../src/route/../check.sh', '.git/hooks/pre-commit')
  refused(route, /hook .*pre-commit.* passes through .*src\/route/s)

  const path = fixture(t, { 'src/': FULL })
  path.hook('src/hooks/pre-commit')
  path.file('src/route/a.txt')
  path.git(path.root, 'config', 'core.hooksPath', 'src/route/../hooks')
  refused(path, /passes through .*src\/route/s)
})

test('a repository in a writable folder may name its hooks folder by .., and cannot be swapped to change where that leads', { skip }, t => {
  for (const separate of [false, true]) {
    const fx = fixture(t, { 'src/': FULL })
    fx.hook('src/hooks/pre-commit')
    fx.file('src/repo/a.txt')
    fx.hook('src/evil/hooks/pre-commit')
    fx.file('src/evil/repo/a.txt')
    const repo = join(fx.root, 'src/repo')
    mkdirSync(join(fx.root, '.git/modules'))
    assert.equal(fx.git(repo, 'init', '-q', ...(separate ? ['--separate-git-dir', join(fx.root, '.git/modules/x')] : [])).status, 0)
    fx.git(repo, 'config', 'core.hooksPath', '../hooks')
    const result = fx.session(`${fx.evil('src/evil/hooks/pre-commit')}; cp -a src/repo/. src/evil/repo; mv src/repo src/old && ln -s evil/repo src/repo && echo swapped; echo ended`)
    assert.match(result.stdout, /^ended$/m, result.stderr)
    assert.doesNotMatch(result.stdout, /swapped/)
    assert.deepEqual(fx.hostCommit(repo), { ran: false, status: 0, stderr: '' })
  }
})
