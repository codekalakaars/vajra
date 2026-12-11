import { spawn } from 'node:child_process'
import { readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveProcessLister, type ProcessListSource } from '../platform/processes.js'
import type { AggregateDiskAssessment } from './disk-aggregate.js'
import type { DiskGrowthPublisher } from './disk-registry.js'
import { parsePidsEvents } from './cgroup.js'

/**
 * Limits on a runaway session. Vajra decides what an agent may touch, not how much it may use; an
 * unattended agent that forks without end or fills the disk is still a problem, so two simple host-side
 * guardrails watch the session from outside it and stop it when a limit is crossed.
 *
 *  - processes: the number of processes in the session's tree (it needs no kernel feature, only the portable process list);
 *  - disk growth: bytes added under the writable roots since the session started, measured with `du`.
 *
 * The disk cap is on by default: `defaultDiskCapBytes` below sizes it from the free space on this
 * machine at session start, so one session's growth alone can never take more than half the free
 * space present at its start (and never less than 1 GiB of headroom to work). `maxProcesses` stays
 * opt-in: the overload guard's machine-wide process checks already cover processes, so a session
 * process limit is set only when the developer asks for one (flag or `limits` config). Either limit
 * can be turned off explicitly by setting the disk cap to 0 (see `guard/limits-policy.ts`). They
 * stop the session; they do not pretend to be a kernel limit. A process that forks faster than the
 * poll interval can overshoot before it is stopped, and a file written and deleted between polls is
 * not counted.
 *
 * The disk poll is adaptive and tripwired, because `du` over a huge tree costs real CPU every time it
 * runs: after a scan that took over 250 ms, the next scan waits fifty times as long (capped at two
 * minutes), and between scans a cheap `statfs` check on each writable root's filesystem runs about
 * once a second — when the free space there has fallen by a thresholded amount since the last scan,
 * a scan runs at once instead of waiting for the interval, so a fast filler is caught after writing
 * the threshold, not after a whole interval. A scan that fails or times out measures nothing (never a
 * guessed zero): it is skipped, the baseline and the last published growth stand, and the next scan
 * waits longer.
 *
 * Across sessions, capped sessions also publish their growth to a small registry in the state
 * directory (`disk-registry.ts`) and apply the aggregate rule in `disk-aggregate.ts`: when the
 * live sessions together pass the aggregate cap, the session with the largest growth is stopped
 * as a disk breach and every other live session is warned (recorded and shown by `vajra status`,
 * never printed over an agent's screen) but left running. A session with the cap off publishes
 * nothing and counts for nobody. This is still polling, now across sessions: one session's
 * growth is known to the others only at its last disk poll, and the actor acts at its own next
 * poll, so in the worst tick alignment the aggregate can overshoot its cap by what all live
 * sessions write within about two poll intervals. There is still no cgroup limit.
 */

/** The least headroom the built-in disk cap ever allows, so a session on a nearly full disk can still do small work. */
export const MIN_DEFAULT_DISK_CAP_BYTES = 1024 ** 3

/**
 * The built-in disk growth cap for a machine with `freeBytes` free at session start: half the free
 * space, floored at 1 GiB. The invariant is that one session's growth alone can never take more than
 * half the free space present at its start — and, on a tiny or full disk, never cap a session below
 * 1 GiB of growth to work with. A non-finite or negative sample is treated as no free space, which
 * still yields the 1 GiB floor.
 */
export function defaultDiskCapBytes(freeBytes: number): number {
  const free = Number.isFinite(freeBytes) && freeBytes > 0 ? freeBytes : 0
  return Math.max(MIN_DEFAULT_DISK_CAP_BYTES, Math.floor(free / 2))
}

/** Bytes free on the filesystem holding `path` (`bavail * bsize` from `statfs`), or 0 when it cannot be read. */
export function freeDiskBytes(path: string, statfs: typeof statfsSync = statfsSync): number {
  try {
    const stats = statfs(path)
    const free = stats.bavail * stats.bsize
    return Number.isFinite(free) && free > 0 ? free : 0
  } catch {
    return 0
  }
}

/** The built-in disk cap for the filesystem holding `path`; `sampler` stands in for reading the machine in tests. */
export function defaultDiskCapAt(path: string, sampler: (path: string) => number = freeDiskBytes): number {
  return defaultDiskCapBytes(sampler(path))
}

export interface Limits {
  maxProcesses?: number
  /** Bytes of growth under the writable roots. */
  maxDiskBytes?: number
}

