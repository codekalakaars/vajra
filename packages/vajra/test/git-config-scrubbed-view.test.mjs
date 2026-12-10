import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * Credentials in git config, through the full stack: the shell must be able to run git against
 * the project, a linked worktree's common config, included and nested configs, and the global
 * `~/.gitconfig`, without any of it revealing a credential. The developer's real files stay
 * byte-identical throughout. Sentinels are obvious fakes.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

const URL_TOKEN = 'TOKEN-IN-URL-SENTINEL'
const HEADER_TOKEN = 'HEADER-SENTINEL'
const GH_TOKEN = 'GITHUB-TOKEN-SENTINEL'
const LINKED_TOKEN = 'LINKED-TOKEN-SENTINEL'
const GLOBAL_URL_TOKEN = 'GLOBAL-URL-SENTINEL'
const GLOBAL_PASS = 'GLOBAL-PASSWORD-SENTINEL'
const INCLUDED_GH_TOKEN = 'INCLUDED-GITHUB-SENTINEL'
const ALL_SENTINELS = [URL_TOKEN, HEADER_TOKEN, GH_TOKEN, LINKED_TOKEN, GLOBAL_URL_TOKEN, GLOBAL_PASS, INCLUDED_GH_TOKEN]

function assertNoSentinels(text, label) {
  for (const sentinel of ALL_SENTINELS) assert.ok(!text.includes(sentinel), `${label} leaked ${sentinel}`)
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function gitEnv(home) {
  return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
}

function git(cwd, home, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8', env: gitEnv(home) })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result
}

/** A throwaway project repo under a throwaway home, with one commit and a src/ rule. */
function project(t) {
  // The home is a SIBLING of the project, as on a real machine: a project that contains the home directory is
  // refused by Vajra (it would be a parent of home), and tests that start the real CLI must not trip that rule.
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-scrubbed-')))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'project')
  const home = join(scratch, 'test-home')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(root, 'src', 'tracked.txt'), 'tracked\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  git(root, home, 'init', '-q')
  git(root, home, 'config', 'user.name', 'Vajra Test')
  git(root, home, 'config', 'user.email', 'vajra@example.invalid')
  git(root, home, 'add', '.')
  git(root, home, 'commit', '-qm', 'init')
  return { root, home }
}

test('project repo: credentials in .git/config are not readable in the shell, and git still works', { skip }, t => {
  const { root, home } = project(t)
  git(root, home, 'remote', 'add', 'origin', `https://user:${URL_TOKEN}@example.invalid/org/repo.git`)
  git(root, home, 'config', 'http.extraheader', `AUTHORIZATION: basic ${HEADER_TOKEN}`)
  git(root, home, 'config', 'github.token', GH_TOKEN)
  const configPath = join(root, '.git', 'config')
  const before = hashFile(configPath)

  const result = runInView(root, [
    'cat .git/config',
    'git config --list',
    'git config --get remote.origin.url',
    'git remote -v',
    "git config --get-regexp 'http.*' || echo no-http-keys",
    'timeout 20 git ls-remote origin 2>&1 || echo ls-remote-failed-as-expected',
    'git log --oneline -1',
    'git status --short',
    'git diff --stat',
    `! grep -R -a ${URL_TOKEN} .git`,
    `! grep -R -a ${HEADER_TOKEN} .git`,
    `! grep -R -a ${GH_TOKEN} .git`,
    '! echo hacked >> .git/config',
    'echo shell-done',
  ].join('\n'), bwrap, { home, printLaunchMessages: true, verbose: true })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /https:\/\/example\.invalid\/org\/repo\.git/)
  assert.match(result.stdout, /init/)
  assert.match(result.stdout, /shell-done/)
  assert.match(result.stderr, /vajra: git config: removed credentials from/)
  assert.match(result.stderr, /values not shown/)
  assertNoSentinels(result.stdout + result.stderr, 'project shell output')
  // The developer's real file is untouched, and developer-side git still sees the real URL.
  assert.equal(hashFile(configPath), before)
  assert.equal(git(root, home, 'config', '--get', 'remote.origin.url').stdout.trim(), `https://user:${URL_TOKEN}@example.invalid/org/repo.git`)
  assert.match(readFileSync(configPath, 'utf-8'), new RegExp(GH_TOKEN))
})

