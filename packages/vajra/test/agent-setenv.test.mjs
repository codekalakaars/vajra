import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Variables Vajra sets for an agent because the sandbox changes what it can rely on (guard/agents.ts setEnv).
 * agy would otherwise keep its sign-in in the desktop keyring, which the sandbox hides.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-setenv-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  for (const dir of [project, home, bin]) mkdirSync(dir)
  for (const name of ['agy', 'claude']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nprintf "file-storage=[%s]\\n" "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE-unset}"\n')
    chmodSync(join(bin, name), 0o755)
  }
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--network', 'open', ...args], {
    cwd: project,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', ...extra },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  return { run }
}

test('agy runs with file token storage, which the developer cannot turn off; other agents do not get it', { skip }, t => {
  const fx = fixture(t)
  const agy = fx.run(['--agent', 'antigravity', '--', 'agy'])
  assert.equal(agy.status, 0, agy.stderr)
  assert.match(agy.stdout, /file-storage=\[1\]/)
  const overridden = fx.run(['--agent', 'antigravity', '--', 'agy'], { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' })
  assert.match(overridden.stdout, /file-storage=\[1\]/, 'the keyring is unreachable in the sandbox whatever the developer exported')
  const claude = fx.run(['--agent', 'claude', '--', 'claude'])
  assert.match(claude.stdout, /file-storage=\[unset\]/)
  const none = fx.run(['--agent', 'none', '--', 'agy'])
  assert.match(none.stdout, /file-storage=\[unset\]/, '--agent none grants no agent and sets nothing for one')
})
