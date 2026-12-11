import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { cpus, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * cgroup2 kernel enforcement (`--cgroup-dir`, `session/cgroup.ts`): the probe (mount, writable
 * delegated parent, controllers), the limit formatting, creation/configure/refusal against a fake
 * cgroup filesystem, and — gated on a machine that actually offers delegation — a real confined
 * session in which the kernel itself refuses a fork past `pids.max`, the confined command cannot
 * leave its cgroup, and no cgroup directory is left behind. The gated cases skip with the probe's
 * reason anywhere delegation is absent; they never pretend to have run.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { probeCgroup, createSessionCgroup, cleanupCgroupTree, joinSessionCgroup, cpuMaxValue, parseCgroupMount, parseSelfCgroup, isSessionCgroupPath, SESSION_CGROUP_NAME, resolveSessionCgroup, parsePidsEvents, defaultProcessCapTasks, cgroupLimitHitText } = await import(pathToFileURL(join(dist, 'session', 'cgroup.js')).href)
// The probe the automatic mode runs: pids only (the built-in default cap's controller), user-owned.
const autoProbeOf = () => probeCgroup({ neededControllers: ['pids'], requireUserOwned: true })
const { checkCgroup } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)

const MOUNT = '/sys/fs/cgroup'
const MOUNTS = `sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\ncgroup2 ${MOUNT} cgroup2 rw,nosuid,nodev,noexec,relatime,nsdelegate 0 0\n`