test('linked worktree: the common config is scrubbed and the main repository is unchanged', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-scrubbed-linked-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const main = join(root, 'main')
  mkdirSync(join(main, 'src'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(main, 'README.md'), 'hello\n')
  git(main, home, 'init', '-q')
  git(main, home, 'config', 'user.name', 'Vajra Test')
  git(main, home, 'config', 'user.email', 'vajra@example.invalid')
  git(main, home, 'add', '.')
  git(main, home, 'commit', '-qm', 'init')
  git(main, home, 'remote', 'add', 'origin', `https://user:${LINKED_TOKEN}@example.invalid/org/repo.git`)
  git(main, home, 'config', 'http.extraheader', `AUTHORIZATION: basic ${HEADER_TOKEN}`)
  const worktree = join(home, 'wt1')
  git(main, home, 'worktree', 'add', '-q', '-b', 'wt1', worktree)
  // Per-worktree config, read when worktreeConfig is enabled: a second credential surface.
  git(main, home, 'config', 'extensions.worktreeConfig', 'true')
  writeFileSync(join(main, '.git', 'worktrees', 'wt1', 'config.worktree'), `[remote "origin"]\n\turl = https://user:${URL_TOKEN}@example.invalid/wt.git\n`)
  writeFileSync(join(worktree, '.vajra.json'), JSON.stringify({ version: 1, paths: {} }))
  const commonConfig = join(main, '.git', 'config')
  const before = hashFile(commonConfig)

  const result = runInView(worktree, [
    `cat ${commonConfig}`,
    'git config --get remote.origin.url',
    'git remote -v',
    'git log --oneline -1',
    `! grep -R -a ${LINKED_TOKEN} ${join(main, '.git')}/config`,
    `cat ${join(main, '.git', 'worktrees', 'wt1', 'config.worktree')}`,
    `! grep -a ${URL_TOKEN} ${join(main, '.git', 'worktrees', 'wt1', 'config.worktree')}`,
    `! echo hacked >> ${commonConfig}`,
    'echo linked-done',
  ].join('\n'), bwrap, { home, printLaunchMessages: true })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /https:\/\/example\.invalid\/org\/repo\.git/)
  assert.match(result.stdout, /init/)
  assert.match(result.stdout, /linked-done/)
  assertNoSentinels(result.stdout + result.stderr, 'linked worktree shell output')
  assert.equal(hashFile(commonConfig), before)
  assert.equal(git(main, home, 'config', '--get', 'remote.origin.url').stdout.trim(), `https://user:${LINKED_TOKEN}@example.invalid/org/repo.git`)
})

test('global ~/.gitconfig: url subsections, credential helpers and headers are scrubbed', { skip }, t => {
  const { root, home } = project(t)
  const globalConfig = join(home, '.gitconfig')
  mkdirSync(join(home, '.config', 'git'), { recursive: true })
  writeFileSync(join(home, '.config', 'git', 'extra.conf'), `[github]\n\ttoken = ${INCLUDED_GH_TOKEN}\n\tkeep = yes\n`)
  writeFileSync(globalConfig, [
    '[include]',
    '\tpath = ~/.config/git/extra.conf',
    '[user]',
    '\tname = Global Dev',
    '\temail = dev@example.invalid',
    `[url "https://t:${GLOBAL_URL_TOKEN}@example.invalid/"]`,
    '\tinsteadOf = gh:',
    '[credential]',
    `\thelper = store --password=${GLOBAL_PASS}`,
    '[http]',
    `\textraheader = AUTHORIZATION: basic ${HEADER_TOKEN}`,
    '[github]',
    `\ttoken = ${GH_TOKEN}`,
    '',
  ].join('\n'))
  const before = hashFile(globalConfig)

  const result = runInView(root, [
    'cat ~/.gitconfig',
    'git config --global --list',
    'git config --get user.name',
    'git config --get url.https://example.invalid/.insteadof',
    'cat ~/.config/git/extra.conf',
    `! grep -a ${INCLUDED_GH_TOKEN} ~/.config/git/extra.conf`,
    `! grep -a ${GLOBAL_URL_TOKEN} ~/.gitconfig`,
    `! grep -a ${GLOBAL_PASS} ~/.gitconfig`,
    `! grep -a ${HEADER_TOKEN} ~/.gitconfig`,
    'echo global-done',
  ].join('\n'), bwrap, { home, gitConfigGlobal: globalConfig, printLaunchMessages: true })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Global Dev/)
  assert.match(result.stdout, /gh:/)
  assert.match(result.stdout, /global-done/)
  assertNoSentinels(result.stdout + result.stderr, 'global config shell output')
  assert.equal(hashFile(globalConfig), before)
})

