/**
 * Opt-in startup phase timings, for `VAJRA_TIMING=1`.
 *
 * A host program that starts one confined `vajra run --headless` per agent
 * thread and per turn pays startup time constantly. With `VAJRA_TIMING=1` in the
 * environment, the startup path writes one `vajra-timing:` line per measured
 * phase to stderr, naming the phase and how long it took. It is a diagnostic
 * only: it changes no decision, and with the variable unset every call here
 * is a pass-through. The benchmark that uses it is
 * `packages/vajra/scripts/bench-startup.mjs --timing`.
 *
 * `timingMark` lines report the time since the previous mark and since the
 * process started (`performance.now()` counts from the process origin), so a
 * run reads as a sequence of phases. `timingMeasure` wraps one synchronous or
 * asynchronous step and reports only that step's duration.
 *
 * The variable reaches the inner guard process the same way
 * `VAJRA_ALLOW_DEGRADED` does: `prepareLaunch` sets it as one of Vajra's own
 * environment values, which the env policy can never filter out, so the inner
 * process reports its own phases (`inner-*`) on the same stderr.
 */

let enabled: boolean | undefined
let lastMark = 0

export function timingEnabled(): boolean {
  if (enabled === undefined) enabled = process.env.VAJRA_TIMING === '1'
  return enabled
}

/** One `vajra-timing:` line naming `label`, the time since the last mark, and the total since process start. */
export function timingMark(label: string): void {
  if (!timingEnabled()) return
  const now = performance.now()
  const delta = lastMark === 0 ? now : now - lastMark
  lastMark = now
  process.stderr.write(`vajra-timing: ${label} +${delta.toFixed(1)}ms (total ${now.toFixed(1)}ms)\n`)
}

/** Run `step`, reporting how long it took under `label`. The step's result (or refusal) passes through unchanged. */
export function timingMeasure<T>(label: string, step: () => T): T {
  if (!timingEnabled()) return step()
  const started = performance.now()
  try {
    return step()
  } finally {
    process.stderr.write(`vajra-timing: ${label} ${(performance.now() - started).toFixed(1)}ms\n`)
  }
}

/** The asynchronous form of {@link timingMeasure}. */
export async function timingMeasureAsync<T>(label: string, step: () => Promise<T>): Promise<T> {
  if (!timingEnabled()) return step()
  const started = performance.now()
  try {
    return await step()
  } finally {
    process.stderr.write(`vajra-timing: ${label} ${(performance.now() - started).toFixed(1)}ms\n`)
  }
}