/** An in-memory cgroup filesystem: mkdir under a parent hands the child the parent's subtree controllers, as the kernel does. */
function fakeFs() {
  const files = new Map()
  const dirs = new Set(['/'])
  const writableDirs = new Set()
  const owners = new Map()
  const links = new Map()
  const writes = []
  const fs = {
    files, dirs, writableDirs, writes, owners, links,
    failWrite: null,
    busyRmdirs: 0,
    addDir(path, { controllers = '', subtree = '', writable = false, owner } = {}) {
      dirs.add(path)
      files.set(join(path, 'cgroup.controllers'), controllers)
      files.set(join(path, 'cgroup.subtree_control'), subtree)
      files.set(join(path, 'cgroup.procs'), '')
      if (writable) writableDirs.add(path)
      if (owner !== undefined) owners.set(path, owner)
      return fs
    },
    readFile(path) { return files.has(path) ? files.get(path) : null },
    writeFile(path, data) {
      writes.push([path, data])
      if (fs.failWrite?.(path)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      files.set(path, data)
    },
    mkdir(path) {
      if (dirs.has(path)) throw Object.assign(new Error('file exists'), { code: 'EEXIST' })
      dirs.add(path)
      const parentSubtree = files.get(join(dirname(path), 'cgroup.subtree_control')) ?? ''
      files.set(join(path, 'cgroup.controllers'), parentSubtree)
      files.set(join(path, 'cgroup.subtree_control'), '')
      files.set(join(path, 'cgroup.procs'), '')
      for (const controller of parentSubtree.split(/\s+/).filter(Boolean)) {
        if (controller === 'pids') files.set(join(path, 'pids.max'), 'max')
        if (controller === 'cpu') files.set(join(path, 'cpu.max'), 'max 100000')
        if (controller === 'memory') { files.set(join(path, 'memory.max'), 'max'); files.set(join(path, 'memory.swap.max'), 'max') }
      }
    },
    rmdir(path) {
      if (fs.busyRmdirs > 0) { fs.busyRmdirs--; throw Object.assign(new Error('device or resource busy'), { code: 'EBUSY' }) }
      if ([...dirs].some(dir => dirname(dir) === path)) throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' })
      dirs.delete(path)
      for (const file of [...files.keys()]) if (file.startsWith(`${path}/`)) files.delete(file)
    },
    readdir(path) {
      if (!dirs.has(path)) throw Object.assign(new Error('no such directory'), { code: 'ENOENT' })
      const names = new Set()
      for (const dir of dirs) if (dirname(dir) === path) names.add(basename(dir))
      for (const file of files.keys()) if (dirname(file) === path) names.add(basename(file))
      return [...names]
    },
    isDirectory(path) { return dirs.has(path) },
    writable(path) { return writableDirs.has(path) },
    exists(path) { return dirs.has(path) || files.has(path) },
    realpath(path) {
      if (links.has(path)) return links.get(path)
      return dirs.has(path) || files.has(path) ? path : null
    },
    ownerUid(path) { return owners.has(path) ? owners.get(path) : null },
  }
  return fs
}

const SLICE = `${MOUNT}/user.slice/user-1000.slice/user@1000.service/app.slice`
const SCOPE = `${SLICE}/app-t3code.scope`

test('the probe parses the mount and the own cgroup path', () => {
  assert.equal(parseCgroupMount(MOUNTS), MOUNT)
  assert.equal(parseCgroupMount('tmpfs /run tmpfs rw 0 0\n'), null)
  assert.equal(parseSelfCgroup('0::/user.slice/user-1000.slice/user@1000.service\n'), '/user.slice/user-1000.slice/user@1000.service')
  assert.equal(parseSelfCgroup('12:memory:/docker/abc\n'), null)
})

test('the probe finds a delegated ancestor slice when the own (populated) cgroup enables nothing for children', () => {
  const fs = fakeFs()
    .addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true })
    .addDir(SCOPE, { controllers: 'cpu memory pids', subtree: '', writable: true })
  const probe = probeCgroup({ fs, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n` })
  assert.equal(probe.available, true)
  assert.equal(probe.parentDir, SLICE)
  assert.deepEqual(probe.missingControllers, [])
  assert.equal(probe.reason, null)
})

test('the probe names why there is no usable parent: no mount, an unwritable or non-enabling named parent', () => {
  const fs = fakeFs()
    .addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true })
    .addDir(SCOPE, { controllers: 'cpu memory pids', subtree: '', writable: true })
  const noMount = probeCgroup({ fs, mounts: 'tmpfs /run tmpfs rw 0 0\n', selfCgroup: '0::/x\n' })
  assert.equal(noMount.available, false)
  assert.match(noMount.reason, /no cgroup2 mount/)

  const notEnabling = probeCgroup({ fs, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, parentDir: SCOPE })
  assert.equal(notEnabling.available, false)
  assert.match(notEnabling.reason, /does not enable cpu, memory, pids for child cgroups/)
  assert.deepEqual(notEnabling.missingControllers, ['cpu', 'memory', 'pids'])

  const unwritable = probeCgroup({ fs, mounts: MOUNTS, selfCgroup: '0::/x\n', parentDir: `${MOUNT}/user.slice` })
  assert.equal(unwritable.available, false)
  assert.match(unwritable.reason, /is not a directory|not writable/)

  const outside = probeCgroup({ fs, mounts: MOUNTS, selfCgroup: '0::/x\n', parentDir: '/tmp/somewhere' })
  assert.equal(outside.available, false)
  assert.match(outside.reason, /not under the cgroup2 mount/)
})

// The dead-man helper removes only paths this accepts, so the check must judge the path the
// kernel would resolve, not its spelling: a name that climbs out of the mount with `..` is
// not a session cgroup even though it starts with the mount's prefix.
test('only a real session cgroup path under the mount is recognised, whatever its spelling', () => {
  assert.equal(isSessionCgroupPath(`${MOUNT}/user.slice/vajra-123-deadbeef`), true)
  assert.equal(isSessionCgroupPath(`${MOUNT}/vajra-123-deadbeef`), true)
  assert.equal(isSessionCgroupPath(`${MOUNT}/user.slice/../../etc/vajra-123-deadbeef`), false, 'a spelling that climbs out of the mount')
  assert.equal(isSessionCgroupPath(`${MOUNT}x/vajra-123-deadbeef`), false, 'a sibling of the mount')
  assert.equal(isSessionCgroupPath('/tmp/vajra-123-deadbeef'), false, 'outside the mount entirely')
  assert.equal(isSessionCgroupPath(`${MOUNT}/user.slice/other-123-deadbeef`), false, 'not a vajra session name')
  assert.equal(isSessionCgroupPath('vajra-123-deadbeef'), false, 'a relative path')
})

test('cpu.max formatting: a limit in cores becomes a quota over a 100ms period', () => {
  assert.equal(cpuMaxValue(0.5), '50000 100000')
  assert.equal(cpuMaxValue(2), '200000 100000')
  assert.equal(cpuMaxValue(1.5), '150000 100000')
  assert.equal(cpuMaxValue(0.25), '25000 100000')
})

test('creating a session cgroup writes pids, cpu and memory (swap off) and reads them back', () => {
  const fs = fakeFs().addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true })
  const created = createSessionCgroup({
    parentDir: SLICE,
    limits: { maxProcesses: 500, maxMemoryBytes: 4 * 1024 ** 3, maxCpuCores: 1.5 },
    fs, mounts: undefined, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false,
  })
  assert.equal(created.path, `${SLICE}/vajra-4242-abcd1234`)
  assert.equal(fs.readFile(`${created.path}/pids.max`), '500')
  assert.equal(fs.readFile(`${created.path}/cpu.max`), '150000 100000')
  assert.equal(fs.readFile(`${created.path}/memory.max`), `${4 * 1024 ** 3}`)
  assert.equal(fs.readFile(`${created.path}/memory.swap.max`), '0')
  created.cleanup()
  assert.equal(fs.exists(created.path), false)
})

test('creating refuses, before making anything, when the parent does not enable a needed controller', () => {
  const fs = fakeFs().addDir(SLICE, { controllers: 'cpu pids', subtree: 'cpu pids', writable: true })
  assert.throws(
    () => createSessionCgroup({ parentDir: SLICE, limits: { maxMemoryBytes: 1024 ** 3 }, fs, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }),
    /does not enable memory/,
  )
  assert.equal(fs.exists(`${SLICE}/vajra-4242-abcd1234`), false)
  assert.deepEqual(fs.writes.filter(([path]) => path.includes('vajra-4242')), [])
})

test('creating refuses and removes the half-made cgroup when a limit cannot be applied', () => {
  const fs = fakeFs().addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true })
  fs.failWrite = path => path.endsWith('cpu.max')
  assert.throws(
    () => createSessionCgroup({ parentDir: SLICE, limits: { maxProcesses: 10, maxCpuCores: 2 }, fs, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }),
    /could not apply the CPU limit/,
  )
  assert.equal(fs.exists(`${SLICE}/vajra-4242-abcd1234`), false)
})

test('cleanup moves remaining processes to the parent and retries past a busy rmdir', () => {
  const fs = fakeFs().addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true })
  const created = createSessionCgroup({ parentDir: SLICE, limits: { maxProcesses: 16 }, fs, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false })
  fs.files.set(`${created.path}/cgroup.procs`, '111\n222\n')
  fs.busyRmdirs = 2
  assert.equal(cleanupCgroupTree(created.path, fs, { sleep: () => {} }), true)
  // Each process was moved to the parent's cgroup.procs (one write per move, the file holds the last).
  assert.ok(fs.writes.some(([path, data]) => path === `${SLICE}/cgroup.procs` && data === '111'))
  assert.ok(fs.writes.some(([path, data]) => path === `${SLICE}/cgroup.procs` && data === '222'))
  assert.equal(fs.exists(created.path), false)
})

test('joining writes this pid and verifies /proc/self/cgroup names the leaf', () => {
  const fs = fakeFs().addDir('/tmp/.vajra-cgroup', {})
  fs.files.set('/proc/self/cgroup', '0::/user.slice/vajra-4242-abcd1234\n')
  joinSessionCgroup({ dir: '/tmp/.vajra-cgroup', name: 'vajra-4242-abcd1234' }, fs)
  assert.deepEqual(fs.writes.at(-1), ['/tmp/.vajra-cgroup/cgroup.procs', `${process.pid}`])

  fs.files.set('/proc/self/cgroup', '0::/user.slice/somewhere-else\n')
  assert.throws(() => joinSessionCgroup({ dir: '/tmp/.vajra-cgroup', name: 'vajra-4242-abcd1234' }, fs), /not a cgroup ending/)
})

test('the doctor cgroup row is ok when available and info (never a problem) when not', () => {
  const available = checkCgroup({
    probe: {
      available: true, mountPath: MOUNT, parentDir: SLICE, ownCgroupDir: SCOPE,
      controllers: ['cpu', 'memory', 'pids'], subtreeControllers: ['cpu', 'memory', 'pids'], missingControllers: [], reason: null,
    },
  })
  assert.equal(available.id, 'cgroup')
  assert.equal(available.status, 'ok')
  assert.equal(available.data.parentDir, SLICE)
  assert.match(available.text, new RegExp(`^auto: active \\(${SLICE.replaceAll('/', '\\/')}\\)`))
  assert.equal(available.data.mode, 'auto')
  assert.equal(available.data.active, true)
  assert.equal(available.data.defaultMaxProcesses, defaultProcessCapTasks(cpus().length))

  const unavailable = checkCgroup({
    probe: {
      available: false, mountPath: MOUNT, parentDir: null, ownCgroupDir: SCOPE,
      controllers: ['cpu'], subtreeControllers: [], missingControllers: ['cpu', 'memory', 'pids'], reason: 'no writable cgroup parent was found',
    },
  })
  assert.equal(unavailable.status, 'info')
  assert.match(unavailable.text, /^auto: unavailable \(no writable cgroup parent was found; fix: /)
  assert.match(unavailable.text, /--cgroup-dir/)
  assert.equal(unavailable.data.available, false)
  assert.equal(unavailable.data.mode, 'auto')
  assert.equal(unavailable.data.active, false)
})

test('the built-in process cap is the overload hard threshold, scaled by cores, and pids.events parses', () => {
  // 12 cores (the measuring machine): the floor is the overload guard's 3000; more cores raise it
  // because legitimate parallelism scales with cores (250 tasks per core).
  assert.equal(defaultProcessCapTasks(12), 3000)
  assert.equal(defaultProcessCapTasks(32), 8000)
  assert.equal(defaultProcessCapTasks(1), 3000)
  assert.equal(defaultProcessCapTasks(0), 3000)
  assert.equal(defaultProcessCapTasks(Number.NaN), 3000)
  assert.equal(parsePidsEvents('oom_kill 1\nmax 7\n'), 7)
  assert.equal(parsePidsEvents('max 0\n'), 0)
  assert.equal(parsePidsEvents(null), null)
  assert.equal(parsePidsEvents(''), null)
  const userText = cgroupLimitHitText({ maxProcesses: 40, source: 'user' })
  assert.match(userText, /kernel process limit hit: forks inside the session failed with EAGAIN at pids\.max 40 \(your --max-processes \/ limits\.maxProcesses limit\)/)
  assert.match(cgroupLimitHitText({ maxProcesses: 3000, source: 'built-in default' }), /built-in auto default/)
})

test('the probe can ask only for pids, and automatic discovery requires a user-owned parent', () => {
  const pidsOnly = fakeFs()
    .addDir(SLICE, { controllers: 'pids', subtree: 'pids', writable: true, owner: 1000 })
    .addDir(SCOPE, { controllers: 'pids', subtree: '', writable: true, owner: 1000 })
  const autoProbe = probeCgroup({ fs: pidsOnly, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, neededControllers: ['pids'], requireUserOwned: true, uid: 1000 })
  assert.equal(autoProbe.available, true)
  assert.equal(autoProbe.parentDir, SLICE)
  assert.deepEqual(autoProbe.neededControllers, ['pids'])

  // The all-controllers probe (the doctor default) still reports this machine honestly unavailable.
  const allProbe = probeCgroup({ fs: pidsOnly, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n` })
  assert.equal(allProbe.available, false)
  assert.deepEqual(allProbe.missingControllers.sort(), ['cpu', 'memory', 'pids'])

  // A writable parent owned by somebody else is outside the user's subtree: auto must not use it,
  // while the plain probe (an explicitly named parent) is unconcerned with ownership.
  const foreign = fakeFs()
    .addDir(SLICE, { controllers: 'pids', subtree: 'pids', writable: true, owner: 0 })
    .addDir(SCOPE, { controllers: 'pids', subtree: '', writable: true, owner: 1000 })
  const foreignAuto = probeCgroup({ fs: foreign, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, neededControllers: ['pids'], requireUserOwned: true, uid: 1000 })
  assert.equal(foreignAuto.available, false)
  assert.match(foreignAuto.reason, /owned by uid 0, not by this user \(uid 1000\)/)
  const foreignPlain = probeCgroup({ fs: foreign, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, neededControllers: ['pids'] })
  assert.equal(foreignPlain.available, true)
})

