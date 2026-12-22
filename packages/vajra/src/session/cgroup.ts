import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_LIMITS } from './overload.js'

// memory.max is a hard cap with memory.swap.max 0: memory.high throttles indefinitely (a wedged allocation), and without swap-off both limits are bypassed by swapping past the cap.
// A populated cgroup cannot enable the memory controller for its children (ENOTSUP), so auto mode walks up to a delegated empty ancestor instead of using the caller's own populated cgroup.
// Explicit --cgroup-dir failure refuses (125), never a quieter session; auto failure degrades to the polling guards with the reason recorded.

export const CGROUP_MOUNT = '/sys/fs/cgroup'

export const SANDBOX_CGROUP_DIR = '/tmp/.vajra-cgroup'

export const CGROUP_CONTROLLERS = ['cpu', 'memory', 'pids'] as const

export const SESSION_CGROUP_NAME = /^vajra-\d+-[0-9a-f]{8}$/

export class CgroupError extends Error {}

export interface CgroupFs {
  readFile(path: string): string | null
  writeFile(path: string, data: string): void
  mkdir(path: string): void
  rmdir(path: string): void
  readdir(path: string): string[]
  isDirectory(path: string): boolean
  writable(path: string): boolean
  exists(path: string): boolean
  realpath(path: string): string | null
  ownerUid(path: string): number | null
}

export const nodeCgroupFs: CgroupFs = {
  readFile(path) {
    try { return readFileSync(path, 'utf-8') } catch { return null }
  },
  writeFile(path, data) { writeFileSync(path, data) },
  mkdir(path) { mkdirSync(path) },
  rmdir(path) { rmdirSync(path) },
  readdir(path) { return readdirSync(path) },
  isDirectory(path) {
    try { return statSync(path).isDirectory() } catch { return false }
  },
  writable(path) {
    try { accessSync(path, constants.W_OK); return true } catch { return false }
  },
  exists(path) { return existsSync(path) },
  realpath(path) {
    try { return realpathSync(path) } catch { return null }
  },
  ownerUid(path) {
    try { return statSync(path).uid } catch { return null }
  },
}

