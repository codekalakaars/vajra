import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-program-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [home, project, bin] = [join(root, 'home'), join(root, 'project'), join(root, 'home/.local/bin')]
  for (const dir of [project, bin, join(home, '.claude'), join(home, '.codex/sessions')]) mkdirSync(dir, { recursive: true })
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', TMPDIR: root }
  const vajra = (args, PATH = env.PATH) => spawnSync(process.execPath, [join(dist, 'cli/index.js'), ...args], { cwd: project, env: { ...env, PATH }, encoding: 'utf-8', timeout: 50_000 })
  return { root, home, bin, vajra }
}
const program = (path, script) => { writeFileSync(path, `#!/bin/sh\n${script}\n`); chmodSync(path, 0o755) }

test('an agent installed in the folder it writes cannot change its own program, the link to it, or what is beside it', options, t => {
  const f = fixture(t)
  const release = join(f.home, '.codex/packages/standalone/releases/1.0/bin')
  mkdirSync(release, { recursive: true })
  symlinkSync('releases/1.0', join(f.home, '.codex/packages/standalone/current'))
  symlinkSync(join(f.home, '.codex/packages/standalone/current/bin/codex'), join(f.bin, 'codex'))
  program(join(release, 'codex'), `cd "$HOME/.codex"
(echo bad >> packages/standalone/releases/1.0/bin/codex) 2>/dev/null && echo WROTE
rm -f packages/standalone/releases/1.0/bin/codex 2>/dev/null && echo REMOVED
ln -sfn /tmp packages/standalone/current 2>/dev/null && echo RELINKED
mkdir packages/standalone/releases/2.0 2>/dev/null && echo ADDED
mv packages gone 2>/dev/null && echo MOVED
echo kept > sessions/new && echo SAVED`)
  const before = readFileSync(join(release, 'codex'), 'utf-8')
  for (const args of [['--headless', 'codex'], ['run', '--headless', '--agent', 'all', '--', 'codex']]) {
    const ran = f.vajra(args)
    assert.equal(ran.stdout.trim(), 'SAVED', ran.stdout + ran.stderr)
  }
  assert.equal(readFileSync(join(release, 'codex'), 'utf-8'), before)
  assert.equal(readlinkSync(join(f.home, '.codex/packages/standalone/current')), 'releases/1.0')
  assert.equal(existsSync(join(f.home, '.codex/sessions/new')), true)
})

test('the same holds for an older Claude install inside ~/.claude', options, t => {
  const f = fixture(t)
  mkdirSync(join(f.home, '.claude/local'))
  program(join(f.home, '.claude/local/claude'), '(echo bad >> "$HOME/.claude/local/claude") 2>/dev/null && echo WROTE; echo x > "$HOME/.claude/settings.json" && echo SAVED')
  symlinkSync(join(f.home, '.claude/local/claude'), join(f.bin, 'claude'))
  const ran = f.vajra(['--headless', 'claude'])
  assert.equal(ran.stdout.trim(), 'SAVED', ran.stderr)
})

test('a program reached through a link the agent could move is refused', options, t => {
  const f = fixture(t)
  mkdirSync(join(f.home, 'apps'))
  program(join(f.home, 'apps/codex'), 'echo RAN')
  symlinkSync(join(f.home, 'apps'), join(f.home, '.codex/link'))
  symlinkSync(join(f.home, '.codex/link/codex'), join(f.bin, 'codex'))
  const ran = f.vajra(['--headless', 'codex'])
  assert.equal(ran.status, 125, ran.stdout + ran.stderr)
  assert.doesNotMatch(ran.stdout, /RAN/)
  assert.match(ran.stderr.replace(/\s+/g, ' '), /is reached through the link .*\.codex\/link, which this session could change/)
})

test('nothing can be put where PATH, or a link on it, would find it later', options, t => {
  const f = fixture(t)
  // An install that was removed: a folder still on PATH, and a link that leads nowhere.
  mkdirSync(join(f.home, 'bin'))
  program(join(f.home, 'bin/claude'), `mkdir -p "$HOME/.claude/local" 2>/dev/null; (echo bad > "$HOME/.claude/local/git") 2>/dev/null && echo PLANTED
mkdir -p "$HOME/.claude/gone/bin" 2>/dev/null && (echo bad > "$HOME/.claude/gone/bin/claude") 2>/dev/null && echo LINKED
echo x > "$HOME/.claude/settings.json" && echo SAVED`)
  symlinkSync(join(f.home, '.claude/gone/bin/claude'), join(f.bin, 'claude'))
  const ran = f.vajra(['--headless', 'claude'], `${join(f.home, '.claude/local')}:${f.bin}:${join(f.home, 'bin')}:/usr/bin:/bin`)
  assert.equal(ran.stdout.trim(), 'SAVED', ran.stdout + ran.stderr)
  const whole = f.vajra(['--headless', 'claude'], `${join(f.home, 'bin')}:${join(f.home, '.claude')}:/usr/bin:/bin`)
  assert.equal(whole.status, 125)
  assert.match(whole.stderr.replace(/\s+/g, ' '), /PATH names .*\.claude, which this session can write/)
})