test('auto resolution creates under the discovered user-owned parent; off and limit-free sessions create nothing', () => {
  const fs = fakeFs()
    .addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true, owner: 1000 })
    .addDir(SCOPE, { controllers: 'cpu memory pids', subtree: '', writable: true, owner: 1000 })
  const seams = { fs, mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, uid: 1000, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }
  const auto = resolveSessionCgroup({ mode: 'auto', limits: { maxProcesses: 3000 }, ...seams })
  assert.equal(auto.active, true)
  assert.equal(auto.created.path, `${SLICE}/vajra-4242-abcd1234`)
  assert.equal(fs.readFile(`${auto.created.path}/pids.max`), '3000')
  auto.created.cleanup()
  assert.equal(fs.exists(auto.created.path), false)

  const off = resolveSessionCgroup({ mode: 'off', limits: { maxProcesses: 3000 }, ...seams })
  assert.equal(off.active, false)
  assert.match(off.reason, /--no-cgroup/)
  assert.equal(off.created, undefined)

  const none = resolveSessionCgroup({ mode: 'auto', limits: {}, ...seams })
  assert.equal(none.active, false)
  assert.match(none.reason, /no kernel limits to enforce/)
  assert.equal(none.created, undefined)
  assert.deepEqual([...fs.dirs].filter(dir => dir.includes('vajra-4242')), [])
})