function shown(path: string): string {
  const cleaned = path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function parseCgroupMount(mounts: string): string | null {
  for (const line of mounts.split('\n')) {
    const fields = line.split(/\s+/)
    if (fields.length >= 3 && fields[2] === 'cgroup2') {
      return fields[1]!.replace(/\\(040|011|012|134)/g, (_all, code: string) => String.fromCharCode(Number.parseInt(code, 8)))
    }
  }
  return null
}

export function parseSelfCgroup(content: string): string | null {
  for (const line of content.split('\n')) {
    const match = /^0::(.*)$/.exec(line.trim())
    if (match) return match[1] === '' ? '/' : match[1]!
  }
  return null
}

export function parseControllerList(content: string | null): string[] {
  if (content === null) return []
  return content.split(/\s+/).filter(Boolean)
}

export interface CgroupLimits {
  maxProcesses?: number
  maxMemoryBytes?: number
  maxCpuCores?: number
}

export function controllersForLimits(limits: CgroupLimits): string[] {
  const needed: string[] = []
  if (limits.maxCpuCores !== undefined) needed.push('cpu')
  if (limits.maxMemoryBytes !== undefined) needed.push('memory')
  if (limits.maxProcesses !== undefined) needed.push('pids')
  return needed
}

const CPU_PERIOD_US = 100_000

export function cpuMaxValue(cores: number): string {
  return `${Math.round(cores * CPU_PERIOD_US)} ${CPU_PERIOD_US}`
}

export function defaultProcessCapTasks(cores: number): number {
  const usable = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1
  return Math.max(DEFAULT_LIMITS.processesHard, 250 * usable)
}

export function parsePidsEvents(content: string | null): number | null {
  if (content === null) return null
  const match = /^max\s+(\d+)\s*$/m.exec(content)
  if (match === null) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

export function cgroupLimitHitText(limits: { maxProcesses: number; source: 'user' | 'built-in default' }): string {
  const where = limits.source === 'user'
    ? 'your --max-processes / limits.maxProcesses limit'
    : 'the built-in auto default (raise it with --max-processes <n> or limits.maxProcesses)'
  return `kernel process limit hit: forks inside the session failed with EAGAIN at pids.max ${limits.maxProcesses} (${where}); the kernel refuses new tasks there but does not stop the session; to allow more, raise --max-processes <n> for one run or limits.maxProcesses in your configuration or an explicit --policy file (0 disables the kernel process limit)`
}

export interface CgroupProbe {
  available: boolean
  mountPath: string | null
  parentDir: string | null
  ownCgroupDir: string | null
  controllers: string[]
  subtreeControllers: string[]
  missingControllers: string[]
  neededControllers: string[]
  reason: string | null
}

export interface CgroupProbeOptions {
  fs?: CgroupFs
  mounts?: string
  selfCgroup?: string
  mountPath?: string
  parentDir?: string
  neededControllers?: readonly string[]
  requireUserOwned?: boolean
  uid?: number
}

function isUnderMount(path: string, mount: string): boolean {
  return path === mount || path.startsWith(`${mount}/`)
}

function judgeParent(fs: CgroupFs, mount: string, candidate: string, needed: readonly string[] = CGROUP_CONTROLLERS, requireUserOwnedUid?: number): { usable: boolean; controllers: string[]; subtree: string[]; missing: string[]; why: string | null } {
  const controllers = parseControllerList(fs.readFile(join(candidate, 'cgroup.controllers')))
  const subtree = parseControllerList(fs.readFile(join(candidate, 'cgroup.subtree_control')))
  const missing = needed.filter(controller => !subtree.includes(controller))
  if (!isAbsolute(candidate) || !isUnderMount(candidate, mount)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not under the cgroup2 mount at ${shown(mount)}` }
  }
  if (!fs.isDirectory(candidate)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not a directory` }
  }
  // Judge the directory the kernel would really use, not its spelling: a symlink component resolving outside the mount must not become a place Vajra creates cgroups.
  const real = fs.realpath(candidate)
  const mountReal = fs.realpath(mount) ?? mount
  if (real !== null && !isUnderMount(real, mountReal)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} resolves to ${shown(real)}, outside the cgroup2 mount at ${shown(mount)}` }
  }
  if (!fs.writable(candidate)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not writable by this user` }
  }
  if (requireUserOwnedUid !== undefined && fs.ownerUid(candidate) !== requireUserOwnedUid) {
    const owner = fs.ownerUid(candidate)
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is owned by uid ${owner ?? 'unknown'}, not by this user (uid ${requireUserOwnedUid})` }
  }
  if (missing.length > 0) {
    return {
      usable: false, controllers, subtree, missing,
      why: `${shown(candidate)} does not enable ${missing.join(', ')} for child cgroups (cgroup.subtree_control: ${subtree.join(' ') || 'nothing'})`,
    }
  }
  return { usable: true, controllers, subtree, missing, why: null }
}

export function probeCgroup(options: CgroupProbeOptions = {}): CgroupProbe {
  const fs = options.fs ?? nodeCgroupFs
  const neededControllers: string[] = [...(options.neededControllers ?? CGROUP_CONTROLLERS)]
  const requireUserOwnedUid = options.requireUserOwned === true
    ? (options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1))
    : undefined
  const mountPath = options.mountPath ?? parseCgroupMount(options.mounts ?? fs.readFile('/proc/mounts') ?? '')
  const ownInternal = parseSelfCgroup(options.selfCgroup ?? fs.readFile('/proc/self/cgroup') ?? '')
  if (mountPath === null) {
    return {
      available: false, mountPath: null, parentDir: null, ownCgroupDir: null,
      controllers: [], subtreeControllers: [], missingControllers: [...neededControllers], neededControllers,
      reason: 'no cgroup2 mount was found in /proc/mounts',
    }
  }
  const ownCgroupDir = ownInternal === null ? null : ownInternal === '/' ? mountPath : `${mountPath}${ownInternal.startsWith('/') ? '' : '/'}${ownInternal}`

  let candidates: string[]
  if (options.parentDir !== undefined) {
    candidates = [resolve(options.parentDir)]
  } else if (ownCgroupDir !== null) {
    candidates = []
    for (let current: string | null = ownCgroupDir; current !== null; current = current === mountPath ? null : dirname(current)) {
      candidates.push(current)
      if (current === mountPath) break
    }
  } else {
    candidates = []
  }

  let ownControllers: string[] = []
  let ownSubtree: string[] = []
  let firstWhy: string | null = null
  let ownedWhy: string | null = null
  for (const candidate of candidates) {
    const judged = judgeParent(fs, mountPath, candidate, neededControllers, requireUserOwnedUid)
    if (candidate === ownCgroupDir) { ownControllers = judged.controllers; ownSubtree = judged.subtree }
    if (firstWhy === null && candidates.indexOf(candidate) === 0) { ownControllers = judged.controllers; ownSubtree = judged.subtree }
    firstWhy ??= judged.why
    if (ownedWhy === null && judged.why !== null && judged.why.includes('owned by uid')) ownedWhy = judged.why
    if (judged.usable) {
      return {
        available: true, mountPath, parentDir: candidate, ownCgroupDir,
        controllers: judged.controllers, subtreeControllers: judged.subtree, missingControllers: [], neededControllers,
        reason: null,
      }
    }
  }
  const missing = neededControllers.filter(controller => !ownSubtree.includes(controller))
  const reason = options.parentDir !== undefined
    ? (firstWhy ?? 'the named cgroup parent cannot be used')
    : candidates.length === 0
      ? 'this process\'s own cgroup could not be read from /proc/self/cgroup, so no default parent can be judged; name one with --cgroup-dir'
      : `no writable cgroup parent with ${neededControllers.join(', ')} enabled for child cgroups was found at or above this process's own cgroup (${ownCgroupDir === null ? 'unreadable' : shown(ownCgroupDir)}${(ownedWhy ?? firstWhy) !== null ? `; ${ownedWhy ?? firstWhy}` : ''}); name a delegated slice with --cgroup-dir`
  return {
    available: false, mountPath, parentDir: null, ownCgroupDir,
    controllers: ownControllers, subtreeControllers: ownSubtree, missingControllers: missing, neededControllers,
    reason,
  }
}

