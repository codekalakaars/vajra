import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

/**
 * Optional kernel enforcement of a session's own resource limits with cgroup2.
 *
 * The polling overload guard and the process/disk guardrails stay the default and the fallback (see
 * `overload.ts` and `guardrails.ts`): they watch from the host and act after a grace period. This module
 * ADDS an opt-in kernel layer, asked for with `--cgroup-dir <path>`: the outer process creates one child
 * cgroup under a delegated parent the developer named, writes the effective limits into it (`pids.max`
 * from the process limit, `cpu.max` from the CPU limit in cores, `memory.max` — with `memory.swap.max`
 * 0, so anonymous memory cannot swap past the cap — from the memory limit), binds that one directory
 * into the bubblewrap view, and the inner process joins it (by writing its own pid to `cgroup.procs`)
 * before Landlock is applied, so the confined command and everything it forks start inside it. Disk has
 * no cgroup equivalent here: `io.max` is per-device read/write bandwidth, not a growth cap, so the
 * polling disk guardrail remains the only disk bound.
 *
 * A cgroup that was asked for but cannot be applied is a refusal (the caller maps it to exit 125), never
 * a quieter session without it: that is the same rule every other guard here follows. When `--cgroup-dir`
 * is absent this module is never consulted and nothing changes.
 *
 * Measured on kernel 6.8 (Ubuntu 24.04, systemd user-session delegation), which is the evidence the
 * choices below rest on:
 *  - a populated cgroup cannot enable the memory controller for its children (`ENOTSUP`), while cpu and
 *    pids can be enabled there; a delegated slice with no processes of its own and cpu/memory/pids in
 *    `cgroup.subtree_control` hands all three to a child directory directly. That is why the parent is
 *    named with `--cgroup-dir` instead of borrowed from the caller's own (populated) cgroup.
 *  - with `pids.max` 16, the 17th task (the forking process itself is the first) fails with EAGAIN and
 *    the process carrying on sees "Resource temporarily unavailable"; the session is not stopped.
 *  - `cpu.max` "50000 100000" (half a core) makes 0.5 s of CPU work take 1.00 s of wall time.
 *  - `memory.max` with `memory.swap.max` 0 kills the allocating process (rc -9, one `oom_kill`) at
 *    exactly the byte limit, while `memory.high` throttles it indefinitely: past the limit it made no
 *    progress at all in 25 s (peak 146 MiB against a 128 MiB high, 1502 high events, no OOM). A wedged
 *    allocation is worse than a killed one here, so the hard limit is used. Without `memory.swap.max` 0
 *    both limits are bypassed by swapping: 640 MiB of allocations "succeeded" against a 128 MiB limit
 *    with the resident set pinned at the limit.
 *  - from inside bubblewrap's pid namespace, writing the namespace pid to the bound `cgroup.procs`
 *    joins the host cgroup (`/proc/self/cgroup` then names it, for the process and its forked children).
 */

/** The usual cgroup2 mount point; the probe reads the real one from /proc/mounts when it differs. */
export const CGROUP_MOUNT = '/sys/fs/cgroup'

/** Where the session's cgroup directory appears inside the bubblewrap view: a fixed name on the view's private /tmp, relay-style. */
export const SANDBOX_CGROUP_DIR = '/tmp/.vajra-cgroup'

/** The controllers a session cgroup can be asked to enforce. */
export const CGROUP_CONTROLLERS = ['cpu', 'memory', 'pids'] as const

/** The names Vajra gives a session cgroup directory: `vajra-<outer pid>-<8 hex>`. The dead-man helper accepts only these. */
export const SESSION_CGROUP_NAME = /^vajra-\d+-[0-9a-f]{8}$/

export class CgroupError extends Error {}

/** The slice of the filesystem this module needs, so a test can describe any machine with a fake tree. */
export interface CgroupFs {
  readFile(path: string): string | null
  writeFile(path: string, data: string): void
  mkdir(path: string): void
  rmdir(path: string): void
  /** Entry names in a directory (control files and sub-cgroups alike); throws when it cannot be read. */
  readdir(path: string): string[]
  isDirectory(path: string): boolean
  writable(path: string): boolean
  exists(path: string): boolean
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
}

