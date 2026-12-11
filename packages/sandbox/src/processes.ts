import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

/**
 * One portable way to look at the processes on this machine.
 *
 * Linux gives every process a directory under `/proc` holding its parent, its
 * process group and its command line, and reading those files is enough. macOS
 * has no `/proc`, so the same facts come from `/bin/ps` instead. Everything in
 * Vajra that needs a process list goes through here so that the Linux code path
 * stays exactly the one it was, while the macOS path has a single place to parse.
 *
 * The implementation lives in this package because the sandbox package sits
 * below the vajra package: the vajra package already depends on this one, and
 * freezing a tree (freeze.ts) needs the same list. The vajra package re-exports
 * this module as its own `platform/processes` surface.
 *
 * `args` is exact on Linux, where `/proc/<pid>/cmdline` is NUL-separated. On
 * macOS `ps` joins the words with spaces, so a word that itself contains a
 * space cannot be told apart from two words; the split here is best-effort and
 * `argsExact` is false so callers know not to trust the boundaries.
 */

export interface ProcessInfo {
  pid: number
  ppid: number
  /** The executable's name: the command name in `/proc/<pid>/stat` on Linux, the basename of `comm` on macOS. */
  name: string
  /** The command line words. Exact on Linux, a best-effort split on macOS (see the module note). */
  args: string[]
  /** False when `args` came from splitting `ps` output on whitespace and a word may have held spaces. */
  argsExact: boolean
  /** Process group id, on Linux only: macOS `ps` was not asked for it, so it is absent there. */
  pgrp?: number
  /** Foreground process group of the process's terminal, on Linux only. */
  tpgid?: number
}

/** A function that returns a fixed process table, so a caller can be tested without reading the real machine. */
export type ProcessLister = () => readonly Partial<ProcessInfo>[] | ProcessInfo[]

/** Everything a caller may pass instead of accepting the list for the platform it is running on. */
export interface ListProcessesOptions {
  /** Override the platform to read for, so both branches can be tested on either machine. */
  platform?: string
  /** The Linux process directory to read. Defaults to `/proc`. A fake directory is how the Linux reader is tested. */
  procRoot?: string
  /** The `ps` executable to run on macOS. Defaults to `/bin/ps`. */
  psPath?: string
  /** Already-captured `ps` output to parse instead of running `ps` (mainly for tests). */
  psOutput?: string
  /** A function that returns `ps` output instead of running it (mainly for tests). */
  runPs?: () => string
}

/**
 * What may be passed where a process list is needed: nothing (the platform's own
 * list), a platform name, a `/proc` directory, a fixed table, a lister function,
 * or options. Accepting all of these keeps older call sites that passed a
 * `/proc` directory working unchanged.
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
 * Split one `ps -axo pid=,ppid=,comm=,args=` line into its process.
 *
 * The two numbers come first and are parsed as numbers, because everything
 * after them may hold spaces: a path under a directory with a space in its
 * name does, and so does every argument after the command. The rest of the
 * line is `comm`, then `args`, and `args` normally begins with the same text
 * `comm` holds, so the split is where the rest repeats itself. When it does
 * not repeat (the command was shortened, for example), the first word is taken
 * as `comm` and the whole remainder as the arguments, so argv[0] is still the
 * command itself; a path-like first word is extended over following words that
 * look like path pieces, which is how a spaced path survives even then. Either
 * way the name is the basename of `comm`, and the arguments are split on
 * whitespace as a best-effort, which is why `argsExact` is false for every
 * macOS process.
 */
