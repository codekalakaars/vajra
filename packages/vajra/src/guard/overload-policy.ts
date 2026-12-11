import { parseSize } from '../session/guardrails.js'
import { describeValue, PolicyFileError } from './policy-error.js'

/**
 * The session `limits` key (disk growth cap and process limit) lives in the
 * sibling `limits-policy.ts` and is parsed and floored exactly like the
 * `overload` key below — same shapes as the flags, same user-as-floor
 * tighter-wins precedence — so the two session-resource policies are read
 * together here. Re-exported so a caller of either policy finds both.
 */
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

/**
 * The `overload` key shared by the user configuration and `.vajra.json`:
 *
 *   "overload": { "maxMemory": "4G", "maxCpu": 4, "graceSeconds": 60, "enabled": true }
 *
 * `maxMemory` is a size string (`4G`, `500M`), `maxCpu` a positive number of
 * cores, `graceSeconds` a whole number of seconds from 1 to 3600 and
 * `enabled` a boolean. The same shapes the `--max-memory`, `--max-cpu`,
 * `--overload-grace` and `--no-overload-guard` flags take, so a flag and a
 * file value can be compared field by field. Validated by hand like the
 * other keys: a bad value is a refusal naming the file and the key, never a
 * quietly ignored setting.
 */
export interface OverloadSettings {
  /** The session memory limit as written (`4G`), when set. */
  maxMemory?: string
  /** The same limit in bytes, for comparing limits. */
  maxMemoryBytes?: number
  /** The session CPU limit in cores, when set. */
  maxCpuCores?: number
  /** How long a hard limit must hold before the guard acts, in seconds (default 60). */
  graceSeconds?: number
  /** Whether overload protection runs at all (default on). */
  enabled?: boolean
}

const OVERLOAD_KEYS = new Set(['maxMemory', 'maxCpu', 'graceSeconds', 'enabled'])

/** A size in the form this file writes back (`4G`, `500M`, or plain bytes), for a floored value built from two files. */
export function formatOverloadSize(bytes: number): string {
  for (const [suffix, unit] of [['G', 1024 ** 3], ['M', 1024 ** 2], ['K', 1024]] as const) {
    if (bytes % unit === 0) return `${bytes / unit}${suffix}`
  }
  return `${bytes}`
}

/**
 * Parse one `overload` object. `path` is the file the value came from and
 * `where` names the key (`"overload"` in a project file, `"agents.claude".overload`
 * in the user configuration), so the refusal names the file and the key.
 */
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

/** The settings as a file would write them, for a merged policy object. */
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
  /** True when a looser part of the project setting was dropped for the user's floor. */
  ignored: boolean
}

/**
 * The overload floor. The user's configuration is a floor the project file
 * cannot loosen: a project may tighten a limit (smaller memory or CPU limit,
 * shorter grace) but never raise one above the user's, and never turn the
 * guard off — a cloned repository ships its `.vajra.json`, and that file must
 * not be able to switch off the protection the developer configured (the
 * built-in default is on, so a project `enabled: false` is loosening even
 * with no user setting). Where the user sets no field, the project's field
 * stands; the user's own `enabled: false` stands too, and a project turning
 * the guard back on is a tightening. A shorter grace is stricter (it acts
 * sooner), a longer one looser, so the floor takes the shorter of the two.
 */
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
    // Only the developer (a flag, or their own configuration) may turn the
    // guard off; a project file may not.
    effective.enabled = user?.enabled ?? true
    ignored = true
  }

  return { effective, ignored }
}
