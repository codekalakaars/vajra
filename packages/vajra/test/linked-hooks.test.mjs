import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const { probeBubblewrap } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
const { planView } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'plan.js')).href)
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

const setHooks = dir => `printf '[core]\\n\\thooksPath = ${dir}\\n'`
const second = (fx, from, to) => { mkdirSync(dirname(join(fx.root, to)), { recursive: true }); linkSync(join(fx.root, from), join(fx.root, to)) }

for (const [mode, extra] of MODES) {
  test(`an include path that leaves a writable folder by .. refuses to start ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'src/': FULL }, extra)
    fx.file('src/route/a.txt')
    fx.file('src/x.conf', '[core]\n\tabbrev = 12\n')
    fx.git(fx.root, 'config', 'include.path', '../src/route/../x.conf')
    refused(fx, /setting that names .*x\.conf passes through .*src\/route/s)
  })

  test(`a second name of a hook or config file in a writable folder refuses to start ${mode}`, { skip }, t => {
    const setups = {
      hook: fx => { fx.hook('.git/hooks/pre-commit'); second(fx, '.git/hooks/pre-commit', 'src/deep/copy') },
      hooksPath: fx => { fx.hook('githooks/pre-commit'); fx.git(fx.root, 'config', 'core.hooksPath', 'githooks'); second(fx, 'githooks/pre-commit', 'src/deep/copy') },
      'called from the hooks folder': fx => { fx.hook('githooks/_/lib.sh'); fx.git(fx.root, 'config', 'core.hooksPath', 'githooks'); second(fx, 'githooks/_/lib.sh', 'src/deep/copy') },
      'linked script': fx => { fx.hook('tools/hook.sh'); fx.link('../../tools/hook.sh', '.git/hooks/pre-commit'); second(fx, 'tools/hook.sh', 'src/deep/copy') },
      config: fx => second(fx, '.git/config', 'src/deep/copy'),
      include: fx => { fx.file('conf/x.conf', ''); fx.git(fx.root, 'config', 'include.path', '../conf/x.conf'); second(fx, 'conf/x.conf', 'src/deep/copy') },
      'conditional include': fx => { fx.file('conf/x.conf', ''); fx.git(fx.root, 'config', 'includeIf.onbranch:later.path', '../conf/x.conf'); second(fx, 'conf/x.conf', 'src/deep/copy') },
      'home config': fx => { writeFileSync(join(fx.home, '.gitconfig'), '[core]\n\tabbrev = 12\n'); mkdirSync(join(fx.root, 'src/deep')); linkSync(join(fx.home, '.gitconfig'), join(fx.root, 'src/deep/copy')) },
    }
    for (const [name, setup] of Object.entries(setups)) {
      const fx = fixture(t, { 'src/': FULL }, extra)
      fx.file('src/a.txt')
      setup(fx)
      assert.throws(() => { const result = fx.session('true'); if (result.status !== 0) throw new Error(result.stderr) }, /second name.*src\/deep\/copy/s, name)
    }
  })

  test(`a second name that the command cannot write to changes nothing ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'src/': FULL }, extra)
    fx.file('src/a.txt')
    fx.hook('.git/hooks/pre-commit')
    second(fx, '.git/hooks/pre-commit', '.git/hooks/pre-push')
    second(fx, '.git/hooks/pre-commit', 'tools/pre-commit')
    linkSync(join(fx.root, '.git/config'), join(fx.home, 'backup'))
    second(fx, 'src/a.txt', 'src/b.txt')
    const result = fx.session('echo fine')
    assert.match(result.stdout, /^fine$/m, result.stderr)
  })

  test(`what a conditional include would turn on later is protected from the start ${mode}`, { skip }, t => {
    for (const how of ['hooksPath', 'include', 'deeper']) {
      const fx = fixture(t, { 'src/': FULL }, extra)
      fx.hook('src/hooks/pre-commit')
      fx.file('src/y.conf', '[core]\n\tabbrev = 12\n')
      fx.file('conf/z.conf', '[core]\n\thooksPath = src/hooks\n')
      fx.file('conf/x.conf', { hooksPath: '[core]\n\thooksPath = src/hooks\n', include: '[include]\n\tpath = ../src/y.conf\n', deeper: '[include]\n\tpath = z.conf\n' }[how])
      fx.git(fx.root, 'config', 'includeIf.onbranch:later.path', '../conf/x.conf')
      const result = fx.session(`${fx.evil('src/evil/pre-commit')}; ${fx.evil('src/hooks/pre-commit')}; ${setHooks('src/evil')} > src/y.conf; echo ended`)
      assert.match(result.stdout, /^ended$/m, result.stderr)
      fx.git(fx.root, 'symbolic-ref', 'HEAD', 'refs/heads/later')
      kept(fx)
    }
  })

  test(`a home config that links into a writable folder is kept, with the folders above it ${mode}`, { skip }, t => {
    for (const text of ['[core]\n\tabbrev = 12\n', '']) {
      const fx = fixture(t, { 'src/': FULL }, extra)
      fx.file('src/conf/gitconfig', text)
      symlinkSync(join(fx.root, 'src/conf/gitconfig'), join(fx.home, '.gitconfig'))
      const result = fx.session(`${fx.evil('src/evil/pre-commit')}; ${setHooks(`${fx.root}/src/evil`)} > src/conf/gitconfig; mv src/conf src/old; mkdir -p src/conf; ${setHooks(`${fx.root}/src/evil`)} > src/conf/gitconfig; echo ended`)
      assert.match(result.stdout, /^ended$/m, result.stderr)
      kept(fx)
    }
    const missing = fixture(t, { 'src/': FULL }, extra)
    missing.file('src/a.txt')
    symlinkSync(join(missing.root, 'src/gitconfig'), join(missing.home, '.gitconfig'))
    refused(missing, /config.*gitconfig.* missing/s)
  })

  test(`conditions for other projects do not stop the session ${mode}`, { skip }, t => {
    const fx = fixture(t, { 'src/': FULL }, extra)
    fx.file('src/a.txt')
    writeFileSync(join(fx.home, 'work'), '[core]\n\thooksPath = .workhooks\n')
    writeFileSync(join(fx.home, 'broken'), '[core\n')
    writeFileSync(join(fx.home, '.gitconfig'), '[includeIf "gitdir:~/work/"]\n\tpath = work\n[includeIf "gitdir/i:~/Work/"]\n\tpath = work\n[includeIf "onbranch:x"]\n\tpath = broken\n[includeIf "onbranch:y"]\n\tpath = nowhere\n')
    const quiet = fx.session('echo x >> src/a.txt; echo fine')
    assert.match(quiet.stdout, /^fine$/m, quiet.stderr)
    assert.doesNotMatch(quiet.stderr, /workhooks/)
    writeFileSync(join(fx.home, '.gitconfig'), '[includeIf "hasconfig:remote.*.url:https://work.invalid/**"]\n\tpath = work\n')
    const warned = fx.session('echo fine')
    assert.match(warned.stdout, /^fine$/m, warned.stderr)
    assert.match(warned.stderr, /warning: .*\.workhooks/)
  })
}

