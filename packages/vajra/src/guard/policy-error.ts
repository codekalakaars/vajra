/**
 * A `.vajra.json` that Vajra refuses to run. The class lives on its own so the
 * network-policy parser can throw the same error the loader reports, without a
 * circular import between the two guard modules.
 */
export class PolicyFileError extends Error {}

/**
 * How to name a wrong policy value at the end of an error: `... not "bogus"`,
 * `... not a number`, `... not null`. A string is shown as written, truncated to
 * 40 characters (with an ellipsis when anything was cut), because seeing what
 * was written is what lets the developer fix the file. Control characters become
 * `?` first: these values come from the policy file, never from environment
 * variables, but a hostile or shared file must not be able to put newlines or
 * terminal escape sequences into the message the developer reads. Anything else
 * is named by type only, so an object or array value is never dumped into the
 * message.
 */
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
