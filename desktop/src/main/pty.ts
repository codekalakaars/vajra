// A terminal whose unread input is bounded. node-pty queues input without limit and, while a program
// reads none, retries without pause, so a program that makes its terminal answer thousands of
// questions could stall the whole app.

import { readFileSync, write as fsWrite } from 'node:fs'
import { createRequire } from 'node:module'
import type { Pty, Spawn } from './sessions.js'

const require = createRequire(import.meta.url)
const library = require('node-pty') as { spawn: (...args: Parameters<Spawn>) => Pty & { readonly fd: number; on(event: 'close', listener: () => void): void } }

export const MAX_QUEUED = 4 * 1024 * 1024
const RETRY_MS = 10

type Write = (fd: number, buffer: Buffer, offset: number, length: number, position: null, done: (error: NodeJS.ErrnoException | null, written: number) => void) => void

/** Which terminal a descriptor is, or null once it is closed or is another kind of file. */
export function terminalAt(fd: number): string | null {
  try { return /^tty-index:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf-8'))?.[1] ?? null } catch { return null }
}

export class InputWriter {
  queued = 0
  private waiting = ''
  private current: Buffer | null = null
  private offset = 0
  private busy = false
  private stopped = false

  /** `same` says whether the descriptor is still this terminal's. */
  constructor(private readonly fd: number, private readonly same: () => boolean, private readonly write: Write = fsWrite as Write) {}

  /** False when it was dropped: the terminal has ended, or too much is still unread. */
  push(data: string): boolean {
    const bytes = Buffer.byteLength(data)
    if (this.stopped || this.queued + bytes > MAX_QUEUED) return false
    this.queued += bytes
    this.waiting += data
    if (!this.busy) this.next()
    return true
  }

  /** Nothing is written after this. */
  stop(): void {
    this.stopped = true
    this.waiting = ''
    this.current = null
    this.queued = 0
  }

  private readonly next = (): void => {
    if (this.stopped) return
    if (this.current === null) {
      this.busy = this.waiting !== ''
      if (!this.busy) return
      this.current = Buffer.from(this.waiting)
      this.waiting = ''
      this.offset = 0
    }
    this.busy = true
    // The descriptor is closed a moment before the exit is reported, and its number may go to another file.
    if (!this.same()) return this.stop()
    this.write(this.fd, this.current, this.offset, this.current.length - this.offset, null, (error, written) => {
      if (this.stopped || this.current === null) return
      if (error !== null) {
        if (error.code === 'EAGAIN') setTimeout(this.next, RETRY_MS)
        else this.stop()
        return
      }
      this.offset += written
      this.queued -= written
      if (this.offset >= this.current.length) this.current = null
      this.next()
    })
  }
}

export const spawnPty: Spawn = (file, args, options) => {
  const pty = library.spawn(file, args, options)
  const { fd } = pty
  const terminal = terminalAt(fd)
  const input = new InputWriter(fd, () => terminal !== null && terminalAt(fd) === terminal)
  // A program can close its terminal and live on, and the next terminal may then get the same descriptor.
  let open = true
  const closed = (): void => { open = false; input.stop() }
  pty.on('close', closed)
  pty.onExit(closed)
  return {
    pid: pty.pid,
    write: data => { input.push(data) },
    // The program may have ended a moment before its exit is reported.
    resize: (cols, rows) => { if (open && terminalAt(fd) === terminal) try { pty.resize(cols, rows) } catch {} },
    kill: signal => pty.kill(signal),
    pause: () => pty.pause(),
    resume: () => pty.resume(),
    onData: listener => pty.onData(listener),
    onExit: listener => pty.onExit(listener),
  }
}
