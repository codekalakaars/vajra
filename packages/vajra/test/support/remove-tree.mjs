import { rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

// Retry the two errors a still-exiting process causes (ENOTEMPTY, EBUSY) for a bounded window: a bare rmSync throws in that window, and thrown from t.after it skips every later cleanup hook, which is how one removal failure used to orphan a whole session tree.
// Any other error, or a tree still failing at the deadline, is thrown as-is: a permanent failure must stay visible.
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