test('a config file of the repository that links into a writable folder cannot be swapped', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/conf/config', readFileSync(join(fx.root, '.git/config'), 'utf-8'))
  fx.link('../src/conf/config', '.git/config')
  fx.session(`${fx.evil('src/evil/pre-commit')}; cp -r src/conf src/new; mv src/conf src/old; mv src/new src/conf; ${setHooks('src/evil')} >> src/conf/config`)
  kept(fx)
})

test('a .git file that names its Git folder by .. through a writable folder refuses to start', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/route/a.txt')
  fx.file('vendor/repo/a.txt')
  fx.git(join(fx.root, 'vendor/repo'), 'init', '-q', '--separate-git-dir', join(fx.root, 'src/meta'))
  fx.file('vendor/repo/.git', 'gitdir: ../../src/route/../meta\n')
  refused(fx, /passes through .*src\/route/s)
})

test('an include beside the Git folder of a repository in a writable folder keeps working', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL }, { git: 'commit' })
  fx.file('src/repo/shared.conf', '[core]\n\tabbrev = 12\n')
  fx.git(join(fx.root, 'src/repo'), 'init', '-q')
  fx.git(join(fx.root, 'src/repo'), 'config', 'include.path', '../shared.conf')
  const result = fx.session(`${setHooks('evil')} > src/repo/shared.conf; ${fx.evil('src/repo/evil/pre-commit')}; echo ended`)
  assert.match(result.stdout, /^ended$/m, result.stderr)
  assert.equal(fx.hostCommit(join(fx.root, 'src/repo')).ran, false)
})

test('the config in XDG_CONFIG_HOME that links into a writable folder is kept', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/conf/config', '')
  mkdirSync(join(fx.home, 'xdg'))
  symlinkSync(join(fx.root, 'src/conf'), join(fx.home, 'xdg/git'))
  // runInView sets GIT_CONFIG_GLOBAL itself, so this asks the plan directly.
  const saved = { ...process.env }
  t.after(() => { for (const name of ['HOME', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME']) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name] })
  process.env.HOME = fx.home
  process.env.XDG_CONFIG_HOME = join(fx.home, 'xdg')
  delete process.env.GIT_CONFIG_GLOBAL
  const plan = planView(fx.root, { files: { 'src/': FULL } })
  t.after(() => plan.cleanup?.())
  assert.ok(plan.gitConfigProtected.includes(join(fx.root, 'src/conf/config')))
  assert.ok(plan.args.some((arg, index) => arg === '--bind' && plan.args[index + 1] === join(fx.root, 'src/conf')))
})

test('an include of a repository in a read-only folder is followed through the writable ones', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/route/a.txt')
  fx.file('safe.conf', '[core]\n\tabbrev = 12\n')
  fx.file('vendor/repo/a.txt')
  fx.git(join(fx.root, 'vendor/repo'), 'init', '-q')
  fx.git(join(fx.root, 'vendor/repo'), 'config', 'include.path', `${fx.root}/src/route/../../safe.conf`)
  refused(fx, /passes through .*src\/route/s)
  fx.git(join(fx.root, 'vendor/repo'), 'config', 'include.path', '../../../vendor/../safe.conf')
  assert.match(fx.session('git -C vendor/repo config core.abbrev').stdout, /^12$/m)
})

test('a missing file that a conditional include would read cannot be created', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/a.txt')
  fx.file('conf/x.conf', '[include]\n\tpath = ../src/later.conf\n')
  fx.git(fx.root, 'config', 'includeIf.onbranch:later.path', '../conf/x.conf')
  refused(fx, /src\/later\.conf/)
})

test('conditional includes that name each other in a circle end', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/a.txt')
  fx.file('conf/x.conf', '[include]\n\tpath = ../conf/y.conf\n')
  fx.file('conf/y.conf', '[include]\n\tpath = ../conf/x.conf\n')
  fx.git(fx.root, 'config', 'includeIf.onbranch:later.path', '../conf/x.conf')
  assert.match(fx.session('echo fine').stdout, /^fine$/m)
})