/** A path made safe to print in a refusal: control characters shown as escapes, length bounded. */
function shown(path: string): string {
  const cleaned = path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The cgroup2 mount point in `/proc/mounts` content, or null when there is none. */
export function parseCgroupMount(mounts: string): string | null {
  for (const line of mounts.split('\n')) {
    const fields = line.split(/\s+/)
    if (fields.length >= 3 && fields[2] === 'cgroup2') {
      // /proc/mounts escapes spaces and a few other bytes in pathnames as octal.
      return fields[1]!.replace(/\\(040|011|012|134)/g, (_all, code: string) => String.fromCharCode(Number.parseInt(code, 8)))
    }
  }
  return null
}

/** The unified-hierarchy path from `/proc/self/cgroup` content (`0::/user.slice/…`), or null when there is none. */
export function parseSelfCgroup(content: string): string | null {
  for (const line of content.split('\n')) {
    const match = /^0::(.*)$/.exec(line.trim())
    if (match) return match[1] === '' ? '/' : match[1]!
  }
  return null
}

/** The controller names in a `cgroup.controllers`/`cgroup.subtree_control` file, one per token. */
export function parseControllerList(content: string | null): string[] {
  if (content === null) return []
  return content.split(/\s+/).filter(Boolean)
}

/** The limits of one session that cgroup2 can enforce, in the shapes the flags and files already resolved. */
export interface CgroupLimits {
  /** `--max-processes` / `limits.maxProcesses`: written to `pids.max`. */
  maxProcesses?: number
  /** `--max-memory` / `overload.maxMemory`: written to `memory.max` (a hard cap), with swap off. */
  maxMemoryBytes?: number
  /** `--max-cpu` / `overload.maxCpu`: written to `cpu.max` as a quota of this many cores. */
  maxCpuCores?: number
}

/** The controllers the given limits need, in a stable order. */
export function controllersForLimits(limits: CgroupLimits): string[] {
  const needed: string[] = []
  if (limits.maxCpuCores !== undefined) needed.push('cpu')
  if (limits.maxMemoryBytes !== undefined) needed.push('memory')
  if (limits.maxProcesses !== undefined) needed.push('pids')
  return needed
}

const CPU_PERIOD_US = 100_000

/** The `cpu.max` value for a limit in cores: quota = cores × period, so 0.5 core is `50000 100000`. */
export function cpuMaxValue(cores: number): string {
  return `${Math.round(cores * CPU_PERIOD_US)} ${CPU_PERIOD_US}`
}

export interface CgroupProbe {
  /** A child cgroup with cpu, memory and pids could be created under `parentDir` here. */
  available: boolean
  /** The cgroup2 mount point, or null when there is none. */
  mountPath: string | null
  /** The parent a usable child would be created under: the named one, or the nearest usable ancestor of this process's own cgroup. */
  parentDir: string | null
  /** This process's own cgroup directory (`<mount>` + its path in `/proc/self/cgroup`), or null when that cannot be read. */
  ownCgroupDir: string | null
  /** Controllers available to `parentDir` (its `cgroup.controllers`); when no parent was found, those of the own cgroup. */
  controllers: string[]
  /** Controllers `parentDir` enables for its children (its `cgroup.subtree_control`). */
  subtreeControllers: string[]
  /** Desired controllers (cpu, memory, pids) `parentDir` does not enable for children. */
  missingControllers: string[]
  /** Why it is unavailable, one line, or null when it is available. */
  reason: string | null
}

export interface CgroupProbeOptions {
  fs?: CgroupFs
  /** `/proc/mounts` content, standing in for reading the file (a test seam). */
  mounts?: string
  /** `/proc/self/cgroup` content, standing in for reading the file (a test seam). */
  selfCgroup?: string
  /** The mount point to judge, instead of reading `/proc/mounts` (a test seam). */
  mountPath?: string
  /**
   * The parent to judge, exactly: no ancestor search. Without it the search starts at this process's
   * own cgroup and walks up through its ancestors to the first writable directory that already enables
   * cpu, memory and pids for child cgroups — on a systemd user session that is a delegated slice, since
   * the populated own cgroup cannot enable the memory controller for children (see the module note).
   */
  parentDir?: string
}

function isUnderMount(path: string, mount: string): boolean {
  return path === mount || path.startsWith(`${mount}/`)
}

/** What one candidate parent offers: whether a child there would get each needed controller, and why not when it would not. */
function judgeParent(fs: CgroupFs, mount: string, candidate: string, needed: readonly string[] = CGROUP_CONTROLLERS): { usable: boolean; controllers: string[]; subtree: string[]; missing: string[]; why: string | null } {
  const controllers = parseControllerList(fs.readFile(join(candidate, 'cgroup.controllers')))
  const subtree = parseControllerList(fs.readFile(join(candidate, 'cgroup.subtree_control')))
  const missing = needed.filter(controller => !subtree.includes(controller))
  if (!isAbsolute(candidate) || !isUnderMount(candidate, mount)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not under the cgroup2 mount at ${shown(mount)}` }
  }
  if (!fs.isDirectory(candidate)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not a directory` }
  }
  if (!fs.writable(candidate)) {
    return { usable: false, controllers, subtree, missing, why: `${shown(candidate)} is not writable by this user` }
  }
  if (missing.length > 0) {
    return {
      usable: false, controllers, subtree, missing,
      why: `${shown(candidate)} does not enable ${missing.join(', ')} for child cgroups (cgroup.subtree_control: ${subtree.join(' ') || 'nothing'})`,
    }
  }
  return { usable: true, controllers, subtree, missing, why: null }
}

