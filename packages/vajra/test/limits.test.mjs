import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeTree } from './support/remove-tree.mjs'

/**
 * The session `limits` key (disk growth cap, process limit) in the two files
 * and on the flag line: `--max-disk`/`--max-processes` and `limits.*` in the
 * user configuration and `.vajra.json`, sharing the overload pattern — a
 * flag wins field by field, the user configuration is a floor the project
 * file may tighten but never loosen, `0` turns the disk cap off, and with
 * nothing set the cap defaults to half the free space at session start.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const { parseLimitsPolicy, floorLimits, resolveEffectiveLimits } = await import(pathToFileURL(join(dist, 'guard', 'limits-policy.js')).href)
const { parseLimitsPolicy: parseLimitsViaOverload, floorLimits: floorViaOverload } = await import(pathToFileURL(join(dist, 'guard', 'overload-policy.js')).href)
const { checkOverload } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)

const GiB = 1024 ** 3
// Writes past a tiny cap and keeps writing until stopped, so the disk breach is found while it runs.
const FILLER = `i=0; while [ $i -lt 400 ]; do head -c 2000000 /dev/zero > src/f$i; i=$((i+1)); sleep 0.1; done`
// A finite, quickly finished amount of writing, for "under the cap" and "cap off" runs.
const SMALL_WRITE = `i=0; while [ $i -lt 15 ]; do head -c 2000000 /dev/zero > src/f$i; i=$((i+1)); sleep 0.05; done; echo wrote`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-limits-cfg-')))
  // No fixed settle delay: removal retries ENOTEMPTY/EBUSY while any dying
  // helper process still writes under the tree (see support/remove-tree.mjs).
  t.after(() => removeTree(root))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  const state = join(root, 'state')
  for (const dir of [join(project, 'src'), home, xdg]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const configDir = join(xdg, 'vajra')
  const configFile = join(configDir, 'config.json')
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: state, XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS
  const run = (args, timeout = 90_000) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout })
  const writeConfig = (value) => {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    chmodSync(configDir, 0o700)
    writeFileSync(configFile, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    chmodSync(configFile, 0o600)
  }
  // A bare policy file is read-only, so the filler needs its `src/` grant alongside the limits.
  const writeProject = (value) => writeFileSync(join(project, '.vajra.json'), JSON.stringify({ paths: { 'src/': { write: true, delete: true } }, ...value }, null, 2) + '\n')
  /** Every recorded session file's text, so a breach can be proved recorded, not only printed. */
  const recordedText = () => {
    const texts = []
    const walk = (dir) => {
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && statSync(full).size < 1024 * 1024) { try { texts.push(readFileSync(full, 'utf-8')) } catch { /* binary record */ } }
      }
    }
    walk(join(state, 'vajra', 'activity'))
    return texts.join('\n')
  }
  return { root, project, home, xdg, configDir, configFile, state, env, run, writeConfig, writeProject, recordedText }
}

