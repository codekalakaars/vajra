// Re-exporting the sandbox submodule (not its index) keeps importing this file free of the native addon module.
import { readFileSync } from 'node:fs'
import { processExists } from '@codekalakaars/vajra-sandbox/processes'

export {
  listProcesses,
  listLinuxProcesses,
  readLinuxProcesses,
  listProcessesForPlatform,
  processExists,
  processGone,
  waitGone,
  waitForGone,
  descendantsOf,
  childrenOf,
  parentOf,
  normalizeProcess,
  normalizeProcesses,
  resolveProcessLister,
  type ProcessInfo,
  type ProcessLister,
  type ListProcessesOptions,
  type ProcessListSource,
} from '@codekalakaars/vajra-sandbox/processes'

function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  } catch {
    return null
  }
}

export function procStartTime(pid: number): string | null {
  return statFields(pid)?.[19] ?? null
}

// Signal 0 also answers for a zombie, so the stat state letter decides ('Z' is gone for every purpose here); with a recorded start time only that process counts — a reused pid started at another time is not the recorded one.
export function processLive(pid: number, recordedStart?: string): boolean {
  if (!processExists(pid)) return false
  const fields = statFields(pid)
  if (recordedStart !== undefined && recordedStart !== '') return fields !== null && fields[19] === recordedStart
  if (fields === null) return true
  return fields[0] !== 'Z'
}