/**
 * Whether this machine can enforce session limits with cgroup2: a cgroup2 mount, a writable parent
 * directory (the own cgroup by default, then its ancestors as noted above), and the cpu, memory and
 * pids controllers enabled for a child cgroup there. This judges the machine in general; creating a
 * session cgroup still verifies every controller it was asked for and refuses when one cannot be
 * applied, because a parent can pass here for all three and a requested one can still fail at write
 * time. Doctor reports this probe; session launch does not rely on it alone.
 */
export function probeCgroup(options: CgroupProbeOptions = {}): CgroupProbe {
  const fs = options.fs ?? nodeCgroupFs
  const mountPath = options.mountPath ?? parseCgroupMount(options.mounts ?? fs.readFile('/proc/mounts') ?? '')
  const ownInternal = parseSelfCgroup(options.selfCgroup ?? fs.readFile('/proc/self/cgroup') ?? '')
  if (mountPath === null) {
    return {
      available: false, mountPath: null, parentDir: null, ownCgroupDir: null,
      controllers: [], subtreeControllers: [], missingControllers: [...CGROUP_CONTROLLERS],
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
  for (const candidate of candidates) {
    const judged = judgeParent(fs, mountPath, candidate)
    if (candidate === ownCgroupDir) { ownControllers = judged.controllers; ownSubtree = judged.subtree }
    if (firstWhy === null && candidates.indexOf(candidate) === 0) { ownControllers = judged.controllers; ownSubtree = judged.subtree }
    firstWhy ??= judged.why
    if (judged.usable) {
      return {
        available: true, mountPath, parentDir: candidate, ownCgroupDir,
        controllers: judged.controllers, subtreeControllers: judged.subtree, missingControllers: [],
        reason: null,
      }
    }
  }
  const missing = CGROUP_CONTROLLERS.filter(controller => !ownSubtree.includes(controller))
  const reason = options.parentDir !== undefined
    ? (firstWhy ?? 'the named cgroup parent cannot be used')
    : candidates.length === 0
      ? 'this process\'s own cgroup could not be read from /proc/self/cgroup, so no default parent can be judged; name one with --cgroup-dir'
      : `no writable cgroup parent with cpu, memory and pids enabled for child cgroups was found at or above this process's own cgroup (${ownCgroupDir === null ? 'unreadable' : shown(ownCgroupDir)}${firstWhy !== null ? `; ${firstWhy}` : ''}); name a delegated slice with --cgroup-dir`
  return {
    available: false, mountPath, parentDir: null, ownCgroupDir,
    controllers: ownControllers, subtreeControllers: ownSubtree, missingControllers: missing,
    reason,
  }
}

/**
 * Remove a session cgroup and any sub-cgroups under it: processes still in them are moved to the
 * parent directory's `cgroup.procs` first (a cgroup with processes cannot be removed), then each
 * directory is removed deepest-first, retrying while a dying process still holds it. Returns whether
 * the directory is gone. Best effort per process: a pid that has already exited needs no move.
 */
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
        try { fs.writeFile(join(parent, 'cgroup.procs'), pid) } catch { /* already gone */ }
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

/** Whether a path is a session cgroup Vajra made: under the cgroup2 mount with a `vajra-<pid>-<hex>` name. */
export function isSessionCgroupPath(path: string): boolean {
  if (!isAbsolute(path)) return false
  // Judge the resolved path, not its spelling: `/sys/fs/cgroup/../../etc/vajra-…` starts with
  // the mount's prefix but names a directory outside it, and the dead-man helper acts on this.
  const resolved = resolve(path)
  return SESSION_CGROUP_NAME.test(basename(resolved))
    && isUnderMount(dirname(resolved), CGROUP_MOUNT)
}

// ---------------------------------------------------------------------------
// The dead-man helper: a detached process holding the read end of a pipe whose write end only this
// process has (the pattern `reaper.ts` uses for session directories). When this process dies however
// — SIGKILL included, which no cleanup handler can catch — the pipe ends and the helper removes the
// registered session cgroups. It only ever removes a path `isSessionCgroupPath` accepts.
// ---------------------------------------------------------------------------

const DEADMAN = `
const url = process.argv[1]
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
    if (isSessionCgroupPath(path)) { try { cleanupCgroupTree(path) } catch { /* best effort */ } }
  }
  process.exit(0)
})
`

let deadman: ChildProcess | null = null

function startDeadman(): ChildProcess | null {
  if (deadman !== null && deadman.exitCode === null && deadman.stdin?.writable === true) return deadman
  try {
    const child = spawn(process.execPath, ['-e', DEADMAN, new URL('./cgroup.js', import.meta.url).href, 'vajra-cgroup-reaper'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} })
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
  try { startDeadman()?.stdin?.write(line) } catch { /* the helper is a safety net for SIGKILL; normal teardown removes the cgroup itself */ }
}

/**
 * Have `path` removed if this process dies without removing it, and return the call that unregisters
 * it once the normal teardown has removed it. A path that is not a Vajra session cgroup is refused
 * silently (nothing is registered), so the helper can never be pointed at somebody else's cgroup.
 */
export function registerCgroupIfKilled(path: string): () => void {
  if (!isSessionCgroupPath(path)) return () => {}
  tellDeadman(`+${path}\n`)
  return () => tellDeadman(`-${path}\n`)
}

export interface CreatedCgroup {
  /** The host path of the session cgroup directory. */
  path: string
  /** Its leaf name (`vajra-<pid>-<hex>`). */
  name: string
  /** The delegated parent it was created under. */
  parentDir: string
  /** Remove the cgroup (retrying while processes leave it) and unregister the dead-man helper. Returns whether it is gone. */
  cleanup: () => boolean
}

function checkLimit(name: string, value: number | undefined, integer: boolean): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new CgroupError(`cgroup: the ${name} limit ${value} is not a positive ${integer ? 'whole number' : 'number'}`)
  }
}

