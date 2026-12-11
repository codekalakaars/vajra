// @codekalakaars/vajra-sandbox: the policy and the guards a confined shell is built from.
//
// What is here: the Linux-only platform check, the file policy (glob rules,
// compiled to the permissions the native addon enforces with Landlock), the
// `.vajra-sandbox.json` file that stores it, secret masking, change history for
// rollback, and freezing a process tree. The native addon does the confining.

export { createSandboxConfig, type SandboxConfig, type SandboxEnvironments, type FileRule, type CreateSandboxInput } from './config.js'
export {
  SUPPORTED_PLATFORMS,
  isSupportedPlatform,
  unsupportedPlatformMessage,
  assertSupportedPlatform,
  MINIMUM_NODE_MAJOR,
  nodeMajor,
  isSupportedNode,
  unsupportedNodeMessage,
  assertSupportedNode,
  type SupportedPlatform,
} from './platform.js'
export { matchesPattern, resolveFilePermission, resolveFilePermissions, filterFileEntries } from './file-rules.js'
export { loadSandboxConfig, loadSandboxEnvironments, saveSandboxConfig, saveSandboxEnvironments, DEFAULT_CONFIG_FILE } from './file-config.js'
export { ChangeHistory, type TaskChanges } from './change-history.js'
export { descendants, freezeTree, thawTree } from './freeze.js'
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
} from './processes.js'
export {
  createVirtualFileSystem,
  VirtualFileSystem,
  type VirtualFileSystemChange,
  type VirtualFileSystemListener,
  type VirtualFileSystemView,
} from './virtual-fs.js'
export { sandboxCapabilities, applySandbox, applySeccomp, type SandboxCapabilities, type SandboxResult } from './native.js'
export { traceSocketpair, closeFd, markFdsCloexec, installTraceFilter, startTraceSupervisor, type TraceOptions, type TraceSupervisor } from './native.js'
export { isMaskedName, scanProject, defaultPermissions, loadPermissions, permissionsFor, loadEnvFile, redact, runCommandAsyncTimeout, type EnvVar } from './native.js'
export type { FilePermissions, PermissionsConfig, ProjectFileEntry } from './types.js'
