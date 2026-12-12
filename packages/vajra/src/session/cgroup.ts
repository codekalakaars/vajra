import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_LIMITS } from './overload.js'

/**
 * Optional kernel enforcement of a session's own resource limits with cgroup2.
 *
 * The polling overload guard and the process/disk guardrails stay the default and the fallback (see
 * `overload.ts` and `guardrails.ts`): they watch from the host and act after a grace period. This module
 * ADDS a kernel layer that is automatic where the machine allows it (`resolveSessionCgroup`, mode
 * `auto`, the CLI default): the probe the doctor row already runs finds a delegated, writable,
 * user-owned cgroup2 subtree with the needed controllers enabled for children, and the outer process
 * creates one child cgroup there. When no such subtree exists the session runs exactly as it would
 * without cgroups, with the polling guards, and the reason is recorded where `vajra status` and
 * `vajra doctor` read it. `--cgroup-dir <path>` (mode `explicit`) keeps the older strict behaviour —
 * the named parent, and a refusal (125) when it cannot be used — and `--no-cgroup` (mode `off`) turns
 * the automatic layer off. The outer process creates one child
 * cgroup under the parent, writes the effective limits into it (`pids.max`
 * from the process limit, `cpu.max` from the CPU limit in cores, `memory.max` — with `memory.swap.max`
 * 0, so anonymous memory cannot swap past the cap — from the memory limit), binds that one directory
 * into the bubblewrap view, and the inner process joins it (by writing its own pid to `cgroup.procs`)
 * before Landlock is applied, so the confined command and everything it forks start inside it. Disk has
 * no cgroup equivalent here: `io.max` is per-device read/write bandwidth, not a growth cap, so the
 * polling disk guardrail remains the only disk bound.
 *
 * A cgroup that was explicitly asked for (`--cgroup-dir`) but cannot be applied is a refusal (the
 * caller maps it to exit 125), never a quieter session without it: that is the same rule every other
 * guard here follows. The automatic mode is the deliberate exception: it is best effort, because the
 * polling guards are the documented fallback, so a probe or creation failure there degrades to them
 * with the reason recorded, never to a start refusal. Creation in both modes stays inside the
 * discovered or named parent: the parent and the finished leaf are resolved to real paths and must
 * still sit under the cgroup2 mount (and the leaf directly under the parent's real path), so a
 * symlink or `..` spelling cannot place a session cgroup anywhere unexpected.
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
  /** The path with every symlink component resolved, or null when it cannot be resolved (missing). */
  realpath(path: string): string | null
  /** The uid owning `path`, or null when it cannot be read. */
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

/**
 * The built-in process cap written to `pids.max` when a session cgroup is active and the developer
 * set no process limit of their own: the overload guard's hard process threshold (3000), scaled up
 * on machines with more cores because legitimate parallelism (build jobs, test shards, language
 * servers) scales with cores — 250 tasks per core. Measured on a 12-core machine (see
 * docs/overload.md): `make -j12`, cargo, `node --test` at concurrency 16 and `go test` peaked at
 * 25-33 processes and at most about 135 tasks, so 3000 tasks is more than twenty times the observed
 * legitimate peak while still bounding a fork flood in the kernel, at once, instead of at the next
 * two-second poll. The developer replaces it with `--max-processes` / `limits.maxProcesses`, and `0`
 * turns this kernel process limit off (see `resolveSessionCgroup` and docs/overload.md).
 */
export function defaultProcessCapTasks(cores: number): number {
  const usable = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1
  return Math.max(DEFAULT_LIMITS.processesHard, 250 * usable)
}