test('auto resolution degrades to the polling guards (inactive, reason recorded, nothing left) instead of throwing', () => {
  // No enabling parent anywhere above the own cgroup.
  const noneFs = fakeFs()
    .addDir(SLICE, { controllers: 'cpu memory pids', subtree: '', writable: true, owner: 1000 })
    .addDir(SCOPE, { controllers: 'cpu memory pids', subtree: '', writable: true, owner: 1000 })
  const seams = { mounts: MOUNTS, selfCgroup: `0::${SCOPE.slice(MOUNT.length)}\n`, uid: 1000, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }
  const unavailable = resolveSessionCgroup({ mode: 'auto', limits: { maxProcesses: 3000 }, fs: noneFs, ...seams })
  assert.equal(unavailable.active, false)
  assert.match(unavailable.reason, /kernel limits are not active for this session and the polling guards still apply/)
  assert.match(unavailable.reason, /fix:/)
  assert.equal(unavailable.created, undefined)
  assert.deepEqual([...noneFs.dirs].filter(dir => dir.includes('vajra-')), [])

  // A usable parent whose limit write fails: the half-made cgroup is removed, the session degrades.
  const failFs = fakeFs()
    .addDir(SLICE, { controllers: 'cpu memory pids', subtree: 'cpu memory pids', writable: true, owner: 1000 })
    .addDir(SCOPE, { controllers: 'cpu memory pids', subtree: '', writable: true, owner: 1000 })
  failFs.failWrite = path => path.endsWith('pids.max')
  const failed = resolveSessionCgroup({ mode: 'auto', limits: { maxProcesses: 3000 }, fs: failFs, ...seams })
  assert.equal(failed.active, false)
  assert.match(failed.reason, /could not apply the process limit/)
  assert.equal(failFs.exists(`${SLICE}/vajra-4242-abcd1234`), false)
})

