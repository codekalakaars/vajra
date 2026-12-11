import { listProcesses } from '../platform/processes.js'
import { findAgent, findShellInnerPid } from './resume.js'

/**
 * The processes of a session that overload protection must not stop while anything else can be stopped: the session's
 * outer process, the guard's inner process and its helper, the person's shell (or the one directly started command), and
 * the agent. Stopping the agent is the last resort, because the agent is the point of the session; the branches under it
 * (a build, a dev server, a runaway tool) are what gets stopped first.
 */
export function protectedChain(rootPid: number): ReadonlySet<number> {
  const keep = new Set<number>([rootPid])
  const inner = findShellInnerPid(rootPid)
  if (inner !== null) {
    keep.add(inner)
    // Every process between the root and the inner one (bubblewrap runs as two processes), or stopping one stops the session.
    const parents = new Map(listProcesses().map(proc => [proc.pid, proc.ppid]))
    for (let up = parents.get(inner); up !== undefined && up > 1 && !keep.has(up); up = parents.get(up)) keep.add(up)
    // Everything the inner process started: the shell or the command, and its own helper.
    for (const proc of listProcesses()) if (proc.ppid === inner) keep.add(proc.pid)
  }
  const agent = findAgent(rootPid)
  if (agent !== null) keep.add(agent.pid)
  return keep
}
