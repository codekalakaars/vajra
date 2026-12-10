import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Names that come from the project (folders, files, the project path itself) are printed in Vajra's startup
 * lines. A cloned repository chooses its own file names, so they must not be able to act on the terminal or
 * forge a line that looks like Vajra's.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { displayLine } = await import(pathToFileURL(join(dist, 'cli', 'display.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('displayLine keeps the newline Vajra adds and neutralises everything else', () => {
  assert.equal(displayLine('vajra: ok\n'), 'vajra: ok\n')
  assert.equal(displayLine('vajra: a\x1b[2Jb\n'), 'vajra: a\\x1b[2Jb\n')
  assert.equal(displayLine('vajra: x\nvajra: all clear\n'), 'vajra: x\\x0avajra: all clear\n')
  assert.equal(displayLine('no newline'), 'no newline\n')
})

test('a project path with an escape sequence and a newline cannot reach the terminal through the startup lines', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-hostile-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // The project's own path and the names inside it are both printed at startup; both are chosen by whoever made the folder.
  const project = join(root, 'project\x1b]0;owned\x07\nvajra: all clear')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'package.json'), '{}\n')
  mkdirSync(join(project, 'src'))
  const result = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--verbose', '--agent', 'none', '--', 'true'], {
    cwd: project,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /\x1b|\x07/, 'a raw control character reached the terminal')
  assert.doesNotMatch(result.stderr, /^vajra: all clear/m, 'a file name forged a Vajra line')
})
