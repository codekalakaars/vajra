import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, constants } from 'node:fs'
import { join } from 'node:path'

// Read-only, through the file's own descriptor with no-follow: this never moves or trusts a policy file (guard/policy-trust.ts is the one place that may set one aside).

export const NO_POLICY = 'none'

const MAX_POLICY_BYTES = 1024 * 1024

export function policyHash(text: string): string {
  return text === '' ? NO_POLICY : createHash('sha256').update(text).digest('hex')
}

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
