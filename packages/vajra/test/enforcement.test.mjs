import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

// A kernel that enforces Landlock only partly (before ABI 3, Linux 6.2) cannot honour every right, for example
// `truncate(2)` is not restricted so a read-only project can still be emptied. Vajra must refuse such a kernel
// unless the developer opts in by name, must say so before anything is created, and must never let the opt-in
// rescue a kernel with no Landlock at all. The ABI is simulated (it can only be lowered) so every path runs here.

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const guardCli = join(import.meta.dirname, 'support', 'guard-cli.mjs')
const {
  ALLOW_DEGRADED, ALLOW_ROOT, MINIMUM_KERNEL, MINIMUM_LANDLOCK_ABI, SIMULATE_ABI, currentCapabilities, judgeEnforcement, rootVerdict,
} = await import(pathToFileURL(join(dist, 'guard', 'enforcement.js')).href)

const real = currentCapabilities({})

const caps = (filesystem, abi, details = `Landlock ABI ${abi}`) => ({ platform: 'linux', filesystem, mechanism: filesystem === 'unsupported' ? 'none' : 'landlock', details, abi })

test('the floor is ABI 3, the first release that can restrict truncate', () => {
  assert.equal(MINIMUM_LANDLOCK_ABI, 3)
  assert.equal(MINIMUM_KERNEL, '6.2')
})

test('judge: a fully enforced kernel runs, silently', () => {
  assert.deepEqual(judgeEnforcement(caps('enforced', 4), {}), { allowed: true, degraded: false, message: '' })
})

test('judge: root is refused by default, and the message names the fix and the container opt-in', () => {
  const verdict = judgeEnforcement(caps('enforced', 4), {}, 0)
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.degraded, false)
  assert.match(verdict.message, /^will not run as root \(uid 0\)/)
  assert.match(verdict.message, /your normal user/)
  assert.match(verdict.message, new RegExp(`${ALLOW_ROOT}=1`))
})

test('judge: root with the opt-in runs on an enforced kernel', () => {
  assert.deepEqual(judgeEnforcement(caps('enforced', 4), { [ALLOW_ROOT]: '1' }, 0), { allowed: true, degraded: false, message: '' })
})

test('judge: a non-root uid is never refused for being root, opt-in or not', () => {
  assert.equal(judgeEnforcement(caps('enforced', 4), {}, 1000).allowed, true)
  assert.equal(rootVerdict(1000, {}).allowed, true)
  assert.equal(rootVerdict(null, {}).allowed, true)
})

test('judge: a partly enforced kernel is refused by default, with the ABI, the needed kernel and the opt-in', () => {
  const verdict = judgeEnforcement(caps('partial', 2, 'kernel supports Landlock ABI 2 only: truncate restrictions are not enforced'), {})
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.degraded, false)
  assert.match(verdict.message, /^will not run:/)
  assert.match(verdict.message, /ABI 2/)
  assert.match(verdict.message, /ABI 3/)
  assert.match(verdict.message, /6\.2/)
  assert.match(verdict.message, /truncate/)
  assert.match(verdict.message, new RegExp(`${ALLOW_DEGRADED}=1`))
})

test('judge: the opt-in lets a partly enforced kernel run, and the message says it is degraded', () => {
  const verdict = judgeEnforcement(caps('partial', 1), { [ALLOW_DEGRADED]: '1' })
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.degraded, true)
  assert.match(verdict.message, /^DEGRADED SANDBOX/)
})

test('judge: only the exact value 1 opts in', () => {
  for (const value of ['', '0', 'true', 'yes', ' 1', '1 ', 'on']) {
    assert.equal(judgeEnforcement(caps('partial', 2), { [ALLOW_DEGRADED]: value }).allowed, false, `value ${JSON.stringify(value)}`)
  }
})

test('judge: no Landlock at all is refused even with the opt-in', () => {
  for (const env of [{}, { [ALLOW_DEGRADED]: '1' }]) {
    const verdict = judgeEnforcement(caps('unsupported', undefined, 'Landlock is not available'), env)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.degraded, false)
    assert.match(verdict.message, /cannot confine file access/)
  }
})

test('simulation can only lower the ABI, never raise it', () => {
  assert.ok(real.abi >= 3, 'these tests need a kernel with Landlock ABI 3 or later')
  assert.deepEqual(currentCapabilities({ [SIMULATE_ABI]: String(real.abi + 5) }), real)
  assert.deepEqual(currentCapabilities({ [SIMULATE_ABI]: String(real.abi) }), real)
  assert.equal(currentCapabilities({ [SIMULATE_ABI]: '2' }).filesystem, 'partial')
  assert.equal(currentCapabilities({ [SIMULATE_ABI]: '1' }).filesystem, 'partial')
  assert.equal(currentCapabilities({ [SIMULATE_ABI]: '0' }).filesystem, 'unsupported')
  for (const junk of ['', 'abc', '-1', '2.5', '1e1', ' 2']) assert.deepEqual(currentCapabilities({ [SIMULATE_ABI]: junk }), real, `junk ${JSON.stringify(junk)}`)
})

// Runs the real CLI in a fresh home and project, so "nothing was created" is a statement about this run only.
function launch(t, extraEnv, args = ['run', '--no-browser', '--agent', 'none', '--', 'echo', 'ran']) {
  const scratch = mkdtempSync(join(tmpdir(), 'vajra-floor-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const home = join(scratch, 'home')
  const project = join(scratch, 'project')
  mkdirSync(home)
  mkdirSync(project)
  spawnSync('git', ['init', '-q', project])
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1 }))
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    encoding: 'utf-8',
    timeout: 120_000,
    env: { PATH: process.env.PATH, HOME: home, TERM: 'xterm', LANG: 'C.UTF-8', ...extraEnv },
  })
  return { ...result, home, entries: readdirSync(home) }
}

