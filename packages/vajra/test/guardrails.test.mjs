import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { parseSize, parseCount, countTree, startGuardrails, diskUsage, defaultDiskCapBytes, defaultDiskCapAt, freeDiskBytes, MIN_DEFAULT_DISK_CAP_BYTES } = await import(pathToFileURL(join(dist, 'session', 'guardrails.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

test('sizes and counts parse strictly', () => {
  assert.equal(parseSize('500M'), 500 * 1024 ** 2)
  assert.equal(parseSize('2g'), 2 * 1024 ** 3)
  assert.equal(parseSize('1.5K'), 1536)
  assert.equal(parseSize('4096'), 4096)
  for (const bad of ['', 'abc', '-1G', '0', '5X', '1e9', '2 G G']) assert.throws(() => parseSize(bad), /not a/, bad)
  assert.equal(parseCount('12', 'x'), 12)
  for (const bad of ['0', '-3', '1.5', 'many', '']) assert.throws(() => parseCount(bad, '--max-processes'), /whole number/, bad)
})

test('the built-in disk cap is half the free space, floored at 1 GiB', () => {
  const GiB = 1024 ** 3
  assert.equal(MIN_DEFAULT_DISK_CAP_BYTES, GiB)
  // Huge free space: half of it, so one session alone can never take more than half at its start.
  assert.equal(defaultDiskCapBytes(64 * GiB), 32 * GiB)
  assert.equal(defaultDiskCapBytes(3 * GiB), 1536 * 1024 ** 2)
  // Small and zero free space: the 1 GiB floor still gives a session headroom to work.
  assert.equal(defaultDiskCapBytes(1 * GiB), GiB)
  assert.equal(defaultDiskCapBytes(100 * 1024 ** 2), GiB)
  assert.equal(defaultDiskCapBytes(0), GiB)
  assert.equal(defaultDiskCapBytes(-5), GiB)
  assert.equal(defaultDiskCapBytes(Number.NaN), GiB)
  // The sampler is injectable, like the overload host sampler: the path is handed to it.
  assert.equal(defaultDiskCapAt('/some/project', path => { assert.equal(path, '/some/project'); return 8 * GiB }), 4 * GiB)
  assert.equal(defaultDiskCapAt('/some/project', () => 0), GiB)
  // The real sampler multiplies statfs bavail by bsize, and an unreadable path is no free space.
  const fakeStatfs = path => { assert.equal(path, '/x'); return { bavail: 1024, bsize: 4096 } }
  assert.equal(freeDiskBytes('/x', fakeStatfs), 1024 * 4096)
  assert.equal(freeDiskBytes('/definitely/not/here'), 0)
  assert.ok(freeDiskBytes(tmpdir()) > 0, 'the real filesystem reports free bytes')
})

test('a supplied baseline counts growth from before the command started; without one the first poll is the baseline', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-baseline-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'before'), Buffer.alloc(1024 * 1024, 1))
  // Baseline measured before the (simulated) command runs: growth written after it counts.
  const baseline = await diskUsage([dir])
  const breaches = []
  const stop = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 1024 * 1024 }, writableRoots: [dir], intervalMs: 25, diskBaselineBytes: baseline, onBreach: breach => breaches.push(breach) })
  writeFileSync(join(dir, 'after'), Buffer.alloc(4 * 1024 * 1024, 2))
  const deadline = Date.now() + 10_000
  while (breaches.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  stop()
  assert.equal(breaches.length, 1, 'the breach is reported once')
  assert.equal(breaches[0].kind, 'disk')
  assert.match(breaches[0].message, /over the limit of 1 MiB/)

  // Fallback: with no baseline supplied, growth before the first poll is the baseline, not a breach.
  const fallbackBreaches = []
  const stopFallback = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 1024 * 1024 }, writableRoots: [dir], intervalMs: 25, onBreach: breach => fallbackBreaches.push(breach) })
  await new Promise(resolve => setTimeout(resolve, 200))
  stopFallback()
  assert.equal(fallbackBreaches.length, 0, 'the first poll only sets the baseline')
})

