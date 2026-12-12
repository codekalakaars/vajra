export interface HostSample {
  cores: number
  load1: number
  memTotal: number
  memAvailable: number
}

export interface ProcSample {
  pid: number
  ppid: number
  name: string
  rss: number
  cpuTicks: number
}

export interface Sample {
  at: number
  host: HostSample
  procs: readonly ProcSample[]
  ticksPerSecond?: number
}

export interface OverloadLimits {
  maxMemoryBytes?: number
  maxCpuCores?: number
  graceMs: number
  processesWarn: number
  processesHard: number
  loadWarn: number
  loadHard: number
  memoryWarnFree: number
  memoryHardFree: number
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
  weight: number
  subtreeSize: number
}

export type OverloadEvent =
  | { type: 'warn'; id: string; measure: Measure; detail: string; responsible: boolean; hard: boolean }
  | { type: 'recover'; id: string }
  | { type: 'act'; id: string; measure: Measure; detail: string; victim: Victim }
  | { type: 'stop'; id: string; measure: Measure; detail: string }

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

  get level(): OverloadLevel { return this.current }
  get why(): string { return this.reason }

  get actsAt(): number | null { return this.nextActsAt }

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

  private victim(sample: Sample, measure: Measure): Victim | null {
    const protectedSet = new Set(this.protectedPids())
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