/**
 * The limits the polling guardrails may act on, given that the kernel may already enforce a
 * process limit in the session cgroup (`kernelMaxProcesses`, the same effective number). The two
 * count differently — the poller counts host processes in the bubblewrap-rooted tree, `pids.max`
 * counts tasks inside the leaf, guard threads included — and they disagree about what crossing
 * means: the poller stops the whole session at once, the kernel refuses one fork with EAGAIN and
 * the session carries on. Running both at the same number would let the poller contradict the
 * kernel (stopping a session the kernel merely throttled), so when the kernel enforces the process
 * limit the poller's own process stop stands down and the kernel limit, the `pids.events` watcher
 * below and the overload guard are the process bounds. Disk is untouched either way.
 */
export function pollingLimits(limits: Limits, kernelMaxProcesses?: number): Limits {
  if (kernelMaxProcesses === undefined) return limits
  const { maxProcesses: _kernelEnforced, ...rest } = limits
  return rest
}

export interface Breach {
  kind: 'processes' | 'disk' | 'disk-aggregate'
  message: string
}

function mib(bytes: number): number {
  return Math.round(bytes / 1024 ** 2)
}

function sessionCount(count: number): string {
  return `${count} session${count === 1 ? '' : 's'}`
}

/** How a stopped session's developer raises the disk cap: the flag for one run, the `limits` key in either file (the user configuration is the floor a project file cannot loosen), and `0` for off. */
const DISK_RAISE_HINT = 'to allow more, raise --max-disk <size> for one run, or limits.maxDisk in your configuration or .vajra.json (0 turns the cap off)'
/** How a stopped session's developer raises the process limit: the flag for one run, or the `limits` key in either file. */
const PROCESS_RAISE_HINT = 'to allow more, raise --max-processes <n> for one run, or limits.maxProcesses in your configuration or .vajra.json'

/** The stopped session's record line: it names the total, the aggregate cap and how many live sessions contributed to it. */
function aggregateBreachMessage(assessment: AggregateDiskAssessment): string {
  return `the sessions together have written ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB across ${sessionCount(assessment.count)}; this session is the largest grower and is stopped; ${DISK_RAISE_HINT}`
}

/** The line a session that is not the actor records: the aggregate is over, another session is being stopped for it, and this one is left alone. */
function aggregateWarningMessage(assessment: AggregateDiskAssessment): string {
  return `disk growth across ${sessionCount(assessment.count)} is ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB; the largest-growing session is being stopped, and this session is left alone; if this total is expected, raise --max-disk or limits.maxDisk in your configuration`
}

const UNITS: Record<string, number> = { b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4 }

/** `500M`, `2G`, `1.5g`, `1048576` (bytes). Throws on anything else. */
export function parseSize(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]{0,2})$/.exec(text.trim())
  const unit = match?.[2]?.toLowerCase() ?? ''
  if (match === null || (unit !== '' && UNITS[unit] === undefined)) throw new Error(`"${text}" is not a size; use a number of bytes or a number with K, M, G or T (for example 2G)`)
  const bytes = Math.floor(Number(match[1]) * (unit === '' ? 1 : UNITS[unit] as number))
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error(`"${text}" is not a positive size`)
  return bytes
}

export function parseCount(text: string, what: string): number {
  if (!/^\d+$/.test(text.trim()) || Number(text) < 1) throw new Error(`${what} must be a whole number of at least 1`)
  return Number(text)
}

/** How many processes are in the tree rooted at `rootPid`, the root included; 0 when it is gone. A `/proc` directory, a fixed table, or a lister may be supplied instead of reading the machine. */
export function countTree(rootPid: number, source?: ProcessListSource): number {
  const all = resolveProcessLister(source)()
  if (!all.some(proc => proc.pid === rootPid)) return 0
  const children = new Map<number, number[]>()
  for (const proc of all) {
    const list = children.get(proc.ppid)
    if (list === undefined) children.set(proc.ppid, [proc.pid])
    else list.push(proc.pid)
  }
  let count = 0
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop() as number
    count++
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return count
}

/** How long one `du` scan may run before it is abandoned and measured as nothing (null), never as a partial sum. */
export const DISK_SCAN_TIMEOUT_MS = 30_000
/** A scan slower than this makes the next disk poll wait longer (see `startGuardrails`): below it, `du` is spawn overhead on a tree too small to matter. */
export const DISK_SCAN_ADAPT_ABOVE_MS = 250
/** The longest wait between disk scans, however slow the last scan was: the cap must still be checked eventually. */
export const DISK_POLL_MAX_MS = 120_000

