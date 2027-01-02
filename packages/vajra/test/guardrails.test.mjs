import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { parseSize, parseCount, countTree, startGuardrails, diskUsage, diskPollDelayMs, DISK_POLL_MAX_MS, defaultDiskCapBytes, defaultDiskCapAt, freeDiskBytes, MIN_DEFAULT_DISK_CAP_BYTES, pollingLimits } = await import(pathToFileURL(join(dist, 'session', 'guardrails.js')).href)
const { removeTree } = await import(pathToFileURL(join(dist, 'session', 'remove-tree.js')).href)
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
  assert.equal(defaultDiskCapBytes(64 * GiB), 32 * GiB)
  assert.equal(defaultDiskCapBytes(3 * GiB), 1536 * 1024 ** 2)
  assert.equal(defaultDiskCapBytes(1 * GiB), GiB)
  assert.equal(defaultDiskCapBytes(100 * 1024 ** 2), GiB)
  assert.equal(defaultDiskCapBytes(0), GiB)
  assert.equal(defaultDiskCapBytes(-5), GiB)
  assert.equal(defaultDiskCapBytes(Number.NaN), GiB)
  assert.equal(defaultDiskCapAt('/some/project', path => { assert.equal(path, '/some/project'); return 8 * GiB }), 4 * GiB)
  assert.equal(defaultDiskCapAt('/some/project', () => 0), GiB)
  const fakeStatfs = path => { assert.equal(path, '/x'); return { bavail: 1024, bsize: 4096 } }
  assert.equal(freeDiskBytes('/x', fakeStatfs), 1024 * 4096)
  assert.equal(freeDiskBytes('/definitely/not/here'), 0)
  assert.ok(freeDiskBytes(tmpdir()) > 0, 'the real filesystem reports free bytes')
})

test('a supplied baseline counts growth from before the command started; without one the first poll is the baseline', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-baseline-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'before'), Buffer.alloc(1024 * 1024, 1))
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

test('a disk scan that cannot run or cannot finish measures null, never a guessed zero', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-du-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'big'), Buffer.alloc(1024 * 1024, 1))
  const savedPath = process.env.PATH
  process.env.PATH = ''
  t.after(() => { process.env.PATH = savedPath })
  assert.equal(await diskUsage([dir]), null, 'an unspawnable du measures nothing')
  process.env.PATH = savedPath
  // `exec` so the timeout's SIGKILL lands on the sleeping process itself: a shell-spawned `sleep` would otherwise be a child the shell has to notice first.
  const slowBin = join(dir, 'slow-bin')
  mkdirSync(slowBin)
  writeFileSync(join(slowBin, 'du'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
  process.env.PATH = `${slowBin}:${savedPath}`
  assert.equal(await diskUsage([dir], 200), null, 'a timed-out scan measures nothing')
  process.env.PATH = savedPath
  const used = await diskUsage([dir])
  assert.ok(used >= 1024 * 1024, `a completed scan still measures: ${used}`)
})

test('the disk poll waits fifty times a slow scan, capped, and never less than the base interval', () => {
  assert.equal(diskPollDelayMs(10_000, 0), 10_000)
  assert.equal(diskPollDelayMs(10_000, 250), 10_000, 'a scan at the adapt threshold does not stretch the wait')
  assert.equal(diskPollDelayMs(10_000, 300), 15_000)
  assert.equal(diskPollDelayMs(200, 300), 15_000, 'the stretched wait beats a short base interval')
  assert.equal(diskPollDelayMs(10_000, 30_000), DISK_POLL_MAX_MS, 'a timed-out scan waits the cap, not fifty times over')
  assert.equal(diskPollDelayMs(60_000, 300), 60_000, 'a base interval already longer than the stretch stands')
})

