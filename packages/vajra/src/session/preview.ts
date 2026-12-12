import { basename } from 'node:path'
import { displaySafe } from '../cli/display.js'
import { resolveProcessLister, type ProcessListSource } from '../platform/processes.js'
import { findAgent, findShellInnerPid, planRestart, quote } from './resume.js'

export interface RestartPreview {
  agent: string | null
  resume: string | null
  dropped: string[]
  others: string[]
}

const MAX_NAMES = 8
const MAX_NAME = 40
const MAX_RESUME = 160
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh'])

const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'java', 'php'])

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
  if (plan.agent !== null) for (const pid of subtree(plan.agent.pid)) skip.add(pid)

  const counts = new Map<string, number>()
  for (const pid of subtree(rootPid)) {
    const proc = all.find(candidate => candidate.pid === pid)
    if (proc === undefined || skip.has(pid) || proc.name === 'bwrap') continue
    if (inner !== null && proc.ppid === inner) {
      if (innerProc !== undefined && proc.args[0] !== undefined && proc.args[0] === innerProc.args[0]) continue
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
