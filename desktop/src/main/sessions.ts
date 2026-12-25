// The terminals the app owns. Each runs `vajra`, which confines; the app only carries bytes.

export interface Pty {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  pause(): void
  resume(): void
  onData(listener: (data: string) => void): unknown
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown
}

export type Spawn = (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => Pty

export interface SessionSink {
  data(data: string): void
  exit(code: number): void
}

const MAX_INPUT = 1024 * 1024
/** Output waiting for the view. Past HIGH the terminal is paused until the view catches up to LOW. */
const HIGH_WATER = 1024 * 1024
const LOW_WATER = 128 * 1024
const MAX_BACKLOG = 4 * 1024 * 1024
export const HANGUP_WAIT_MS = 8000
/** Input the program has not read yet. node-pty queues it without limit, so the app sets one. */
const MAX_QUEUED = 4 * 1024 * 1024

/** node-pty has no public count of this; its version is pinned and a test checks the field. */
export function queuedInput(pty: unknown): number {
  const queue = (pty as { _writeStream?: { _writeQueue?: { buffer: Buffer; offset: number }[] } })._writeStream?._writeQueue
  return queue?.reduce((total, task) => total + task.buffer.length - task.offset, 0) ?? 0
}

interface Live {
  pty: Pty
  sink: SessionSink | null
  backlog: string
  unacked: number
  paused: boolean
  closing: boolean
  exitCode: number | null
  exited: Promise<void>
}

export class Sessions {
  private readonly live = new Map<number, Live>()
  private next = 1

  constructor(private readonly spawn: Spawn, private readonly onExit: (key: number, code: number) => void = () => {}) {}

  start(file: string, args: string[], cwd: string, env: Record<string, string>): number {
    const pty = this.spawn(file, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd, env })
    const key = this.next++
    let ended = (): void => {}
    const session: Live = { pty, sink: null, backlog: '', unacked: 0, paused: false, closing: false, exitCode: null, exited: new Promise(done => { ended = done }) }
    this.live.set(key, session)
    pty.onData(data => {
      if (session.sink === null) {
        session.backlog = (session.backlog + data).slice(-MAX_BACKLOG)
        return
      }
      this.send(session, data)
    })
    pty.onExit(({ exitCode }) => {
      session.exitCode = exitCode
      session.sink?.exit(exitCode)
      ended()
      this.onExit(key, exitCode)
    })
    return key
  }

  /** Start, then make what shows it. If that fails, the session is ended rather than left unseen. */
  async startWith(file: string, args: string[], cwd: string, env: Record<string, string>, show: (key: number) => Promise<void>): Promise<number> {
    const key = this.start(file, args, cwd, env)
    try {
      await show(key)
    } catch (error) {
      await this.close(key)
      throw error
    }
    return key
  }

  private send(session: Live, data: string): void {
    session.unacked += data.length
    session.sink?.data(data)
    if (!session.paused && session.unacked > HIGH_WATER) {
      session.paused = true
      session.pty.pause()
    }
  }

  attach(key: number, sink: SessionSink): void {
    const session = this.live.get(key)
    if (session === undefined) return
    session.sink = sink
    session.unacked = 0
    const backlog = session.backlog
    session.backlog = ''
    if (backlog !== '') this.send(session, backlog)
    if (session.exitCode !== null) sink.exit(session.exitCode)
  }

  ack(key: number, length: unknown): void {
    const session = this.live.get(key)
    if (session === undefined || typeof length !== 'number' || !(length > 0)) return
    session.unacked = Math.max(0, session.unacked - length)
    if (session.paused && session.unacked <= LOW_WATER) {
      session.paused = false
      session.pty.resume()
    }
  }

  input(key: number, data: unknown): void {
    const session = this.live.get(key)
    if (session === undefined || session.closing || session.exitCode !== null) return
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_INPUT) return
    if (queuedInput(session.pty) + data.length > MAX_QUEUED) return
    session.pty.write(data)
  }

  resize(key: number, cols: unknown, rows: unknown): void {
    const session = this.live.get(key)
    if (session === undefined || session.exitCode !== null) return
    const whole = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 2 && (value as number) <= max
    if (!whole(cols, 1000) || !whole(rows, 500)) return
    session.pty.resize(cols, rows)
  }

  pid(key: number): number | null {
    return this.live.get(key)?.pty.pid ?? null
  }

  running(): number[] {
    return [...this.live].filter(([, session]) => session.exitCode === null).map(([key]) => key)
  }

  /** Hang up, as closing a terminal does, and kill only what ignores it. */
  async close(key: number, waitMs: number = HANGUP_WAIT_MS): Promise<void> {
    const session = this.live.get(key)
    if (session === undefined) return
    session.sink = null
    session.closing = true
    if (session.exitCode === null) {
      if (session.paused) session.pty.resume()
      session.pty.kill('SIGHUP')
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<boolean>(done => { timer = setTimeout(() => done(true), waitMs) })
      if (await Promise.race([session.exited.then(() => false), late])) session.pty.kill('SIGKILL')
      clearTimeout(timer)
    }
    this.live.delete(key)
  }

  async closeAll(waitMs: number = HANGUP_WAIT_MS): Promise<void> {
    await Promise.all([...this.live.keys()].map(key => this.close(key, waitMs)))
  }
}
