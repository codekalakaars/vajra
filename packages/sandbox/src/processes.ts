import { readdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

export interface ProcessInfo {
  pid: number
  ppid: number
  name: string
  args: string[]
  argsExact: boolean
  pgrp?: number
  tpgid?: number
}

/** A function that returns a fixed process table, so a caller can be tested without reading the real machine. */
export type ProcessLister = () => readonly Partial<ProcessInfo>[] | ProcessInfo[]

/** Everything a caller may pass instead of accepting the list for the platform it is running on. */
export interface ListProcessesOptions {
  platform?: string
  procRoot?: string
}

/** What may be passed where a process list is needed: a platform name, a `/proc` directory, a fixed table, a lister, or options. */
export type ProcessListSource =
  | undefined
  | string
  | ProcessInfo[]
  | readonly Partial<ProcessInfo>[]
  | ProcessLister
  | ListProcessesOptions
  | { listProcesses: ProcessLister | (() => readonly Partial<ProcessInfo>[]) }

type AnyProcess = Record<string, unknown>

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
  return Number.isInteger(n) && n >= 0 ? n : undefined
}

/** Coerce one entry of a supplied table (which may use the older `parent`/`group`/`foreground`/`argv` names) into a ProcessInfo. */
export function normalizeProcess(raw: unknown): ProcessInfo | null {
  if (typeof raw !== 'object' || raw === null) return null
  const p = raw as AnyProcess
  const pid = positiveInt(p.pid)
  if (pid === undefined) return null
  const ppid = positiveInt(p.ppid) ?? positiveInt(p.parent) ?? 0
  const argsRaw = Array.isArray(p.args) ? p.args : Array.isArray(p.argv) ? p.argv : []
  const args = argsRaw.map(word => String(word))
  const name = typeof p.name === 'string' && p.name !== ''
    ? p.name
    : typeof p.comm === 'string' && p.comm !== ''
      ? basename(p.comm)
      : args[0] !== undefined ? basename(args[0]) : ''
  const pgrp = positiveInt(p.pgrp) ?? positiveInt(p.group)
  const tpgid = positiveInt(p.tpgid) ?? positiveInt(p.foreground)
  return {
    pid,
    ppid,
    name,
    args,
    argsExact: typeof p.argsExact === 'boolean' ? p.argsExact : true,
    ...(pgrp === undefined ? {} : { pgrp }),
    ...(tpgid === undefined ? {} : { tpgid }),
  }
}

export function normalizeProcesses(list: readonly unknown[]): ProcessInfo[] {
  const out: ProcessInfo[] = []
  for (const raw of list) {
    const proc = normalizeProcess(raw)
    if (proc !== null) out.push(proc)
  }
  return out
}

/** Read the Linux process table from `/proc`; stat fields come after the last `)` (the comm in parentheses may hold spaces). */
export function listLinuxProcesses(procRoot = '/proc'): ProcessInfo[] {
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return []
  }
  const all: ProcessInfo[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    let stat: string
    try {
      stat = readFileSync(`${procRoot}/${entry}/stat`, 'utf-8')
    } catch {
      continue
    }
    const close = stat.lastIndexOf(')')
    if (close < 0) continue
    const open = stat.indexOf('(')
    const name = open >= 0 && open < close ? stat.slice(open + 1, close) : ''
    const rest = stat.slice(close + 2).split(' ')
    const ppid = Number(rest[1])
    if (!Number.isInteger(ppid)) continue
    let args: string[] = []
    try {
      args = readFileSync(`${procRoot}/${entry}/cmdline`, 'utf-8').split('\0').filter(Boolean)
    } catch {
      args = []
    }
    const pgrp = Number(rest[2])
    const tpgid = Number(rest[5])
    all.push({
      pid,
      ppid,
      name,
      args,
      argsExact: true,
      ...(Number.isInteger(pgrp) ? { pgrp } : {}),
      ...(Number.isInteger(tpgid) ? { tpgid } : {}),
    })
  }
  return all
}

/** The Linux reader under the name tests for that branch naturally reach for. */
export const readLinuxProcesses = listLinuxProcesses

