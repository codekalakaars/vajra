import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * A descriptor left open by whatever started Vajra keeps its access whatever Landlock and the view say, so
 * the confined command must receive only stdin, stdout and stderr.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('descriptors the launcher left open are not inherited by the confined command', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-fds-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  mkdirSync(home)
  const secret = join(root, 'outside-secret.txt')
  writeFileSync(secret, 'SENTINEL-NOT-A-REAL-SECRET\n')
  // The outer shell opens the file on descriptors 142 and 145 WITHOUT close-on-exec, then runs Vajra, which is
  // exactly how a launcher can leak access to a file the sandbox otherwise hides.
  const script = `exec 142<"${secret}" 145<"${secret}"; exec node "${cli}" run --no-browser --headless --agent none -- sh -c 'ls /proc/self/fd | tr "\\n" " "; echo; cat /proc/self/fd/142 2>&1 | head -1; cat /proc/self/fd/145 2>&1 | head -1; cat "${secret}" 2>&1 | head -1'`
  const result = spawnSync('bash', ['-c', script], {
    cwd: project,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /SENTINEL-NOT-A-REAL-SECRET/, `the command read the secret through an inherited descriptor:\n${result.stdout}`)
  const listing = result.stdout.split('\n')[0].trim().split(/\s+/).filter(Boolean).map(Number)
  const extra = listing.filter(fd => fd > 3)
  assert.deepEqual(extra, [], `inherited descriptors: ${extra.join(', ')}`)
})
