import { rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Remove a fixture tree, retrying the two errors a still-exiting process
 * causes: ENOTEMPTY (a dying process recreated or has not yet released a
 * file under the tree) and EBUSY (a file is still being written). A bare
 * `rmSync(..., { force: true })` throws ENOTEMPTY in that window; thrown
 * from a `t.after` hook it also skips every later cleanup hook, which is
 * how one removal failure used to orphan a whole session tree. Retrying
 * for a bounded window turns that race into a wait for the writers to
 * actually finish. Any other error, or a tree still failing at the
 * deadline, is thrown as-is: a permanent failure must stay visible.
 */
export async function removeTree(path, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (e) {
      const retryable = e && (e.code === 'ENOTEMPTY' || e.code === 'EBUSY')
      if (!retryable || Date.now() >= deadline) throw e
      await delay(100)
    }
  }
}
