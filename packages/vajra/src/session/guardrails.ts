import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

/**
 * Limits on a runaway session. Vajra decides what an agent may touch, not how much it may use; an
 * unattended agent that forks without end or fills the disk is still a problem, so two simple host-side
 * guardrails watch the session from outside it and stop it when a limit the developer set is crossed.
 *
 *  - processes: the number of processes in the session's tree (it needs no kernel feature, only /proc);
 *  - disk growth: bytes added under the writable roots since the session started, measured with `du`.
 *
 * Both are off unless asked for (`--max-processes`, `--max-disk`). They stop the session; they do not
 * pretend to be a kernel limit. A process that forks faster than the poll interval can overshoot before it
 * is stopped, and a file written and deleted between polls is not counted.
 */

export interface Limits {
  maxProcesses?: number
  /** Bytes of growth under the writable roots. */
  maxDiskBytes?: number
}

export interface Breach {
  kind: 'processes' | 'disk'
  message: string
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

/** How many processes are in the tree rooted at `rootPid`, the root included; 0 when it is gone. */
export function countTree(rootPid: number, procRoot = '/proc'): number {
  const children = new Map<number, number[]>()
  let names: string[]
  try { names = readdirSync(procRoot) } catch { return 0 }
  let exists = false
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === rootPid) exists = true
    let stat: string
    try { stat = readFileSync(`${procRoot}/${name}/stat`, 'utf-8') } catch { continue }
    // The command name is in parentheses and may contain spaces or parentheses; the fields after the LAST ")" are fixed.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ppid = Number(rest[1])
    if (!Number.isInteger(ppid)) continue
    const list = children.get(ppid)
    if (list === undefined) children.set(ppid, [pid])
    else list.push(pid)
  }
  if (!exists) return 0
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
  intervalMs?: number
}

/** Start watching. Returns a function that stops the watch; the first breach stops it too. */
export function startGuardrails(options: GuardrailOptions): () => void {
  const { limits } = options
  if (limits.maxProcesses === undefined && limits.maxDiskBytes === undefined) return () => {}
  const interval = options.intervalMs ?? 2000
  let stopped = false
  let busy = false
  let baseline: number | null = null

  const tick = async (): Promise<void> => {
    if (stopped || busy) return
    busy = true
    try {
      if (limits.maxProcesses !== undefined) {
        const count = countTree(options.rootPid)
        if (count > limits.maxProcesses) {
          stopped = true
          options.onBreach({ kind: 'processes', message: `the session has ${count} processes, over the limit of ${limits.maxProcesses}` })
          return
        }
      }
      if (limits.maxDiskBytes !== undefined) {
        const used = await diskUsage(options.writableRoots)
        if (baseline === null) baseline = used
        else if (used - baseline > limits.maxDiskBytes) {
          stopped = true
          options.onBreach({ kind: 'disk', message: `the session has written ${Math.round((used - baseline) / 1024 ** 2)} MiB, over the limit of ${Math.round(limits.maxDiskBytes / 1024 ** 2)} MiB` })
        }
      }
    } finally {
      busy = false
    }
  }
  const timer = setInterval(() => { void tick() }, interval)
  timer.unref()
  void tick()
  return () => { stopped = true; clearInterval(timer) }
}
