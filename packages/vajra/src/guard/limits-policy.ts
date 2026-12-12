import { defaultDiskCapBytes, parseSize } from '../session/guardrails.js'
import { describeValue, PolicyFileError } from './policy-error.js'

export interface LimitsSettings {
  maxDisk?: string
  maxDiskBytes?: number
  maxProcesses?: number
}

const LIMITS_KEYS = new Set(['maxDisk', 'maxProcesses'])

export function formatLimitSize(bytes: number): string {
  if (bytes === 0) return '0'
  for (const [suffix, unit] of [['G', 1024 ** 3], ['M', 1024 ** 2], ['K', 1024]] as const) {
    if (bytes % unit === 0) return `${bytes / unit}${suffix}`
  }
  return `${bytes}`
}

export function isDisabledDiskSize(text: string): boolean {
  return /^0\s*b?$/i.test(text.trim())
}

export function parseLimitsPolicy(value: unknown, path: string, where: string): LimitsSettings {
  function fail(message: string): never { throw new PolicyFileError(`${path}: ${where} ${message}`) }
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`must be an object, not ${describeValue(value)}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!LIMITS_KEYS.has(key)) fail(`has unknown key "${key}"; known keys are ${where}.maxDisk, ${where}.maxProcesses`)
  }
  const out: LimitsSettings = {}
  const maxDisk = record.maxDisk
  if (maxDisk !== undefined) {
    if (typeof maxDisk !== 'string') fail(`.maxDisk must be a size string such as "2G" (or "0" to turn the cap off), not ${describeValue(maxDisk)}`)
    if (isDisabledDiskSize(maxDisk)) {
      out.maxDiskBytes = 0
    } else {
      try {
        out.maxDiskBytes = parseSize(maxDisk)
      } catch {
        fail(`.maxDisk "${maxDisk}" is not a size; use a number of bytes or a number with K, M, G or T (for example 2G), or "0" to turn the cap off`)
      }
    }
    out.maxDisk = maxDisk
  }
  const maxProcesses = record.maxProcesses
  if (maxProcesses !== undefined) {
    if (typeof maxProcesses !== 'number' || !Number.isInteger(maxProcesses) || maxProcesses < 0) {
      fail(`.maxProcesses must be a whole number of at least 1, or 0 to turn the process limit off, not ${describeValue(maxProcesses)}`)
    }
    out.maxProcesses = maxProcesses
  }
  return out
}

export function limitsSettingsJson(settings: LimitsSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (settings.maxDiskBytes !== undefined) out.maxDisk = settings.maxDisk ?? formatLimitSize(settings.maxDiskBytes)
  if (settings.maxProcesses !== undefined) out.maxProcesses = settings.maxProcesses
  return out
}

export interface FlooredLimits {
  effective: LimitsSettings
  ignored: boolean
}

function diskRank(bytes: number): number {
  return bytes === 0 ? Infinity : bytes
}

export function processLimitRank(count: number): number {
  return count === 0 ? Infinity : count
}

// The user's configuration is a floor the project file cannot loosen: a project may tighten a limit but never raise one above the user's, and never turn a finite user cap off (a project's 0 against a finite user cap is dropped; a user's own 0 stands unless tightened).
export function floorLimits(project: LimitsSettings, user: LimitsSettings | undefined): FlooredLimits {
  let ignored = false
  const effective: LimitsSettings = { ...project }

  if (project.maxDiskBytes !== undefined && user?.maxDiskBytes !== undefined) {
    if (diskRank(project.maxDiskBytes) > diskRank(user.maxDiskBytes)) {
      effective.maxDiskBytes = user.maxDiskBytes
      effective.maxDisk = user.maxDisk
      ignored = true
    }
  } else if (project.maxDiskBytes === undefined && user?.maxDiskBytes !== undefined) {
    effective.maxDiskBytes = user.maxDiskBytes
    effective.maxDisk = user.maxDisk
  }
  if (project.maxProcesses !== undefined && user?.maxProcesses !== undefined && processLimitRank(project.maxProcesses) > processLimitRank(user.maxProcesses)) {
    effective.maxProcesses = user.maxProcesses
    ignored = true
  } else if (project.maxProcesses === undefined && user?.maxProcesses !== undefined) {
    effective.maxProcesses = user.maxProcesses
  }

  return { effective, ignored }
}

export type LimitSource = 'flag' | 'user config' | 'project' | 'built-in defaults'

export interface ResolvedLimits {
  limits: { maxProcesses?: number; maxDiskBytes?: number }
  maxDiskBytes: number | null
  maxDisk: string | null
  maxDiskSource: LimitSource
  maxDiskDisabled: boolean
  maxProcesses: number | null
  maxProcessesSource: LimitSource
  maxProcessesDisabled: boolean
}

export function resolveEffectiveLimits(options: {
  flag?: { maxProcesses?: number; maxDiskBytes?: number }
  configured?: LimitsSettings
  configuredSource?: 'user config' | 'project'
  configuredSources?: { maxDisk?: LimitSource; maxProcesses?: LimitSource }
  freeBytes?: number
}): ResolvedLimits {
  const configured = options.configured ?? {}
  const configuredSource: LimitSource = options.configuredSource ?? 'user config'
  const diskConfiguredSource: LimitSource = options.configuredSources?.maxDisk ?? configuredSource
  const processesConfiguredSource: LimitSource = options.configuredSources?.maxProcesses ?? configuredSource

  let maxDiskBytes: number | null
  let maxDisk: string | null
  let maxDiskSource: LimitSource
  let maxDiskDisabled = false
  if (options.flag?.maxDiskBytes !== undefined) {
    maxDiskSource = 'flag'
    if (options.flag.maxDiskBytes === 0) {
      maxDiskBytes = null
      maxDisk = '0'
      maxDiskDisabled = true
    } else {
      maxDiskBytes = options.flag.maxDiskBytes
      maxDisk = formatLimitSize(options.flag.maxDiskBytes)
    }
  } else if (configured.maxDiskBytes !== undefined) {
    maxDiskSource = diskConfiguredSource
    if (configured.maxDiskBytes === 0) {
      maxDiskBytes = null
      maxDisk = configured.maxDisk ?? '0'
      maxDiskDisabled = true
    } else {
      maxDiskBytes = configured.maxDiskBytes
      maxDisk = configured.maxDisk ?? formatLimitSize(configured.maxDiskBytes)
    }
  } else {
    maxDiskSource = 'built-in defaults'
    maxDiskBytes = defaultDiskCapBytes(options.freeBytes ?? 0)
    maxDisk = formatLimitSize(maxDiskBytes)
  }

  let maxProcesses: number | null
  let maxProcessesSource: LimitSource
  let maxProcessesDisabled = false
  if (options.flag?.maxProcesses !== undefined) {
    maxProcessesSource = 'flag'
    if (options.flag.maxProcesses === 0) {
      maxProcesses = null
      maxProcessesDisabled = true
    } else {
      maxProcesses = options.flag.maxProcesses
    }
  } else if (configured.maxProcesses !== undefined) {
    maxProcessesSource = processesConfiguredSource
    if (configured.maxProcesses === 0) {
      maxProcesses = null
      maxProcessesDisabled = true
    } else {
      maxProcesses = configured.maxProcesses
    }
  } else {
    maxProcesses = null
    maxProcessesSource = 'built-in defaults'
  }

  return {
    limits: {
      ...(maxProcesses !== null ? { maxProcesses } : {}),
      ...(maxDiskBytes !== null ? { maxDiskBytes } : {}),
    },
    maxDiskBytes,
    maxDisk,
    maxDiskSource,
    maxDiskDisabled,
    maxProcesses,
    maxProcessesSource,
    maxProcessesDisabled,
  }
}
