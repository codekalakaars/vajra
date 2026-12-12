// Agent-controlled text may legally contain ESC, C0/C1 controls and newlines: printed raw, an ESC sequence could clear or rewrite the developer's terminal and a newline forge a line of Vajra's own, so every control is shown as a visible \xNN marker.
export function displaySafe(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value)
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) as number
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, '0')}`
    } else if ((code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += ch
    }
  }
  return out
}

export function briefSafe(value: unknown, max = 500): string {
  const text = displaySafe(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function displayLine(line: string): string {
  const body = line.endsWith('\n') ? line.slice(0, -1) : line
  return `${displaySafe(body)}\n`
}

// The width to wrap to, or null when there is no terminal to wrap for: piped output stays one stable line per label, whatever width the developer's terminal happens to be, so it stays greppable and identical in logs.
export function terminalWidth(stream: { isTTY?: unknown; columns?: unknown } | null | undefined = process.stderr): number | null {
  if (!stream || stream.isTTY !== true) return null
  const columns = stream.columns
  return typeof columns === 'number' && Number.isFinite(columns) && columns >= 20 ? Math.floor(columns) : null
}

// One line of recorded file content, made safe to print as its own line: tabs become spaces (a tab is how the file indents, and `\x09` everywhere is not readable), and every other control is shown as a `\xNN` marker by displaySafe.
export function displayContentLine(line: string): string {
  let expanded = ''
  let column = 0
  for (const ch of line) {
    if (ch === '\t') {
      const spaces = 4 - (column % 4)
      expanded += ' '.repeat(spaces)
      column += spaces
    } else {
      expanded += ch
      column += 1
    }
  }
  return displaySafe(expanded)
}

const visibleLength = (text: string): number => [...text].length

export interface WrapUnit {
  text: string
  // Rendered between this unit and the next when they share a line; at a wrap it stays at the end of the broken line without its trailing space, so a list's comma is not lost.
  sep: string
}

// Greedy wrapping over whole units: a unit is never split, so a long path or host sits on its own line (and the terminal soft-wraps it) rather than being cut into a string that no longer matches anything. Nothing is dropped: every unit appears exactly once.
export function wrapUnits(units: readonly WrapUnit[], firstPrefix: string, restPrefix: string, width: number | null | undefined): string[] {
  if (units.length === 0) return [firstPrefix.trimEnd()]
  const limit = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : null
  const lines: string[] = []
  let line = firstPrefix
  let has = false
  let sep = ''
  for (const unit of units) {
    const text = displaySafe(unit.text)
    if (limit !== null && has && visibleLength(line) + visibleLength(sep) + visibleLength(text) > limit) {
      // Keep a list separator's comma at the end of the broken line, so the wrapped lines rejoin to exactly the unwrapped text.
      lines.push(line + sep.trimEnd())
      line = restPrefix
      has = false
      sep = ''
    }
    line += `${has ? sep : ''}${text}`
    sep = unit.sep
    has = true
  }
  lines.push(line)
  return lines
}

// Words of a prose text as wrap units, keeping a `{...}` group (see compactPaths) together so a wrap never lands inside it.
function wordUnits(text: string): WrapUnit[] {
  const units: WrapUnit[] = []
  let core = ''
  let depth = 0
  const flush = (): void => {
    if (core !== '') units.push({ text: core, sep: ' ' })
    core = ''
  }
  for (const ch of displaySafe(text)) {
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    if (ch === ' ' && depth === 0) flush()
    else core += ch
  }
  flush()
  if (units.length > 0) units[units.length - 1]!.sep = ''
  return units
}

export function wrapText(text: string, firstPrefix: string, restPrefix: string, width: number | null | undefined): string[] {
  return wrapUnits(wordUnits(text), firstPrefix, restPrefix, width)
}

// A `label: value` line, wrapped with the continuation aligned under the value.
export function labelledLines(prefix: string, value: string, width: number | null | undefined): string[] {
  const first = prefix === '' || prefix.endsWith(' ') ? prefix : `${prefix} `
  return wrapText(value, first, ' '.repeat(visibleLength(first)), width)
}

// Shorten a path list without dropping or merging entries: paths that share a parent and have plain names are written once as `parent/{child, child}`, which expands back to exactly the same paths. Anything whose name could make that ambiguous (a comma or a brace) is left spelled out in full.
export function compactPaths(paths: readonly string[]): string[] {
  const shown = paths.map(path => displaySafe(path))
  const parsed = shown.map(full => {
    const slash = full.endsWith('/') && full.length > 1
    const clean = slash ? full.slice(0, -1) : full
    const cut = clean.lastIndexOf('/')
    const parent = cut > 0 ? clean.slice(0, cut) : ''
    const child = cut > 0 ? clean.slice(cut + 1) : clean
    const plain = (value: string): boolean => value !== '' && !/[{},]/.test(value)
    return { full, slash, parent, child, groupable: plain(parent) && plain(child) }
  })
  const counts = new Map<string, number>()
  for (const entry of parsed) if (entry.groupable) counts.set(entry.parent, (counts.get(entry.parent) ?? 0) + 1)
  const emitted = new Set<string>()
  const out: string[] = []
  for (const entry of parsed) {
    if (!entry.groupable || (counts.get(entry.parent) ?? 0) < 2) {
      out.push(entry.full)
      continue
    }
    if (emitted.has(entry.parent)) continue
    emitted.add(entry.parent)
    const children = parsed
      .filter(item => item.groupable && item.parent === entry.parent)
      .map(item => (item.slash ? `${item.child}/` : item.child))
    out.push(`${entry.parent}/{${children.join(', ')}}`)
  }
  return out
}

// A `label: a, b, c` line over a list that is shown in full: compacted when asked for, and wrapped with the continuation aligned under the first entry.
export function listLines(prefix: string, items: readonly string[], width: number | null | undefined, options: { compact?: boolean } = {}): string[] {
  const shown = options.compact === true ? compactPaths(items) : items.map(item => displaySafe(item))
  const first = prefix === '' || prefix.endsWith(' ') ? prefix : `${prefix} `
  const units = shown.map((text, index): WrapUnit => ({ text, sep: index < shown.length - 1 ? ', ' : '' }))
  return wrapUnits(units, first, ' '.repeat(visibleLength(first)), width)
}

// A whole `vajra: ...` sentence, wrapped with a two-space hanging indent.
export function proseLines(text: string, width: number | null | undefined): string[] {
  return wrapText(text, '', '  ', width)
}
