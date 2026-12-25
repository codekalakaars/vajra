import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Programs Vajra starts on the host by name (git, du, the clipboard tools, xdg-open) are never taken from a folder an agent could have put one in.

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-host-program-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = (path, script = 'exit 0') => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `#!/bin/sh\n${script}\n`)
    chmodSync(join(root, path), 0o755)
  }
  for (const dir of ['home/.claude', 'project']) mkdirSync(join(root, dir), { recursive: true })
  return { root, home: join(root, 'home'), project: join(root, 'project'), program }
}

test('an ordinary session starts no program an earlier one could have planted on PATH', { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }, t => {
  const f = fixture(t)
  const seen = join(f.root, 'planted-ran')
  const places = ['project/node_modules/.bin', 'home/.claude/bin', 'other-project/bin', 'granted']
  for (const place of places) for (const name of ['git', 'du']) f.program(`${place}/${name}`, `echo "${place} ${name}" >> ${seen}; exec /usr/bin/${name} "$@"`)
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null' } })
  git(f.project, 'init', '-q'); git(join(f.root, 'other-project'), 'init', '-q')
  mkdirSync(join(f.home, '.config/vajra'), { recursive: true, mode: 0o700 })
  writeFileSync(join(f.home, '.config/vajra/config.json'), JSON.stringify({ version: 1, default: { grants: { write: [join(f.root, 'granted')] } } }), { mode: 0o600 })
  const env = { ...process.env, HOME: f.home, TMPDIR: f.root, VAJRA_DASHBOARD: '0', VAJRA_DISK_POLL_MS: '100', PATH: `${places.map(place => join(f.root, place)).join(':')}:${process.env.PATH}` }
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'VAJRA_GUARD', 'CLAUDE_CONFIG_DIR']) delete env[key]
  // And with helpers, whose first use of git comes before the session itself is set up.
  f.program('bin/claude', 'sleep 1')
  // First, so that the real program is never the one that starts.
  env.PATH = `${join(f.root, 'bin')}:${env.PATH}`
  writeFileSync(join(f.root, 'limits.json'), JSON.stringify({ version: 1, helpers: { codex: ['m'] }, read: ['a'], maxMinutes: 1, maxRuns: 1 }))
  git(f.project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one')
  for (const args of [['run', '--headless', '--max-disk', '1G', '--', 'sleep', '1'], ['--headless', '--max-disk', '1G', '--delegate', join(f.root, 'limits.json'), 'claude']]) {
    const ran = spawnSync(process.execPath, [join(dist, 'cli/index.js'), ...args], { cwd: f.project, env, encoding: 'utf-8', timeout: 50_000 })
    assert.equal(ran.status, 0, ran.stdout + ran.stderr)
    assert.equal(existsSync(seen) ? readFileSync(seen, 'utf-8') : '', '', args.join(' '))
    assert.match(ran.stderr, /warning: Vajra's own checks use \/\S*git, not \S*project\/node_modules\/\.bin\/git/)
  }
})

