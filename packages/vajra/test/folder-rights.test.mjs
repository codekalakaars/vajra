import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const { probeBubblewrap } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
const { auditGitState, auditGitStateAgainstPrevious, snapshotGitState } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'git-audit.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

const WRITE = { write: true }
const DELETE = { write: true, delete: true }

function git(root, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function fixture(t, policy, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-rights-')))
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-home-')))
  t.after(() => { for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true }) })
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `${path}\n`)
  }
  git(root, 'init', '-q')
  git(root, 'config', 'user.name', 'T')
  git(root, 'config', 'user.email', 't@example.invalid')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'start')
  const setPolicy = next => writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, ...next }))
  setPolicy(policy)
  return { root, home, setPolicy }
}

/** Run each command by itself and return the ones that worked. */
function allowed(root, commands) {
  const script = commands.map((command, i) => `if ( ${command} ) >/dev/null 2>&1; then echo "worked ${i}"; fi`).join('\n')
  const result = runInView(root, script, bwrap)
  assert.equal(result.status, 0, result.stderr)
  return commands.filter((_, i) => result.stdout.includes(`worked ${i}\n`))
}

const removals = folder => [
  `rm ${folder}/a.txt`,
  `mv ${folder}/b.txt ${folder}/renamed.txt`,
  `cp ${folder}/c.txt /tmp/new && mv -T ${folder}/b.txt ${folder}/c.txt`,
  `sed -i s/c/d/ ${folder}/c.txt`,
  `rm ${folder}/sub/d.txt`,
  `rmdir ${folder}/empty`,
  `echo new > ${folder}/made.txt && rm ${folder}/made.txt`,
]
const contents = folder => ['a.txt', 'b.txt', 'c.txt', 'sub/d.txt'].map(name => `${folder}/${name}`)

for (const [name, policy] of [
  ['alone', {}],
  ['in commit mode', { git: 'commit' }],
  ['beside a folder with delete', { paths: { 'out/': DELETE } }],
  ['beside a skipped folder with delete', { paths: { 'target/': DELETE } }],
  ['beside a folder with delete, in commit mode', { git: 'commit', paths: { 'out/': DELETE } }],
]) {
  test(`write without delete keeps every file and name in the folder: ${name}`, { skip }, t => {
    const files = [...contents('src'), ...contents('out'), ...contents('target')]
    const { root } = fixture(t, { ...policy, paths: { 'src/': WRITE, ...policy.paths } }, files)
    mkdirSync(join(root, 'src', 'empty'))
    assert.deepEqual(allowed(root, removals('src')), [])
    for (const file of contents('src')) assert.equal(readFileSync(join(root, file), 'utf-8'), `${file}\n`)
    assert.deepEqual(allowed(root, ['echo more >> src/a.txt', 'echo new > src/new.txt', 'echo newer > src/new.txt']).length, 3, 'writing still works')
  })
}

test('write without delete holds in a nested folder beside one with delete, and on both sides of a move', { skip }, t => {
  const { root } = fixture(t, { paths: { 'pkg/src/': WRITE, 'pkg/out/': DELETE } }, [...contents('pkg/src'), ...contents('pkg/out')])
  assert.deepEqual(allowed(root, [...removals('pkg/src'), 'mv pkg/src/a.txt pkg/out/taken.txt', 'mv -f pkg/out/a.txt pkg/src/a.txt']), [])
  for (const file of contents('pkg/src')) assert.equal(readFileSync(join(root, file), 'utf-8'), `${file}\n`)
  assert.equal(readFileSync(join(root, 'pkg/out/a.txt'), 'utf-8'), 'pkg/out/a.txt\n')
})

test('a file name with a backslash is not taken for a path into a folder with delete', { skip }, t => {
  // Linux allows the character in a name, and the command can make such a file itself for the next session to find.
  const { root } = fixture(t, { paths: { 'src/': WRITE, 'out/': DELETE } }, [...contents('src'), ...contents('out'), 'out\\planted', 'src/out\\planted'])
  assert.deepEqual(allowed(root, removals('src')), [])
})

