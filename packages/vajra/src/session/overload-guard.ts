import { readdirSync, readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { DEFAULT_LIMITS, OverloadState, type HostSample, type OverloadEvent, type OverloadLevel, type OverloadLimits, type ProcSample, type Sample, type Victim } from './overload.js'

const PAGE_SIZE = 4096
const INTERVAL_MS = 2000
const KILL_AFTER_MS = 3000

interface Stat {
  pid: number
  ppid: number
  name: string
  start: string
  cpuTicks: number
  rss: number
}

export function parseStat(pid: number, text: string): Stat | null {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close < open) return null
  const rest = text.slice(close + 2).split(' ')
  const ppid = Number(rest[1])
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  const rssPages = Number(rest[21])
  if (![ppid, utime, stime, rssPages].every(Number.isFinite)) return null
  return { pid, ppid, name: text.slice(open + 1, close), start: rest[19] ?? '', cpuTicks: utime + stime, rss: Math.max(0, rssPages) * PAGE_SIZE }
}

export function readTree(rootPid: number, procRoot = '/proc'): (ProcSample & { start: string })[] {
  const all = new Map<number, Stat>()
  const children = new Map<number, number[]>()
  let names: string[]
  try { names = readdirSync(procRoot) } catch { return [] }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    let stat: Stat | null
    try { stat = parseStat(pid, readFileSync(`${procRoot}/${pid}/stat`, 'utf-8')) } catch { continue }
    if (stat === null) continue
    all.set(pid, stat)
    children.set(stat.ppid, [...(children.get(stat.ppid) ?? []), pid])
  }
  if (!all.has(rootPid)) return []
  const found: (ProcSample & { start: string })[] = []
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop() as number
    const stat = all.get(pid)
    if (stat === undefined) continue
    found.push({ pid, ppid: stat.ppid, name: stat.name, rss: stat.rss, cpuTicks: stat.cpuTicks, start: stat.start })
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return found
}

export function readHost(procRoot = '/proc', cores = cpus().length): HostSample {
  let load1 = 0
  try { load1 = Number(readFileSync(`${procRoot}/loadavg`, 'utf-8').split(' ')[0]) } catch {}
  let memTotal = 0
  let memAvailable = 0
  try {
    for (const line of readFileSync(`${procRoot}/meminfo`, 'utf-8').split('\n')) {
      const match = /^(MemTotal|MemAvailable):\s+(\d+)\s*kB/.exec(line)
      if (match === null) continue
      if (match[1] === 'MemTotal') memTotal = Number(match[2]) * 1024
      else memAvailable = Number(match[2]) * 1024
    }
  } catch {}
  return { cores, load1: Number.isFinite(load1) ? load1 : 0, memTotal, memAvailable }
}

function displayName(pid: number, fallback: string, procRoot: string): string {
  try {
    const args = readFileSync(`${procRoot}/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean)
    const exe = (args[0] ?? '').split('/').at(-1) ?? ''
    if (exe === '') return fallback
    const script = args.slice(1).find(word => !word.startsWith('-'))
    return /^(node|nodejs|bun|deno|python[0-9.]*|ruby|perl|java|php)$/.test(exe) && script !== undefined ? `${exe} ${script.split('/').at(-1)}` : exe
  } catch {
    return fallback
  }
}

export interface OverloadGuardOptions {
  rootPid: number
  limits?: Partial<OverloadLimits>
  protectedPids: () => ReadonlySet<number>
  onEvent: (event: OverloadEvent, text: string) => void
  onLevel?: (level: OverloadLevel, why: string, actsAt: number | null) => void
  onStop: (reason: string) => void
  intervalMs?: number
  procRoot?: string
  kill?: (pid: number, signal: NodeJS.Signals) => void
}

function stopHint(id: string): string {
  switch (id) {
    case 'session-memory': return 'raise --max-memory <size>, or overload.maxMemory in your configuration or an explicit --policy file'
    case 'session-cpu': return 'raise --max-cpu <cores>, or overload.maxCpu in your configuration or an explicit --policy file'
    default: return 'these machine-wide thresholds cannot be raised; turn overload protection off with --no-overload-guard, or overload.enabled: false in your configuration'
  }
}

function describe(event: OverloadEvent): string {
  switch (event.type) {
    case 'warn':
      return event.hard
        ? `overload: ${event.detail}${event.responsible ? '; unless it clears, the heaviest branch will be stopped' : '; this session is not the main cause, so it is left alone'}`
        : `overload warning: ${event.detail}`
    case 'recover': return `overload cleared (${event.id})`
    case 'act': {
      const below = event.victim.subtreeSize - 1
      return `overload: ${event.detail}; stopped ${event.victim.name}${below > 0 ? ` and the ${below} process${below === 1 ? '' : 'es'} under it` : ''}`
    }
    case 'stop': return `overload: ${event.detail}; stopping the session; ${stopHint(event.id)}`
  }
}

export function startOverloadGuard(options: OverloadGuardOptions): () => void {
  const procRoot = options.procRoot ?? '/proc'
  const kill = options.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal) })
  const limits: OverloadLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const state = new OverloadState(limits, options.protectedPids)
  let stopped = false
  let level: OverloadLevel = 'ok'
  let actsAt: number | null = null
  let latest: (ProcSample & { start: string })[] = []

  const stopBranch = (victim: Victim): void => {
    const byPid = new Map(latest.map(proc => [proc.pid, proc]))
    const children = new Map<number, number[]>()
    for (const proc of latest) children.set(proc.ppid, [...(children.get(proc.ppid) ?? []), proc.pid])
    const members: (ProcSample & { start: string })[] = []
    const stack = [victim.pid]
    while (stack.length > 0) {
      const pid = stack.pop() as number
      const proc = byPid.get(pid)
      if (proc === undefined) continue
      members.push(proc)
      stack.push(...(children.get(pid) ?? []))
    }
    // The same process as sampled: a pid that was reused since is somebody else's and is never signalled.
    const same = (proc: ProcSample & { start: string }): boolean => {
      try { return parseStat(proc.pid, readFileSync(`${procRoot}/${proc.pid}/stat`, 'utf-8'))?.start === proc.start } catch { return false }
    }
    for (const proc of members) if (same(proc)) { try { kill(proc.pid, 'SIGTERM') } catch {} }
    const timer = setTimeout(() => {
      for (const proc of members) if (same(proc)) { try { kill(proc.pid, 'SIGKILL') } catch {} }
    }, KILL_AFTER_MS)
    timer.unref()
  }

  const tick = (): void => {
    if (stopped) return
    const procs = readTree(options.rootPid, procRoot)
    if (procs.length === 0) return
    latest = procs
    const sample: Sample = { at: Date.now(), host: readHost(procRoot), procs, ticksPerSecond: 100 }
    for (const event of state.step(sample)) {
      if (event.type === 'act') {
        const victim = { ...event.victim, name: displayName(event.victim.pid, event.victim.name, procRoot) }
        const named: OverloadEvent = { ...event, victim }
        options.onEvent(named, describe(named))
        stopBranch(victim)
      } else {
        options.onEvent(event, describe(event))
        if (event.type === 'stop') { stopped = true; options.onStop(event.detail) }
      }
    }
    if (state.level !== level || state.actsAt !== actsAt) {
      level = state.level
      actsAt = state.actsAt
      options.onLevel?.(level, state.why, actsAt)
    }
  }

  const timer = setInterval(tick, options.intervalMs ?? INTERVAL_MS)
  timer.unref()
  return () => { stopped = true; clearInterval(timer) }
}
