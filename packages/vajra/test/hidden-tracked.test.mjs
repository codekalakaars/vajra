import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, { commit = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-hidden-tracked-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const put = (file, text) => { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), text) }
  for (const file of ['src/a.txt', 'docs/plan.md', 'docs2/x.md', 'keep.txt']) put(file, 'old\n')
  put('.gitignore', '.env\n'); put('.env', 'SECRET\n')
  mkdirSync(join(root, 'home'))
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t')
  if (commit) { git('add', '.'); git('commit', '-qm', 'one') }
  const run = (flags, script = 'true', cwd = project) => spawnSync(process.execPath, [join(dist, 'cli/index.js'), 'run', '--headless', '--agent', 'none', ...flags, '--', 'sh', '-c', script], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  return { root, project, put, git, run, index: () => readFileSync(join(project, '.git/index')) }
}
const flat = text => text.replace(/\s+/g, ' ')
const refused = (result, name) => {
  assert.equal(result.status, 125, result.stderr)
  assert.match(flat(result.stderr), new RegExp(`git commit mode cannot be used while "${name}" is hidden: Git tracks it`))
}

test('commit mode refuses a hidden tracked file or folder, and changes nothing', { skip }, t => {
  const f = fixture(t)
  const [index, head] = [f.index(), f.git('rev-parse', 'HEAD')]
  refused(f.run(['--git', 'commit', '--deny-read', 'docs']), 'docs')
  refused(f.run(['--git', 'commit', '--deny-read', 'keep.txt', '--no-notice']), 'keep.txt')
  assert.deepEqual([f.index(), f.git('rev-parse', 'HEAD')], [index, head])
  assert.equal(f.run(['--deny-read', 'docs']).status, 0, 'without commit mode it is hidden as before')
})

test('one Git does not track is no obstacle, and an ordinary commit then holds only what was changed', { skip }, t => {
  const f = fixture(t)
  f.put('notes/private.txt', 'mine\n')
  const result = f.run(['--git', 'commit', '--allow-edit', 'src', '--deny-read', 'notes'], 'cat .env notes/private.txt; echo new > src/a.txt; git commit -qam change')
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /SECRET|mine/)
  assert.deepEqual(f.git('show', '--name-status', '--format=', 'HEAD').trim(), 'M\tsrc/a.txt')
})

test('a secret that was committed, one staged as deleted, and one in a repository without a commit all count', { skip }, t => {
  const f = fixture(t)
  f.git('add', '-f', '.env')
  refused(f.run(['--git', 'commit']), '\\.env')
  f.git('commit', '-qm', 'oops'); f.git('rm', '-q', '--cached', '.env')
  refused(f.run(['--git', 'commit']), '\\.env')
  f.git('commit', '-qm', 'taken out')
  assert.equal(f.run(['--git', 'commit']).status, 0)
  const unborn = fixture(t, { commit: false })
  assert.equal(unborn.run(['--git', 'commit']).status, 0)
  unborn.git('add', '-f', '.env')
  refused(unborn.run(['--git', 'commit']), '\\.env')
})

test('names are taken literally, in a linked worktree too, and nothing the repository configures is run', { skip }, t => {
  const f = fixture(t)
  f.put('*.md', 'star\n')
  f.git('config', 'core.fsmonitor', `touch ${join(f.root, 'ran')}; false`)
  assert.equal(f.run(['--git', 'commit', '--deny-read', '*.md']).status, 0, 'an untracked name that looks like a pattern')
  assert.equal(existsSync(join(f.root, 'ran')), false)
  f.git('config', '--unset', 'core.fsmonitor')
  const linked = join(f.root, 'linked')
  f.git('worktree', 'add', '-q', linked)
  refused(f.run(['--git', 'commit', '--deny-read', 'docs2'], 'true', linked), 'docs2')
})
