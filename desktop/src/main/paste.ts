// Copied text can carry characters nobody sees. In a terminal those are key presses: one can end the
// "this is pasted" mark early, another can run the line with no line break to ask about.

/** The text with every control character gone except tab and line breaks. */
export function cleanPaste(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}

export function lineCount(text: string): number {
  return text.split(/\r\n|\r|\n/).length
}
