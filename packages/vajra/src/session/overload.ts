/**
 * Overload protection: warn when a session, or the machine because of it, crosses a limit, and stop what is causing it
 * when the overload is not handled for long.
 *
 * Vajra decides what an agent may touch, not how much it may use. An unattended agent, or several sessions together, can
 * fork without end, fill memory or keep every core busy until the developer's machine is unusable. The guard watches from
 * outside the session, on the host, and works in three stages that never surprise a normal busy build:
 *
 *  1. warn: a soft limit is crossed. One warning per episode, recorded in the activity record and shown on the control
 *     page, the dashboard and in `vajra status`; never printed onto a terminal an agent is drawing on.
 *  2. act: a hard limit has held for the grace period and this session is a main cause. The heaviest branch of the
 *     session's process tree is stopped (SIGTERM, then SIGKILL): the agent itself is spared while there is anything else
 *     to stop.
 *  3. stop: acting did not clear it (three times), or there is nothing left but the agent. The session is stopped (exit 124).
 *
 * The defaults are relative to the machine, so a long compile that uses every core does not trip them; only real overload
 * does (load more than four times the cores, available memory under five percent, thousands of processes). A session that
 * is not a main cause of a host-wide overload is only warned about: stopping an innocent session would not help.
 *
 * This file is the decision logic only: it takes samples in and returns events, with no clock, no /proc and no signals, so
 * it can be tested without loading a machine. `overload-guard.ts` samples, signals and records.
 */

export interface HostSample {
  cores: number
  /** One-minute load average. */
  load1: number
  memTotal: number
  memAvailable: number
}

export interface ProcSample {
  pid: number
  ppid: number
  name: string
  /** Resident set size in bytes. */
  rss: number
  /** utime + stime in clock ticks, cumulative. */
  cpuTicks: number
}

export interface Sample {
  /** Milliseconds, any monotonic origin. */
  at: number
  host: HostSample
  /** Every process in the session's tree, root included. */
  procs: readonly ProcSample[]
  /** Clock ticks per second for `cpuTicks` (100 on Linux). */
  ticksPerSecond?: number
}

export interface OverloadLimits {
  /** Hard limit on the session tree's resident memory, in bytes. Off when absent (the host-level memory guard still applies). */
  maxMemoryBytes?: number
  /** Hard limit on the cores the session tree uses, as a number (1.5 = one and a half cores). Off when absent. */
  maxCpuCores?: number
  /** Milliseconds a hard limit must hold before the guard acts. */
  graceMs: number
  /** Process-count thresholds. */
  processesWarn: number
  processesHard: number
  /** Host load average per core. */
  loadWarn: number
  loadHard: number
  /** Fraction of memory still available. */
  memoryWarnFree: number
  memoryHardFree: number
  /** A session is a main cause when it holds at least this fraction of the busy CPU or the used memory. */
  contributionMin: number
}

export const DEFAULT_LIMITS: OverloadLimits = {
  graceMs: 60_000,
  processesWarn: 800,
  processesHard: 3000,
  loadWarn: 2,
  loadHard: 4,
  memoryWarnFree: 0.15,
  memoryHardFree: 0.05,
  contributionMin: 0.25,
}

export type Measure = 'processes' | 'memory' | 'cpu'

export interface Victim {
  pid: number
  name: string
  /** What made it the heaviest: its subtree's processes, resident bytes or cores, by the measure that is over. */
  weight: number
  subtreeSize: number
}

export type OverloadEvent =
  | { type: 'warn'; id: string; measure: Measure; detail: string; responsible: boolean; hard: boolean }
  | { type: 'recover'; id: string }
  | { type: 'act'; id: string; measure: Measure; detail: string; victim: Victim }
  | { type: 'stop'; id: string; measure: Measure; detail: string }

/** Where a condition stands, for display: the worst level of any condition now. */
export type OverloadLevel = 'ok' | 'warning' | 'critical'

interface Condition {
  id: string
  measure: Measure
  level: 'ok' | 'warn' | 'hard'
  detail: string
  responsible: boolean
}

interface Memory {
  warned: boolean
  hardSince: number | null
  lastActionAt: number | null
  actions: number
  /** The session-stop has been asked for; it is asked for once. */
  stopped: boolean
}

const MAX_ACTIONS = 3