test('a folder with delete still lets its files be removed, renamed and replaced', { skip }, t => {
  for (const folder of ['out', 'target']) {
    const { root } = fixture(t, { git: 'commit', paths: { 'src/': WRITE, [`${folder}/`]: DELETE } }, [...contents('src'), ...contents(folder)])
    mkdirSync(join(root, folder, 'empty'))
    const commands = [`sed -i s/c/d/ ${folder}/c.txt`, `mv ${folder}/b.txt ${folder}/renamed.txt`, `mv -f ${folder}/renamed.txt ${folder}/c.txt`, `rm ${folder}/a.txt`, `rm ${folder}/sub/d.txt`, `rmdir ${folder}/empty ${folder}/sub`]
    assert.deepEqual(allowed(root, commands), commands)
  }
})

test('ordinary Git work still works in commit mode beside a write-only folder', { skip }, t => {
  const { root } = fixture(t, { git: 'commit', paths: { 'src/': WRITE } }, contents('src'))
  const result = runInView(root, 'set -e; echo x >> src/a.txt; git add src; git commit -qm one; git commit -q --amend -m two; git branch side; git branch -D side; git tag v1; git tag -d v1; git stash list; git gc -q; git log -1 --format=%s', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^two$/m)
  git(root, 'fsck', '--strict')
  assert.deepEqual(allowed(root, ['echo x >> .git/config', 'echo x > .git/hooks/pre-commit', 'rm .git/config']), [])
})

const launch = ({ root, home }, command = 'true') => runInView(root, command, bwrap, { home, printLaunchMessages: true })
const FAILURE = /GIT SECURITY FAILURE: (\S+)/g
const failures = ({ root }, result) => [...result.stderr.matchAll(FAILURE)].map(match => match[1].replace(`${root}/`, ''))

test('turning commit mode on reports none of the empty files Vajra makes for it', { skip }, t => {
  const fx = fixture(t, {}, ['src/a.txt'])
  rmSync(join(fx.root, '.git', 'hooks'), { recursive: true, force: true })
  assert.deepEqual(failures(fx, launch(fx)), [])
  assert.equal(existsSync(join(fx.root, '.git', 'config.worktree')), false)
  fx.setPolicy({ git: 'commit' })
  assert.deepEqual(failures(fx, launch(fx)), [], 'the first session in commit mode')
  assert.equal(readFileSync(join(fx.root, '.git', 'config.worktree'), 'utf-8'), '')
  assert.deepEqual(failures(fx, launch(fx)), [], 'the next one')
  fx.setPolicy({})
  assert.deepEqual(failures(fx, launch(fx)), [], 'and back')
})

test('a change made between sessions is still reported when commit mode is turned on', { skip }, t => {
  const fx = fixture(t, {}, ['src/a.txt'])
  launch(fx)
  writeFileSync(join(fx.root, '.git', 'info', 'attributes'), '* filter=x\n')
  git(fx.root, 'config', 'core.pager', 'less')
  fx.setPolicy({ git: 'commit' })
  assert.deepEqual(failures(fx, launch(fx)).sort(), ['.git/config', '.git/info/attributes'])
})