test('failed disk scans poison no baseline and invent no breach; the cap still bites once scans work', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-du-recover-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'before'), Buffer.alloc(2 * 1024 * 1024, 1))
  const savedPath = process.env.PATH
  const breaches = []
  process.env.PATH = ''
  t.after(() => { process.env.PATH = savedPath })
  const stop = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 1024 * 1024 }, writableRoots: [dir], intervalMs: 25, onBreach: breach => breaches.push(breach) })
  t.after(stop)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(breaches.length, 0, 'scans that measure nothing breach nothing, however much the tree holds')
  process.env.PATH = savedPath
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(breaches.length, 0, 'the baseline scan only establishes the baseline')
  writeFileSync(join(dir, 'after'), Buffer.alloc(4 * 1024 * 1024, 2))
  const deadline = Date.now() + 10_000
  while (breaches.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(breaches.length, 1, 'growth past the cap breaches once scans work again')
  assert.match(breaches[0].message, /over the limit of 1 MiB; to allow more, raise --max-disk/)
})

test('the free-space tripwire runs a disk scan long before the next scheduled poll when a filesystem fills fast', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-tripwire-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const baseline = await diskUsage([dir])
  const breaches = []
  // The scheduled poll is a minute away; writing past the 32 MiB tripwire floor must be caught by the tripwire's scan in seconds, or this test times out waiting for a breach that never comes.
  const stop = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 16 * 1024 * 1024 }, writableRoots: [dir], diskIntervalMs: 60_000, diskBaselineBytes: baseline, onBreach: breach => breaches.push(breach) })
  t.after(stop)
  writeFileSync(join(dir, 'flood'), Buffer.alloc(160 * 1024 * 1024, 3))
  const deadline = Date.now() + 15_000
  while (breaches.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(breaches.length, 1, 'the tripwire scan found the growth without waiting for the scheduled poll')
  assert.match(breaches[0].message, /over the limit of 16 MiB/)
})

test('with no limits nothing is watched, and a breach is reported once', async () => {
  const stop = startGuardrails({ rootPid: process.pid, limits: {}, writableRoots: [], onBreach: () => assert.fail('no limit set') })
  stop()
  let breaches = 0
  const stopWatch = startGuardrails({ rootPid: process.pid, limits: { maxProcesses: 1 }, writableRoots: [], intervalMs: 20, onBreach: breach => { breaches++; assert.equal(breach.kind, 'processes') } })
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
  return { run, projectDir }
}

test('when the kernel enforces the process limit the poller stands down, and pids.events rises are reported', async t => {
  assert.deepEqual(pollingLimits({ maxProcesses: 30, maxDiskBytes: 1024 }, 30), { maxDiskBytes: 1024 })
  assert.deepEqual(pollingLimits({ maxProcesses: 30 }, undefined), { maxProcesses: 30 })
  assert.deepEqual(pollingLimits({}, 3000), {})
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-pids-events-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'pids.events'), 'max 0\n')
  const hits = []
  const stop = startGuardrails({
    rootPid: process.pid, limits: {}, writableRoots: [dir], intervalMs: 25,
    cgroupPids: { path: dir, onHit: events => hits.push(events) },
    onBreach: () => assert.fail('watching pids.events must never breach'),
  })
  const until = async predicate => {
    const deadline = Date.now() + 10_000
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  }
  writeFileSync(join(dir, 'pids.events'), 'oom_kill 1\nmax 3\n')
  await until(() => hits.length === 1)
  writeFileSync(join(dir, 'pids.events'), 'max 3\n')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(hits, [3], 'an unchanged counter is not a new hit')
  writeFileSync(join(dir, 'pids.events'), 'max 9\n')
  await until(() => hits.length === 2)
  stop()
  assert.deepEqual(hits, [3, 9])
})

test('a runaway fork is stopped at the process limit, with exit 124 and a clear line', { skip }, t => {
  const { run } = project(t)
  const result = run(['--no-cgroup', '--max-processes', '30', '--agent', 'none', '--', 'sh', '-c', 'for i in $(seq 1 150); do sleep 20 & done; wait'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: the session has \d+ processes, over the limit of 30; to allow more, raise --max-processes <n> for one run, or limits\.maxProcesses in your configuration or an explicit --policy file; stopping the session/)
})

test('a disk filler is stopped at the disk limit', { skip }, t => {
  const { run } = project(t)
  const result = run(['--max-disk', '10M', '--agent', 'none', '--', 'sh', '-c', 'i=0; while [ $i -lt 300 ]; do head -c 2000000 /dev/zero > f$i; i=$((i+1)); sleep 0.1; done'])
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: the session has written \d+ MiB, over the limit of 10 MiB; to allow more, raise --max-disk <size> for one run, or limits\.maxDisk in your configuration or an explicit --policy file \(0 turns the cap off\); stopping the session/)
})

