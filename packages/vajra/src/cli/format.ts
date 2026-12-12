import { displaySafe } from './display.js'

// Shared formatting for human-readable command output. A terminal gets lines wrapped to its
// width with a hanging indent; a pipe or file gets the same logical lines unwrapped, so output
// stays stable and greppable. Wrapping never breaks or truncates a word: a path, host or rule
// longer than the space left goes on its own line whole, however far it overflows.

export interface TextStreamLike {
  isTTY?: boolean
  columns?: number
  write(chunk: string): unknown
}

export function terminalWidth(stream: Pick<TextStreamLike, 'isTTY' | 'columns'> = process.stdout): number | null {
  if (stream.isTTY !== true) return null
  const columns = stream.columns
  return typeof columns === 'number' && Number.isFinite(columns) && columns >= 20 ? Math.floor(columns) : null
}

// eslint-disable-next-line no-control-regex -- measuring printable width is the point
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export function visibleLength(text: string): number {
  return [...text.replace(ANSI, '')].length
}

// Where continuation lines start: under the value after a "label:" (or a padded label, a bullet
// or a numbered marker), otherwise flush with the line's own indent.
export function hangingIndentFor(line: string): string {
  const leading = /^ */.exec(line)?.[0].length ?? 0
  let rest = line.slice(leading)
  let width = leading
  const marker = /^(-|\d+\.)\s+/.exec(rest)
  if (marker !== null) {
    width += marker[0].length
    rest = rest.slice(marker[0].length)
  }
  const labelled = /^([A-Za-z][A-Za-z0-9_.\-][A-Za-z0-9_.\- ]{0,30}?):(\s+)/.exec(rest)
  if (labelled !== null && labelled[1]!.length <= 24 && !labelled[1]!.includes('  ')) {
    width += labelled[1]!.length + 1 + labelled[2]!.length
    return ' '.repeat(Math.min(width, 48))
  }
  const padded = /^([A-Z][A-Za-z ]*?)(\s{2,})(?=\S)/.exec(rest)
  if (padded !== null && !rest.startsWith('  ')) {
    width += padded[1]!.length + padded[2]!.length
    return ' '.repeat(Math.min(width, 48))
  }
  if (marker !== null) return ' '.repeat(width)
  return ' '.repeat(leading)
}

function wrapOneLine(line: string, width: number, indent: string): string[] {
  if (visibleLength(line) <= width) return [line]
  const leading = /^ */.exec(line)?.[0].length ?? 0
  const tokens = line.slice(leading).match(/\S+\s*/g) ?? []
  if (tokens.length === 0) return [line]
  // An indent past half the width would leave only a word or two per line; fall back to the
  // line's own indent there.
  const continuation = visibleLength(indent) > Math.floor(width / 2) ? ' '.repeat(leading) : indent
  const lines: string[] = []
  let current = ' '.repeat(leading)
  let currentLength = leading
  let startLength = leading
  tokens.forEach((token, index) => {
    const word = token.trimEnd()
    const placed = index === tokens.length - 1 ? word : token
    const placedLength = visibleLength(placed)
    const fits = currentLength + placedLength <= width
    if (currentLength > startLength && !fits) {
      lines.push(current.trimEnd())
      current = continuation
      currentLength = visibleLength(continuation)
      startLength = currentLength
    }
    if (currentLength === startLength && currentLength + visibleLength(word) > width) {
      // A single word wider than the space: its own line, whole.
      lines.push(`${current}${word}`)
      current = continuation
      currentLength = visibleLength(continuation)
      startLength = currentLength
      return
    }
    current += placed
    currentLength += placedLength
  })
  if (current.trim() !== '' || lines.length === 0) lines.push(current.trimEnd())
  return lines
}

export function wrapText(text: string, width: number, indent?: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    out.push(...wrapOneLine(line, width, indent ?? hangingIndentFor(line)))
  }
  return out
}

export function formatTable(headers: readonly string[], rows: readonly (readonly string[])[], gap = 2): string[] {
  const cells = (row: readonly string[]): string[] =>
    headers.map((_, index) => displaySafe(row[index] ?? ''))
  const head = headers.map(header => displaySafe(header))
  const body = rows.map(cells)
  const widths = headers.map((_, index) => Math.max(visibleLength(head[index]!), ...body.map(row => visibleLength(row[index]!))))
  const render = (row: readonly string[]): string =>
    row.map((cell, index) => index === row.length - 1 ? cell : `${cell}${' '.repeat(widths[index]! - visibleLength(cell))}`).join(' '.repeat(gap))
  return [render(head), ...body.map(render)]
}

export function printWrapped(text: string, stream: TextStreamLike = process.stdout, options?: { indent?: string }): void {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const width = terminalWidth(stream)
  if (width === null) {
    stream.write(`${body}\n`)
    return
  }
  stream.write(`${wrapText(body, width, options?.indent).join('\n')}\n`)
}