/** The `max` counter from `pids.events` content (`max 3`), or null when it cannot be read. */
export function parsePidsEvents(content: string | null): number | null {
  if (content === null) return null
  const match = /^max\s+(\d+)\s*$/m.exec(content)
  if (match === null) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

/**
 * The one line recorded (and summarised at the end) when the kernel process limit actually refused
 * a fork inside the session: the outer process learns it from the session cgroup's `pids.events`
 * `max` counter, which the kernel increments on every refusal. It names the setting that owns the
 * number, so the remedy is one paste away.
 */
export function cgroupLimitHitText(limits: { maxProcesses: number; source: 'user' | 'built-in default' }): string {
  const where = limits.source === 'user'
    ? 'your --max-processes / limits.maxProcesses limit'
    : 'the built-in auto default (raise it with --max-processes <n> or limits.maxProcesses)'
  return `kernel process limit hit: forks inside the session failed with EAGAIN at pids.max ${limits.maxProcesses} (${where}); the kernel refuses new tasks there but does not stop the session; to allow more, raise --max-processes <n> for one run or limits.maxProcesses in your configuration or .vajra.json (0 disables the kernel process limit)`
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
  /** Desired controllers `parentDir` does not enable for children. */
  missingControllers: string[]
  /** The controllers this probe was asked to judge (all three by default; a session asks only for the ones its limits need). */
  neededControllers: string[]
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
  /** The controllers a usable parent must enable for children (default: cpu, memory and pids). A session asks only for the ones its effective limits need, so a pids-only default does not require memory delegation. */
  neededControllers?: readonly string[]
  /**
   * Automatic discovery only: a usable parent must also be owned by this user (`uid`, defaulting to
   * this process's uid). The walk from the own cgroup upward stops being "the user's subtree" above
   * the user slice, and auto mode must never create a cgroup in a directory somebody else owns just
   * because it happens to be writable. An explicitly named `--cgroup-dir` is not judged this way:
   * the developer named that exact directory.
   */
  requireUserOwned?: boolean
  /** The uid `requireUserOwned` judges against (a test seam). */
  uid?: number
}

function isUnderMount(path: string, mount: string): boolean {
  return path === mount || path.startsWith(`${mount}/`)
}

/** What one candidate parent offers: whether a child there would get each needed controller, and why not when it would not. */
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
  // Judge the directory the kernel would really use, not its spelling: a symlink component that
  // resolves outside the mount must not become a place Vajra creates cgroups, however it is spelled.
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
  // The reason names the first blocker (the own cgroup's), unless a higher ancestor was refused for
  // ownership: that is the blocker a person can fix, and burying it behind the own cgroup's
  // (expected) "enables nothing" would send them to the wrong place.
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

/** The helper's reading/cleanup logic, run by the reparented second stage (and, if that cannot start, by the first stage itself). The `url` of this module's build arrives as the parameter. */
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

/**
 * Stage one, this process's direct child. It spawns stage two through a `/bin/sh` intermediate
 * that backgrounds it (inheriting a dup of the pipe as stdin) and exits at once, so stage two is
 * reparented out of this process's tree (to init/a subreaper) within moments of starting: a host
 * that stops a session by killing its whole process tree — every descendant, deepest first —
 * cannot find stage two by ancestry and kill it before it can clean up, which is exactly the
 * sweep a session-tree teardown (and real session-tree kills) perform. Two details make the pipe
 * survive the intermediate's exit: stage one stays alive (Node closes this process's stdin
 * stream when its direct child exits — measured), never reading stdin itself, only watching for
 * this process's death via its parent pid; and the shell saves fd 0 to fd 3 before backgrounding,
 * because a shell otherwise redirects a background command's stdin from /dev/null (measured).
 * Anything written before stage two starts reading waits in the pipe buffer. If the intermediate
 * cannot start, stage one runs the body itself, in-tree, exactly as the helper originally did.
 */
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
  /** Remove the cgroup (retrying while processes leave it) and, once it is gone, unregister the dead-man helper. Returns whether it is gone. */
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
  // Containment, judged on resolved paths: the directory actually created must sit directly under
  // the parent's real path, itself still under the mount's real path. The leaf name is generated
  // here (and shape-checked below), so no spelling of it can climb out; a symlinked parent
  // component is the remaining escape route, and it closes here, before anything is made.
  const mountReal = fs.realpath(mountPath) ?? mountPath
  const parentReal = fs.realpath(parentDir)
  if (parentReal === null || !isUnderMount(parentReal, mountReal)) {
    throw new CgroupError(`cgroup: cannot create a session cgroup under ${shown(parentDir)}: it resolves to ${parentReal === null ? 'nothing readable' : shown(parentReal)}, outside the cgroup2 mount at ${shown(mountPath)}; refusing to create a cgroup outside the mount`)
  }

  const name = options.leafName ?? `vajra-${process.pid}-${randomBytes(4).toString('hex')}`
  if (!SESSION_CGROUP_NAME.test(name)) throw new CgroupError(`cgroup: internal error: bad session cgroup name ${shown(name)}`)
  const path = join(parentReal, name)
  try {
    fs.mkdir(path)
  } catch (error) {
    throw new CgroupError(`cgroup: could not create a session cgroup under ${shown(parentDir)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const leafReal = fs.realpath(path)
  if (leafReal !== path || !isUnderMount(path, mountReal)) {
    cleanupCgroupTree(path, fs)
    throw new CgroupError(`cgroup: the session cgroup created under ${shown(parentDir)} resolves to ${leafReal === null ? 'nothing readable' : shown(leafReal)}, not ${shown(path)} under the cgroup2 mount; refusing to use it`)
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
    parentDir: parentReal,
    cleanup: () => {
      const gone = cleanupCgroupTree(path, fs)
      // Unregister only once the directory is actually gone: if this cleanup ran out of retries
      // while confined processes were still dying (a loaded machine's namespace teardown can
      // outlast the retry window), the dead-man helper must keep the path and retry at this
      // process's death — unregistering here would take the path off its list and leak the leaf.
      if (gone) unregister()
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

/** How a session's kernel limits are decided: discovered automatically (the CLI default), a named parent, or off. */
export type CgroupMode = 'auto' | 'explicit' | 'off'

export interface SessionCgroupResolution {
  mode: CgroupMode
  /** Whether a session cgroup was created and configured. */
  active: boolean
  /** The parent the cgroup was (or would be) created under: the discovered one for `auto`, the named one for `explicit`. */
  parentDir: string | null
  /** The created cgroup, when active. Its cleanup is the caller's (the launch removes it on every exit path). */
  created?: CreatedCgroup
  /** Why no cgroup is active, one line, when `active` is false. */
  reason: string | null
  /** The probe behind the decision, for the record and `vajra doctor`. */
  probe: CgroupProbe
}

/** What an `auto` session that could not use the kernel still needs to hear: why not, and the fix. */
export const AUTO_CGROUP_FIX = 'delegate a writable cgroup2 slice to this user (a systemd user session usually does; `vajra doctor` shows the Cgroups row) or name one with --cgroup-dir'

/**
 * Decide and, where agreed, create one session's cgroup:
 *
 *  - `explicit` (`--cgroup-dir <path>`): create under the named parent, and throw `CgroupError` on
 *    any failure, exactly as before — the caller refuses to start (125). The strictness is the
 *    point: the developer asked for this named parent by name.
 *  - `off` (`--no-cgroup`): create nothing, touch nothing.
 *  - `auto` (the CLI default): probe for a delegated, writable, user-owned parent enabling the
 *    controllers these limits need (`requireUserOwned`, ancestors of this process's own cgroup —
 *    on a systemd session, its user slice subtree). When none exists, or creation fails, return
 *    inactive with the reason instead of throwing: the session runs on the polling guards, which
 *    are the documented fallback, and the reason is recorded (activity record, `vajra status`,
 *    `vajra doctor`) rather than printed over a running agent. A session with no kernel limits to
 *    enforce at all (every limit off, e.g. the process limit disabled with `0`) is inactive too,
 *    with that as its reason: making an uncapped cgroup would only add a directory to clean up.
 */
export function resolveSessionCgroup(options: {
  mode: CgroupMode
  /** The named parent, required for `explicit`. */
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