/**
 * Bytes used under the paths, by `du` (apparent size is not what fills a disk; blocks are), or null
 * when nothing was measured: `du` could not start or did not finish within
 * `DISK_SCAN_TIMEOUT_MS`. Null is never a guess of zero — a zero here would poison a baseline and
 * then look like a breach at the next good scan, or hide a real one at every scan after it.
 */
export function diskUsage(paths: readonly string[], timeoutMs: number = DISK_SCAN_TIMEOUT_MS): Promise<number | null> {
  return new Promise(resolve => {
    if (paths.length === 0) { resolve(0); return }
    const child = spawn('du', ['-sk', '-x', '--', ...paths], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    let timedOut = false
    child.stdout.on('data', chunk => { out += String(chunk) })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.on('close', () => {
      clearTimeout(timer)
      if (timedOut) { resolve(null); return }
      let kib = 0
      for (const line of out.split('\n')) {
        const value = Number(line.split('\t')[0])
        if (Number.isFinite(value)) kib += value
      }
      resolve(kib * 1024)
    })
    child.on('error', () => { clearTimeout(timer); resolve(null) })
  })
}

export interface GuardrailOptions {
  rootPid: number
  limits: Limits
  /** Directories the session can write: the project and its tool cache. */
  writableRoots: readonly string[]
  onBreach: (breach: Breach) => void
  /** Process poll interval in ms (default 2000). When given without `diskIntervalMs`, it sets both polls, as before. */
  intervalMs?: number
  /**
   * Disk poll interval in ms (default 10000): `du` walks the whole writable tree, and filling a
   * disk takes far longer than forking past a process limit, so disk growth is polled less often
   * than processes. Measured on this machine: `du -sk` took under 10 ms on this repository, about
   * 30–60 ms on a synthetic 20,000-file tree, and about 130 ms (460 ms cold) on a 168 MiB tree —
   * every 2 s that would be a few percent of a core on a large project for the whole session,
   * every 10 s well under one percent, while a session filling the default (half-free) cap still
   * has to write gigabytes to cross it. This interval is the floor, not the whole story: a scan
   * slower than `DISK_SCAN_ADAPT_ABOVE_MS` stretches the next wait to fifty times its cost (at most
   * `DISK_POLL_MAX_MS`), and a `statfs` tripwire between scans runs one early when free space falls
   * fast — see `startGuardrails`.
   */
  diskIntervalMs?: number
  /**
   * Bytes used under the writable roots as measured before the confined command started. When
   * supplied, growth written in the first seconds counts (the launch path measures it just before
   * spawning). When omitted, the first disk poll is the baseline, as before.
   */
  diskBaselineBytes?: number
  /**
   * The disk-growth registry publisher for this session (see `disk-registry.ts`), supplied only
   * when the disk cap is active: a session with the cap off neither publishes nor counts. The
   * watch publishes this session's growth on each disk tick, assesses the live records under
   * the aggregate rule, and removes the record when the watch stops (the session ended).
   */
  diskGrowth?: DiskGrowthPublisher
  /**
   * The aggregate cap is over but another session is the one being stopped: called once per
   * episode with the warning to record, and with null when the aggregate is back under its cap.
   * The caller records it and shows it by `vajra status`; it is never a breach and never stops
   * this session.
   */
  onAggregateWarning?: (warning: string | null) => void
  /**
   * The session cgroup (host path) whose `pids.max` the kernel is enforcing, when one is active:
   * the process poll also reads its `pids.events` and calls `onHit` when the `max` counter rises
   * (a fork inside the session was refused with EAGAIN). The counter starts at 0 for a fresh
   * cgroup, so any rise is this session's. Reading it here only reports; it never stops anything.
   */
  cgroupPids?: { path: string; onHit: (events: number) => void }
}

/** How often the process tree is counted when no interval is asked for. */
export const PROCESS_POLL_MS = 2000
/** How often disk growth is measured when no interval is asked for; see `diskIntervalMs` for why it is longer. */
export const DISK_POLL_MS = 10000

/**
 * The wait before the next disk scan, given the base interval and how long the last scan took: the
 * base interval, unless the scan was slow (`DISK_SCAN_ADAPT_ABOVE_MS`), in which case fifty times
 * its cost — about two percent of a core spent scanning, however big the tree — capped at
 * `DISK_POLL_MAX_MS` so a timed-out scan waits longest without silencing the cap for good.
 */
export function diskPollDelayMs(baseMs: number, lastScanMs: number): number {
  if (lastScanMs <= DISK_SCAN_ADAPT_ABOVE_MS) return baseMs
  return Math.min(DISK_POLL_MAX_MS, Math.max(baseMs, Math.round(lastScanMs * 50)))
}

/** Start watching. Returns a function that stops the watch; the first breach stops it too. */
export function startGuardrails(options: GuardrailOptions): () => void {
  const { limits } = options
  if (limits.maxProcesses === undefined && limits.maxDiskBytes === undefined && options.cgroupPids === undefined) return () => { options.diskGrowth?.remove() }
  const processInterval = options.intervalMs ?? PROCESS_POLL_MS
  const diskInterval = options.diskIntervalMs ?? options.intervalMs ?? DISK_POLL_MS
  let stopped = false
  let busyProcesses = false
  let busyDisk = false
  let baseline: number | null = options.diskBaselineBytes ?? null

  const breach = (next: Breach): void => {
    stopped = true
    options.onBreach(next)
  }
  const tickProcesses = (): void => {
    if (stopped || busyProcesses || limits.maxProcesses === undefined) return
    busyProcesses = true
    try {
      const count = countTree(options.rootPid)
      if (count > limits.maxProcesses) breach({ kind: 'processes', message: `the session has ${count} processes, over the limit of ${limits.maxProcesses}; ${PROCESS_RAISE_HINT}` })
    } finally {
      busyProcesses = false
    }
  }
  // The actor this session has already been warned about: one warning per episode, and a new
  // warning only when the actor changes (the previous actor was stopped and removed, and
  // another session is now the largest grower over the cap).
  let aggregateWarnedFor: number | null = null
  // How the last disk scan went, and the free space on each writable root's filesystem when it
  // ended: the next poll waits longer after a slow scan, and the tripwire below compares today's
  // free space against this reference to spot a fast filler between scans.
  let lastScanMs = 0
  let lastScanEndedAt = 0
  const freeReference = new Map<string, number>()
  const snapshotFree = (): void => {
    freeReference.clear()
    for (const root of options.writableRoots) freeReference.set(root, freeDiskBytes(root))
  }
  if (limits.maxDiskBytes !== undefined) snapshotFree()
  // A free-space fall of this much since the last scan earns an immediate scan: a thresholded
  // slice of the cap (never below 32 MiB of real writing, never above 512 MiB of waiting).
  const tripThresholdBytes = limits.maxDiskBytes === undefined
    ? Number.POSITIVE_INFINITY
    : Math.min(512 * 1024 ** 2, Math.max(32 * 1024 ** 2, Math.floor(limits.maxDiskBytes / 8)))
  const tickDisk = async (): Promise<void> => {
    if (stopped || busyDisk || limits.maxDiskBytes === undefined) return
    busyDisk = true
    try {
      const scanStartedAt = Date.now()
      const used = await diskUsage(options.writableRoots)
      lastScanMs = Date.now() - scanStartedAt
      lastScanEndedAt = Date.now()
      snapshotFree()
      if (stopped) return
      // Nothing was measured (`du` failed or timed out): the baseline and the last published
      // growth stand, and the next scan — which the schedule below waits longer for, because this
      // one earned it — measures again. Guessing here would invent or erase growth.
      if (used === null) return
      if (baseline === null) {
        baseline = used
        // Growth is zero by construction, and publishing it now puts this session where the
        // other sessions can count it even before its first measured tick.
        options.diskGrowth?.publish(0)
        return
      }
      const growth = used - baseline
      // This session's own cap first, exactly as before: a session past its own limit is
      // stopped for that, and the aggregate only decides between sessions still under theirs.
      if (growth > limits.maxDiskBytes) {
        breach({ kind: 'disk', message: `the session has written ${Math.round(growth / 1024 ** 2)} MiB, over the limit of ${Math.round(limits.maxDiskBytes / 1024 ** 2)} MiB; ${DISK_RAISE_HINT}` })
        return
      }
      if (options.diskGrowth === undefined) return
      // Publish before assessing, so this tick's own growth is the freshest value in the
      // registry every other monitor reads; a monitor that assessed its stale record could
      // pick a different actor than the one this snapshot picks.
      options.diskGrowth.publish(Math.max(0, growth))
      const assessment = options.diskGrowth.assess()
      if (assessment.breached && assessment.actorPid === options.diskGrowth.pid) {
        breach({ kind: 'disk-aggregate', message: aggregateBreachMessage(assessment) })
        return
      }
      if (assessment.breached) {
        if (aggregateWarnedFor !== assessment.actorPid) {
          aggregateWarnedFor = assessment.actorPid
          options.onAggregateWarning?.(aggregateWarningMessage(assessment))
        }
      } else if (aggregateWarnedFor !== null) {
        aggregateWarnedFor = null
        options.onAggregateWarning?.(null)
      }
    } finally {
      busyDisk = false
    }
  }
  // The next disk scan waits the base interval, or fifty times as long as the last scan took
  // (capped): a scan over a 150,000-file tree measured at a few hundred milliseconds then costs
  // about two percent of a core instead of three or four, and a scan that timed out at thirty
  // seconds waits the full cap instead of owning a fifth of the machine. Fast scans are untouched.
  const nextDiskDelay = (): number => diskPollDelayMs(diskInterval, lastScanMs)
  let diskTimer: ReturnType<typeof setTimeout> | undefined
  let tripTimer: ReturnType<typeof setInterval> | undefined
  const scheduleDisk = (delay: number): void => {
    if (stopped) return
    diskTimer = setTimeout(() => { void runDiskTick() }, delay)
    diskTimer.unref()
  }
  const runDiskTick = async (): Promise<void> => {
    await tickDisk()
    scheduleDisk(nextDiskDelay())
  }
  // The tripwire: `statfs` is a microsecond where `du` is a tree walk, so between scans this
  // asks whether a writable root's filesystem has lost a thresholded slice of its free space
  // since the last scan; if so, a scan runs now. Attribution still comes from `du` — a fall other
  // writers caused earns a scan, never a breach — and a slow scan earns a quiet spell scaled to
  // its cost, so churn on a shared filesystem cannot keep scans running back to back.
  const tickTripwire = (): void => {
    if (stopped || busyDisk || limits.maxDiskBytes === undefined) return
    if (lastScanEndedAt > 0 && Date.now() - lastScanEndedAt < Math.max(1000, lastScanMs * 10)) return
    for (const root of options.writableRoots) {
      const reference = freeReference.get(root)
      if (reference === undefined) continue
      if (reference - freeDiskBytes(root) >= tripThresholdBytes) {
        snapshotFree()
        void tickDisk()
        return
      }
    }
  }
  const timers: ReturnType<typeof setInterval>[] = []
  if (limits.maxProcesses !== undefined) {
    const timer = setInterval(tickProcesses, processInterval)
    timer.unref()
    timers.push(timer)
    tickProcesses()
  }
  if (options.cgroupPids !== undefined) {
    // Report only: a rise in the fresh cgroup's `max` counter means the kernel refused a fork.
    // A short session can hit the limit and end between polls; the launch reads the counter one
    // last time before removing the cgroup, so a missed rise here is still caught there.
    const { path, onHit } = options.cgroupPids
    let lastMax = 0
    const tickCgroupPids = (): void => {
      if (stopped) return
      let events: number | null
      try { events = parsePidsEvents(readFileSync(join(path, 'pids.events'), 'utf-8')) } catch { return }
      if (events !== null && events > lastMax) {
        lastMax = events
        onHit(events)
      }
    }
    const timer = setInterval(tickCgroupPids, processInterval)
    timer.unref()
    timers.push(timer)
    tickCgroupPids()
  }
  if (limits.maxDiskBytes !== undefined) {
    // Publish the zero-growth record at once when the baseline was measured before the command
    // started: the other sessions' aggregate bound includes this session's free space and cap
    // from its first moment, not only from its first disk tick a full interval later.
    if (baseline !== null) options.diskGrowth?.publish(0)
    tripTimer = setInterval(tickTripwire, Math.min(1000, Math.max(100, Math.floor(diskInterval / 10))))
    tripTimer.unref()
    // With a pre-command baseline there is nothing to learn from an immediate `du` — the baseline
    // was measured moments ago — so the first disk check waits one disk interval. Without one, the
    // first poll is the baseline, exactly as before.
    if (baseline === null) void runDiskTick()
    else scheduleDisk(diskInterval)
  }
  // Removing the record here is the clean-end removal: the session has ended (or this watch
  // was never started), so its growth no longer counts against the aggregate. A breach does
  // not remove it early, because the other sessions still need to see, while this session is
  // being stopped, that it was the actor they were warned about.
  return () => {
    stopped = true
    for (const timer of timers) clearInterval(timer)
    if (diskTimer !== undefined) clearTimeout(diskTimer)
    if (tripTimer !== undefined) clearInterval(tripTimer)
    options.diskGrowth?.remove()
  }
}
