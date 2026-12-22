import { spawn, type ChildProcess } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'

// SIGKILL cannot be caught, so a detached helper holds the read end of a pipe whose write end only this process has; our death in any way closes it and the helper removes what is registered.
// The helper is in its own session (a group signal stopping a thread does not stop it first) and only ever removes a directory this process named whose name is one Vajra makes.
// Before that it ends a sandbox built on one of those directories, for the case where bubblewrap could not end it itself (end-sandbox.ts).

const OWN_NAMES = /^(vajra-(net|shims|home|gitconfig)-|view-tmp-)[A-Za-z0-9]+$/

const HELPER = `
const [, url, endUrl] = process.argv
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
  const { endSandbox } = await import(endUrl)
  const paths = [...registered].filter(path => path.startsWith('/') && own.test(path.slice(path.lastIndexOf('/') + 1)))
  // Vajra can have died just as it started bubblewrap, before that process carries its own command line, so this looks for about a third of a second.
  for (const path of paths) endSandbox(path, 30)
  for (const path of paths) removeTree(path)
  process.exit(0)
})
`

let helper: ChildProcess | null = null

function start(): ChildProcess | null {
  if (helper !== null && helper.exitCode === null && helper.stdin?.writable === true) return helper
  try {
    // No environment: the helper needs nothing from this process's, and must not carry a session's variables around.
    const child = spawn(process.execPath, ['-e', HELPER, new URL('./remove-tree.js', import.meta.url).href, new URL('./end-sandbox.js', import.meta.url).href, 'vajra-reaper'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} })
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
  try { start()?.stdin?.write(line) } catch {}
}

export function removeIfKilled(paths: readonly string[]): () => void {
  const accepted = paths.filter(path => isAbsolute(path) && OWN_NAMES.test(basename(path)))
  for (const path of accepted) tell(`+${path}\n`)
  return () => { for (const path of accepted) tell(`-${path}\n`) }
}
