import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeTree } from './support/remove-tree.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const { parseOverloadPolicy, floorOverload } = await import(pathToFileURL(join(dist, 'guard', 'overload-policy.js')).href)
const { checkOverload } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)

const HOG = `const hold = Buffer.alloc(150 * 1024 * 1024, 1); setInterval(() => { hold[0] = hold[0] }, 1000)\n`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-overload-cfg-')))
  t.after(() => removeTree(root))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  const state = join(root, 's')
  for (const dir of [project, home, xdg]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'hog.cjs'), HOG)
  const configDir = join(xdg, 'vajra')
  const configFile = join(configDir, 'config.json')
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: state, XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  // A project's .vajra.json is never read on its own: once a test writes one with writeProject, its sessions import it with --policy, as a developer who named the file would.
  let imports = false
  const withPolicy = args => imports && args.includes('--headless') && !args.includes('--policy') ? ['--policy', '.vajra.json', ...args] : args
  const run = (args, timeout = 90_000) => spawnSync(process.execPath, [cli, ...withPolicy(args)], { cwd: project, env, encoding: 'utf-8', timeout })
  const writeConfig = (value) => {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    chmodSync(configDir, 0o700)
    writeFileSync(configFile, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    chmodSync(configFile, 0o600)
  }
  const writeProject = (value) => {
    imports = true
    writeFileSync(join(project, '.vajra.json'), JSON.stringify(value, null, 2) + '\n')
  }
  return { root, project, home, xdg, configDir, configFile, env, run, writeConfig, writeProject }
}

test('the overload floor: a project may tighten but never loosen, and never turn the guard off', () => {
  const path = 'config.json'
  const user = parseOverloadPolicy({ maxMemory: '4G', maxCpu: 4, graceSeconds: 60, enabled: true }, path, '"overload"')
  const loosened = floorOverload(parseOverloadPolicy({ maxMemory: '8G', maxCpu: 8, graceSeconds: 120, enabled: false }, path, '"overload"'), user)
  assert.equal(loosened.ignored, true)
  assert.equal(loosened.effective.maxMemoryBytes, 4 * 1024 ** 3)
  assert.equal(loosened.effective.maxCpuCores, 4)
  assert.equal(loosened.effective.graceSeconds, 60)
  assert.equal(loosened.effective.enabled, true)

  const tightened = floorOverload(parseOverloadPolicy({ maxMemory: '2G', graceSeconds: 30 }, path, '"overload"'), user)
  assert.equal(tightened.ignored, false)
  assert.equal(tightened.effective.maxMemoryBytes, 2 * 1024 ** 3)
  assert.equal(tightened.effective.graceSeconds, 30)

  const switchedOff = floorOverload(parseOverloadPolicy({ enabled: false }, path, '"overload"'), undefined)
  assert.equal(switchedOff.ignored, true)
  assert.notEqual(switchedOff.effective.enabled, false)

  const userOff = floorOverload(parseOverloadPolicy({}, path, '"overload"'), parseOverloadPolicy({ enabled: false }, path, '"overload"'))
  assert.equal(userOff.effective.enabled, false)
  const turnedBackOn = floorOverload(parseOverloadPolicy({ enabled: true }, path, '"overload"'), parseOverloadPolicy({ enabled: false }, path, '"overload"'))
  assert.equal(turnedBackOn.effective.enabled, true)

  for (const [value, pattern] of [
    [{ maxMemory: 4 }, /overload.*maxMemory/],
    [{ maxMemory: 'lots' }, /overload.*maxMemory/],
    [{ maxCpu: 0 }, /overload.*maxCpu/],
    [{ maxCpu: '4' }, /overload.*maxCpu/],
    [{ graceSeconds: 0 }, /overload.*graceSeconds/],
    [{ graceSeconds: 99999 }, /overload.*graceSeconds/],
    [{ graceSeconds: 1.5 }, /overload.*graceSeconds/],
    [{ enabled: 'true' }, /overload.*enabled/],
    [{ bogus: 1 }, /overload.*bogus/],
  ]) {
    assert.throws(() => parseOverloadPolicy(value, path, '"overload"'), pattern, JSON.stringify(value))
  }
})

test('vajra config set/show/unset/validate round-trips the overload keys', t => {
  const fx = fixture(t)
  for (const [key, value] of [['overload.maxMemory', '4G'], ['overload.maxCpu', '4'], ['overload.graceSeconds', '60'], ['overload.enabled', 'true']]) {
    const set = fx.run(['config', 'set', 'claude', key, value])
    assert.equal(set.status, 0, `${key}: ${set.stderr}`)
  }
  const written = JSON.parse(readFileSync(fx.configFile, 'utf-8'))
  assert.deepEqual(written.agents.claude.overload, { maxMemory: '4G', maxCpu: 4, graceSeconds: 60, enabled: true })

  const shown = fx.run(['config', 'show', '--agent', 'claude'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /overload\.maxMemory: 4G \(source: agents\.claude\)/)
  assert.match(shown.stdout, /overload\.maxCpu: 4 \(source: agents\.claude\)/)
  assert.match(shown.stdout, /overload\.graceSeconds: 60 \(source: agents\.claude\)/)
  assert.match(shown.stdout, /overload\.enabled: true \(source: agents\.claude\)/)

  const unset = fx.run(['config', 'unset', 'claude', 'overload.graceSeconds'])
  assert.equal(unset.status, 0, unset.stderr)
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).agents.claude.overload.graceSeconds, undefined)
  assert.equal(fx.run(['config', 'validate']).status, 0)

  const before = readFileSync(fx.configFile, 'utf-8')
  for (const [key, value] of [['overload.maxMemory', 'lots'], ['overload.maxCpu', '0'], ['overload.graceSeconds', '0'], ['overload.graceSeconds', '99999'], ['overload.enabled', 'yes']]) {
    const bad = fx.run(['config', 'set', 'claude', key, value])
    assert.equal(bad.status, 125, `${key} ${value}: ${bad.stderr}`)
    assert.match(bad.stderr, /config\.json/)
    assert.match(bad.stderr, new RegExp(key.replace('.', '\\.')))
  }
  assert.equal(readFileSync(fx.configFile, 'utf-8'), before, 'a refused set leaves the file untouched')
})

