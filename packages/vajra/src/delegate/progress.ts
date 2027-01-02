import { StringDecoder } from 'node:string_decoder'
import { safe } from '../activity/sanitize.js'

// What a helper is doing now, read from its own output, for the developer only. It can quote a file the main agent was not given, so it never goes to that agent.

const MAX_TEXT = 300

// One short line, safe to show. Null when there is nothing to say.
export function progressText(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const line = safe(text.slice(0, 4 * MAX_TEXT).replace(/\s+/g, ' ')).trim()
  if (line === '') return null
  return line.length <= MAX_TEXT ? line : `${line.slice(0, MAX_TEXT)}…`
}

// Hands on whole lines as they come. A line longer than `max` is dropped, and said so, instead of filling this process.
export function lineReader(max: number, line: (text: string) => void, tooLong: () => void): { push: (chunk: Buffer) => void; end: () => void } {
  const decoder = new StringDecoder('utf-8')
  let parts: string[] = []
  let size = 0
  let dropping = false
  const add = (text: string): void => {
    if (dropping || text === '') return
    size += text.length
    if (size <= max) { parts.push(text); return }
    parts = []
    dropping = true
    tooLong()
  }
  const finish = (): void => {
    const whole = parts.join('')
    const keep = !dropping && whole !== ''
    parts = []
    size = 0
    dropping = false
    if (keep) line(whole)
  }
  const take = (text: string): void => {
    let at = 0
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', at)) {
      add(text.slice(at, end))
      finish()
      at = end + 1
    }
    add(text.slice(at))
  }
  return { push: chunk => take(decoder.write(chunk)), end: () => { take(decoder.end()); finish() } }
}
