/**
 * Building blocks for Seatbelt profiles (the `sandbox-exec` language, SBPL).
 *
 * A profile is text that is handed to the kernel, so anything put into it from outside (a file name, a
 * path the policy names, a host) must not be able to end its string and add rules of its own. Every path
 * therefore goes through `literal`, which refuses what it cannot quote safely instead of escaping its
 * way around it.
 */

import { isAbsolute } from 'node:path'

export class SbplError extends Error {}

/**
 * A quoted SBPL string for an absolute path. Seatbelt strings use backslash escapes for `"` and `\`.
 * A control character (a newline above all) has no safe spelling in a profile line, so a path holding
 * one is refused: nothing legitimate is named that way, and a hostile file name must not reach the profile.
 */
export function quote(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(path)) throw new SbplError(`a path with a control character cannot be put in a Seatbelt profile: ${JSON.stringify(path)}`)
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** `(subpath "/x")`: the directory and everything under it. The path must be absolute. */
export function subpath(path: string): string {
  if (!isAbsolute(path)) throw new SbplError(`a Seatbelt path must be absolute: ${JSON.stringify(path)}`)
  return `(subpath ${quote(path)})`
}

/** `(literal "/x")`: exactly this path, not what is under it. The path must be absolute. */
export function literal(path: string): string {
  if (!isAbsolute(path)) throw new SbplError(`a Seatbelt path must be absolute: ${JSON.stringify(path)}`)
  return `(literal ${quote(path)})`
}

/** The ancestors of a path, root excluded, shallowest first: `/a/b/c` gives `/a`, `/a/b`. */
export function ancestors(path: string): string[] {
  const parts = path.split('/').filter(part => part !== '')
  const out: string[] = []
  for (let i = 1; i < parts.length; i++) out.push(`/${parts.slice(0, i).join('/')}`)
  return out
}