test('explicit resolution stays strict: an unusable named parent throws instead of degrading', () => {
  const fs = fakeFs().addDir(SLICE, { controllers: 'pids', subtree: 'pids', writable: true, owner: 1000 })
  assert.throws(
    () => resolveSessionCgroup({ mode: 'explicit', parentDir: SLICE, limits: { maxMemoryBytes: 1024 ** 3 }, fs, mounts: MOUNTS, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }),
    /does not enable memory/,
  )
  assert.equal(fs.exists(`${SLICE}/vajra-4242-abcd1234`), false)
})

test('creation refuses a parent that resolves outside the mount, a `..` escape, and a climbing leaf name', () => {
  // A symlink component whose real path leaves the cgroup2 mount: nothing may be created through it.
  const fs = fakeFs()
  const link = `${MOUNT}/escape.slice`
  fs.addDir(link, { controllers: 'pids', subtree: 'pids', writable: true, owner: 1000 })
  fs.links.set(link, '/tmp/evil')
  assert.throws(
    () => createSessionCgroup({ parentDir: link, limits: { maxProcesses: 10 }, fs, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }),
    /resolves to \/tmp\/evil, outside the cgroup2 mount/,
  )
  assert.equal(fs.exists(`${link}/vajra-4242-abcd1234`), false)
  assert.equal(fs.exists('/tmp/evil/vajra-4242-abcd1234'), false)
  assert.deepEqual(fs.writes.filter(([path]) => path.includes('evil')), [])

  // A `..` spelling that climbs out of the mount resolves outside it and is refused before mkdir.
  const parent = fakeFs().addDir(SLICE, { controllers: 'pids', subtree: 'pids', writable: true, owner: 1000 })
  assert.throws(
    () => createSessionCgroup({ parentDir: `${MOUNT}/user.slice/../../etc`, limits: { maxProcesses: 10 }, fs: parent, mountPath: MOUNT, leafName: 'vajra-4242-abcd1234', registerDeadMan: false }),
    /is not under the cgroup2 mount/,
  )

  // A leaf name that tries to climb is refused by shape, before anything is made.
  assert.throws(
    () => createSessionCgroup({ parentDir: SLICE, limits: { maxProcesses: 10 }, fs: parent, mountPath: MOUNT, leafName: '../vajra-4242-abcd1234', registerDeadMan: false }),
    /bad session cgroup name/,
  )
  assert.deepEqual([...parent.dirs].filter(dir => dir.includes('vajra-4242')), [])
})

