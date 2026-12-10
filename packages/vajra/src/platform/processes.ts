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