test('the limits floor: tighter wins, off (0) is the loosest, and the overload module re-exports both', () => {
  const path = '.vajra.json'
  assert.equal(parseLimitsViaOverload, parseLimitsPolicy, 'overload-policy re-exports the limits parser')
  assert.equal(floorViaOverload, floorLimits, 'overload-policy re-exports the limits floor')

  const user = parseLimitsPolicy({ maxDisk: '2G', maxProcesses: 500 }, path, '"limits"')
  // A looser project (larger caps, cap off) is dropped to the user's, field by field.
  const loosened = floorLimits(parseLimitsPolicy({ maxDisk: '8G', maxProcesses: 900 }, path, '"limits"'), user)
  assert.equal(loosened.ignored, true)
  assert.equal(loosened.effective.maxDiskBytes, 2 * GiB)
  assert.equal(loosened.effective.maxProcesses, 500)

  const turnedOff = floorLimits(parseLimitsPolicy({ maxDisk: '0' }, path, '"limits"'), user)
  assert.equal(turnedOff.ignored, true, 'a project cannot turn off a cap the user set')
  assert.equal(turnedOff.effective.maxDiskBytes, 2 * GiB)

  // A tighter project stands whole.
  const tightened = floorLimits(parseLimitsPolicy({ maxDisk: '1G', maxProcesses: 100 }, path, '"limits"'), user)
  assert.equal(tightened.ignored, false)
  assert.equal(tightened.effective.maxDiskBytes, GiB)
  assert.equal(tightened.effective.maxProcesses, 100)

  // The user's own off stands when the project sets nothing; a project tightening it is honoured.
  const userOff = floorLimits(parseLimitsPolicy({}, path, '"limits"'), parseLimitsPolicy({ maxDisk: '0' }, path, '"limits"'))
  assert.equal(userOff.effective.maxDiskBytes, 0)
  const retightened = floorLimits(parseLimitsPolicy({ maxDisk: '4G' }, path, '"limits"'), parseLimitsPolicy({ maxDisk: '0' }, path, '"limits"'))
  assert.equal(retightened.ignored, false)
  assert.equal(retightened.effective.maxDiskBytes, 4 * GiB)

  // The process limit floors the same way: a project's 0 (off, the loosest) against the user's
  // finite limit is dropped to the user's; the user's own 0 stands unless the project tightens it.
  const processOff = floorLimits(parseLimitsPolicy({ maxProcesses: 0 }, path, '"limits"'), user)
  assert.equal(processOff.ignored, true)
  assert.equal(processOff.effective.maxProcesses, 500)
  const userProcessOff = floorLimits(parseLimitsPolicy({}, path, '"limits"'), parseLimitsPolicy({ maxProcesses: 0 }, path, '"limits"'))
  assert.equal(userProcessOff.effective.maxProcesses, 0)
  const processRetightened = floorLimits(parseLimitsPolicy({ maxProcesses: 100 }, path, '"limits"'), parseLimitsPolicy({ maxProcesses: 0 }, path, '"limits"'))
  assert.equal(processRetightened.ignored, false)
  assert.equal(processRetightened.effective.maxProcesses, 100)

  // Bad shapes are refused naming the key.
  for (const [value, pattern] of [
    [{ maxDisk: 2 }, /limits.*maxDisk/],
    [{ maxDisk: 'lots' }, /limits.*maxDisk/],
    [{ maxDisk: '-1G' }, /limits.*maxDisk/],
    [{ maxProcesses: -3 }, /limits.*maxProcesses/],
    [{ maxProcesses: 1.5 }, /limits.*maxProcesses/],
    [{ maxProcesses: '500' }, /limits.*maxProcesses/],
    [{ bogus: 1 }, /limits.*bogus/],
  ]) {
    assert.throws(() => parseLimitsPolicy(value, path, '"limits"'), pattern, JSON.stringify(value))
  }
  assert.equal(parseLimitsPolicy({ maxDisk: '0' }, path, '"limits"').maxDiskBytes, 0)
  assert.equal(parseLimitsPolicy({ maxProcesses: 0 }, path, '"limits"').maxProcesses, 0, '0 is the explicit off, not a bad value')
  assert.equal(parseLimitsPolicy({ maxDisk: '10M' }, path, '"limits"').maxDiskBytes, 10 * 1024 ** 2)
  assert.deepEqual(parseLimitsPolicy(undefined, path, '"limits"'), {})
})

