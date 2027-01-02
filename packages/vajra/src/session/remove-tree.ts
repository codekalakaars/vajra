import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Landlock does not mediate chmod, so the confined program can chmod 0 a directory it may write in and a plain rmSync then fails EACCES, crashing teardown before the git audit and summary ran; modes are given back first.
// Directories are lstat'd, never followed: a symlink the program planted is removed as a link and never chmod'ed through.
// Linux takes no path of 4096 bytes or more, but a program can make folders below that by entering them one by one.
const LONG = 2048

// A list instead of recursion, and no limit on the depth: the program decides how deep its folders go.
function reopen(path: string): void {
  const open = [path]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    try {
      if (!lstatSync(next).isDirectory()) continue
      chmodSync(next, 0o700)
      if (Buffer.byteLength(next) > LONG) {
        // Brought up to the top, where its path is short again. Everything above it is open by now.
        const nearer = join(path, `deep-${randomBytes(8).toString('hex')}`)
        renameSync(next, nearer)
        next = nearer
      }
    } catch {}
    try { for (const name of readdirSync(next)) open.push(join(next, name)) } catch {}
  }
}

export function removeTree(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {}
  reopen(path)
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
