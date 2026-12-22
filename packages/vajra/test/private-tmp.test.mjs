import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

// The host /tmp is shared with every other user and session, so the shell gets its own: a private tmpfs, and in it one folder for this session (TMPDIR) that is writable but cannot run anything.
test('the shell has a private /tmp: the host one is invisible, only TMPDIR is writable, nothing there runs, and it is gone afterwards', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-private-tmp-')))
  const marker = `/tmp/vajra-private-tmp-marker-${process.pid}`
  const outside = `/tmp/vajra-private-tmp-outside-${process.pid}`
  writeFileSync(marker, 'HOST-SECRET\n')
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(marker, { force: true }); rmSync(outside, { force: true }) })
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of [project, home]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'probe.sh'), [
    'echo "TMPDIR=$TMPDIR"',
    `cat ${marker} 2>/dev/null || echo MARKER-INVISIBLE`,
    `echo x > ${outside} 2>/dev/null && echo OUTSIDE-WRITTEN || echo OUTSIDE-DENIED`,
    'echo x > "$TMPDIR/inside.txt" && echo INSIDE-WRITTEN',
    'cp /bin/true "$TMPDIR/t" && "$TMPDIR/t" 2>/dev/null && echo BINARY-RAN || echo BINARY-DENIED',
    '',
  ].join('\n'))
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const run = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', 'probe.sh'], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)

  assert.match(run.stdout, /TMPDIR=\/tmp\/view-tmp-/)
  assert.match(run.stdout, /MARKER-INVISIBLE/)
  assert.doesNotMatch(run.stdout, /HOST-SECRET/)
  assert.match(run.stdout, /OUTSIDE-DENIED/)
  assert.match(run.stdout, /INSIDE-WRITTEN/)
  assert.match(run.stdout, /BINARY-DENIED/)
  assert.doesNotMatch(run.stdout, /BINARY-RAN/)

  // The session's folder lives under the project cache on the host and is removed when the shell ends.
  const left = spawnSync('find', [root, '-name', 'view-tmp-*'], { encoding: 'utf-8' })
  assert.equal(left.stdout.trim(), '', 'the session temp folder is removed')
  assert.equal(existsSync(outside), false, 'nothing reached the host /tmp')
})
