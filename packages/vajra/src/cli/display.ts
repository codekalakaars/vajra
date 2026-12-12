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