// ------------------------------------------------------------ confined runs

const view = probeBubblewrap()
const realProbe = probeCgroup()
const confinedSkip = !view.works
  ? `bubblewrap cannot build the view here: ${view.detail}`
  : !realProbe.available
    ? `cgroup2 delegation unavailable here: ${realProbe.reason}`
    : false

const FORK_SCRIPT = `
import os, time
print("CGROUP", open("/proc/self/cgroup").read().strip(), flush=True)
for label, fn in [("escape-write", lambda: open("/tmp/.vajra-cgroup/cgroup.procs", "w").write(str(os.getpid()))), ("escape-mkdir", lambda: os.mkdir("/tmp/.vajra-cgroup/escape"))]:
    try:
        fn(); print(label, "UNEXPECTED-OK", flush=True)
    except OSError as e:
        print(label, "DENIED", e.errno, flush=True)
pids = []
for i in range(80):
    try:
        pid = os.fork()
        if pid == 0:
            print("grandchild", open("/proc/self/cgroup").read().strip(), flush=True)
            time.sleep(0.4); os._exit(0)
        pids.append(pid)
    except OSError as e:
        print("fork-fail", e.errno, flush=True)
        break
print("forked", len(pids), flush=True)
for p in pids: os.waitpid(p, 0)
print("CGROUP-AFTER", open("/proc/self/cgroup").read().strip(), flush=True)
print("SURVIVED", flush=True)
`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-cgroup-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'fork.py'), FORK_SCRIPT)
  writeFileSync(join(project, 'where.py'), 'print("CGROUP", open("/proc/self/cgroup").read().strip(), flush=True)\nprint("SURVIVED", flush=True)\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 120_000 })
  return { root, project, run, env }
}

function latestSessionFile(root, name) {
  const base = join(root, 'state', 'vajra', 'activity')
  const dirs = readdirSync(base).sort()
  return readFileSync(join(base, dirs.at(-1), name), 'utf-8')
}