test('resolution: flag over floored files over the built-in default, and 0 disables', () => {
  // Nothing set: the default cap from the free space given, no process limit.
  const plain = resolveEffectiveLimits({ freeBytes: 64 * GiB })
  assert.equal(plain.maxDiskBytes, 32 * GiB)
  assert.equal(plain.maxDiskSource, 'built-in defaults')
  assert.equal(plain.maxDiskDisabled, false)
  assert.equal(plain.maxProcesses, null)
  assert.deepEqual(plain.limits, { maxDiskBytes: 32 * GiB })

  // A tiny disk still gets the 1 GiB floor.
  assert.equal(resolveEffectiveLimits({ freeBytes: 0 }).maxDiskBytes, GiB)

  // Files (floored already by the caller) beat the default; the source names the file kind.
  const fromProject = resolveEffectiveLimits({ configured: { maxDisk: '2G', maxDiskBytes: 2 * GiB, maxProcesses: 50 }, configuredSource: 'project', freeBytes: 64 * GiB })
  assert.equal(fromProject.maxDiskBytes, 2 * GiB)
  assert.equal(fromProject.maxDiskSource, 'project')
  assert.equal(fromProject.maxProcesses, 50)
  assert.equal(fromProject.maxProcessesSource, 'project')

  // Flag over files, field by field: a disk flag leaves a configured process limit standing.
  const flagged = resolveEffectiveLimits({ flag: { maxDiskBytes: 10 * 1024 ** 2 }, configured: { maxDiskBytes: 2 * GiB, maxProcesses: 50 }, freeBytes: 64 * GiB })
  assert.equal(flagged.maxDiskBytes, 10 * 1024 ** 2)
  assert.equal(flagged.maxDiskSource, 'flag')
  assert.equal(flagged.maxProcesses, 50)

  // 0 disables from a flag and from a file alike; the guard then gets no disk limit at all.
  const flagOff = resolveEffectiveLimits({ flag: { maxDiskBytes: 0 }, configured: { maxDiskBytes: 2 * GiB }, freeBytes: 64 * GiB })
  assert.equal(flagOff.maxDiskBytes, null)
  assert.equal(flagOff.maxDiskDisabled, true)
  assert.equal(flagOff.maxDiskSource, 'flag')
  assert.deepEqual(flagOff.limits, {})
  const configOff = resolveEffectiveLimits({ configured: { maxDisk: '0', maxDiskBytes: 0 }, freeBytes: 64 * GiB })
  assert.equal(configOff.maxDiskBytes, null)
  assert.equal(configOff.maxDiskDisabled, true)
  assert.equal(configOff.maxDiskSource, 'user config')

  // The process limit disables the same way, from a flag and from a file, and names its source.
  assert.equal(plain.maxProcessesDisabled, false)
  const processFlagOff = resolveEffectiveLimits({ flag: { maxProcesses: 0 }, configured: { maxProcesses: 50 }, freeBytes: 64 * GiB })
  assert.equal(processFlagOff.maxProcesses, null)
  assert.equal(processFlagOff.maxProcessesDisabled, true)
  assert.equal(processFlagOff.maxProcessesSource, 'flag')
  assert.deepEqual(processFlagOff.limits, { maxDiskBytes: 32 * GiB })
  const processConfigOff = resolveEffectiveLimits({ configured: { maxProcesses: 0 }, configuredSource: 'project', freeBytes: 64 * GiB })
  assert.equal(processConfigOff.maxProcesses, null)
  assert.equal(processConfigOff.maxProcessesDisabled, true)
  assert.equal(processConfigOff.maxProcessesSource, 'project')
})

test('vajra config set/show/unset round-trips the limits keys, and bad values refuse at 125', t => {
  const fx = fixture(t)
  for (const [key, value] of [['limits.maxDisk', '2G'], ['limits.maxProcesses', '500']]) {
    const set = fx.run(['config', 'set', 'claude', key, value])
    assert.equal(set.status, 0, `${key}: ${set.stderr}`)
  }
  const written = JSON.parse(readFileSync(fx.configFile, 'utf-8'))
  assert.deepEqual(written.agents.claude.limits, { maxDisk: '2G', maxProcesses: 500 })

  const shown = fx.run(['config', 'show', '--agent', 'claude'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /limits\.maxDisk: 2G \(source: agents\.claude\)/)
  assert.match(shown.stdout, /limits\.maxProcesses: 500 \(source: agents\.claude\)/)

  // 0 is a settable, meaningful value (the cap off), not a refusal — for both caps.
  assert.equal(fx.run(['config', 'set', 'default', 'limits.maxDisk', '0']).status, 0)
  assert.match(fx.run(['config', 'show']).stdout, /limits\.maxDisk: disabled \(source: default\)/)
  assert.equal(fx.run(['config', 'set', 'claude', 'limits.maxProcesses', '0']).status, 0, '0 turns the process limit off')
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).agents.claude.limits.maxProcesses, 0)

  assert.equal(fx.run(['config', 'unset', 'claude', 'limits.maxProcesses']).status, 0)
  assert.equal(JSON.parse(readFileSync(fx.configFile, 'utf-8')).agents.claude.limits.maxProcesses, undefined)
  assert.equal(fx.run(['config', 'validate']).status, 0)

  const before = readFileSync(fx.configFile, 'utf-8')
  for (const [key, value] of [['limits.maxDisk', 'lots'], ['limits.maxProcesses', '0.5'], ['limits.maxProcesses', '1.5'], ['limits.maxProcesses', 'many']]) {
    const bad = fx.run(['config', 'set', 'claude', key, value])
    assert.equal(bad.status, 125, `${key} ${value}: ${bad.stderr}`)
    assert.match(bad.stderr, /config\.json/)
    assert.match(bad.stderr, new RegExp(key.replace('.', '\\.')))
  }
  assert.equal(readFileSync(fx.configFile, 'utf-8'), before, 'a refused set leaves the file untouched')
})

