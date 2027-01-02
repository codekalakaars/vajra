// Runs the commands that install or update a program, outside the sandbox. They are given as an
// argument list, never through a shell, and their whole process group can be ended together.

import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'

export const OUTPUT_LIMIT = 10_000
export const PROGRESS_LIMIT = 200
export const TIME_LIMIT_MS = 10 * 60 * 1000
export const KILL_GRACE_MS = 5000
/** How long output may still come once the command itself has ended. */
export const DRAIN_MS = 5000

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/** Terminal escape codes and control characters removed, with line endings made plain. */
export function cleanOutput(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(CONTROL, '')
}

/** The last non-empty line, shortened to fit a progress row. */
export function progressLine(text: string): string | null {
  const lines = cleanOutput(text).split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(line => line !== '')
  const line = lines.at(-1)
  if (line === undefined) return null
  return line.length <= PROGRESS_LIMIT ? line : `${line.slice(0, PROGRESS_LIMIT - 1)}…`
}

/** A short reason for a command that ended badly. */
export function failureReason(code: number | null, output: string): string {
  const lines = output.split('\n').map(line => line.trim()).filter(line => line !== '')
  const detail = lines.filter(line => /error|fail/i.test(line) && !/A complete log of this run/.test(line)).at(-1) ?? lines.at(-1)
  const summary = code === null ? 'The command failed' : `Exited with code ${code}`
  if (detail === undefined) return `${summary}.`
  return `${summary}: ${detail.length <= 140 ? detail : `${detail.slice(0, 139)}…`}`
}

/** A character where an escape sequence begins that has not arrived in full yet. */
function incompleteStart(text: string): number {
  const at = text.lastIndexOf('\x1b')
  if (at < 0) return -1
  const tail = text.slice(at)
  if (tail.length > 4096) return -1
  if (/^\x1b\[[0-?]*[ -/]*$/.test(tail)) return at
  if (/^\x1b\][^\x07\x1b]*(?:\x1b)?$/.test(tail)) return at
  if (/^\x1b[PX^_][^\x1b]*(?:\x1b)?$/.test(tail)) return at
  if (/^\x1b[ -/]*$/.test(tail)) return at
  return -1
}

export interface UpdateResult {
  code: number | null
  timedOut: boolean
  output: string
}

export interface UpdateOptions {
  env?: NodeJS.ProcessEnv | Record<string, string>
  cwd: string
  onProgress?: (line: string) => void
  timeoutMs?: number
  graceMs?: number
  drainMs?: number
}

export interface StartedUpdate {
  result: Promise<UpdateResult>
  stop(): void
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Starts one command with stdin closed, in its own process group. */
export function startUpdate(file: string, args: readonly string[], options: UpdateOptions): StartedUpdate {
  const timeoutMs = options.timeoutMs ?? TIME_LIMIT_MS
  const graceMs = options.graceMs ?? KILL_GRACE_MS
  const drainMs = options.drainMs ?? DRAIN_MS
  const child = spawn(file, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    shell: false,
  })
  const decoder = new StringDecoder('utf8')
  let output = ''
  let carry = ''
  let lastProgress: string | null = null
  let timedOut = false
  let stopping = false
  let closedResult: UpdateResult | null = null
  let resolved = false
  let finishTimer: NodeJS.Timeout | null = null
  let progressTimer: NodeJS.Timeout | null = null
  let timeoutTimer: NodeJS.Timeout | null = null
  let killTimer: NodeJS.Timeout | null = null
  let drainTimer: NodeJS.Timeout | null = null

  const append = (text: string): void => {
    if (text === '') return
    const combined = carry + text
    const cut = incompleteStart(combined)
    const ready = cut === -1 ? combined : combined.slice(0, cut)
    carry = cut === -1 ? '' : combined.slice(cut)
    if (ready !== '') output = (output + cleanOutput(ready)).slice(-OUTPUT_LIMIT)
  }

  const signalGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return
    try { process.kill(-child.pid, signal) } catch {}
  }

  const stop = (): void => {
    if (resolved || stopping) return
    stopping = true
    signalGroup('SIGTERM')
    killTimer = setTimeout(() => {
      signalGroup('SIGKILL')
      killTimer = null
    }, graceMs)
  }

  let finish = (): void => {}
  const settle = (): void => {
    if (resolved || closedResult === null) return
    if (stopping && child.pid !== undefined && groupAlive(child.pid)) {
      if (finishTimer === null) finishTimer = setInterval(settle, 25)
      return
    }
    if (finishTimer !== null) { clearInterval(finishTimer); finishTimer = null }
    if (killTimer !== null) { clearTimeout(killTimer); killTimer = null }
    if (progressTimer !== null) { clearInterval(progressTimer); progressTimer = null }
    if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null }
    if (drainTimer !== null) { clearTimeout(drainTimer); drainTimer = null }
    resolved = true
    finish()
  }

  const result = new Promise<UpdateResult>(done => {
    finish = () => done(closedResult!)
  })

  const read = (chunk: Buffer): void => { append(decoder.write(chunk)) }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)

  progressTimer = setInterval(() => {
    const line = progressLine(output)
    if (line !== null && line !== lastProgress) {
      lastProgress = line
      options.onProgress?.(line)
    }
  }, 1000)

  timeoutTimer = setTimeout(() => {
    timedOut = true
    stop()
  }, timeoutMs)

  child.on('error', error => {
    append(`${output === '' ? '' : '\n'}${error.message}\n`)
    if (closedResult === null && child.pid === undefined) {
      closedResult = { code: null, timedOut, output }
      settle()
    }
  })

  const ended = (code: number | null): void => {
    if (closedResult !== null) return
    append(decoder.end())
    if (carry !== '') {
      output = (output + cleanOutput(carry)).slice(-OUTPUT_LIMIT)
      carry = ''
    }
    closedResult = { code, timedOut, output }
    settle()
  }
  child.on('close', ended)
  // An updater may leave a background program behind that keeps the output open. It is not waited for.
  child.on('exit', code => {
    drainTimer = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      ended(code)
    }, drainMs)
  })

  return { result, stop }
}

/** Runs tools one at a time per lock, and never starts the same tool twice at once. */
export class UpdateQueue {
  private readonly locks = new Map<string, Promise<void>>()
  private readonly active = new Set<string>()

  isActive(id: string): boolean {
    return this.active.has(id)
  }

  /** Null when `id` is already running or waiting. */
  async run<T>(id: string, lock: string, onQueued: () => void, work: () => Promise<T>): Promise<T | null> {
    if (this.active.has(id)) return null
    this.active.add(id)
    const previous = this.locks.get(lock) ?? Promise.resolve()
    const queued = this.locks.has(lock)
    let release = (): void => {}
    const mine = new Promise<void>(done => { release = done })
    const tail = previous.then(() => mine)
    this.locks.set(lock, tail)
    try {
      if (queued) onQueued()
      await previous
      return await work()
    } finally {
      release()
      if (this.locks.get(lock) === tail) this.locks.delete(lock)
      this.active.delete(id)
    }
  }
}
