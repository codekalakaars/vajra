import { spawn } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { resolveProcessLister, type ProcessListSource } from '../platform/processes.js'
import type { AggregateDiskAssessment } from './disk-aggregate.js'
import type { DiskGrowthPublisher } from './disk-registry.js'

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

/** The stopped session's record line: it names the total, the aggregate cap and how many live sessions contributed to it. */
function aggregateBreachMessage(assessment: AggregateDiskAssessment): string {
  return `the sessions together have written ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB across ${sessionCount(assessment.count)}; this session is the largest grower and is stopped`
}

/** The line a session that is not the actor records: the aggregate is over, another session is being stopped for it, and this one is left alone. */
function aggregateWarningMessage(assessment: AggregateDiskAssessment): string {
  return `disk growth across ${sessionCount(assessment.count)} is ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB; the largest-growing session is being stopped, and this session is left alone`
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

/** Bytes used under the paths, by `du` (apparent size is not what fills a disk; blocks are). */
export function diskUsage(paths: readonly string[]): Promise<number> {
  return new Promise(resolve => {
    if (paths.length === 0) { resolve(0); return }
    const child = spawn('du', ['-sk', '-x', '--', ...paths], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', () => {
      clearTimeout(timer)
      let kib = 0
      for (const line of out.split('\n')) {
        const value = Number(line.split('\t')[0])
        if (Number.isFinite(value)) kib += value
      }
      resolve(kib * 1024)
    })
    child.on('error', () => { clearTimeout(timer); resolve(0) })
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
   * has to write gigabytes to cross it.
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
}

/** How often the process tree is counted when no interval is asked for. */
export const PROCESS_POLL_MS = 2000
/** How often disk growth is measured when no interval is asked for; see `diskIntervalMs` for why it is longer. */
export const DISK_POLL_MS = 10000

/** Start watching. Returns a function that stops the watch; the first breach stops it too. */
export function startGuardrails(options: GuardrailOptions): () => void {
  const { limits } = options
  if (limits.maxProcesses === undefined && limits.maxDiskBytes === undefined) return () => { options.diskGrowth?.remove() }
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
      if (count > limits.maxProcesses) breach({ kind: 'processes', message: `the session has ${count} processes, over the limit of ${limits.maxProcesses}` })
    } finally {
      busyProcesses = false
    }
  }
  // The actor this session has already been warned about: one warning per episode, and a new
  // warning only when the actor changes (the previous actor was stopped and removed, and
  // another session is now the largest grower over the cap).
  let aggregateWarnedFor: number | null = null
  const tickDisk = async (): Promise<void> => {
    if (stopped || busyDisk || limits.maxDiskBytes === undefined) return
    busyDisk = true
    try {
      const used = await diskUsage(options.writableRoots)
      if (stopped) return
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
        breach({ kind: 'disk', message: `the session has written ${Math.round(growth / 1024 ** 2)} MiB, over the limit of ${Math.round(limits.maxDiskBytes / 1024 ** 2)} MiB` })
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
  const timers: ReturnType<typeof setInterval>[] = []
  if (limits.maxProcesses !== undefined) {
    const timer = setInterval(tickProcesses, processInterval)
    timer.unref()
    timers.push(timer)
    tickProcesses()
  }
  if (limits.maxDiskBytes !== undefined) {
    // Publish the zero-growth record at once when the baseline was measured before the command
    // started: the other sessions' aggregate bound includes this session's free space and cap
    // from its first moment, not only from its first disk tick a full interval later.
    if (baseline !== null) options.diskGrowth?.publish(0)
    const timer = setInterval(() => { void tickDisk() }, diskInterval)
    timer.unref()
    timers.push(timer)
    // With a pre-command baseline there is nothing to learn from an immediate `du` — the baseline
    // was measured moments ago — so the first disk check waits one disk interval. Without one, the
    // first poll is the baseline, exactly as before.
    if (baseline === null) void tickDisk()
  }
  // Removing the record here is the clean-end removal: the session has ended (or this watch
  // was never started), so its growth no longer counts against the aggregate. A breach does
  // not remove it early, because the other sessions still need to see, while this session is
  // being stopped, that it was the actor they were warned about.
  return () => { stopped = true; for (const timer of timers) clearInterval(timer); options.diskGrowth?.remove() }
}
