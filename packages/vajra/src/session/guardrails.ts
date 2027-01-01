import { hostCommand, hostEnvironment } from '../guard/host-program.js'
import { spawn } from 'node:child_process'
import { readFileSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveProcessLister, type ProcessListSource } from '../platform/processes.js'
import type { AggregateDiskAssessment } from './disk-aggregate.js'
import type { DiskGrowthPublisher } from './disk-registry.js'
import { parsePidsEvents } from './cgroup.js'

export const MIN_DEFAULT_DISK_CAP_BYTES = 1024 ** 3

export function defaultDiskCapBytes(freeBytes: number): number {
  const free = Number.isFinite(freeBytes) && freeBytes > 0 ? freeBytes : 0
  return Math.max(MIN_DEFAULT_DISK_CAP_BYTES, Math.floor(free / 2))
}

export function freeDiskBytes(path: string, statfs: typeof statfsSync = statfsSync): number {
  try {
    const stats = statfs(path)
    const free = stats.bavail * stats.bsize
    return Number.isFinite(free) && free > 0 ? free : 0
  } catch {
    return 0
  }
}

export function defaultDiskCapAt(path: string, sampler: (path: string) => number = freeDiskBytes): number {
  return defaultDiskCapBytes(sampler(path))
}

export interface Limits {
  maxProcesses?: number
  maxDiskBytes?: number
}

// When the kernel enforces the process limit, the poller's own process stop stands down: stopping a session the kernel merely throttled (fork refused EAGAIN, session carries on) would contradict the kernel.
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

const DISK_RAISE_HINT = 'to allow more, raise --max-disk <size> for one run, or limits.maxDisk in your configuration or an explicit --policy file (0 turns the cap off)'
const PROCESS_RAISE_HINT = 'to allow more, raise --max-processes <n> for one run, or limits.maxProcesses in your configuration or an explicit --policy file'

function aggregateBreachMessage(assessment: AggregateDiskAssessment): string {
  return `the sessions together have written ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB across ${sessionCount(assessment.count)}; this session is the largest grower and is stopped; ${DISK_RAISE_HINT}`
}

function aggregateWarningMessage(assessment: AggregateDiskAssessment): string {
  return `disk growth across ${sessionCount(assessment.count)} is ${mib(assessment.totalGrowthBytes)} MiB, over the aggregate disk-growth limit of ${mib(assessment.capBytes ?? 0)} MiB; the largest-growing session is being stopped, and this session is left alone; if this total is expected, raise --max-disk or limits.maxDisk in your configuration`
}

const UNITS: Record<string, number> = { b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4 }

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

export const DISK_SCAN_TIMEOUT_MS = 30_000
export const DISK_SCAN_ADAPT_ABOVE_MS = 250
export const DISK_POLL_MAX_MS = 120_000

export interface DiskScan {
  bytes: number
  // A folder could not be looked into, so what is in it is not in `bytes`. The session can close a folder itself after writing to it.
  closed: boolean
}

