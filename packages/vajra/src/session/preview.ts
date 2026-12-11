import { basename } from 'node:path'
import { displaySafe } from '../cli/display.js'
import { resolveProcessLister, type ProcessListSource } from '../platform/processes.js'
import { findAgent, findShellInnerPid, planRestart, quote } from './resume.js'

/**
 * What a restart will do, said before it happens: which agent is resumed and with what, and which other processes in
 * the shell will end. A dev server or a build the developer started in the shell is lost by a restart, and finding that
 * out afterwards is the worst time. Pure reading of the process table; nothing is signalled here.
 */

export interface RestartPreview {
  /** The agent that will be resumed, or null when none is running. */
  agent: string | null
  /** The command it is resumed with, secrets already dropped by the rebuild, cleaned for display; null with no agent. */
  resume: string | null
  /** Option names the restart does not carry over (a secret-looking value is never shown, only its name). */
  dropped: string[]
  /** Other processes in the shell that will end: names with a count, alphabetical, at most eight and a "more". */
  others: string[]
}

const MAX_NAMES = 8
const MAX_NAME = 40
const MAX_RESUME = 160
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh'])

/** Interpreters whose own name says little: `node vite` is more use to the developer than `node`. */
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'java', 'php'])

/**
 * A process as the developer would call it. The kernel's name is the thread name, which is `MainThread` for every node
 * program, so the command line is used: its executable, and for an interpreter the script it runs.
 */
function nameOf(proc: { name: string; args: readonly string[] }): string {
  const exe = proc.args[0] === undefined ? '' : basename(proc.args[0])
  if (exe === '') return proc.name === '' ? 'unknown' : proc.name
  const script = proc.args.slice(1).find(word => !word.startsWith('-'))
  return INTERPRETERS.has(exe.replace(/[0-9.]+$/, '')) && script !== undefined ? `${exe} ${basename(script)}` : exe
}

function clean(text: string, limit: number): string {
  const safe = displaySafe(text)
  return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe
}

export function restartPreview(rootPid: number, request: { kind: 'shell' } | { kind: 'command'; command: readonly string[] }, source?: ProcessListSource): RestartPreview {
  const all = resolveProcessLister(source)()
  const childrenOf = new Map<number, number[]>()
  for (const proc of all) childrenOf.set(proc.ppid, [...(childrenOf.get(proc.ppid) ?? []), proc.pid])
  const subtree = (pid: number): Set<number> => {
    const below = new Set<number>([pid])
    for (const next of below) for (const child of childrenOf.get(next) ?? []) below.add(child)
    return below
  }

  const found = findAgent(rootPid, source)
  const plan = planRestart(request, found)
  const inner = findShellInnerPid(rootPid, source)
  const innerProc = inner === null ? undefined : all.find(candidate => candidate.pid === inner)

  const skip = new Set<number>([rootPid])
  if (inner !== null) skip.add(inner)
  // The agent and everything it started end with it, and it is named above, so they are not listed again.
  if (plan.agent !== null) for (const pid of subtree(plan.agent.pid)) skip.add(pid)

  const counts = new Map<string, number>()
  for (const pid of subtree(rootPid)) {
    const proc = all.find(candidate => candidate.pid === pid)
    if (proc === undefined || skip.has(pid) || proc.name === 'bwrap') continue
    if (inner !== null && proc.ppid === inner) {
      // The guard's own helper is a second copy of the same program; it is Vajra's, not the developer's.
      if (innerProc !== undefined && proc.args[0] !== undefined && proc.args[0] === innerProc.args[0]) continue
      // The person's own shell is what is being restarted, not a thing lost by it.
      if (SHELLS.has(basename(proc.args[0] ?? proc.name))) continue
    }
    const name = clean(nameOf(proc), MAX_NAME)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const names = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
  const others = names.length > MAX_NAMES ? [...names.slice(0, MAX_NAMES), `and ${names.length - MAX_NAMES} more`] : names

  return {
    agent: plan.agent?.name ?? null,
    resume: plan.rebuilt === null ? null : clean(plan.rebuilt.command.map(quote).join(' '), MAX_RESUME),
    dropped: plan.rebuilt === null ? [] : [...plan.rebuilt.dropped, ...plan.rebuilt.secretDropped.map(flag => `${flag} (secret-looking)`)].map(name => clean(name, MAX_NAME)),
    others,
  }
}
