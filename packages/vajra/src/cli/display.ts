/**
 * Render an untrusted string for a terminal without letting it act on one.
 *
 * File names, command lines and host names are agent-controlled on Linux:
 * they may legally contain ESC, other C0/C1 controls and newlines. Printed
 * raw, an ESC sequence could clear or rewrite the developer's terminal and
 * a newline could forge a line that looks like Vajra's own. Every control
 * character is therefore shown as a visible `\xNN` marker instead, which
 * keeps the text legible as evidence while making it inert to print.
 */
export function displaySafe(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value)
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) as number
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, '0')}`
    } else if ((code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) {
      // Text that reorders or hides what is printed: bidirectional overrides and isolates, zero-width
      // characters, line and paragraph separators.
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += ch
    }
  }
  return out
}

/**
 * A refusal message that may echo a caller's argument: terminal-safe (above) and bounded, so a
 * 100 KiB argument cannot flood the terminal back. The cut is marked, never silent.
 */
export function briefSafe(value: unknown, max = 500): string {
  const text = displaySafe(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * One line of Vajra's own output that may carry names from the project (folder and file names, host names).
 * The trailing newline is Vajra's; everything before it is shown with controls made visible, an embedded
 * newline included, so a hostile file name can neither move the cursor nor forge a second `vajra:` line.
 */
export function displayLine(line: string): string {
  const body = line.endsWith('\n') ? line.slice(0, -1) : line
  return `${displaySafe(body)}\n`
}