function sessionLeafs(parentDir) {
  return readdirSync(parentDir).filter(name => SESSION_CGROUP_NAME.test(name)).sort()
}

test('a confined session is kernel-limited: fork fails at pids.max, the command cannot leave its cgroup, and no cgroup is left behind', { skip: confinedSkip }, t => {
  const fx = fixture(t)
  const parentDir = realProbe.parentDir
  const result = fx.run(['run', '--headless', '--agent', 'none', '--max-processes', '40', '--max-cpu', '0.5', '--max-memory', '512M', '--max-disk', '0', '--cgroup-dir', parentDir, '--', 'python3', 'fork.py'])
  assert.equal(result.status, 0, result.stderr)
  // The command and its forked grandchildren ran inside the session cgroup.
  assert.match(result.stdout, /CGROUP 0::\/\S*\/vajra-\d+-[0-9a-f]{8}/)
  assert.match(result.stdout, /grandchild 0::\/\S*\/vajra-\d+-[0-9a-f]{8}/)
  assert.match(result.stdout, /CGROUP-AFTER 0::\/\S*\/vajra-\d+-[0-9a-f]{8}/)
  // Landlock grants the confined command nothing at the cgroup path: leaving is permission denied.
  assert.match(result.stdout, /escape-write DENIED 13/)
  assert.match(result.stdout, /escape-mkdir DENIED 13/)
  // The kernel refused a fork with EAGAIN and the session carried on to a clean exit.
  assert.match(result.stdout, /fork-fail 11/)
  assert.match(result.stdout, /SURVIVED/)
  assert.match(result.stderr, /vajra: cgroup: kernel limits under /)
  // Cleanup removed this session's cgroup. (Other test files run sessions concurrently under the
  // same discovered parent, so the check is by this leaf's name, not a directory snapshot.)
  const leaf = /CGROUP 0::\/\S*\/(\S+)/.exec(result.stdout)?.[1]
  assert.ok(leaf !== undefined && !sessionLeafs(parentDir).includes(leaf), `session cgroup ${leaf} was left behind`)
})