export function cleanupCgroupTree(path: string, fs: CgroupFs = nodeCgroupFs, options: { attempts?: number; sleepMs?: number; sleep?: (ms: number) => void } = {}): boolean {
  const attempts = options.attempts ?? 50
  const sleepMs = options.sleepMs ?? 20
  const sleep = options.sleep ?? sleepSync
  if (!fs.exists(path)) return true
  const dirs: string[] = []
  const collect = (dir: string): void => {
    dirs.push(dir)
    let entries: string[] = []
    try { entries = fs.readdir(dir) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry)
      if (fs.isDirectory(full)) collect(full)
    }
  }
  collect(path)
  dirs.sort((a, b) => b.split('/').length - a.split('/').length)
  const parent = dirname(path)
  for (let attempt = 0; attempt < attempts; attempt++) {
    let remaining = false
    for (const dir of dirs) {
      if (!fs.exists(dir)) continue
      const procs = parseControllerList(fs.readFile(join(dir, 'cgroup.procs')))
      for (const pid of procs) {
        try { fs.writeFile(join(parent, 'cgroup.procs'), pid) } catch {}
      }
      try {
        fs.rmdir(dir)
      } catch {
        remaining = true
      }
    }
    if (!remaining || !fs.exists(path)) return !fs.exists(path)
    if (attempt + 1 < attempts) sleep(sleepMs)
  }
  return !fs.exists(path)
}

export function isSessionCgroupPath(path: string): boolean {
  if (!isAbsolute(path)) return false
  // Judge the resolved path, not its spelling: /sys/fs/cgroup/../../etc/vajra-… starts with the mount's prefix but names a directory outside it, and the dead-man helper acts on this.
  const resolved = resolve(path)
  return SESSION_CGROUP_NAME.test(basename(resolved))
    && isUnderMount(dirname(resolved), CGROUP_MOUNT)
}

// Dead-man helper: a detached process holding the read end of a pipe only this process writes, so our death however it happens (SIGKILL included) closes it and the helper removes the registered cgroups; it only ever removes a path isSessionCgroupPath accepts.

const DEADMAN_BODY = `
const own = ${SESSION_CGROUP_NAME.toString()}
const registered = new Set()
let pending = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  pending += chunk
  const lines = pending.split('\\n')
  pending = lines.pop()
  for (const line of lines) {
    const path = line.slice(1)
    if (line[0] === '+') registered.add(path)
    else if (line[0] === '-') registered.delete(path)
  }
})
process.stdin.on('end', async () => {
  const { cleanupCgroupTree, isSessionCgroupPath } = await import(url)
  for (const path of registered) {
    if (!isSessionCgroupPath(path)) continue
    // Retry for a while, not just cleanupCgroupTree's own ~1s: this runs at the outer process's
    // death, when confined processes may still be dying (a namespace teardown under load takes
    // longer than a second), and a cgroup with dying processes in it cannot be removed yet. The
    // normal teardown already had its retry window and failed; this is the backstop for exactly
    // that case, so it gets a longer one. Best effort per path, bounded by the deadline.
    const deadline = Date.now() + 30_000
    for (;;) {
      let gone = false
      try { gone = cleanupCgroupTree(path) } catch { /* best effort */ }
      if (gone || Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  process.exit(0)
})
`

