import { parseSize } from '../session/guardrails.js'
import { describeValue, PolicyFileError } from './policy-error.js'

export {
  floorLimits,
  formatLimitSize,
  isDisabledDiskSize,
  limitsSettingsJson,
  parseLimitsPolicy,
  resolveEffectiveLimits,
  type FlooredLimits,
  type LimitSource,
  type LimitsSettings,
  type ResolvedLimits,
} from './limits-policy.js'

export interface OverloadSettings {
  maxMemory?: string
  maxMemoryBytes?: number
  maxCpuCores?: number
  graceSeconds?: number
  enabled?: boolean
}

const OVERLOAD_KEYS = new Set(['maxMemory', 'maxCpu', 'graceSeconds', 'enabled'])

export function formatOverloadSize(bytes: number): string {
  for (const [suffix, unit] of [['G', 1024 ** 3], ['M', 1024 ** 2], ['K', 1024]] as const) {
    if (bytes % unit === 0) return `${bytes / unit}${suffix}`
  }
  return `${bytes}`
}

export function parseOverloadPolicy(value: unknown, path: string, where: string): OverloadSettings {
  function fail(message: string): never { throw new PolicyFileError(`${path}: ${where} ${message}`) }
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`must be an object, not ${describeValue(value)}`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!OVERLOAD_KEYS.has(key)) fail(`has unknown key "${key}"; known keys are ${where}.maxMemory, ${where}.maxCpu, ${where}.graceSeconds, ${where}.enabled`)
  }
  const out: OverloadSettings = {}
  const maxMemory = record.maxMemory
  if (maxMemory !== undefined) {
    if (typeof maxMemory !== 'string') fail(`.maxMemory must be a size string such as "4G", not ${describeValue(maxMemory)}`)
    try {
      out.maxMemoryBytes = parseSize(maxMemory)
    } catch {
      fail(`.maxMemory "${maxMemory}" is not a size; use a number of bytes or a number with K, M, G or T (for example 4G)`)
    }
    out.maxMemory = maxMemory
  }
  const maxCpu = record.maxCpu
  if (maxCpu !== undefined) {
    if (typeof maxCpu !== 'number' || !Number.isFinite(maxCpu) || maxCpu <= 0) {
      fail(`.maxCpu must be a positive number of cores such as 4 or 1.5, not ${describeValue(maxCpu)}`)
    }
    out.maxCpuCores = maxCpu
  }
  const graceSeconds = record.graceSeconds
  if (graceSeconds !== undefined) {
    if (typeof graceSeconds !== 'number' || !Number.isInteger(graceSeconds) || graceSeconds < 1 || graceSeconds > 3600) {
      fail(`.graceSeconds must be a whole number of seconds from 1 to 3600, not ${describeValue(graceSeconds)}`)
    }
    out.graceSeconds = graceSeconds
  }
  const enabled = record.enabled
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') fail(`.enabled must be true or false, not ${describeValue(enabled)}`)
    out.enabled = enabled
  }
  return out
}

export function overloadSettingsJson(settings: OverloadSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (settings.maxMemoryBytes !== undefined) out.maxMemory = settings.maxMemory ?? formatOverloadSize(settings.maxMemoryBytes)
  if (settings.maxCpuCores !== undefined) out.maxCpu = settings.maxCpuCores
  if (settings.graceSeconds !== undefined) out.graceSeconds = settings.graceSeconds
  if (settings.enabled !== undefined) out.enabled = settings.enabled
  return out
}

export interface FlooredOverload {
  effective: OverloadSettings
  ignored: boolean
}

// The user's configuration is a floor the project file cannot loosen, and a cloned repository's file must not switch off the protection the developer configured.
// A shorter grace is stricter (it acts sooner), so the floor takes the shorter of the two.
export function floorOverload(project: OverloadSettings, user: OverloadSettings | undefined): FlooredOverload {
  let ignored = false
  const effective: OverloadSettings = { ...project }

  if (project.maxMemoryBytes !== undefined && user?.maxMemoryBytes !== undefined && project.maxMemoryBytes > user.maxMemoryBytes) {
    effective.maxMemoryBytes = user.maxMemoryBytes
    effective.maxMemory = user.maxMemory
    ignored = true
  } else if (project.maxMemoryBytes === undefined && user?.maxMemoryBytes !== undefined) {
    effective.maxMemoryBytes = user.maxMemoryBytes
    effective.maxMemory = user.maxMemory
  }
  if (project.maxCpuCores !== undefined && user?.maxCpuCores !== undefined && project.maxCpuCores > user.maxCpuCores) {
    effective.maxCpuCores = user.maxCpuCores
    ignored = true
  } else if (project.maxCpuCores === undefined && user?.maxCpuCores !== undefined) {
    effective.maxCpuCores = user.maxCpuCores
  }
  if (project.graceSeconds !== undefined && user?.graceSeconds !== undefined && project.graceSeconds > user.graceSeconds) {
    effective.graceSeconds = user.graceSeconds
    ignored = true
  } else if (project.graceSeconds === undefined && user?.graceSeconds !== undefined) {
    effective.graceSeconds = user.graceSeconds
  }

  if (user?.enabled === false && project.enabled !== true) {
    effective.enabled = false
  } else if (project.enabled === false) {
    effective.enabled = user?.enabled ?? true
    ignored = true
  }

  return { effective, ignored }
}
