import { listProcesses } from '../platform/processes.js'
import { findAgent, findShellInnerPid } from './resume.js'

export function protectedChain(rootPid: number): ReadonlySet<number> {
  const keep = new Set<number>([rootPid])
  const inner = findShellInnerPid(rootPid)
  if (inner !== null) {
    keep.add(inner)
    const parents = new Map(listProcesses().map(proc => [proc.pid, proc.ppid]))
    for (let up = parents.get(inner); up !== undefined && up > 1 && !keep.has(up); up = parents.get(up)) keep.add(up)
    for (const proc of listProcesses()) if (proc.ppid === inner) keep.add(proc.pid)
  }
  const agent = findAgent(rootPid)
  if (agent !== null) keep.add(agent.pid)
  return keep
}