// Stage two is spawned through a /bin/sh intermediate that backgrounds it and exits at once, so it is reparented out of this process's tree: a host stopping a session by killing its whole tree cannot find it by ancestry and kill it before cleanup.
// The shell saves fd 0 to fd 3 before backgrounding (a shell otherwise redirects a background command's stdin from /dev/null), and stage one stays alive without reading stdin (Node closes this process's stdin when its direct child exits).
const DEADMAN = `
const url = process.argv[1]
const title = process.argv[2]
// The outer process's pid, passed by the spawner: reading our own ppid here would race the outer
// process's death (under load this script can start after it is gone, already reparented, and a
// captured ppid of 1 would never change — this process would then wait forever).
const outer = Number(process.argv[3]) || process.ppid
const body = ${'BODY'}
import('node:child_process').then(({ spawn }) => {
  let spawned = false
  try {
    // cd / and env -i: the shell stamps PWD=<the outer process's cwd> into its child's
    // environment, and a fixture/host sweep that kills everything belonging to a project by
    // cmdline-or-environ match would then kill this helper for the session it is cleaning up
    // after (measured: exactly that sweep leaked the cgroups). Stage two needs no environment
    // and no particular directory — its script and its module arrive by argv — so it gets neither.
    const child = spawn('/bin/sh', ['-c', 'exec 3<&0; cd /; exec /usr/bin/env -i "$@" <&3 &', 'sh', process.execPath, '-e', 'const url = process.argv[1]\\n' + body, url, title], { detached: true, stdio: ['inherit', 'ignore', 'ignore'], env: {} })
    child.unref()
    spawned = child.pid !== undefined
  } catch { /* fall through to running the body here */ }
  if (spawned) {
    setInterval(() => { if (process.ppid !== outer) process.exit(0) }, 200)
  } else {
    new Function('url', body)(url)
  }
}, () => { new Function('url', body)(url) })
`.replace('BODY', JSON.stringify(DEADMAN_BODY))

let deadman: ChildProcess | null = null

function startDeadman(): ChildProcess | null {
  if (deadman !== null && deadman.exitCode === null && deadman.stdin?.writable === true) return deadman
  try {
    const child = spawn(process.execPath, ['-e', DEADMAN, new URL('./cgroup.js', import.meta.url).href, 'vajra-cgroup-reaper', String(process.pid)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} })
    child.on('error', () => {})
    child.stdin?.on('error', () => {})
    child.unref()
    ;(child.stdin as unknown as { unref?: () => void } | null)?.unref?.()
    deadman = child
    return child
  } catch {
    return null
  }
}

function tellDeadman(line: string): void {
  try { startDeadman()?.stdin?.write(line) } catch {}
}

export function registerCgroupIfKilled(path: string): () => void {
  if (!isSessionCgroupPath(path)) return () => {}
  tellDeadman(`+${path}\n`)
  return () => tellDeadman(`-${path}\n`)
}

export interface CreatedCgroup {
  path: string
  name: string
  parentDir: string
  cleanup: () => boolean
}

function checkLimit(name: string, value: number | undefined, integer: boolean): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new CgroupError(`cgroup: the ${name} limit ${value} is not a positive ${integer ? 'whole number' : 'number'}`)
  }
}

