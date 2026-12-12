export class PolicyFileError extends Error {}

// Control characters become ? first: a hostile or shared policy file must not put newlines or terminal escapes into the message; non-string values are named by type only, never dumped.
export function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    const shown = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?')
    return `"${shown.length > 40 ? `${shown.slice(0, 40)}...` : shown}"`
  }
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'object') return 'an object'
  return `a ${typeof value}`
}
