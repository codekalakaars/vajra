import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
const { probeCgroup, createSessionCgroup, cleanupCgroupTree, joinSessionCgroup, cpuMaxValue, parseCgroupMount, parseSelfCgroup, isSessionCgroupPath, SESSION_CGROUP_NAME } = await import(pathToFileURL(join(dist, 'session', 'cgroup.js')).href)
const { checkCgroup } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)

const MOUNT = '/sys/fs/cgroup'
const MOUNTS = `sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\ncgroup2 ${MOUNT} cgroup2 rw,nosuid,nodev,noexec,relatime,nsdelegate 0 0\n`

/** An in-memory cgroup filesystem: mkdir under a parent hands the child the parent's subtree controllers, as the kernel does. */
function fakeFs() {
  const files = new Map()
  const dirs = new Set(['/'])
  const writableDirs = new Set()
  const writes = []
  const fs = {
    files, dirs, writableDirs, writes,
    failWrite: null,
    busyRmdirs: 0,
    addDir(path, { controllers = '', subtree = '', writable = false } = {}) {
      dirs.add(path)
      files.set(join(path, 'cgroup.controllers'), controllers)
      files.set(join(path, 'cgroup.subtree_control'), subtree)
      files.set(join(path, 'cgroup.procs'), '')
      if (writable) writableDirs.add(path)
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

  const unavailable = checkCgroup({
    probe: {
      available: false, mountPath: MOUNT, parentDir: null, ownCgroupDir: SCOPE,
      controllers: ['cpu'], subtreeControllers: [], missingControllers: ['cpu', 'memory', 'pids'], reason: 'no writable cgroup parent was found',
    },
  })
  assert.equal(unavailable.status, 'info')
  assert.match(unavailable.text, /unavailable/)
  assert.equal(unavailable.data.available, false)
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
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  delete env.VAJRA_HEADLESS
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 120_000 })
  return { root, project, run }
}

function sessionLeafs(parentDir) {
  return readdirSync(parentDir).filter(name => SESSION_CGROUP_NAME.test(name)).sort()
}

test('a confined session is kernel-limited: fork fails at pids.max, the command cannot leave its cgroup, and no cgroup is left behind', { skip: confinedSkip }, t => {
  const fx = fixture(t)
  const parentDir = realProbe.parentDir
  const before = sessionLeafs(parentDir)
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
  // Cleanup removed the session cgroup: exactly the leafs that were there before remain.
  assert.deepEqual(sessionLeafs(parentDir), before)
})

test('an explicit --cgroup-dir that cannot be used refuses with 125 before anything runs', t => {
  const fx = fixture(t)
  // A directory outside the cgroup2 mount is refused on every machine, delegation or not.
  const result = fx.run(['run', '--headless', '--agent', 'none', '--max-processes', '40', '--cgroup-dir', fx.root, '--', 'sh', '-c', 'echo SHOULD-NOT-RUN'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /vajra: cgroup: cannot create a session cgroup under .*?: .*is not under the cgroup2 mount/)
  assert.doesNotMatch(result.stdout, /SHOULD-NOT-RUN/)
})
