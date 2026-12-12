import { chmodSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Landlock does not mediate chmod, so the confined program can chmod 0 a directory it may write in and a plain rmSync then fails EACCES, crashing teardown before the git audit and summary ran; modes are given back first.
// Directories are lstat'd, never followed: a symlink the program planted is removed as a link and never chmod'ed through.
const MAX_DEPTH = 64

function reopen(path: string, depth: number): void {
  let info
  try { info = lstatSync(path) } catch { return }
  if (!info.isDirectory()) return
  try { chmodSync(path, 0o700) } catch {   }
  if (depth >= MAX_DEPTH) return
  let names: string[]
  try { names = readdirSync(path) } catch { return }
  for (const name of names) reopen(join(path, name), depth + 1)
}

export function removeTree(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {   }
  reopen(path, 0)
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
