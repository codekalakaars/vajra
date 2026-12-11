import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The compile cache: startup only ever *uses* an existing validated 0700
 * directory under the state directory, so a command that refuses still
 * creates nothing. The directory is created by the one caller allowed to
 * create state after a session's startup checks pass (the activity
 * recording start), exercised here through the module's own exported
 * entry point in a subprocess with a temporary HOME — the module is
 * never imported into this process. A refused or symlink-guarded state
 * path is quiet: the command still answers.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const compileCacheModule = join(dist, 'compile-cache.js')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-compile-cache-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  const state = join(home, '.local', 'state')
  const cache = join(state, 'vajra', 'compile-cache')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  const run = (args, extra = {}, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  // The creation entry point, in a child whose HOME is the fixture's.
  const create = (extra = {}) => {
    const code = `const { enableVajraCompileCache } = await import(${JSON.stringify(pathToFileURL(compileCacheModule).href)}); console.log(enableVajraCompileCache(process.env, { createDir: true }))`
    return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  }
  return { root, home, project, state, cache, run, create, env }
}

test('a bare --version creates nothing; after creation the cache is used, 0700 and populated', t => {
  const fx = fixture(t)
  const bare = fx.run(['--version'])
  assert.equal(bare.status, 0, bare.stderr)
  assert.match(bare.stdout, /^\d+\.\d+\.\d+\n$/)
  assert.equal(existsSync(fx.cache), false, 'startup alone creates no cache directory')

  const created = fx.create()
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout.trim(), 'true')
  assert.ok(existsSync(fx.cache), 'the creation entry point made the directory')
  assert.equal(lstatSync(fx.cache).mode & 0o077, 0, 'the cache directory is 0700')
  assert.equal(lstatSync(fx.cache).uid, process.getuid(), 'the cache directory is owned by this user')

  const first = fx.run(['--version'])
  assert.equal(first.status, 0, first.stderr)
  const second = fx.run(['--version'])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(second.stdout, first.stdout)
  // Node writes one versioned subfolder of compiled modules.
  const versions = readdirSync(fx.cache)
  assert.ok(versions.length > 0 && readdirSync(join(fx.cache, versions[0])).length > 0, 'compiled modules were cached')
})

test('VAJRA_NO_COMPILE_CACHE=1 creates nothing and enables nothing', t => {
  const fx = fixture(t)
  const run = fx.run(['--version'], { VAJRA_NO_COMPILE_CACHE: '1' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(existsSync(fx.cache), false)
  const created = fx.create({ VAJRA_NO_COMPILE_CACHE: '1' })
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout.trim(), 'false')
  assert.equal(existsSync(fx.cache), false)
})

test('without HOME or an absolute XDG_STATE_HOME nothing is created and --version still answers', t => {
  const fx = fixture(t)
  const run = fx.run(['--version'], { HOME: undefined, XDG_STATE_HOME: undefined })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /^\d+\.\d+\.\d+\n$/)
  assert.equal(existsSync(join(fx.home, '.local')), false)
})

test('a symlinked .local is refused quietly: nothing is created through the link', t => {
  const fx = fixture(t)
  const target = join(fx.root, 'elsewhere')
  mkdirSync(target, { recursive: true })
  symlinkSync(target, join(fx.home, '.local'))
  const run = fx.run(['--version'])
  assert.equal(run.status, 0, run.stderr)
  const created = fx.create()
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout.trim(), 'false')
  assert.deepEqual(readdirSync(target), [], 'no cache files or directories were written through the symlink')
})

test('a symlinked cache directory itself is refused quietly', t => {
  const fx = fixture(t)
  const target = join(fx.root, 'elsewhere')
  mkdirSync(target, { recursive: true })
  mkdirSync(join(fx.state, 'vajra'), { recursive: true })
  symlinkSync(target, fx.cache)
  const created = fx.create()
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout.trim(), 'false')
  assert.deepEqual(readdirSync(target), [])
})

test('a cache directory left world-readable is tightened to 0700 before use', t => {
  const fx = fixture(t)
  mkdirSync(fx.cache, { recursive: true })
  chmodSync(fx.cache, 0o755)
  const run = fx.run(['--version'])
  assert.equal(run.status, 0, run.stderr)
  assert.equal(lstatSync(fx.cache).mode & 0o077, 0)
})

test('a state directory inside the project is never used for the cache', t => {
  const fx = fixture(t)
  const insideState = join(fx.project, 'state')
  const run = fx.run(['--version'], { XDG_STATE_HOME: insideState })
  assert.equal(run.status, 0, run.stderr)
  const created = fx.create({ XDG_STATE_HOME: insideState })
  assert.equal(created.stdout.trim(), 'false')
  assert.equal(existsSync(join(insideState, 'vajra', 'compile-cache')), false)

  const runProjectFlag = fx.run(['--project', fx.project, '--version'], { XDG_STATE_HOME: join(fx.project, 'state') })
  assert.equal(runProjectFlag.status, 0, runProjectFlag.stderr)
  assert.equal(existsSync(join(fx.project, 'state')), false)
})

test('a relative XDG_STATE_HOME is ignored like the activity record ignores it, and a relative HOME is no root at all', t => {
  const fx = fixture(t)
  const created = fx.create({ XDG_STATE_HOME: 'relative-state' })
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout.trim(), 'true', 'the root fell back to HOME, exactly as the activity record root does')
  assert.equal(existsSync(join(fx.project, 'relative-state')), false, 'nothing was created relative to the project')
  assert.ok(existsSync(fx.cache))

  writeFileSync(join(fx.project, 'marker'), 'x')
  const relativeHomeRun = fx.run(['--version'], { HOME: 'relative-home', XDG_STATE_HOME: undefined })
  assert.equal(relativeHomeRun.status, 0, relativeHomeRun.stderr)
  assert.equal(existsSync(join(fx.project, 'relative-home')), false)
})
