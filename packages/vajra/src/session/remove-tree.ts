import { chmodSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Remove a directory the confined program could write in.
 *
 * Landlock does not mediate chmod, so a program in the shell can `chmod 0` a directory it may write in (its private
 * TMPDIR, the inbound-socket directory). A plain `rmSync` on that directory then fails with EACCES, and the host's
 * teardown threw out of an async handler: the process crashed before the post-session Git audit and the summary
 * ran, and left the proxy socket directory behind. So the modes are given back first. Directories are opened with
 * `lstat`, never followed, so a symbolic link the program planted is removed as a link and never chmod'ed through.
 * It never throws: a tree that still cannot be removed is reported by the return value, for the caller to say so.
 */
const MAX_DEPTH = 64

function reopen(path: string, depth: number): void {
  let info
  try { info = lstatSync(path) } catch { return }
  if (!info.isDirectory()) return
  try { chmodSync(path, 0o700) } catch { /* not ours, or already gone */ }
  if (depth >= MAX_DEPTH) return
  let names: string[]
  try { names = readdirSync(path) } catch { return }
  for (const name of names) reopen(join(path, name), depth + 1)
}

/** True when the tree is gone; false when something could not be removed (the caller says so, and goes on). */
export function removeTree(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch { /* a mode the program changed: give it back and try once more */ }
  reopen(path, 0)
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