test('an included config file inside the project is scrubbed too', { skip }, t => {
  const { root, home } = project(t)
  writeFileSync(join(root, 'extra.conf'), `[remote "x"]\n\turl = https://user:${URL_TOKEN}@example.invalid/x.git\n[github]\n\ttoken = ${GH_TOKEN}\n`)
  git(root, home, 'config', 'include.path', '../extra.conf')
  const extraBefore = hashFile(join(root, 'extra.conf'))

  const result = runInView(root, [
    'cat extra.conf',
    'git config --get remote.x.url',
    `! grep -a ${URL_TOKEN} extra.conf`,
    `! grep -a ${GH_TOKEN} extra.conf`,
    'echo include-done',
  ].join('\n'), bwrap, { home })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /https:\/\/example\.invalid\/x\.git/)
  assert.match(result.stdout, /include-done/)
  assertNoSentinels(result.stdout + result.stderr, 'included config shell output')
  assert.equal(hashFile(join(root, 'extra.conf')), extraBefore)
})

test('a nested repository in a read-only folder has its config scrubbed', { skip }, t => {
  const { root, home } = project(t)
  const nested = join(root, 'nested')
  mkdirSync(join(nested, 'sub'), { recursive: true })
  writeFileSync(join(nested, 'sub', 'f.txt'), 'nested\n')
  git(nested, home, 'init', '-q')
  git(nested, home, 'config', 'user.name', 'Nested')
  git(nested, home, 'config', 'user.email', 'nested@example.invalid')
  git(nested, home, 'remote', 'add', 'origin', `https://user:${URL_TOKEN}@example.invalid/nested.git`)
  git(nested, home, 'add', '.')
  git(nested, home, 'commit', '-qm', 'nested init')
  const nestedConfig = join(nested, '.git', 'config')
  const before = hashFile(nestedConfig)

  const result = runInView(root, [
    'cat nested/.git/config',
    'git -C nested config --get remote.origin.url',
    'git -C nested log --oneline -1',
    `! grep -R -a ${URL_TOKEN} nested/.git/config`,
    'echo nested-done',
  ].join('\n'), bwrap, { home })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /https:\/\/example\.invalid\/nested\.git/)
  assert.match(result.stdout, /nested init/)
  assert.match(result.stdout, /nested-done/)
  assertNoSentinels(result.stdout + result.stderr, 'nested repo shell output')
  assert.equal(hashFile(nestedConfig), before)
})

test('a submodule gitdir config under .git/modules is scrubbed', { skip }, t => {
  const { root, home } = project(t)
  const subSource = join(root, 'sub-source')
  mkdirSync(subSource)
  writeFileSync(join(subSource, 'sub.txt'), 'sub\n')
  git(subSource, home, 'init', '-q')
  git(subSource, home, 'config', 'user.name', 'Sub')
  git(subSource, home, 'config', 'user.email', 'sub@example.invalid')
  git(subSource, home, 'add', '.')
  git(subSource, home, 'commit', '-qm', 'sub init')
  const added = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'sub'], { cwd: root, encoding: 'utf-8', env: gitEnv(home) })
  assert.equal(added.status, 0, added.stderr)
  const moduleConfig = join(root, '.git', 'modules', 'sub', 'config')
  git(root, home, 'config', '--file', moduleConfig, 'remote.origin.url', `https://user:${URL_TOKEN}@example.invalid/sub.git`)
  const before = hashFile(moduleConfig)

  const result = runInView(root, [
    `cat ${moduleConfig}`,
    'git -C sub config --get remote.origin.url',
    `! grep -a ${URL_TOKEN} ${moduleConfig}`,
    'echo submodule-done',
  ].join('\n'), bwrap, { home })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /https:\/\/example\.invalid\/sub\.git/)
  assert.match(result.stdout, /submodule-done/)
  assertNoSentinels(result.stdout + result.stderr, 'submodule config shell output')
  assert.equal(hashFile(moduleConfig), before)
})