/** Write one control file and read it back: a limit that did not take must refuse, not be assumed. */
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

/**
 * Create the session cgroup under a delegated parent and apply the session's effective limits to it:
 * `pids.max` from the process limit, `cpu.max` from the CPU limit in cores, and `memory.max` from the
 * memory limit together with `memory.swap.max` 0 (a hard cap, for the measured reasons in the module
 * note). Only the controllers the limits need are required of the parent. Any failure removes the
 * half-made directory and throws: the caller refuses to start, because a session that asked for kernel
 * limits it never got must not run as if it had them.
 */
export function createSessionCgroup(options: {
  parentDir: string
  limits: CgroupLimits
  fs?: CgroupFs
  mountPath?: string
  /** The leaf name to create; defaults to `vajra-<pid>-<random hex>`. A test seam. */
  leafName?: string
  /** Register the dead-man cleanup (the default); a test with a fake filesystem turns it off. */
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

  const name = options.leafName ?? `vajra-${process.pid}-${randomBytes(4).toString('hex')}`
  if (!SESSION_CGROUP_NAME.test(name)) throw new CgroupError(`cgroup: internal error: bad session cgroup name ${shown(name)}`)
  const path = join(parentDir, name)
  try {
    fs.mkdir(path)
  } catch (error) {
    throw new CgroupError(`cgroup: could not create a session cgroup under ${shown(parentDir)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const unregister = options.registerDeadMan === false ? () => {} : registerCgroupIfKilled(path)
  try {
    if (limits.maxProcesses !== undefined) applyAndVerify(fs, path, 'pids.max', `${limits.maxProcesses}`, 'the process limit')
    if (limits.maxCpuCores !== undefined) applyAndVerify(fs, path, 'cpu.max', cpuMaxValue(limits.maxCpuCores), 'the CPU limit')
    if (limits.maxMemoryBytes !== undefined) {
      applyAndVerify(fs, path, 'memory.max', `${limits.maxMemoryBytes}`, 'the memory limit')
      // Swap off, so anonymous memory cannot leave the cgroup and come back past the cap (module note).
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
    parentDir,
    cleanup: () => {
      const gone = cleanupCgroupTree(path, fs)
      unregister()
      return gone
    },
  }
}

/**
 * Join the session cgroup from inside the bubblewrap view, before Landlock and seccomp are applied:
 * write this process's pid (in its pid namespace) to the bound `cgroup.procs`, then confirm from
 * `/proc/self/cgroup` that the leaf name is really this process's cgroup — a write that silently went
 * elsewhere must refuse the start, not be assumed. Throws `CgroupError` on any failure.
 */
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
