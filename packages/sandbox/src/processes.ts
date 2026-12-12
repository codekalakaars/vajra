import { readdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

/**
 * One way to look at the processes on this Linux machine.
 *
 * Linux gives every process a directory under `/proc` holding its parent, its
 * process groups and its command line (NUL-separated, so a word holding a
 * space stays one word), and reading those files is enough. Everything in
 * Vajra that needs a process list goes through here.
 *
 * The implementation lives in this package because the sandbox package sits
 * below the vajra package: the vajra package already depends on this one, and
 * freezing a tree (freeze.ts) needs the same list. The vajra package re-exports
 * this module as its own `platform/processes` surface.
 *
 * `argsExact` is true for the `/proc` list. A caller-supplied table may say
 * false when its words were split from text and a word may have held spaces;
 * callers that rebuild a command from `args` (the session restart) must then
 * fall back rather than trust the boundaries.
 */

export interface ProcessInfo {
  pid: number
  ppid: number
  /** The executable's name: the command name in `/proc/<pid>/stat`. */
  name: string
  /** The command line words, exact on Linux (see the module note). */
  args: string[]
  /** False only when a supplied table says its `args` boundaries are not trusted. */
  argsExact: boolean
  /** Process group id, when the list gives one. */
  pgrp?: number
  /** Foreground process group of the process's terminal, when known. */
  tpgid?: number
}

/** A function that returns a fixed process table, so a caller can be tested without reading the real machine. */
export type ProcessLister = () => readonly Partial<ProcessInfo>[] | ProcessInfo[]

/** Everything a caller may pass instead of accepting the list for the platform it is running on. */
export interface ListProcessesOptions {
  /** Override the platform to read for. Only `linux` reads anything; any other platform gets an empty list. */
  platform?: string
  /** The Linux process directory to read. Defaults to `/proc`. A fake directory is how the Linux reader is tested. */
  procRoot?: string
}

/**
 * What may be passed where a process list is needed: nothing (this platform's
 * list), a platform name, a `/proc` directory, a fixed table, a lister
 * function, or options. Accepting all of these keeps older call sites that
 * passed a `/proc` directory working unchanged.
 */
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
    // A supplied exact table is taken at its word; when it does not say, its
    // words came from somewhere already split, so trust them as given.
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

/**
 * Read the Linux process table from a `/proc` directory, exactly as the callers
 * used to: the parent, group and foreground group come from the fields after
 * the last ")" in `stat` (the command name in parentheses may itself hold
 * spaces and brackets), and the command line comes from NUL-separated `cmdline`.
 * A process that exits between the listing and the reads is skipped when its
 * `stat` cannot be read; its command line alone being unreadable leaves it in
 * the list with no words, so tree walks still saw it before.
 */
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
      continue // exited between the listing and the read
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

/**
 * The process table for a platform: `/proc` on Linux. Vajra is Linux only, so
 * any other platform has no list to read and gets an empty one rather than a
 * guess.
 */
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
    // A path is a `/proc` directory to read (that is how the Linux reader is
    // tested); one word is a platform name.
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

/**
 * Every process on this Linux machine. With no argument that is the running
 * platform's `/proc` list; a string names a platform or a `/proc` directory, a
 * function or array supplies a fixed table, and options may override the
 * platform or the `/proc` directory.
 */
export function listProcesses(source?: ProcessListSource): ProcessInfo[] {
  if (source === undefined) return listProcessesForPlatform(process.platform)
  if (typeof source === 'function' || Array.isArray(source)) return resolveProcessLister(source)()
  if (typeof source === 'string') {
    if (source.startsWith('/')) return listLinuxProcesses(source)
    return listProcessesForPlatform(source)
  }
  if (typeof source === 'object' && source !== null && 'listProcesses' in source) return resolveProcessLister(source)()
  const options = source as ListProcessesOptions
  // An explicit directory is a request to read that directory as `/proc`.
  if (options.procRoot !== undefined) return listLinuxProcesses(options.procRoot)
  return listProcessesForPlatform(options.platform ?? process.platform, options)
}

/**
 * Whether a process exists. `kill(pid, 0)` sends nothing; it only asks. Test
 * suites that cannot signal another person's process get EPERM for it, and that
 * process plainly exists, so EPERM counts as existing and only ESRCH (no such
 * process) counts as gone. A pid that cannot name a process never counts.
 */
export function processExists(pid: number, kill: (pid: number, signal: 0) => void = (p, s) => { process.kill(p, s) }): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The opposite of {@link processExists}, named for the wait loops that use it. */
export function processGone(pid: number, kill?: (pid: number, signal: 0) => void): boolean {
  return kill === undefined ? !processExists(pid) : !processExists(pid, kill)
}

/** Poll until a process is gone or the time runs out. True when it is gone. */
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

/**
 * Every descendant of `pid`, not including it, breadth-first in list order (the
 * order freeze.ts has always signalled in). A cycle in a supplied table cannot
 * make it loop: each pid is visited once.
 */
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