test('writing into a folder and then closing it does not get past the disk limit', { skip: skip || (process.getuid?.() === 0 && 'root can read every folder') }, t => {
  const { run, projectDir } = project(t)
  const result = run(['--max-disk', '40M', '--agent', 'none', '--', 'sh', '-c', 'mkdir closed; head -c 120000000 /dev/urandom > closed/big; chmod 0 closed; sleep 25; chmod 700 closed'])
  try { chmodSync(join(projectDir, 'closed'), 0o700) } catch {}
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /limit reached: \d+ MiB of disk space went since the session started, over its limit of 40 MiB, and a folder it can write to cannot be looked into/)
})

test('a closed folder is no reason to stop a session that stays under the limit', { skip }, t => {
  const { run } = project(t)
  const result = run(['--max-disk', '20G', '--agent', 'none', '--', 'sh', '-c', 'mkdir closed; chmod 0 closed; sleep 12; chmod 700 closed; echo fine'])
  assert.equal(result.status, 0, result.stderr)
})

test('a closed folder is removed however deep it is', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-deep-'))
  const folders = [dir]
  for (let depth = 0; depth < 200; depth++) folders.push(join(folders.at(-1), 'd'))
  mkdirSync(folders.at(-1), { recursive: true })
  writeFileSync(join(folders.at(-1), 'file'), 'x')
  for (const folder of folders.slice(1).reverse()) chmodSync(folder, 0)
  t.after(() => { for (const folder of folders) try { chmodSync(folder, 0o700) } catch {} ; rmSync(dir, { recursive: true, force: true }) })
  assert.equal(removeTree(dir), true)
  assert.equal(existsSync(dir), false)
})

test('a closed folder below names too long for one path is removed as well', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-long-'))
  const name = 'n'.repeat(180)
  // Entered one by one, as a path to the last would be too long.
  const made = spawnSync(process.execPath, ['-e', `const fs = require('fs'); for (let i = 0; i < 40; i++) { fs.mkdirSync('${name}'); process.chdir('${name}') } fs.writeFileSync('file', 'x'); fs.chmodSync('.', 0)`], { cwd: dir, encoding: 'utf-8' })
  assert.equal(made.status, 0, made.stderr)
  t.after(() => { spawnSync('/bin/sh', ['-c', 'chmod -R u+rwx . ; find . -mindepth 1 -delete'], { cwd: dir }); rmSync(dir, { recursive: true, force: true }) })
  const outside = mkdtempSync(join(tmpdir(), 'vajra-beside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  chmodSync(outside, 0o500)
  symlinkSync(outside, join(dir, 'link'))
  assert.equal(removeTree(dir), true)
  assert.equal(existsSync(dir), false)
  assert.equal(statSync(outside).mode & 0o777, 0o500, 'what a link leads to is not touched')
})

test('a well-behaved session under generous limits is untouched, and bad values are usage errors', { skip }, t => {
  const { run } = project(t)
  const fine = run(['--max-processes', '500', '--max-disk', '1G', '--agent', 'none', '--', 'sh', '-c', 'echo fine'])
  assert.equal(fine.status, 0, fine.stderr)
  assert.match(fine.stdout, /fine/)
  assert.doesNotMatch(fine.stderr, /limit reached/)
  for (const args of [['--max-disk', 'abc'], ['--max-processes', 'many'], ['--max-disk', '-5G']]) {
    const bad = run([...args, '--agent', 'none', '--', 'true'])
    assert.equal(bad.status, 125, `${args.join(' ')}: ${bad.stderr}`)
  }
})
