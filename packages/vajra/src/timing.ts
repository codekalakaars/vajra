let enabled: boolean | undefined
let lastMark = 0

export function timingEnabled(): boolean {
  if (enabled === undefined) enabled = process.env.VAJRA_TIMING === '1'
  return enabled
}

export function timingMark(label: string): void {
  if (!timingEnabled()) return
  const now = performance.now()
  const delta = lastMark === 0 ? now : now - lastMark
  lastMark = now
  process.stderr.write(`vajra-timing: ${label} +${delta.toFixed(1)}ms (total ${now.toFixed(1)}ms)\n`)
}

export function timingMeasure<T>(label: string, step: () => T): T {
  if (!timingEnabled()) return step()
  const started = performance.now()
  try {
    return step()
  } finally {
    process.stderr.write(`vajra-timing: ${label} ${(performance.now() - started).toFixed(1)}ms\n`)
  }
}

export async function timingMeasureAsync<T>(label: string, step: () => Promise<T>): Promise<T> {
  if (!timingEnabled()) return step()
  const started = performance.now()
  try {
    return await step()
  } finally {
    process.stderr.write(`vajra-timing: ${label} ${(performance.now() - started).toFixed(1)}ms\n`)
  }
}
