import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * A relative CLAUDE_CONFIG_DIR used to be taken as written, so it resolved against whatever
 * directory the agent started in. It must now be ignored like the XDG and CODEX_HOME
 * overrides: the default is granted, the default is created, and one line names the variable.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function makeFixture(t, { state = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-claude-config-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  mkdirSync(join(project, 'out'))
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  if (state) {
    mkdirSync(join(home, '.claude'))
    writeFileSync(join(home, '.claude', 'marker'), 'claude-marker\n')
  }
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'claude'), 0o755)
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_DATA_HOME: '',
    XDG_STATE_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_CONFIG_HOME: '',
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    CLAUDE_CONFIG_DIR: 'relative/claude',
  }
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  return { root, project, home, run }
}

test('a relative CLAUDE_CONFIG_DIR is ignored with a note, and the home default is granted', { skip }, t => {
  const fx = makeFixture(t)
  const result = fx.run(['run', '--no-browser', '--agent', 'claude', '--', 'sh', '-c', 'cat "$HOME/.claude/marker"'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /claude-marker/)
  assert.match(result.stderr, /vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~\/\.claude/)
})

test('a relative CLAUDE_CONFIG_DIR creates the default state, never a path from the working directory', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const result = fx.run(['run', '--no-browser', '--agent', 'claude', '--', 'claude'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(fx.home, '.claude')), 'the default directory is created')
  assert.ok(existsSync(join(fx.home, '.cache', 'claude-cli-nodejs')), 'the rest of the default state is created')
  assert.equal(existsSync(join(fx.project, 'relative')), false, 'nothing is created relative to the working directory')
})