test('commit mode still commits in a repo whose config carries a token URL', { skip }, t => {
  const { root, home } = project(t)
  git(root, home, 'remote', 'add', 'origin', `https://user:${URL_TOKEN}@example.invalid/org/repo.git`)
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  policy.git = 'commit'
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  const configPath = join(root, '.git', 'config')
  const before = hashFile(configPath)

  const result = runInView(root, [
    'echo change >> src/tracked.txt',
    'git add src/tracked.txt',
    'git commit -qm change',
    'git log --oneline -1',
    'git remote -v',
    '! echo hacked >> .git/config',
    'echo commit-done',
  ].join('\n'), bwrap, { home })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /change/)
  assert.match(result.stdout, /https:\/\/example\.invalid\/org\/repo\.git/)
  assert.match(result.stdout, /commit-done/)
  assertNoSentinels(result.stdout + result.stderr, 'commit mode shell output')
  assert.equal(hashFile(configPath), before)
  assert.match(git(root, home, 'log', '--oneline', '-1').stdout, /change/)
})

test('the scrubbed copies are private, removed at exit, and unreachable from inside', { skip }, t => {
  const { root, home } = project(t)
  git(root, home, 'remote', 'add', 'origin', `https://user:${URL_TOKEN}@example.invalid/org/repo.git`)
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  let launch
  try {
    launch = prepareLaunch(root, bwrap, null, { networkMode: 'open', networkMode: 'open' })
    const mount = launch.gitConfigScrubbed.find(item => item.dest === join(root, '.git', 'config'))
    assert.ok(mount, 'the project config has a scrubbed copy')
    assert.equal(statSync(mount.source).mode & 0o777, 0o600, 'the copy is not world- or group-readable')
    assert.equal(statSync(dirname(mount.source)).mode & 0o777, 0o700, 'the copy directory is private')
    assert.ok(!readFileSync(mount.source, 'utf-8').includes(URL_TOKEN), 'the copy itself is scrubbed')

    const inside = spawnSync(launch.command, launch.args, {
      encoding: 'utf-8',
      env: { ...launch.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', VAJRA_TEST_COMMAND: `test ! -e ${mount.source} && cat .git/config && echo copy-unreachable` },
    })
    assert.equal(inside.status, 0, inside.stderr)
    assert.match(inside.stdout, /copy-unreachable/)
    assertNoSentinels(inside.stdout + (inside.stderr ?? ''), 'copy reachability run')
  } finally {
    launch?.cleanup()
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  const mount = launch.gitConfigScrubbed.find(item => item.dest === join(root, '.git', 'config'))
  assert.ok(mount)
  assert.equal(existsSync(mount.source), false, 'the copy is removed at exit')
  assert.equal(existsSync(dirname(mount.source)), false, 'the copy directory is removed at exit')
})

test('a config the scrubber cannot parse refuses with exit 125; the opt-out flag starts with a warning', { skip }, t => {
  const { root, home } = project(t)
  const configPath = join(root, '.git', 'config')
  writeFileSync(configPath, `${readFileSync(configPath, 'utf-8')}\n[broken]\n\tvalue = "unterminated ${URL_TOKEN}\n`)
  const cli = join(dist, 'cli', 'index.js')
  const env = { ...gitEnv(home), TMPDIR: join(home, '..', 'tmp') }
  mkdirSync(env.TMPDIR, { recursive: true })

  const refused = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'echo started'], { cwd: root, encoding: 'utf-8', env })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /cannot scrub the git config file/)
  assert.match(refused.stderr, /\.git\/config/)
  assert.match(refused.stderr, /--allow-unscrubbed-git-config/)
  assertNoSentinels(refused.stderr, 'refusal stderr')

  const allowed = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--allow-unscrubbed-git-config', '--agent', 'none', '--', 'sh', '-c', 'echo started'], { cwd: root, encoding: 'utf-8', env })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stdout, /started/)
  assert.match(allowed.stderr, /warning: --allow-unscrubbed-git-config/)
})

test('with the opt-out flag a token URL is readable again (the documented escape hatch)', { skip }, t => {
  const { root, home } = project(t)
  git(root, home, 'remote', 'add', 'origin', `https://user:${URL_TOKEN}@example.invalid/org/repo.git`)
  const result = runInView(root, 'git config --get remote.origin.url', bwrap, { home, allowUnscrubbedGitConfig: true, printLaunchMessages: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(URL_TOKEN))
  assert.match(result.stderr, /warning: --allow-unscrubbed-git-config/)
})