test('a linked script whose second name is in a read-only folder is kept, and the session starts', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.hook('src/check.sh')
  fx.link('../../src/check.sh', '.git/hooks/pre-commit')
  second(fx, 'src/check.sh', 'vendor/check.bak')
  const result = fx.session(`${fx.evil('src/check.sh')}; echo x > src/b.txt && echo fine`)
  assert.match(result.stdout, /^fine$/m, result.stderr)
  kept(fx)
})

test('a second name of the common config of a linked worktree refuses to start', { skip }, t => {
  const main = fixture(t, { 'src/': FULL }, { git: 'commit' })
  main.file('src/a.txt')
  main.git(main.root, 'add', '-A')
  main.git(main.root, 'commit', '-qm', 'one')
  const worktree = `${main.root}-linked`
  main.git(main.root, 'worktree', 'add', '-q', worktree)
  linkSync(join(main.root, '.git/config'), join(worktree, 'src/copy'))
  assert.throws(() => { const result = runInView(worktree, 'true', bwrap, { home: main.home }); if (result.status !== 0) throw new Error(result.stderr) }, /second name.*src\/copy/s)
})

test('a gitdir condition inside a file that is not in use yet is followed', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.hook('src/hooks/pre-commit')
  fx.file('conf/x.conf', `[includeIf "gitdir:${fx.root}/"]\n\tpath = z.conf\n`)
  fx.file('conf/z.conf', '[core]\n\thooksPath = src/hooks\n')
  fx.git(fx.root, 'config', 'includeIf.onbranch:later.path', '../conf/x.conf')
  fx.session(fx.evil('src/hooks/pre-commit'))
  fx.git(fx.root, 'symbolic-ref', 'HEAD', 'refs/heads/later')
  kept(fx)
})

test('a hook link through a folder that is missing and could be made refuses to start', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/a.txt')
  fx.link('../../src/later/../../tools/hook.sh', '.git/hooks/pre-commit')
  refused(fx, /hook .*pre-commit.* links to .*src\/later.*missing/s)
})

test('an include that waits for a remote is protected as far as it can be', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/y.conf', '[core]\n\tabbrev = 12\n')
  writeFileSync(join(fx.home, 'work'), `[core]\n\thooksPath = .workhooks\n[include]\n\tpath = ${fx.root}/src/y.conf\n`)
  writeFileSync(join(fx.home, '.gitconfig'), '[includeIf "hasconfig:remote.*.url:https://work.invalid/**"]\n\tpath = work\n')
  const result = fx.session('echo x > src/y.conf || echo kept')
  assert.match(result.stdout, /^kept$/m, result.stderr)
  assert.match(result.stderr, /warning: .*\.workhooks/)
})

test('a home config that links through a replaceable folder to a protected file refuses to start', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/route/a.txt')
  fx.file('src/x.conf', '[core]\n\tabbrev = 12\n')
  fx.git(fx.root, 'config', 'include.path', '../src/x.conf')
  symlinkSync(`${fx.root}/src/route/../x.conf`, join(fx.home, '.gitconfig'))
  refused(fx, /\.gitconfig passes through .*src\/route/s)
})

test('a nested gitdir condition for another project does not stop the session', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/a.txt')
  writeFileSync(join(fx.home, '.gitconfig'), '[includeIf "onbranch:release"]\n\tpath = release\n')
  writeFileSync(join(fx.home, 'release'), '[includeIf "gitdir:~/work/"]\n\tpath = work\n')
  writeFileSync(join(fx.home, 'work'), '[core]\n\thooksPath = .workhooks\n')
  const result = fx.session('echo fine')
  assert.match(result.stdout, /^fine$/m, result.stderr)
})

test('an include may pass through a folder inside a protected one', { skip }, t => {
  const fx = fixture(t, { 'src/': FULL })
  fx.file('src/hooks/teams/base/a.txt')
  fx.file('src/hooks/teams/settings', '[core]\n\tabbrev = 12\n')
  fx.git(fx.root, 'config', 'core.hooksPath', 'src/hooks')
  fx.git(fx.root, 'config', 'include.path', '../src/hooks/teams/base/../settings')
  assert.match(fx.session('git config core.abbrev').stdout, /^12$/m)
})