export function parseMacPsLine(line: string): ProcessInfo | null {
  const match = /^\s*(\d+)\s+(\d+)(?:\s+(.*\S))?\s*$/.exec(line)
  if (match === null) return null
  const pid = Number(match[1])
  const ppid = Number(match[2])
  const rest = (match[3] ?? '').trim()
  if (rest === '') return { pid, ppid, name: '', args: [], argsExact: false }

  let comm = rest
  let argsText = rest
  // The common case: comm is one word and args repeats it.
  const firstSpace = rest.search(/\s/)
  if (firstSpace > 0) {
    const candidate = rest.slice(0, firstSpace)
    const after = rest.slice(firstSpace).trimStart()
    if (after === candidate || after.startsWith(`${candidate} `) || after.startsWith(`${candidate}\t`)) {
      comm = candidate
      argsText = after
    } else {
      // comm holds a space itself (a path under "My App"): it ends where the
      // remainder starts again with the whole of it.
      let splitAt = -1
      for (let i = firstSpace; i < rest.length; i++) {
        if (rest[i] !== ' ' && rest[i] !== '\t') continue
        const candidateComm = rest.slice(0, i)
        const candidateArgs = rest.slice(i).trimStart()
        if (candidateArgs === candidateComm || candidateArgs.startsWith(`${candidateComm} `) || candidateArgs.startsWith(`${candidateComm}\t`)) {
          splitAt = i
          comm = candidateComm
          argsText = candidateArgs
          break
        }
      }
      if (splitAt < 0) {
        // No repetition: the rest is one command line whose first word is the
        // command. A path-like first word may itself have been split at a
        // space, so keep joining the pieces that still look like a path (they
        // hold a slash and are not a flag) to name the executable. The
        // arguments keep the whole rest, argv[0] included.
        comm = candidate
        if (candidate.includes('/')) {
          const words = rest.split(/\s+/)
          for (let w = 1; w < words.length; w++) {
            const word = words[w] as string
            if (word.startsWith('-') || !word.includes('/')) break
            comm += ` ${word}`
          }
        }
        argsText = rest
      }
    }
  }
  const args = argsText.split(/\s+/).filter(Boolean)
  return { pid, ppid, name: basename(comm), args, argsExact: false }
}

/** Parse captured `ps -axo pid=,ppid=,comm=,args=` output. Blank, short and malformed lines are skipped, never fatal. */
export function parseMacPsOutput(text: string): ProcessInfo[] {
  const all: ProcessInfo[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const proc = parseMacPsLine(line)
    if (proc !== null) all.push(proc)
  }
  return all
}

/** Aliases so callers and tests can use the platform name they think in. */
export const parseDarwinPsOutput = parseMacPsOutput
export const parsePsOutput = parseMacPsOutput
export const parseMacOSPsOutput = parseMacPsOutput

function cleanEnv(): NodeJS.ProcessEnv {
  // A process we start ourselves must not inherit a display server address:
  // nothing here opens a window, and a stray address can only mislead a helper.
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  return env
}

/** Run `/bin/ps` the one way macOS offers a process table, and parse what it prints. A failure to run it is an empty list, not a crash. */
export function listMacosProcesses(options: ListProcessesOptions = {}): ProcessInfo[] {
  if (options.psOutput !== undefined) return parseMacPsOutput(options.psOutput)
  let text: string
  try {
    text = options.runPs !== undefined
      ? options.runPs()
      : execFileSync(options.psPath ?? '/bin/ps', ['-axo', 'pid=,ppid=,comm=,args='], {
          encoding: 'utf-8',
          // A busy machine prints a great deal here; the default buffer would
          // silently cut the listing short rather than fail.
          maxBuffer: 64 * 1024 * 1024,
          env: cleanEnv(),
        })
  } catch {
    return []
  }
  return parseMacPsOutput(text)
}

export const listDarwinProcesses = listMacosProcesses
export const listMacOSProcesses = listMacosProcesses

/**
 * The process table for a platform: `/proc` on Linux, `/bin/ps` on macOS.
 * Anything else has neither, so it gets an empty list rather than a guess.
 */
export function listProcessesForPlatform(platform: string, options: ListProcessesOptions = {}): ProcessInfo[] {
  if (options.psOutput !== undefined || options.runPs !== undefined) return listMacosProcesses(options)
  if (platform === 'linux') return listLinuxProcesses(options.procRoot ?? '/proc')
  if (platform === 'darwin') return listMacosProcesses(options)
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
    // A path is a `/proc` directory to read on any platform (that is how the
    // Linux reader is tested); one word is a platform name.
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
 * Every process on this machine, by the platform's own means. With no argument
 * that is the running platform; a string names a platform or a `/proc`
 * directory, a function or array supplies a fixed table, and options may
 * override the platform, the `/proc` directory, or the `ps` output.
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
  const platform = options.platform ?? process.platform
  // Captured or injected `ps` output is macOS-shaped whatever the host, so it
  // is parsed as such even when the test overriding the platform says darwin
  // while running on a Linux host (and the other way round).
  if (options.psOutput !== undefined || options.runPs !== undefined) return listMacosProcesses(options)
  if (options.procRoot !== undefined && options.platform === undefined && platform !== 'linux') {
    // An explicit directory is a request to read that directory as `/proc`.
    return listLinuxProcesses(options.procRoot)
  }
  return listProcessesForPlatform(platform, options)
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
