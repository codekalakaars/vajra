// Copied text can carry characters nobody sees. In a terminal those are key presses: one can end the
// "this is pasted" mark early, another can run the line with no line break to ask about.

/** The text with every control character gone except tab and line breaks. */
export function cleanPaste(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}

export function lineCount(text: string): number {
  return text.split(/\r\n|\r|\n/).length
}

export interface Key {
  key: string
  code: string
  control: boolean
  shift: boolean
  alt: boolean
  meta: boolean
}

/** What a key press means for the clipboard: 'key' is Ctrl+V, which belongs to the program in the terminal. */
export function clipboardKey(input: Key): 'copy' | 'paste' | 'key' | null {
  // On a layout with no Latin letters the browser goes by the key's place, so this must too.
  const is = (letter: string): boolean => /^[a-z]$/i.test(input.key) ? input.key.toLowerCase() === letter : input.code === `Key${letter.toUpperCase()}`
  // The key's name, not its place: Insert is on the number pad too, and some keyboards have a Paste key.
  if (input.key === 'Paste' || (input.shift && input.key === 'Insert')) return 'paste'
  if (!input.control || input.alt || input.meta) return null
  if (is('v')) return input.shift ? 'paste' : 'key'
  return is('c') && input.shift ? 'copy' : null
}
