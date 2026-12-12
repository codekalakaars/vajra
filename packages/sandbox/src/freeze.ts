import { descendantsOf, type ProcessListSource } from './processes.js'

// Stop the worker first, so it cannot start a command while its children are being found.
// A command can fork between the walk and its stop, so repeat the walk until nothing new appears.

/** Every descendant of `root`, not including it. */
export function descendants(root: number, source?: ProcessListSource): number[] {
  return descendantsOf(root, source)
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig)
  } catch {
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
