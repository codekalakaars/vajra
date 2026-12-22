import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { freePort } from './support/lifecycle.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { removeTree } = await import(pathToFileURL(join(dist, 'session', 'remove-tree.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('removeTree removes a tree whose directories were chmod\'ed to 0, never follows a link, and never throws', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-rm-')))
  t.after(() => { try { chmodSync(join(root, 'a'), 0o700); chmodSync(join(root, 'a', 'b'), 0o700) } catch {} rmSync(root, { recursive: true, force: true }) })
  const outside = join(root, 'outside')
  mkdirSync(outside, { mode: 0o755 })
  writeFileSync(join(outside, 'keep.txt'), 'kept')
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, 'a', 'b', 'f'), 'x')
  symlinkSync(outside, join(root, 'a', 'link'))
  chmodSync(join(root, 'a', 'b'), 0)
  chmodSync(join(root, 'a'), 0)
  assert.equal(removeTree(join(root, 'a')), true)
  assert.equal(existsSync(join(root, 'a')), false)
  assert.equal(existsSync(join(outside, 'keep.txt')), true)
  assert.equal((statSync(outside).mode & 0o777), 0o755, 'a directory behind a link is not chmod\'ed')
  assert.equal(removeTree(join(root, 'never-existed')), true)
})

test('a program that chmods its TMPDIR subtree and the inbound directory to 0 cannot crash the teardown or leave the proxy directory', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-teardown-')))
  t.after(() => {
    const walk = dir => { try { chmodSync(dir, 0o700); for (const name of readdirSync(dir)) walk(join(dir, name)) } catch {} }
    walk(root)
    rmSync(root, { recursive: true, force: true })
  })
  const project = join(root, 'project')
  const home = join(root, 'home')
  const hostTmp = join(root, 'hosttmp')
  for (const dir of [project, home, hostTmp]) mkdirSync(dir)
  const env = { ...process.env, HOME: home, TMPDIR: hostTmp, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.DISPLAY; delete env.WAYLAND_DISPLAY; delete env.XAUTHORITY
  const result = spawnSync('node', [cli, 'run', '--no-browser', '--headless', '--publish', String(await freePort()), '--agent', 'none', '--', 'sh', '-c',
    'mkdir -p "$TMPDIR/sub/deeper" && echo x > "$TMPDIR/sub/deeper/f" && chmod 0 "$TMPDIR/sub/deeper" "$TMPDIR/sub" && chmod 0 /tmp/.vajra-inbound && echo ran'],
  { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ran/)
  assert.doesNotMatch(result.stderr, /EACCES|node:fs|at Object\.|Error:/, 'the teardown does not throw')
  assert.deepEqual(readdirSync(hostTmp).filter(name => name.startsWith('vajra-net-')), [], 'the proxy runtime directory is gone')
})