function mib(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MiB`
}

export class OverloadState {
  private readonly memory = new Map<string, Memory>()
  private previous: { at: number; ticks: number } | null = null
  private current: OverloadLevel = 'ok'
  private reason = ''
  private nextActsAt: number | null = null

  constructor(private readonly limits: OverloadLimits = DEFAULT_LIMITS, private readonly protectedPids: () => ReadonlySet<number> = () => new Set()) {}

  /** The worst level reached by any condition at the last step, and why. */
  get level(): OverloadLevel { return this.current }
  get why(): string { return this.reason }

  /**
   * When (`at` time) the guard will next act on a hard condition this session is responsible for, or null while
   * nothing is due: the earliest end of a grace period already running. For display, so a person can tell how
   * long they have to clear the overload themselves.
   */
  get actsAt(): number | null { return this.nextActsAt }

  /** Cores the session tree used since the previous step; 0 on the first. */
  private cpuCores(sample: Sample): number {
    const total = sample.procs.reduce((sum, proc) => sum + proc.cpuTicks, 0)
    const previous = this.previous
    this.previous = { at: sample.at, ticks: total }
    if (previous === null || sample.at <= previous.at) return 0
    const seconds = (sample.at - previous.at) / 1000
    return Math.max(0, (total - previous.ticks) / (sample.ticksPerSecond ?? 100) / seconds)
  }

  private conditions(sample: Sample, cores: number): Condition[] {
    const { limits } = this
    const { host, procs } = sample
    const found: Condition[] = []
    const rss = procs.reduce((sum, proc) => sum + proc.rss, 0)

    // The session's own process count: a fork bomb is this session's doing by definition.
    found.push({
      id: 'processes', measure: 'processes', responsible: true,
      level: procs.length >= limits.processesHard ? 'hard' : procs.length >= limits.processesWarn ? 'warn' : 'ok',
      detail: `the session has ${procs.length} processes (warning at ${limits.processesWarn}, stopping the heaviest branch past ${limits.processesHard})`,
    })

    if (limits.maxMemoryBytes !== undefined) {
      found.push({
        id: 'session-memory', measure: 'memory', responsible: true,
        level: rss >= limits.maxMemoryBytes ? 'hard' : rss >= limits.maxMemoryBytes * 0.8 ? 'warn' : 'ok',
        detail: `the session uses ${mib(rss)} of memory, against a limit of ${mib(limits.maxMemoryBytes)}`,
      })
    }
    if (limits.maxCpuCores !== undefined) {
      found.push({
        id: 'session-cpu', measure: 'cpu', responsible: true,
        level: cores >= limits.maxCpuCores ? 'hard' : cores >= limits.maxCpuCores * 0.8 ? 'warn' : 'ok',
        detail: `the session uses ${cores.toFixed(1)} cores, against a limit of ${limits.maxCpuCores}`,
      })
    }

    // The machine: only this session's share decides whether it is to blame.
    if (host.cores > 0) {
      const perCore = host.load1 / host.cores
      const busy = Math.min(host.load1, host.cores)
      found.push({
        id: 'host-load', measure: 'cpu',
        responsible: busy > 0 && cores / busy >= limits.contributionMin,
        level: perCore >= limits.loadHard ? 'hard' : perCore >= limits.loadWarn ? 'warn' : 'ok',
        detail: `the machine's load is ${host.load1.toFixed(1)} on ${host.cores} cores (warning at ${limits.loadWarn} per core, acting at ${limits.loadHard}); this session uses ${cores.toFixed(1)} cores`,
      })
    }
    if (host.memTotal > 0) {
      const free = host.memAvailable / host.memTotal
      const used = host.memTotal - host.memAvailable
      found.push({
        id: 'host-memory', measure: 'memory',
        responsible: used > 0 && rss / used >= limits.contributionMin,
        level: free <= limits.memoryHardFree ? 'hard' : free <= limits.memoryWarnFree ? 'warn' : 'ok',
        detail: `the machine has ${(free * 100).toFixed(0)}% of its memory available (${mib(host.memAvailable)} of ${mib(host.memTotal)}); this session uses ${mib(rss)}`,
      })
    }
    return found
  }

  /** The heaviest branch to stop for `measure`: the top-most process outside the protected chain whose subtree is heaviest. */
  private victim(sample: Sample, measure: Measure): Victim | null {
    const protectedSet = new Set(this.protectedPids())
    // Whatever stands between a protected process and the session's root holds it up: stopping it stops the protected
    // process too (the second bwrap between the root and the guard's inner process is one). Never a victim.
    const parentOf = new Map(sample.procs.map(proc => [proc.pid, proc.ppid]))
    for (const pid of [...protectedSet]) {
      for (let up = parentOf.get(pid); up !== undefined && !protectedSet.has(up); up = parentOf.get(up)) protectedSet.add(up)
    }
    const children = new Map<number, ProcSample[]>()
    const byPid = new Map<number, ProcSample>()
    for (const proc of sample.procs) {
      byPid.set(proc.pid, proc)
      children.set(proc.ppid, [...(children.get(proc.ppid) ?? []), proc])
    }
    // The session's CPU is a rate, so each process is weighed by the ticks it used, which orders branches the same way.
    const own = (proc: ProcSample): number => (measure === 'memory' ? proc.rss : measure === 'cpu' ? proc.cpuTicks : 1)
    const subtree = (pid: number): { weight: number; size: number } => {
      let weight = 0
      let size = 0
      const stack = [pid]
      while (stack.length > 0) {
        const next = stack.pop() as number
        const proc = byPid.get(next)
        if (proc === undefined) continue
        weight += own(proc)
        size++
        for (const child of children.get(next) ?? []) stack.push(child.pid)
      }
      return { weight, size }
    }
    let best: Victim | null = null
    for (const proc of sample.procs) {
      if (protectedSet.has(proc.pid)) continue
      const { weight, size } = subtree(proc.pid)
      // A larger subtree always contains its smaller ones, so the winner is the top of the heaviest branch.
      if (best === null || weight > best.weight || (weight === best.weight && size > best.subtreeSize)) best = { pid: proc.pid, name: proc.name, weight, subtreeSize: size }
    }
    return best
  }

  step(sample: Sample): OverloadEvent[] {
    const events: OverloadEvent[] = []
    const cores = this.cpuCores(sample)
    let worst: OverloadLevel = 'ok'
    let worstWhy = ''
    let actsAt: number | null = null

    for (const condition of this.conditions(sample, cores)) {
      let memory = this.memory.get(condition.id)
      if (memory === undefined) { memory = { warned: false, hardSince: null, lastActionAt: null, actions: 0, stopped: false }; this.memory.set(condition.id, memory) }

      if (condition.level === 'ok') {
        if (memory.warned) events.push({ type: 'recover', id: condition.id })
        memory.warned = false
        memory.hardSince = null
        memory.lastActionAt = null
        memory.actions = 0
        memory.stopped = false
        continue
      }

      const level: OverloadLevel = condition.level === 'hard' ? 'critical' : 'warning'
      if (worst === 'ok' || (level === 'critical' && worst === 'warning')) { worst = level; worstWhy = condition.detail }
      if (!memory.warned) {
        memory.warned = true
        events.push({ type: 'warn', id: condition.id, measure: condition.measure, detail: condition.detail, responsible: condition.responsible, hard: condition.level === 'hard' })
      }

      if (condition.level !== 'hard') { memory.hardSince = null; continue }
      memory.hardSince ??= sample.at
      // Not this session's doing: say so (the warning above) and leave it alone.
      if (!condition.responsible) continue
      if (!memory.stopped) {
        const due = Math.max(memory.hardSince + this.limits.graceMs, memory.lastActionAt === null ? 0 : memory.lastActionAt + this.limits.graceMs)
        actsAt = actsAt === null ? due : Math.min(actsAt, due)
      }
      const heldFor = sample.at - memory.hardSince
      const sinceAction = memory.lastActionAt === null ? Infinity : sample.at - memory.lastActionAt
      if (heldFor < this.limits.graceMs || sinceAction < this.limits.graceMs) continue
      if (memory.stopped) continue

      const victim = memory.actions >= MAX_ACTIONS ? null : this.victim(sample, condition.measure)
      if (victim === null) {
        events.push({ type: 'stop', id: condition.id, measure: condition.measure, detail: condition.detail })
        memory.lastActionAt = sample.at
        memory.stopped = true
        continue
      }
      memory.actions++
      memory.lastActionAt = sample.at
      events.push({ type: 'act', id: condition.id, measure: condition.measure, detail: condition.detail, victim })
    }

    this.current = worst
    this.reason = worstWhy
    this.nextActsAt = actsAt
    return events
  }
}
