import type { FilePermissions } from './types.js'

/** A single file access rule, matched against project-relative paths. */
export interface FileRule {
  pattern: string
  read?: boolean
  write?: boolean
  edit?: boolean
  delete?: boolean
}

export interface CreateSandboxInput {
  projectDir: string
  defaultPermissions?: FilePermissions
  fileRules?: FileRule[]
  allowUnenforced?: boolean
  readExecutePaths?: string[]
  readWritePaths?: string[]
}

export interface SandboxConfig {
  readonly version: 1
  readonly projectDir: string
  readonly defaultPermissions: FilePermissions
  readonly fileRules: readonly FileRule[]
  readonly allowUnenforced: boolean
  readonly readExecutePaths: readonly string[]
  readonly readWritePaths: readonly string[]
}

/** Map of environment name → sandbox config. */
export type SandboxEnvironments = Record<string, SandboxConfig>

const DEFAULT_FILE_PERMISSIONS: FilePermissions = {
  read: true,
  write: false,
  edit: false,
  delete: false,
}

/** Build an immutable sandbox configuration. */
export function createSandboxConfig(input: CreateSandboxInput): SandboxConfig {
  const config: SandboxConfig = {
    version: 1,
    projectDir: input.projectDir,
    defaultPermissions: input.defaultPermissions ?? { ...DEFAULT_FILE_PERMISSIONS },
    fileRules: Object.freeze([...(input.fileRules ?? [])]),
    allowUnenforced: input.allowUnenforced ?? false,
    readExecutePaths: Object.freeze([...(input.readExecutePaths ?? [])]),
    readWritePaths: Object.freeze([...(input.readWritePaths ?? [])]),
  }
  return Object.freeze(config)
}