test('a bad overload value in either file refuses to start with 125 naming the file and key', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { overload: { graceSeconds: 99999 } } })
  let result = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /config\.json/)
  assert.match(result.stderr, /overload.*graceSeconds/)

  rmSync(fx.configFile)
  fx.writeProject({ version: 1, overload: { maxMemory: 'lots' } })
  result = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /\.vajra\.json/)
  assert.match(result.stderr, /overload.*maxMemory/)
})

test('the doctor overload row: ok with the effective defaults and their source, info when off', t => {
  const fx = fixture(t)
  const plain = checkOverload({ env: fx.env })
  assert.equal(plain.id, 'overload-guard')
  assert.equal(plain.name, 'Overload guard')
  assert.equal(plain.status, 'ok')
  assert.match(plain.text, /grace 60s/)
  assert.match(plain.text, /load/)
  assert.match(plain.text, /memory/)
  assert.match(plain.text, /processes/)
  assert.match(plain.text, /built-in defaults/)
  assert.equal(plain.data.enabled, true)
  assert.equal(plain.data.graceSeconds, 60)
  assert.equal(plain.data.processesHard, 3000)
  assert.equal(plain.data.loadHardPerCore, 4)
  assert.equal(plain.data.source, 'built-in defaults')

  fx.writeConfig({ version: 1, default: { overload: { maxMemory: '4G', graceSeconds: 30 } } })
  const fromConfig = checkOverload({ env: fx.env })
  assert.equal(fromConfig.status, 'ok')
  assert.match(fromConfig.text, /grace 30s/)
  assert.match(fromConfig.text, /4G/)
  assert.match(fromConfig.text, /user config/)
  assert.equal(fromConfig.data.maxMemoryBytes, 4 * 1024 ** 3)
  assert.equal(fromConfig.data.source, 'user config')

  fx.writeConfig({ version: 1, default: { overload: { enabled: false } } })
  const off = checkOverload({ env: fx.env })
  assert.equal(off.status, 'info')
  assert.match(off.text, /off/)
  assert.equal(off.data.enabled, false)
})

test('an imported policy\'s overload limits apply as given, but it cannot switch the guard off', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { overload: { maxMemory: '4G', graceSeconds: 600, enabled: true } } })
  fx.writeProject({ version: 1, overload: { maxMemory: '100M', graceSeconds: 2, enabled: false } })
  // --no-cgroup pins the polling path: an automatic kernel memory.max would OOM-kill the hog first.
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--', 'sh', '-c', 'node hog.cjs & wait; echo still-here'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /still-here/, 'the shell was spared')
  assert.match(result.stderr, /overload\.enabled: false in the session policy was ignored/)
  assert.match(result.stderr, /overload: the session uses \d+ MiB of memory, against a limit of 100 MiB/, 'the imported tighter limit applies as given')
  assert.match(result.stderr, /stopped node hog\.cjs/)
})

test('an imported policy that omits overload takes the user configuration\'s, which a project file beside it cannot change', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { overload: { maxMemory: '100M', graceSeconds: 2, enabled: true } } })
  fx.writeProject({ version: 1 })
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--', 'sh', '-c', 'node hog.cjs & wait; echo still-here'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /still-here/)
  assert.match(result.stderr, /against a limit of 100 MiB/)
  assert.doesNotMatch(result.stderr, /was ignored/)
})

test('with no --policy a loosening .vajra.json overload is never read, and the user configuration holds', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { overload: { maxMemory: '100M', graceSeconds: 2, enabled: true } } })
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, overload: { maxMemory: '4G', graceSeconds: 600, enabled: false } }))
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--', 'sh', '-c', 'node hog.cjs & wait; echo still-here'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /still-here/)
  assert.match(result.stderr, /against a limit of 100 MiB/)
  assert.doesNotMatch(result.stderr, /ignored \.vajra\.json/)
})

test('a flag wins over the user configuration overload limits', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { overload: { maxMemory: '4G', graceSeconds: 600 } } })
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--max-memory', '100M', '--overload-grace', '2', '--', 'sh', '-c', 'node hog.cjs & wait; echo still-here'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /still-here/, 'the shell was spared')
  assert.match(result.stderr, /against a limit of 100 MiB/)
  assert.match(result.stderr, /stopped node hog\.cjs/)
})
