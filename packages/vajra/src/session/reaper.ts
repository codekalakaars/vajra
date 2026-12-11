import { spawn, type ChildProcess } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'

/**
 * Removes the directories a session made on the host when Vajra itself is killed and cannot do it.
 *
 * SIGKILL cannot be caught, so after `kill -9 vajra` the egress socket directory, the staged home, the shims and the
 * private temporary directory would stay in the runtime and cache directories for good. A small helper process, started
 * once and not confined, holds the read end of a pipe whose write end only this process has. When this process ends in
 * any way at all, the kernel closes the pipe, the helper reads the end of it and removes what is still registered. It
 * needs no polling and no process id, so a recycled pid cannot fool it, and it is in its own session so the group
 * signal a host sends to stop a thread does not stop it before it has finished.
 *
 * The helper only ever removes a directory this process named, and only one whose name is one Vajra makes.
 */

/** The names Vajra gives the directories it makes for a session. Anything else is refused, here and in the helper. */
const OWN_NAMES = /^(vajra-(net|shims|home|gitconfig)-|view-tmp-)[A-Za-z0-9]+$/

const HELPER = `
const url = process.argv[1]
const own = ${OWN_NAMES.toString()}
const registered = new Set()
let pending = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  pending += chunk
  const lines = pending.split('\\n')
  pending = lines.pop()
  for (const line of lines) {
    const path = line.slice(1)
    if (line[0] === '+') registered.add(path)
    else if (line[0] === '-') registered.delete(path)
  }
})
process.stdin.on('end', async () => {
  const { removeTree } = await import(url)
  for (const path of registered) {
    if (path.startsWith('/') && own.test(path.slice(path.lastIndexOf('/') + 1))) removeTree(path)
  }
  process.exit(0)
})
`

let helper: ChildProcess | null = null

function start(): ChildProcess | null {
  if (helper !== null && helper.exitCode === null && helper.stdin?.writable === true) return helper
  try {
    // No environment: the helper needs nothing from this process's, and must not carry a session's variables around.
    const child = spawn(process.execPath, ['-e', HELPER, new URL('./remove-tree.js', import.meta.url).href, 'vajra-reaper'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} })
    // A failure to start or write is never a reason to stop the session; the normal teardown still runs.
    child.on('error', () => {})
    child.stdin?.on('error', () => {})
    child.unref()
    ;(child.stdin as unknown as { unref?: () => void } | null)?.unref?.()
    helper = child
    return child
  } catch {
    return null
  }
}

function tell(line: string): void {
  try { start()?.stdin?.write(line) } catch { /* the helper is a safety net, not a requirement */ }
}

/**
 * Have `paths` removed if this process dies without removing them. Returns the call that takes them off the
 * list again, for when the normal teardown has removed them itself.
 */
export function removeIfKilled(paths: readonly string[]): () => void {
  const accepted = paths.filter(path => isAbsolute(path) && OWN_NAMES.test(basename(path)))
  for (const path of accepted) tell(`+${path}\n`)
  return () => { for (const path of accepted) tell(`-${path}\n`) }
}
