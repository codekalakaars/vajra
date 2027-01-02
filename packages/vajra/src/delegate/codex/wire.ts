import type { Socket } from 'node:net'
import { lineReader } from '../progress.js'

// The first line on a connection says what it is for. What came after it stays in the socket for whoever reads on.
export function firstLine(socket: Socket, max: number, ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let held = Buffer.alloc(0)
    const done = (error: Error | null, line = ''): void => {
      clearTimeout(timer)
      socket.off('data', data)
      socket.off('close', gone)
      if (error === null) resolve(line)
      else { socket.destroy(); reject(error) }
    }
    const data = (chunk: Buffer): void => {
      held = Buffer.concat([held, chunk])
      const end = held.indexOf(10)
      if (end < 0 ? held.length > max : end > max) return done(new Error('the first line is too long'))
      if (end < 0) return
      socket.pause()
      const line = held.subarray(0, end).toString('utf-8')
      const rest = held.subarray(end + 1)
      done(null, line)
      if (rest.length > 0) socket.unshift(rest)
    }
    const gone = (): void => done(new Error('the connection closed before it said what it is for'))
    const timer = setTimeout(() => done(new Error('nothing was said in time')), ms)
    socket.on('data', data)
    socket.on('close', gone)
  })
}

const MAX_LINE = 32 * 1024 * 1024

// Whole JSON objects, one a line. Anything else is an error of the other side.
export function readObjects(stream: NodeJS.ReadableStream, each: (value: Record<string, unknown>) => void, bad: (why: string) => void): void {
  const lines = lineReader(MAX_LINE, line => {
    let value: unknown
    try { value = JSON.parse(line) } catch { return bad('a line that is not JSON') }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('a line that is not an object')
    each(value as Record<string, unknown>)
  }, () => bad('a line that is too long'))
  stream.on('data', chunk => { lines.push(chunk as Buffer) })
}

// Joined both ways. The end of either is the end of both.
export function join2(a: Socket, b: Socket): void {
  a.pipe(b)
  b.pipe(a)
  const end = (): void => { a.destroy(); b.destroy() }
  for (const one of [a, b]) { one.on('close', end); one.on('error', end) }
}