test('config show with nothing set names the built-in disk default, not none', t => {
  const fx = fixture(t)
  const shown = fx.run(['config', 'show'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /limits\.maxDisk: .+ \(source: built-in\)/)
  assert.doesNotMatch(shown.stdout, /limits\.maxDisk: none/)
  assert.match(shown.stdout, /limits\.maxProcesses: none \(source: built-in\)/)
})

test('the doctor row names the effective disk cap and its source, and the process limit source', t => {
  const fx = fixture(t)
  // Nothing set: the default from the injected free space (32 GiB free -> 16 GiB cap).
  const plain = checkOverload({ env: fx.env, freeBytes: 32 * GiB })
  assert.equal(plain.data.maxDiskBytes, 16 * GiB)
  assert.equal(plain.data.maxDiskSource, 'built-in defaults')
  assert.equal(plain.data.maxDiskDisabled, false)
  assert.equal(plain.data.limits.maxDiskBytes, 16 * GiB)
  assert.equal(plain.data.sources.maxDisk, 'built-in defaults')
  assert.equal(plain.data.maxProcesses, null)
  assert.match(plain.text, /disk growth limit/)
  assert.match(plain.text, /source: built-in defaults/)
  assert.match(plain.text, /half of 32 GiB free, floored at 1 GiB/, 'the built-in phrase names the free space measured for the cap')
  assert.equal(plain.data.diskFreeBytes, 32 * GiB, 'the measured free space is in the structured data too')
  assert.equal(plain.data.limits.diskFreeBytes, 32 * GiB)
  assert.match(plain.text, /session processes no limit/)
  // The pre-existing fields are untouched.
  assert.equal(plain.data.enabled, true)
  assert.equal(plain.data.graceSeconds, 60)
  assert.equal(plain.data.processesHard, 3000)

  // The sampler seam sizes the same default from the path it is given.
  const sampled = checkOverload({ env: fx.env, projectRoot: fx.project, diskFreeSampler: path => { assert.equal(path, fx.project); return 8 * GiB } })
  assert.equal(sampled.data.maxDiskBytes, 4 * GiB)

  // A user-config cap wins over the default and names its source.
  fx.writeConfig({ version: 1, default: { limits: { maxDisk: '2G', maxProcesses: 250 } } })
  const fromConfig = checkOverload({ env: fx.env, freeBytes: 32 * GiB })
  assert.equal(fromConfig.data.maxDiskBytes, 2 * GiB)
  assert.equal(fromConfig.data.maxDisk, '2G')
  assert.equal(fromConfig.data.maxDiskSource, 'user config')
  assert.equal(fromConfig.data.sources.maxDisk, 'user config')
  assert.equal(fromConfig.data.maxProcesses, 250)
  assert.equal(fromConfig.data.maxProcessesSource, 'user config')
  assert.match(fromConfig.text, /disk growth limit 2 GiB \(source: user config\)/)
  assert.match(fromConfig.text, /session processes 250 \(source: user config\)/)

  // 0 in the user configuration disables the cap, and the row says so.
  fx.writeConfig({ version: 1, default: { limits: { maxDisk: '0' } } })
  const off = checkOverload({ env: fx.env, freeBytes: 32 * GiB })
  assert.equal(off.data.maxDiskBytes, null)
  assert.equal(off.data.maxDiskDisabled, true)
  assert.equal(off.data.maxDiskSource, 'disabled')
  assert.equal(off.data.maxDiskOrigin, 'user config')
  assert.match(off.text, /disk growth limit disabled \(source: disabled/)

  // A flag-equivalent override wins over the configuration, as a run's flags would.
  const flagged = checkOverload({ env: fx.env, freeBytes: 32 * GiB, flagLimits: { maxDiskBytes: GiB, maxProcesses: 10 } })
  assert.equal(flagged.data.maxDiskBytes, GiB)
  assert.equal(flagged.data.maxDiskSource, 'flag')
  assert.equal(flagged.data.maxProcesses, 10)
  assert.equal(flagged.data.maxProcessesSource, 'flag')
})

test('a bad limits value in either file refuses to start with 125 naming the file and key', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { limits: { maxProcesses: -3 } } })
  let result = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /config\.json/)
  assert.match(result.stderr, /limits.*maxProcesses/)

  rmSync(fx.configFile)
  fx.writeProject({ version: 1, limits: { maxDisk: 'lots' } })
  result = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /\.vajra\.json/)
  assert.match(result.stderr, /limits.*maxDisk/)
})

