import { spawnSync } from 'node:child_process'
import { gitEnv } from '../delegate/git.js'
import { hostProgram } from '../guard/host-program.js'

// A hidden path is absent from the view, so to Git in the shell a tracked one is deleted, and `git commit -a` or `git add -A` would commit that. Nothing in Git's configuration changes this without writing the developer's own index, so commit mode and a hidden tracked path do not go together.

const TIMEOUT_MS = 30_000
const MAX_BYTES = 4 * 1024 * 1024

// The hidden paths Git tracks, or has tracked in the last commit. Throws when Git cannot say.
export function hiddenTracked(project: string, hidden: readonly string[]): string[] {
  if (hidden.length === 0) return []
  const program = hostProgram('git')
  if (program === null) throw new Error('git was not found in a system folder, or in a PATH folder the agent cannot write')
  const run = (args: readonly string[]): { status: number | null; out: string; full: boolean } => {
    const done = spawnSync(program, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', `--work-tree=${project}`, '--literal-pathspecs', ...args], { cwd: project, env: gitEnv(), encoding: 'utf-8', timeout: TIMEOUT_MS, maxBuffer: MAX_BYTES, stdio: ['ignore', 'pipe', 'ignore'] })
    return { status: done.status, out: done.stdout ?? '', full: (done.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS' }
  }
  // With the last commit's files too: one staged as deleted is still in it. A repository without a commit has none.
  const tree = run(['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']).status === 0 ? ['--with-tree=HEAD'] : []
  return hidden.filter(path => {
    const { status, out, full } = run(['ls-files', '--cached', '-z', ...tree, '--', path])
    if (full) return true
    if (status !== 0) throw new Error('Git could not list the files it tracks')
    return out !== ''
  })
}
