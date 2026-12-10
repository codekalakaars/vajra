/**
 * Text the agent controls (file names, command lines, host names, error reasons) ends up in the
 * developer's terminal when they read a session's record. A terminal acts on escape sequences and
 * control characters: they can move the cursor, overwrite earlier lines, set the title, or print a
 * forged line that looks like Vajra's own. Every such character is shown as a visible `\xNN` / `\uNNNN`
 * escape instead, so what is printed is what was recorded.
 */

// C0 controls (including newline, carriage return, tab and ESC), DEL, C1 controls, and the Unicode
// characters that reorder or hide text (bidirectional overrides and isolates, zero-width joiners,
// line and paragraph separators).
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g

export function safe(text: string): string {
  return text.replace(UNSAFE, char => {
    const code = char.charCodeAt(0)
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`
  })
}
