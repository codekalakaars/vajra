/**
 * The vajra package's process-inspection surface: one place that answers
 * "what processes are running, who started whom, and is this one still there?"
 * on Linux and on macOS.
 *
 * Linux is read from `/proc` exactly as the scattered readers in this package
 * used to read it. macOS has no `/proc`, so there the same facts come from
 * parsing `/bin/ps -axo pid=,ppid=,comm=,args=` (see the sandbox module for
 * how the split is made and why `argsExact` is false there). Choosing by the
 * running platform, with an override for tests, lives in the one implementation.
 *
 * The implementation sits in the sandbox package, below this one, because
 * freezing a tree in that package needs the same list and a package cannot
 * import from a package that depends on it. This module re-exports it under
 * the vajra package's own `platform/` name so vajra callers need not know
 * where it is kept. Re-exporting the submodule (not the sandbox index) keeps
 * importing this file free of the native addon's module.
 */
import { readFileSync } from 'node:fs'
import { processExists } from '@codekalakaars/vajra-sandbox/processes'

export {
  listProcesses,
  listLinuxProcesses,
  readLinuxProcesses,
  listMacosProcesses,
  listDarwinProcesses,
  listMacOSProcesses,
  listProcessesForPlatform,
  parseMacPsLine,
  parseMacPsOutput,
  parseDarwinPsOutput,
  parsePsOutput,
  parseMacOSPsOutput,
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

/** The rest of `/proc/<pid>/stat` after the command name, split into fields; the name may itself hold spaces and parentheses. */
function statFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  } catch {
    return null
  }
}

/** Field 22 of `/proc/<pid>/stat`: the process's start time in clock ticks since boot, or null where there is nothing to read. */
export function procStartTime(pid: number): string | null {
  return statFields(pid)?.[19] ?? null
}

/**
 * Whether a pid is a live process, not merely an unreaped one: signal 0 also
 * answers for a zombie, whose parent has not waited for it yet, so the state
 * letter in `/proc/<pid>/stat` decides ('Z' is gone for every purpose here).
 *
 * With the start time a record kept of the process, only that process counts:
 * a pid is reused by unrelated processes, so an existing process that started
 * at another time is not the recorded one. Without `/proc` to compare, a
 * recorded session is not taken as running.
 */
export function processLive(pid: number, recordedStart?: string): boolean {
  if (!processExists(pid)) return false
  const fields = statFields(pid)
  if (recordedStart !== undefined && recordedStart !== '') return fields !== null && fields[19] === recordedStart
  if (fields === null) return true // signal 0 said it exists and /proc cannot say more
  return fields[0] !== 'Z'
}
