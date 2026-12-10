import { descendantsOf, type ProcessListSource } from './processes.js'

/**
 * Freezing and thawing a worker together with everything it started.
 *
 * Stopping the worker alone is not enough. Every command it runs is put in a
 * process group of its own (`setpgid` in core's process.rs, so a timeout can
 * kill the whole command), which means a signal to the worker's group never
 * reaches a test run or a build — and those are where a Worker's CPU goes. So
 * the tree is found by walking the portable process list for parent links, and
 * each process in it is signalled directly.
 *
 * Stopped top-down: the worker first, so it cannot start a command while its
 * children are being found. A command can still fork in the moment between the
 * walk and its own stop, so the walk repeats until it finds nothing new.
 */

/** Every descendant of `root`, not including it. A supplied process list is used instead of reading the machine. */
export function descendants(root: number, source?: ProcessListSource): number[] {
  return descendantsOf(root, source)
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig)
  } catch {
    // Already gone: nothing to stop or continue.
  }
}

/** Stop `root` and every process under it. */
export function freezeTree(root: number, source?: ProcessListSource): void {
  signal(root, 'SIGSTOP')
  const stopped = new Set<number>()
  for (let pass = 0; pass < 5; pass++) {
    const fresh = descendants(root, source).filter(pid => !stopped.has(pid))
    if (fresh.length === 0) return
    for (const pid of fresh) {
      signal(pid, 'SIGSTOP')
      stopped.add(pid)
    }
  }
}

/** Continue every process under `root`, then `root` itself. */
export function thawTree(root: number, source?: ProcessListSource): void {
  for (const pid of descendants(root, source)) signal(pid, 'SIGCONT')
  signal(root, 'SIGCONT')
}