test('an explicit --cgroup-dir that cannot be used refuses with 125 before anything runs', t => {
  const fx = fixture(t)
  // A directory outside the cgroup2 mount is refused on every machine, delegation or not.
  const result = fx.run(['run', '--headless', '--agent', 'none', '--max-processes', '40', '--cgroup-dir', fx.root, '--', 'sh', '-c', 'echo SHOULD-NOT-RUN'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /vajra: cgroup: cannot create a session cgroup under .*?: .*is not under the cgroup2 mount/)
  assert.doesNotMatch(result.stdout, /SHOULD-NOT-RUN/)
})

// ---------------------------------------------------------- automatic mode

const realAutoProbe = autoProbeOf()
const autoSkip = !view.works
  ? `bubblewrap cannot build the view here: ${view.detail}`
  : !realAutoProbe.available
    ? `cgroup2 delegation unavailable here: ${realAutoProbe.reason}`
    : false

test('automatic: a session with no cgroup flag runs inside a kernel-limited cgroup with the built-in cap, records it, and leaves nothing behind', { skip: autoSkip }, t => {
  const fx = fixture(t)
  const parentDir = realAutoProbe.parentDir
  const result = fx.run(['run', '--headless', '--agent', 'none', '--max-disk', '0', '--', 'python3', 'where.py'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /CGROUP 0::\/\S*\/vajra-\d+-[0-9a-f]{8}/)
  assert.match(result.stdout, /SURVIVED/)
  // Quiet startup stays quiet: the automatic cgroup is recorded and shown by status, not printed.
  assert.doesNotMatch(result.stderr, /vajra: cgroup:/)
  const meta = JSON.parse(latestSessionFile(fx.root, 'meta.json'))
  assert.equal(meta.cgroup.mode, 'auto')
  assert.equal(meta.cgroup.active, true)
  assert.equal(meta.cgroup.parentDir, parentDir)
  assert.ok(meta.cgroup.path.startsWith(`${parentDir}/`) && SESSION_CGROUP_NAME.test(meta.cgroup.path.split('/').at(-1)), meta.cgroup.path)
  assert.equal(meta.cgroup.maxProcesses, defaultProcessCapTasks(cpus().length), 'the built-in default cap, derived from this machine')
  // By this leaf's name, not a directory snapshot: other test files' automatic sessions run
  // concurrently under the same discovered parent.
  assert.ok(!sessionLeafs(parentDir).includes(meta.cgroup.path.split('/').at(-1)), 'no session cgroup remains under the user subtree')
})

test('automatic: hitting the kernel process limit is recorded and summarised, and the session carries on', { skip: autoSkip }, t => {
  const fx = fixture(t)
  const parentDir = realAutoProbe.parentDir
  const result = fx.run(['run', '--headless', '--summary', '--agent', 'none', '--max-processes', '40', '--max-disk', '0', '--', 'python3', 'fork.py'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /fork-fail 11/)
  assert.match(result.stdout, /SURVIVED/)
  // The summary and the record name the limit and the setting, not a bare EAGAIN.
  assert.match(result.stderr, /hit its kernel process limit \(pids\.max 40; raise --max-processes or limits\.maxProcesses\)/)
  assert.match(latestSessionFile(fx.root, 'events.jsonl'), /kernel process limit hit: forks inside the session failed with EAGAIN at pids\.max 40 \(your --max-processes \/ limits\.maxProcesses limit\)/)
  const meta = JSON.parse(latestSessionFile(fx.root, 'meta.json'))
  assert.equal(meta.cgroup.mode, 'auto')
  assert.equal(meta.cgroup.active, true)
  assert.equal(meta.cgroup.maxProcesses, 40)
  assert.ok(!sessionLeafs(parentDir).includes(meta.cgroup.path.split('/').at(-1)), 'no session cgroup remains under the user subtree')
})

test('--no-cgroup runs with no session cgroup at all and records off', { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'none', '--no-cgroup', '--max-disk', '0', '--', 'python3', 'where.py'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /vajra-\d+-[0-9a-f]{8}/, 'the command stayed in the outer cgroup, in no session cgroup')
  assert.match(result.stdout, /SURVIVED/)
  const meta = JSON.parse(latestSessionFile(fx.root, 'meta.json'))
  assert.equal(meta.cgroup.mode, 'off')
  assert.equal(meta.cgroup.active, false)
})

test('--no-cgroup together with --cgroup-dir refuses with 125 before anything runs', t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'none', '--no-cgroup', '--cgroup-dir', fx.root, '--', 'sh', '-c', 'echo SHOULD-NOT-RUN'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /--no-cgroup and --cgroup-dir cannot be used together/)
  assert.doesNotMatch(result.stdout, /SHOULD-NOT-RUN/)
})

test('SIGKILL of the outer process still removes the automatic session cgroup (dead-man helper)', { skip: autoSkip }, async t => {
  const fx = fixture(t)
  const parentDir = realAutoProbe.parentDir
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--max-disk', '0', '--', 'sleep', '60'], {
    cwd: fx.project, env: fx.env, stdio: ['ignore', 'ignore', 'pipe'],
  })
  t.after(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  // Wait until this session's own cgroup exists under the discovered parent: its leaf is named
  // for the outer process (this child), whatever else concurrent sessions may have made.
  const ours = () => sessionLeafs(parentDir).filter(name => name.startsWith(`vajra-${child.pid}-`))
  const appearDeadline = Date.now() + 30_000
  while (ours().length === 0 && Date.now() < appearDeadline) await delay(100)
  assert.equal(ours().length, 1, 'the automatic session cgroup was created under the discovered parent')
  const leaf = ours()[0]
  // SIGKILL: no cleanup handler can run; only the detached dead-man helper can remove the leaf.
  child.kill('SIGKILL')
  const end = await exited
  assert.equal(end.signal, 'SIGKILL')
  const cleanupDeadline = Date.now() + 30_000
  while (ours().length > 0 && Date.now() < cleanupDeadline) await delay(100)
  assert.deepEqual(ours(), [], 'no session cgroup remains under the user subtree after SIGKILL')
  assert.ok(!sessionLeafs(parentDir).includes(leaf))
})