function applyAndVerify(fs: CgroupFs, dir: string, file: string, value: string, what: string): void {
  const path = join(dir, file)
  try {
    fs.writeFile(path, value)
  } catch (error) {
    throw new CgroupError(`cgroup: could not apply ${what} (${file} = ${value}) in ${shown(dir)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const readBack = fs.readFile(path)?.trim()
  if (readBack !== value) {
    throw new CgroupError(`cgroup: ${what} did not take in ${shown(dir)}: wrote ${file} = ${value}, read back ${readBack === null || readBack === undefined ? 'nothing' : shown(readBack)}`)
  }
}

export function createSessionCgroup(options: {
  parentDir: string
  limits: CgroupLimits
  fs?: CgroupFs
  mountPath?: string
  leafName?: string
  registerDeadMan?: boolean
}): CreatedCgroup {
  const fs = options.fs ?? nodeCgroupFs
  const limits = options.limits
  checkLimit('process', limits.maxProcesses, true)
  checkLimit('memory', limits.maxMemoryBytes, true)
  checkLimit('cpu', limits.maxCpuCores, false)
  const mountPath = options.mountPath ?? parseCgroupMount(fs.readFile('/proc/mounts') ?? '') ?? CGROUP_MOUNT
  const parentDir = resolve(options.parentDir)
  const needed = controllersForLimits(limits)

  const judged = judgeParent(fs, mountPath, parentDir, needed)
  if (!judged.usable) {
    throw new CgroupError(`cgroup: cannot create a session cgroup under ${shown(parentDir)}: ${judged.why ?? 'the parent cannot be used'}. Name a writable delegated cgroup2 parent whose subtree_control enables the needed controllers (${needed.join(', ') || CGROUP_CONTROLLERS.join(', ')}); \`vajra doctor\` reports what this machine offers`)
  }
  // Containment judged on resolved paths: the created directory must sit directly under the parent's real path, itself still under the mount's real path; a symlinked parent component is the remaining escape route, and it closes here, before anything is made.
  const mountReal = fs.realpath(mountPath) ?? mountPath
  const parentReal = fs.realpath(parentDir)
  if (parentReal === null || !isUnderMount(parentReal, mountReal)) {
    throw new CgroupError(`cgroup: cannot create a session cgroup under ${shown(parentDir)}: it resolves to ${parentReal === null ? 'nothing readable' : shown(parentReal)}, outside the cgroup2 mount at ${shown(mountPath)}; refusing to create a cgroup outside the mount`)
  }

  const name = options.leafName ?? `vajra-${process.pid}-${randomBytes(4).toString('hex')}`
  if (!SESSION_CGROUP_NAME.test(name)) throw new CgroupError(`cgroup: internal error: bad session cgroup name ${shown(name)}`)
  const path = join(parentReal, name)
  // Registered before it exists: starting the helper takes a few milliseconds, and a SIGKILL in between would leave a cgroup nobody knows of. A path that was never made is nothing to remove.
  const unregister = options.registerDeadMan === false ? () => {} : registerCgroupIfKilled(path)
  try {
    fs.mkdir(path)
  } catch (error) {
    unregister()
    throw new CgroupError(`cgroup: could not create a session cgroup under ${shown(parentDir)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const leafReal = fs.realpath(path)
  if (leafReal !== path || !isUnderMount(path, mountReal)) {
    unregister()
    cleanupCgroupTree(path, fs)
    throw new CgroupError(`cgroup: the session cgroup created under ${shown(parentDir)} resolves to ${leafReal === null ? 'nothing readable' : shown(leafReal)}, not ${shown(path)} under the cgroup2 mount; refusing to use it`)
  }
  try {
    if (limits.maxProcesses !== undefined) applyAndVerify(fs, path, 'pids.max', `${limits.maxProcesses}`, 'the process limit')
    if (limits.maxCpuCores !== undefined) applyAndVerify(fs, path, 'cpu.max', cpuMaxValue(limits.maxCpuCores), 'the CPU limit')
    if (limits.maxMemoryBytes !== undefined) {
      applyAndVerify(fs, path, 'memory.max', `${limits.maxMemoryBytes}`, 'the memory limit')
      // Swap off, so anonymous memory cannot leave the cgroup and come back past the cap.
      applyAndVerify(fs, path, 'memory.swap.max', '0', 'the memory limit (swap)')
    }
  } catch (error) {
    unregister()
    cleanupCgroupTree(path, fs)
    throw error
  }
  return {
    path,
    name,
    parentDir: parentReal,
    cleanup: () => {
      const gone = cleanupCgroupTree(path, fs)
      // Unregister only once the directory is actually gone, or the dead-man helper would lose the path and leak the leaf while confined processes are still dying.
      if (gone) unregister()
      return gone
    },
  }
}

// Join from inside the view before Landlock/seccomp, then confirm via /proc/self/cgroup that this leaf really is ours — a write that silently went elsewhere must refuse the start, not be assumed.
export function joinSessionCgroup(options: { dir: string; name: string }, fs: CgroupFs = nodeCgroupFs): void {
  const procsPath = join(options.dir, 'cgroup.procs')
  try {
    fs.writeFile(procsPath, `${process.pid}`)
  } catch (error) {
    throw new CgroupError(`could not join the session cgroup (${shown(procsPath)}): ${error instanceof Error ? error.message : String(error)}`)
  }
  const self = fs.readFile('/proc/self/cgroup') ?? ''
  const unified = parseSelfCgroup(self)
  if (unified === null || !(unified === `/${options.name}` || unified.endsWith(`/${options.name}`))) {
    throw new CgroupError(`joined the session cgroup but /proc/self/cgroup names ${shown(unified ?? (self.trim() || 'nothing'))}, not a cgroup ending /${options.name}`)
  }
}

export type CgroupMode = 'auto' | 'explicit' | 'off'

export interface SessionCgroupResolution {
  mode: CgroupMode
  active: boolean
  parentDir: string | null
  created?: CreatedCgroup
  reason: string | null
  probe: CgroupProbe
}

export const AUTO_CGROUP_FIX = 'delegate a writable cgroup2 slice to this user (a systemd user session usually does; `vajra doctor` shows the Cgroups row) or name one with --cgroup-dir'

export function resolveSessionCgroup(options: {
  mode: CgroupMode
  parentDir?: string
  limits: CgroupLimits
  fs?: CgroupFs
  mounts?: string
  selfCgroup?: string
  mountPath?: string
  leafName?: string
  registerDeadMan?: boolean
  uid?: number
}): SessionCgroupResolution {
  const fs = options.fs ?? nodeCgroupFs
  const seams = { fs, ...(options.mounts !== undefined ? { mounts: options.mounts } : {}), ...(options.selfCgroup !== undefined ? { selfCgroup: options.selfCgroup } : {}) }
  if (options.mode === 'off') {
    return {
      mode: 'off', active: false, parentDir: null,
      reason: 'kernel cgroup limits are off for this session (--no-cgroup); the polling guards still apply',
      probe: probeCgroup({ ...seams, ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}), neededControllers: controllersForLimits(options.limits) }),
    }
  }
  if (options.mode === 'explicit') {
    if (options.parentDir === undefined || options.parentDir === '') throw new CgroupError('cgroup: --cgroup-dir needs a parent directory')
    const created = createSessionCgroup({
      parentDir: options.parentDir, limits: options.limits, fs,
      ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}),
      ...(options.leafName !== undefined ? { leafName: options.leafName } : {}),
      ...(options.registerDeadMan !== undefined ? { registerDeadMan: options.registerDeadMan } : {}),
    })
    return {
      mode: 'explicit', active: true, parentDir: created.parentDir, created, reason: null,
      probe: probeCgroup({ ...seams, ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}), parentDir: options.parentDir, neededControllers: controllersForLimits(options.limits) }),
    }
  }
  const needed = controllersForLimits(options.limits)
  if (needed.length === 0) {
    return {
      mode: 'auto', active: false, parentDir: null,
      reason: 'no kernel limits to enforce for this session (no process, memory or CPU limit is set, or the process limit is disabled with --max-processes 0 / limits.maxProcesses 0)',
      probe: probeCgroup({ ...seams, ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}) }),
    }
  }
  const probe = probeCgroup({
    ...seams,
    ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}),
    neededControllers: needed, requireUserOwned: true,
    ...(options.uid !== undefined ? { uid: options.uid } : {}),
  })
  if (!probe.available || probe.parentDir === null) {
    return {
      mode: 'auto', active: false, parentDir: null,
      reason: `${probe.reason ?? 'no usable delegated cgroup2 parent was found'}; kernel limits are not active for this session and the polling guards still apply (fix: ${AUTO_CGROUP_FIX})`,
      probe,
    }
  }
  try {
    const created = createSessionCgroup({
      parentDir: probe.parentDir, limits: options.limits, fs,
      ...(options.mountPath !== undefined ? { mountPath: options.mountPath } : {}),
      ...(options.leafName !== undefined ? { leafName: options.leafName } : {}),
      ...(options.registerDeadMan !== undefined ? { registerDeadMan: options.registerDeadMan } : {}),
    })
    return { mode: 'auto', active: true, parentDir: created.parentDir, created, reason: null, probe }
  } catch (error) {
    if (!(error instanceof CgroupError)) throw error
    return {
      mode: 'auto', active: false, parentDir: probe.parentDir,
      reason: `${error.message}; kernel limits are not active for this session and the polling guards still apply (fix: ${AUTO_CGROUP_FIX})`,
      probe,
    }
  }
}