test('a session past a configured tiny disk cap exits 124 and the breach is recorded; under the cap it completes', { skip }, t => {
  const fx = fixture(t)
  fx.writeProject({ version: 1, limits: { maxDisk: '10M' } })
  const breach = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', FILLER])
  assert.equal(breach.status, 124, breach.stderr)
  assert.match(breach.stderr, /limit reached: the session has written \d+ MiB, over the limit of 10 MiB; to allow more, raise --max-disk <size> for one run, or limits\.maxDisk in your configuration or \.vajra\.json \(0 turns the cap off\); stopping the session/, 'the stop line names the measured growth, the cap and how to raise it')
  assert.match(fx.recordedText(), /stopped by a limit: the session has written \d+ MiB, over the limit of 10 MiB; to allow more, raise --max-disk/, 'the breach is in the activity record, with the same hint')

  fx.writeProject({ version: 1, limits: { maxDisk: '1G' } })
  const fine = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', SMALL_WRITE])
  assert.equal(fine.status, 0, fine.stderr)
  assert.match(fine.stdout, /wrote/)
  assert.doesNotMatch(fine.stderr, /limit reached/)
})

test('a flag wins over the configured disk cap, and --max-disk 0 turns a configured cap off', { skip }, t => {
  const fx = fixture(t)
  fx.writeProject({ version: 1, limits: { maxDisk: '1G' } })
  const flagged = fx.run(['run', '--headless', '--agent', 'none', '--max-disk', '10M', '--', 'sh', '-c', FILLER])
  assert.equal(flagged.status, 124, flagged.stderr)
  assert.match(flagged.stderr, /over the limit of 10 MiB/, 'the flag cap, not the configured 1G, stopped it')

  fx.writeProject({ version: 1, limits: { maxDisk: '10M' } })
  const off = fx.run(['run', '--headless', '--agent', 'none', '--max-disk', '0', '--', 'sh', '-c', SMALL_WRITE])
  assert.equal(off.status, 0, off.stderr)
  assert.match(off.stdout, /wrote/, '30 MiB written under a disabled cap completes')
  assert.doesNotMatch(off.stderr, /limit reached/)
})

test('the user floor beats a loosening .vajra.json limits in a real session', { skip }, t => {
  const fx = fixture(t)
  fx.writeConfig({ version: 1, default: { limits: { maxDisk: '10M' } } })
  fx.writeProject({ version: 1, limits: { maxDisk: '1G', maxProcesses: 900 } })
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', FILLER])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /ignored \.vajra\.json limits: it is looser than your default configuration/)
  assert.match(result.stderr, /over the limit of 10 MiB/, 'the user cap, not the project 1G, stopped it')
})

test('--max-processes 0 is accepted and turns the process limit off', { skip }, t => {
  const fx = fixture(t)
  fx.writeProject({ version: 1, limits: { maxProcesses: 30 } })
  const result = fx.run(['run', '--headless', '--agent', 'none', '--max-processes', '0', '--', 'sh', '-c', 'for i in $(seq 1 60); do sleep 0.2 & done; wait; echo forked-ok'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /forked-ok/)
  assert.doesNotMatch(result.stderr, /limit reached/)
})

test('a configured process limit stops a fork at once with 124', { skip }, t => {
  const fx = fixture(t)
  fx.writeProject({ version: 1, limits: { maxProcesses: 30 } })
  // --no-cgroup pins the polling path this test is about; with an automatic kernel limit the
  // same fork flood is refused in the kernel instead (see cgroup.test.mjs).
  const result = fx.run(['run', '--headless', '--no-cgroup', '--agent', 'none', '--', 'sh', '-c', 'for i in $(seq 1 150); do sleep 20 & done; wait'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: the session has \d+ processes, over the limit of 30; to allow more, raise --max-processes <n> for one run, or limits\.maxProcesses in your configuration or \.vajra\.json; stopping the session/)
})