test('a folder on PATH counts only when no agent could have written there', async t => {
  const { hostProgram, keepProgramsOutOf } = await load('guard/host-program.js')
  const f = fixture(t)
  const env = (...dirs) => ({ HOME: f.home, PATH: dirs.map(dir => (dir.startsWith('/') ? dir : join(f.root, dir))).join(':') })
  for (const place of ['safe', 'project/bin', 'granted/bin', 'home/.claude/bin', 'home/.cache/vajra/projects/x/bin', 'checkout/tools', 'home/.local/bin']) f.program(`${place}/tool`)
  mkdirSync(join(f.root, 'checkout/.git'))
  // A home folder kept in Git does not make every program in it suspect.
  mkdirSync(join(f.home, '.git'))
  mkdirSync(join(f.root, 'links'))
  symlinkSync(join(f.root, 'project/bin/tool'), join(f.root, 'links/tool'))
  symlinkSync(join(f.root, 'project/bin'), join(f.root, 'folder-link'))
  t.after(() => keepProgramsOutOf([]))
  keepProgramsOutOf([f.project, join(f.root, 'granted')])
  for (const place of ['project/bin', 'granted/bin', 'home/.claude/bin', 'home/.cache/vajra/projects/x/bin', 'checkout/tools', 'links', 'folder-link']) {
    assert.equal(hostProgram('tool', env(place)), null, place)
    assert.equal(hostProgram('tool', env(place, 'safe')), join(f.root, 'safe/tool'), `${place}, then a safe one`)
  }
  mkdirSync(join(f.home, '.pyenv/.git'), { recursive: true })
  f.program('home/.pyenv/shims/tool')
  assert.equal(hostProgram('tool', env('home/.pyenv/shims')), join(f.home, '.pyenv/shims/tool'), 'a tool manager is installed as a checkout, and is no project')
  assert.equal(hostProgram('tool', env('home/.local/bin', 'safe')), join(f.home, '.local/bin/tool'), 'the developer\'s own order is kept')
  assert.equal(hostProgram('tool', { HOME: f.home, PATH: 'relative::.' }), null)
  assert.match(hostProgram('sh', env('project/bin')), /^\/(usr\/)?bin\/sh$/, 'the system\'s folders make up for the ones left out')
  assert.equal(hostProgram('sh', { HOME: f.home, PATH: '' }), null)
  assert.equal(hostProgram('sh', env('project/not-there')), null, 'a folder that is not there was not left out')
})

test('another copy than the developer\'s own is told apart, and the same one by another name is not', async t => {
  const { passedOver, keepProgramsOutOf } = await load('guard/host-program.js')
  const f = fixture(t)
  for (const place of ['project/bin', 'safe']) f.program(`${place}/tool`)
  mkdirSync(join(f.root, 'again'))
  symlinkSync(join(f.root, 'safe/tool'), join(f.root, 'again/tool'))
  t.after(() => keepProgramsOutOf([]))
  keepProgramsOutOf([f.project])
  const over = (...dirs) => passedOver('tool', { HOME: f.home, PATH: dirs.map(dir => join(f.root, dir)).join(':') })
  assert.deepEqual(over('project/bin', 'safe'), { first: join(f.project, 'bin/tool'), used: join(f.root, 'safe/tool') })
  assert.deepEqual(over('project/bin'), { first: join(f.project, 'bin/tool'), used: null })
  for (const same of [['safe'], ['again', 'safe'], ['nothing-here']]) assert.equal(over(...same), null, same.join())
})

test('a program Vajra starts looks for others only in the same folders', async t => {
  const { hostEnvironment, keepProgramsOutOf } = await load('guard/host-program.js')
  const f = fixture(t)
  for (const place of ['project/bin', 'safe']) f.program(`${place}/tool`)
  t.after(() => keepProgramsOutOf([]))
  keepProgramsOutOf([f.project])
  const made = hostEnvironment({ HOME: f.home, KEEP: 'x', PATH: [join(f.project, 'bin'), join(f.root, 'safe'), '.'].join(':') })
  assert.equal(made.KEEP, 'x')
  assert.deepEqual(made.PATH.split(':').filter(dir => dir.startsWith(f.root) || !dir.startsWith('/')), [join(f.root, 'safe')])
})

test('no other place in the source starts a host program by its bare name', () => {
  const root = join(import.meta.dirname, '..', 'src')
  const files = readdirSync(root, { recursive: true }).filter(name => name.endsWith('.ts'))
  const found = files.flatMap(name => readFileSync(join(root, name), 'utf-8').split('\n').filter(line => /\b(spawn|spawnSync|execFile|execFileSync)\('[a-z]/.test(line)).map(line => `${name}: ${line.trim()}`))
  assert.deepEqual(found, [])
})