// A failed/timed-out scan measures nothing (null), never a guessed zero: a zero would poison the baseline and then look like a breach at the next good scan, or hide a real one.
export function scanDisk(paths: readonly string[], timeoutMs: number = DISK_SCAN_TIMEOUT_MS): Promise<DiskScan | null> {
  return new Promise(resolve => {
    if (paths.length === 0) { resolve({ bytes: 0, closed: false }); return }
    const child = spawn(hostCommand('du'), ['-sk', '-x', '--', ...paths], { env: { ...hostEnvironment(), LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let closed = false
    let tail = ''
    let timedOut = false
    child.stdout.on('data', chunk => { out += String(chunk) })
    // Not the exit status: a file that goes away during the scan is an error for du too. A file name that holds these words only makes the count stricter.
    child.stderr.on('data', chunk => {
      const text = tail + String(chunk)
      closed ||= text.includes(DENIED)
      tail = text.slice(-DENIED.length)
    })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.on('close', () => {
      clearTimeout(timer)
      if (timedOut) { resolve(null); return }
      let kib = 0
      for (const line of out.split('\n')) {
        const value = Number(line.split('\t')[0])
        if (Number.isFinite(value)) kib += value
      }
      resolve({ bytes: kib * 1024, closed })
    })
    child.on('error', () => { clearTimeout(timer); resolve(null) })
  })
}

const DENIED = ': Permission denied'

export async function diskUsage(paths: readonly string[], timeoutMs: number = DISK_SCAN_TIMEOUT_MS): Promise<number | null> {
  return (await scanDisk(paths, timeoutMs))?.bytes ?? null
}

// The free space of each filesystem these folders are on, by one of its folders.
function freeByFilesystem(roots: readonly string[]): Map<number, { root: string; free: number }> {
  const found = new Map<number, { root: string; free: number }>()
  for (const root of roots) {
    const device = statSync(root, { throwIfNoEntry: false })?.dev
    if (device !== undefined && !found.has(device)) found.set(device, { root, free: freeDiskBytes(root) })
  }
  return found
}

export interface GuardrailOptions {
  rootPid: number
  limits: Limits
  writableRoots: readonly string[]
  onBreach: (breach: Breach) => void
  intervalMs?: number
  diskIntervalMs?: number
  diskBaselineBytes?: number
  diskGrowth?: DiskGrowthPublisher
  onAggregateWarning?: (warning: string | null) => void
  cgroupPids?: { path: string; onHit: (events: number) => void }
}

export const PROCESS_POLL_MS = 2000
export const DISK_POLL_MS = 10000

export function diskPollDelayMs(baseMs: number, lastScanMs: number): number {
  if (lastScanMs <= DISK_SCAN_ADAPT_ABOVE_MS) return baseMs
  return Math.min(DISK_POLL_MAX_MS, Math.max(baseMs, Math.round(lastScanMs * 50)))
}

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
  let aggregateWarnedFor: number | null = null
  let lastScanMs = 0
  let lastScanEndedAt = 0
  const freeReference = new Map<string, number>()
  const snapshotFree = (): void => {
    freeReference.clear()
    for (const root of options.writableRoots) freeReference.set(root, freeDiskBytes(root))
  }
  if (limits.maxDiskBytes !== undefined) snapshotFree()
  const freeAtStart = limits.maxDiskBytes === undefined ? new Map<number, { root: string; free: number }>() : freeByFilesystem(options.writableRoots)
  const freeSpaceLost = (): number => [...freeAtStart.values()].reduce((sum, { root, free }) => sum + Math.max(0, free - freeDiskBytes(root)), 0)
  const tripThresholdBytes = limits.maxDiskBytes === undefined
    ? Number.POSITIVE_INFINITY
    : Math.min(512 * 1024 ** 2, Math.max(32 * 1024 ** 2, Math.floor(limits.maxDiskBytes / 8)))
  const tickDisk = async (): Promise<void> => {
    if (stopped || busyDisk || limits.maxDiskBytes === undefined) return
    busyDisk = true
    try {
      const scanStartedAt = Date.now()
      const scan = await scanDisk(options.writableRoots)
      lastScanMs = Date.now() - scanStartedAt
      lastScanEndedAt = Date.now()
      snapshotFree()
      if (stopped) return
      if (scan === null) return
      const used = scan.bytes
      if (baseline === null) {
        baseline = used
        options.diskGrowth?.publish(0)
        return
      }
      const growth = used - baseline
      if (growth > limits.maxDiskBytes) {
        breach({ kind: 'disk', message: `the session has written ${Math.round(growth / 1024 ** 2)} MiB, over the limit of ${Math.round(limits.maxDiskBytes / 1024 ** 2)} MiB; ${DISK_RAISE_HINT}` })
        return
      }
      // What was written into a closed folder shows only in the free space, which other programs use up too. So that counts only while there is such a folder.
      const lost = scan.closed ? freeSpaceLost() : 0
      if (lost > limits.maxDiskBytes) {
        breach({ kind: 'disk', message: `${mib(lost)} MiB of disk space went since the session started, over its limit of ${mib(limits.maxDiskBytes)} MiB, and a folder it can write to cannot be looked into, so the session may have used it; ${DISK_RAISE_HINT}` })
        return
      }
      if (options.diskGrowth === undefined) return
      // Publish before assessing, so this tick's own growth is the freshest value in the registry every other monitor reads.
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
    if (baseline !== null) options.diskGrowth?.publish(0)
    tripTimer = setInterval(tickTripwire, Math.min(1000, Math.max(100, Math.floor(diskInterval / 10))))
    tripTimer.unref()
    if (baseline === null) void runDiskTick()
    else scheduleDisk(diskInterval)
  }
  return () => {
    stopped = true
    for (const timer of timers) clearInterval(timer)
    if (diskTimer !== undefined) clearTimeout(diskTimer)
    if (tripTimer !== undefined) clearInterval(tripTimer)
    options.diskGrowth?.remove()
  }
}