test('only an empty placeholder that was missing is excused, and only between sessions', t => {
  const { root } = fixture(t, {}, ['a.txt'])
  const at = name => join(root, '.git', name)
  rmSync(at('hooks'), { recursive: true, force: true })
  writeFileSync(at('info/attributes'), '*.x text\n')
  const before = snapshotGitState(root)
  const findings = between => (between ? auditGitStateAgainstPrevious : auditGitState)(root, before).filter(f => f.kind === 'security-failure').map(f => f.path.replace(`${root}/.git/`, '')).sort()
  assert.deepEqual(findings(true), [])

  writeFileSync(at('config.worktree'), '')
  mkdirSync(at('hooks'))
  assert.deepEqual(findings(true), [])
  assert.deepEqual(findings(false), ['config.worktree', 'hooks'], 'during a session an empty one is a finding')

  writeFileSync(at('info/attributes'), '')
  assert.deepEqual(findings(true), ['info/attributes'], 'emptying one that had content is a change')
  writeFileSync(at('hooks/pre-commit'), '')
  symlinkSync('/dev/null', at('objects/info/alternates'))
  writeFileSync(at('config.worktree'), ' ')
  assert.deepEqual(findings(true), ['config.worktree', 'hooks', 'info/attributes', 'objects/info/alternates'])

  rmSync(at('config'))
  const noConfig = snapshotGitState(root)
  const config = () => auditGitStateAgainstPrevious(root, noConfig).filter(f => f.path === at('config')).length
  writeFileSync(at('config'), '')
  assert.equal(config(), 0, 'an empty config is the same to Git as none')
  writeFileSync(at('config'), '[core]\n\tpager = less\n')
  assert.equal(config(), 1)
})

test('turning commit mode on in a linked worktree reports nothing either', { skip }, t => {
  const main = fixture(t, {}, ['src/a.txt'])
  const root = `${main.root}-linked`
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(main.root, 'worktree', 'add', '-q', root)
  const fx = { ...main, root }
  const policy = next => writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, ...next }))
  policy({})
  launch(fx)
  policy({ git: 'commit' })
  assert.doesNotMatch(launch(fx).stderr, /GIT SECURITY FAILURE/)
  assert.doesNotMatch(launch(fx).stderr, /GIT SECURITY FAILURE/)
})

test('a hook that becomes executable is reported, during a session and between two', t => {
  const { root } = fixture(t, {}, ['a.txt'])
  const hook = join(root, '.git', 'hooks', 'pre-commit')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
  const before = snapshotGitState(root)
  assert.deepEqual(auditGitState(root, before), [])
  const reported = from => { for (const audit of [auditGitState, auditGitStateAgainstPrevious]) assert.deepEqual(audit(root, from).map(f => f.path), [join(root, '.git', 'hooks')]) }
  chmodSync(hook, 0o755)
  reported(before)
  // Executable for others only: the owner's Git does not run it until the owner's own bit is set.
  chmodSync(hook, 0o655)
  const othersOnly = snapshotGitState(root)
  chmodSync(hook, 0o755)
  reported(othersOnly)
})

test('commit mode in the main checkout and in a linked worktree by turns reports nothing', { skip }, t => {
  const main = fixture(t, {}, ['src/a.txt'])
  const root = `${main.root}-linked`
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(main.root, 'worktree', 'add', '-q', root)
  const linked = { ...main, root }
  const policy = (fx, next) => writeFileSync(join(fx.root, '.vajra.json'), JSON.stringify({ version: 1, ...next }))
  policy(linked, {})
  assert.doesNotMatch(launch(linked).stderr, /GIT SECURITY FAILURE/)
  for (const fx of [main, linked]) policy(fx, { git: 'commit' })
  for (const fx of [main, linked, main, linked]) assert.doesNotMatch(launch(fx).stderr, /GIT SECURITY FAILURE/)
  writeFileSync(join(main.root, '.git', 'info', 'attributes'), '* filter=x\n')
  assert.match(launch(linked).stderr, /GIT SECURITY FAILURE: \S+info/, 'one with content is reported')
})

test('a missing info folder that commit mode makes for its placeholder is not reported, and one with content is', t => {
  const main = fixture(t, {}, ['a.txt'])
  const root = `${main.root}-linked`
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(main.root, 'worktree', 'add', '-q', root)
  const info = join(main.root, '.git', 'info')
  rmSync(info, { recursive: true, force: true })
  const before = snapshotGitState(root)
  const between = () => auditGitStateAgainstPrevious(root, before).map(f => f.path)
  mkdirSync(info)
  writeFileSync(join(info, 'attributes'), '')
  assert.deepEqual(between(), [])
  assert.ok(auditGitState(root, before).some(f => f.path === info), 'during a session it is a finding')
  writeFileSync(join(info, 'attributes'), '* filter=x\n')
  assert.ok(between().includes(info))
})