/** The process table for a platform: `/proc` on Linux. */
export function listProcessesForPlatform(platform: string, options: ListProcessesOptions = {}): ProcessInfo[] {
  if (platform === 'linux') return listLinuxProcesses(options.procRoot ?? '/proc')
  return []
}

/** Turn whatever a caller supplied into a function that returns the table. */
export function resolveProcessLister(source?: ProcessListSource): () => ProcessInfo[] {
  if (source === undefined) return () => listProcesses()
  if (typeof source === 'function') {
    const lister = source as ProcessLister
    return () => normalizeProcesses(lister())
  }
  if (Array.isArray(source)) return () => normalizeProcesses(source)
  if (typeof source === 'string') {
    if (source.startsWith('/')) {
      const procRoot = source
      return () => listLinuxProcesses(procRoot)
    }
    const platform = source
    return () => listProcessesForPlatform(platform)
  }
  if (typeof source === 'object' && source !== null && 'listProcesses' in source) {
    const inner = (source as { listProcesses: unknown }).listProcesses
    if (typeof inner === 'function') return () => normalizeProcesses((inner as () => readonly unknown[])())
  }
  const options = source as ListProcessesOptions
  return () => listProcesses(options)
}

/** Every process on this Linux machine. */
export function listProcesses(source?: ProcessListSource): ProcessInfo[] {
  if (source === undefined) return listProcessesForPlatform(process.platform)
  if (typeof source === 'function' || Array.isArray(source)) return resolveProcessLister(source)()
  if (typeof source === 'string') {
    if (source.startsWith('/')) return listLinuxProcesses(source)
    return listProcessesForPlatform(source)
  }
  if (typeof source === 'object' && source !== null && 'listProcesses' in source) return resolveProcessLister(source)()
  const options = source as ListProcessesOptions
  if (options.procRoot !== undefined) return listLinuxProcesses(options.procRoot)
  return listProcessesForPlatform(options.platform ?? process.platform, options)
}

/** Whether a process exists. EPERM counts as existing; only ESRCH counts as gone. */
export function processExists(pid: number, kill: (pid: number, signal: 0) => void = (p, s) => { process.kill(p, s) }): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The opposite of processExists, named for the wait loops that use it. */
export function processGone(pid: number, kill?: (pid: number, signal: 0) => void): boolean {
  return kill === undefined ? !processExists(pid) : !processExists(pid, kill)
}

/** Poll until a process is gone or the time runs out. */
export async function waitGone(
  pid: number,
  ms: number,
  options: { intervalMs?: number; exists?: (pid: number) => boolean } = {},
): Promise<boolean> {
  const interval = options.intervalMs ?? 100
  const exists = options.exists ?? processExists
  for (let waited = 0; waited < ms; waited += interval) {
    if (!exists(pid)) return true
    await new Promise(resolve => setTimeout(resolve, interval))
  }
  return !exists(pid)
}

export const waitForGone = waitGone

/** The processes directly under `pid`, in list order. */
export function childrenOf(pid: number, source?: ProcessListSource): ProcessInfo[] {
  return resolveProcessLister(source)().filter(proc => proc.ppid === pid)
}

/** Every descendant of `pid`, not including it, breadth-first in list order (the order freeze.ts has always signalled in). */
export function descendantsOf(pid: number, source?: ProcessListSource): number[] {
  const all = resolveProcessLister(source)()
  const children = new Map<number, number[]>()
  for (const proc of all) {
    const list = children.get(proc.ppid)
    if (list === undefined) children.set(proc.ppid, [proc.pid])
    else list.push(proc.pid)
  }
  const found: number[] = []
  const queue = [...(children.get(pid) ?? [])]
  const seen = new Set<number>([pid])
  while (queue.length > 0) {
    const next = queue.shift() as number
    if (seen.has(next)) continue
    seen.add(next)
    found.push(next)
    queue.push(...(children.get(next) ?? []))
  }
  return found
}

/** The parent of a process, or null when it is not in the list (it has gone, or the list never had it). */
export function parentOf(pid: number, source?: ProcessListSource): number | null {
  const proc = resolveProcessLister(source)().find(candidate => candidate.pid === pid)
  return proc === undefined ? null : proc.ppid
}