test('vajra run on a partly enforced kernel refuses with exit 125 before anything is created', t => {
  const run = launch(t, { [SIMULATE_ABI]: '2' })
  assert.equal(run.status, 125, run.stderr)
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /vajra: will not run: this kernel has Landlock ABI 2/)
  assert.deepEqual(run.entries, [], 'no cache, agent state or other directory may exist after a refusal')
})

test('the plain vajra shell refuses the same way', t => {
  const run = launch(t, { [SIMULATE_ABI]: '1' }, ['--no-browser'])
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /will not run: this kernel has Landlock ABI 1/)
  assert.deepEqual(run.entries, [])
})

test('with the opt-in the command runs, and the degraded sandbox is announced exactly once', t => {
  const run = launch(t, { [SIMULATE_ABI]: '2', [ALLOW_DEGRADED]: '1' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'ran')
  const warnings = run.stderr.split('\n').filter(line => line.includes('DEGRADED SANDBOX'))
  assert.equal(warnings.length, 1, run.stderr)
  assert.match(warnings[0], /^vajra: warning: DEGRADED SANDBOX/)
})

test('the opt-in survives a filtered environment, which the inner guard would otherwise not see', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'vajra-floor-env-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const project = join(scratch, 'project')
  mkdirSync(join(scratch, 'home'))
  mkdirSync(project)
  spawnSync('git', ['init', '-q', project])
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, env: { mode: 'filtered' } }))
  const run = spawnSync(process.execPath, [cli, 'run', '--no-browser', '--agent', 'none', '--', 'echo', 'ran'], {
    cwd: project,
    encoding: 'utf-8',
    timeout: 120_000,
    env: { PATH: process.env.PATH, HOME: join(scratch, 'home'), TERM: 'xterm', LANG: 'C.UTF-8', [SIMULATE_ABI]: '2', [ALLOW_DEGRADED]: '1' },
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'ran')
})

test('simulated absence of Landlock is refused even with the opt-in', t => {
  const run = launch(t, { [SIMULATE_ABI]: '0', [ALLOW_DEGRADED]: '1' })
  assert.equal(run.status, 125, run.stderr)
  assert.match(run.stderr, /cannot confine file access/)
  assert.deepEqual(run.entries, [])
})

const canFakeRoot = spawnSync('unshare', ['-Ur', 'true'], { encoding: 'utf-8' }).status === 0

test('as root (faked with a user namespace) a run refuses at 125, and the opt-in reaches the inner guard', { skip: canFakeRoot ? false : 'unshare -Ur is not available here' }, t => {
  const launchAsRoot = extraEnv => {
    const scratch = mkdtempSync(join(tmpdir(), 'vajra-floor-root-'))
    t.after(() => rmSync(scratch, { recursive: true, force: true }))
    const home = join(scratch, 'home')
    const project = join(scratch, 'project')
    mkdirSync(home)
    mkdirSync(project)
    spawnSync('git', ['init', '-q', project])
    writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1 }))
    return spawnSync('unshare', ['-Ur', process.execPath, cli, 'run', '--no-browser', '--agent', 'none', '--', 'echo', 'ran'], {
      cwd: project,
      encoding: 'utf-8',
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: home, TERM: 'xterm', LANG: 'C.UTF-8', ...extraEnv },
    })
  }
  const refused = launchAsRoot({})
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /will not run as root \(uid 0\)/)
  assert.equal(refused.stdout, '')
  const allowed = launchAsRoot({ [ALLOW_ROOT]: '1' })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.stdout.trim(), 'ran')
})

test('a fully capable kernel is unaffected', t => {
  const run = launch(t, {})
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'ran')
  assert.ok(!run.stderr.includes('DEGRADED'))
})

test('the guard applied on its own refuses a partly enforced kernel too', t => {
  const project = mkdtempSync(join(tmpdir(), 'vajra-floor-guard-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', project])
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1 }))
  const base = { PATH: process.env.PATH, HOME: project, TERM: 'xterm', LANG: 'C.UTF-8', [SIMULATE_ABI]: '2' }
  const refused = spawnSync(process.execPath, [guardCli, 'guard', '-q', '-d', project, '--', 'echo', 'ran'], { encoding: 'utf-8', env: base, timeout: 60_000 })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /will not run: this kernel has Landlock ABI 2/)
  assert.equal(refused.stdout, '')
  const allowed = spawnSync(process.execPath, [guardCli, 'guard', '-q', '-d', project, '--', 'echo', 'ran'], { encoding: 'utf-8', env: { ...base, [ALLOW_DEGRADED]: '1' }, timeout: 60_000 })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.match(allowed.stderr, /DEGRADED SANDBOX/)
  assert.equal(allowed.stdout.trim(), 'ran')
})

test('vajra doctor reports the partial ABI, the needed kernel and exits 1', (t) => {
  // A throwaway HOME, never the developer's: doctor reads the user config
  // under HOME, so the real one could add rows (or failures) to this output
  // depending on whose machine the suite runs on.
  const home = mkdtempSync(join(tmpdir(), 'vajra-doctor-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const run = spawnSync(process.execPath, [cli, 'doctor'], { encoding: 'utf-8', env: { PATH: process.env.PATH, HOME: home, [SIMULATE_ABI]: '2' } })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /✘ +Landlock +only partly enforced \(ABI 2; Vajra needs ABI 3, Linux 6\.2 or later\)/)
  assert.match(run.stdout, new RegExp(`${ALLOW_DEGRADED}=1`))
})
