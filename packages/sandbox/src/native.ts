import { createRequire } from 'node:module'
import type * as Native from '@codekalakaars/vajra-native'
import type { TraceSupervisor, TraceOptions, SandboxCapabilities, SandboxResult } from '@codekalakaars/vajra-native'

export type { SandboxCapabilities, SandboxResult, TraceOptions, TraceSupervisor }

/**
 * The native addon, loaded the first time one of its functions is called and not when this module is
 * imported. The addon exists for Linux only (Landlock and seccomp are Linux kernel features), and
 * importing this package must still work where it is absent, because most of the package is pure
 * policy code. Calling an addon function on a platform without the addon throws the loader's own
 * clear message.
 */
const load = createRequire(import.meta.url)
let addon: typeof Native | undefined
function native(): typeof Native {
  addon ??= load('@codekalakaars/vajra-native') as typeof Native
  return addon
}

export const sandboxCapabilities: typeof Native.sandboxCapabilities = (...args) => native().sandboxCapabilities(...args)
export const applySandbox: typeof Native.applySandbox = (...args) => native().applySandbox(...args)
export const applySeccomp: typeof Native.applySeccomp = (...args) => native().applySeccomp(...args)
export const traceSocketpair: typeof Native.traceSocketpair = (...args) => native().traceSocketpair(...args)
export const closeFd: typeof Native.closeFd = (...args) => native().closeFd(...args)
export const markFdsCloexec: typeof Native.markFdsCloexec = (...args) => native().markFdsCloexec(...args)
export const installTraceFilter: typeof Native.installTraceFilter = (...args) => native().installTraceFilter(...args)

/** The trace supervisor's typed door: one JSON event string per callback. */
export function startTraceSupervisor(socketFd: number, options: TraceOptions, callback: (json: string) => void): TraceSupervisor {
  return native().startTraceSupervisor(socketFd, options, callback)
}

import type { PermissionsConfig, ProjectFileEntry } from './types.js'

/** Shape returned by the native `loadEnvFile` / consumed by `redact`. */
export interface EnvVar {
  key: string
  value: string
}

/** Public template suffixes that must remain readable. */
const PUBLIC_ENV_SUFFIXES = new Set([
  'example',
  'sample',
  'template',
  'defaults',
  'default',
  'dist',
])

/**
 * Basename masking rule — mirrors permissions.rs is_masked.
 * Masks `.env` and environment-specific variants such as `.env.local`,
 * `.env.production`, and `.env.development`, while leaving public templates
 * like `.env.example` readable.
 */
export function isMaskedName(name: string): boolean {
  if (name === '.env') return true
  if (!name.startsWith('.env.')) return false
  const segments = name.slice('.env.'.length).split('.')
  return !segments.some((segment) => PUBLIC_ENV_SUFFIXES.has(segment.toLowerCase()))
}

export function scanProject(projectDir: string): ProjectFileEntry[] {
  return native().scanProject(projectDir)
}

export function defaultPermissions(): PermissionsConfig {
  return native().defaultPermissions()
}

export function loadPermissions(projectDir: string): PermissionsConfig | null {
  return native().loadPermissions(projectDir)
}

export function permissionsFor(config: PermissionsConfig, path: string) {
  return native().permissionsFor(config, path)
}

export function runCommandAsyncTimeout(
  command: string,
  args: string[] | undefined,
  cwd: string | undefined,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return native().runCommandAsyncTimeout(command, args, cwd, timeoutMs)
}

export function loadEnvFile(path: string): EnvVar[] {
  return native().loadEnvFile(path)
}

export function redact(text: string, secrets: EnvVar[]): string {
  return native().redact(text, secrets)
}
