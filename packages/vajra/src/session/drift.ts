import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, constants } from 'node:fs'
import { join } from 'node:path'

/**
 * Whether the rules on disk differ from the ones a running session started with, so `vajra status` and the dashboard
 * can say "restart to apply". Each session records a hash of its policy file's text (`NO_POLICY` when it started from
 * an in-memory preset with no file) and moves it forward when a live network edit is applied; this compares it to the
 * file now. It only reads, through the file's own descriptor and with no-follow, and it never moves or trusts a file:
 * `guard/policy-trust.ts` is the one place that may set a policy file aside.
 */

/** What a session records when it started with no `.vajra.json`. */
export const NO_POLICY = 'none'

const MAX_POLICY_BYTES = 1024 * 1024

export function policyHash(text: string): string {
  return text === '' ? NO_POLICY : createHash('sha256').update(text).digest('hex')
}

/**
 * True when the file now is not the one the session recorded, false when it is, null when that cannot be said (an older
 * record with no hash, or a project that cannot be read). A link, a folder or a file over 1 MiB is not a policy file a
 * session could have started from, so each is a change.
 */
export function policyDriftOf(meta: { project?: unknown; policyHash?: unknown }): boolean | null {
  if (typeof meta.policyHash !== 'string' || meta.policyHash === '') return null
  if (typeof meta.project !== 'string' || meta.project === '') return null
  let fd: number
  try {
    fd = openSync(join(meta.project, '.vajra.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return meta.policyHash !== NO_POLICY
    if (code === 'ELOOP' || code === 'ENXIO') return true
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > MAX_POLICY_BYTES) return true
    const buffer = Buffer.alloc(info.size)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read)
      if (n === 0) break
      read += n
    }
    return policyHash(buffer.subarray(0, read).toString('utf-8')) !== meta.policyHash
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}