test('the process tree is counted from /proc, command names with spaces and parentheses included', t => {
  const proc = mkdtempSync(join(tmpdir(), 'vajra-proc-'))
  t.after(() => rmSync(proc, { recursive: true, force: true }))
  const add = (pid, comm, ppid) => {
    mkdirSync(join(proc, String(pid)))
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 1 1 0 -1 0 0 0 0 0\n`)
  }
  add(100, 'bwrap', 1)
  add(101, 'sh (weird) name', 100)
  add(102, 'sleep', 101)
  add(103, 'sleep', 101)
  add(200, 'unrelated', 1)
  assert.equal(countTree(100, proc), 4)
  assert.equal(countTree(101, proc), 3)
  assert.equal(countTree(999, proc), 0, 'a pid that is gone counts as zero')
})

test('disk usage sums the paths and ignores a missing one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-du-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'big'), Buffer.alloc(2 * 1024 * 1024, 1))
  const used = await diskUsage([dir, join(dir, 'missing')])
  assert.ok(used >= 2 * 1024 * 1024, `counted ${used}`)
})

test('with no limits nothing is watched, and a breach is reported once', async () => {
  const stop = startGuardrails({ rootPid: process.pid, limits: {}, writableRoots: [], onBreach: () => assert.fail('no limit set') })
  stop()
  let breaches = 0
  const stopWatch = startGuardrails({ rootPid: process.pid, limits: { maxProcesses: 1 }, writableRoots: [], intervalMs: 20, onBreach: breach => { breaches++; assert.equal(breach.kind, 'processes') } })
  // Asynchronous, so the watcher's timer can fire while the children are alive.
  const child = spawn('sh', ['-c', 'sleep 0.5 & sleep 0.5 & wait'])
  const code = await new Promise(resolve => child.on('close', resolve))
  stopWatch()
  assert.equal(code, 0)
  assert.ok(breaches === 1, `reported ${breaches} times`)
})

function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-limits-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(projectDir, 'src'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(projectDir, 'package.json'), '{}\n')
  const run = args => spawnSync(process.execPath, [cli, 'run', '--no-browser', '--headless', ...args], {
    cwd: projectDir,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  return { run }
}

test('a runaway fork is stopped at the process limit, with exit 124 and a clear line', { skip }, t => {
  const { run } = project(t)
  const result = run(['--max-processes', '30', '--agent', 'none', '--', 'sh', '-c', 'for i in $(seq 1 150); do sleep 20 & done; wait'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: the session has \d+ processes, over the limit of 30; stopping the session/)
})

test('a disk filler is stopped at the disk limit', { skip }, t => {
  const { run } = project(t)
  const result = run(['--max-disk', '10M', '--agent', 'none', '--', 'sh', '-c', 'i=0; while [ $i -lt 300 ]; do head -c 2000000 /dev/zero > src/f$i; i=$((i+1)); sleep 0.1; done'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: the session has written \d+ MiB, over the limit of 10 MiB/)
})

test('a well-behaved session under generous limits is untouched, and bad values are usage errors', { skip }, t => {
  const { run } = project(t)
  const fine = run(['--max-processes', '500', '--max-disk', '1G', '--agent', 'none', '--', 'sh', '-c', 'echo fine'])
  assert.equal(fine.status, 0, fine.stderr)
  assert.match(fine.stdout, /fine/)
  assert.doesNotMatch(fine.stderr, /limit reached/)
  for (const args of [['--max-disk', 'abc'], ['--max-processes', '0'], ['--max-disk', '-5G']]) {
    const bad = run([...args, '--agent', 'none', '--', 'true'])
    assert.equal(bad.status, 125, `${args.join(' ')}: ${bad.stderr}`)
  }
})
