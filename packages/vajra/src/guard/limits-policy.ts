import { defaultDiskCapBytes, parseSize } from '../session/guardrails.js'
import { describeValue, PolicyFileError } from './policy-error.js'

/**
 * The `limits` key shared by the user configuration and `.vajra.json`:
 *
 *   "limits": { "maxDisk": "2G", "maxProcesses": 500 }
 *
 * `maxDisk` is a size string (`2G`, `500M`, a byte count, or `0`) for the bytes
 * a session may add under its writable roots, and `maxProcesses` a whole
 * number of processes of at least 1, or `0`. These are the same shapes the
 * `--max-disk` and `--max-processes` flags take, so a flag and a file value
 * can be compared field by field. The disk cap is on by default (see
 * `defaultDiskCapBytes` in `session/guardrails.ts`); `0` turns it off
 * explicitly, from either file, and a flag of `0` wins over both files. The
 * polling process limit has no default (the overload guard's staged process
 * checks are the polling default; see docs/overload.md), and `0` turns off
 * both that explicit polling limit and the built-in kernel process cap a
 * cgroup session would otherwise get. Validated by hand
 * like the other keys: a bad value is a refusal naming the file and the key,
 * never a quietly ignored setting.
 */
export interface LimitsSettings {
  /** The disk growth limit as written (`2G`, or `0` for off), when set. */
  maxDisk?: string
  /** The same limit in bytes: a positive number, or 0 when the cap is explicitly off. */
  maxDiskBytes?: number
  /** The session process-tree limit, when set (a whole number of at least 1, or 0 for explicitly off). */
  maxProcesses?: number
}

const LIMITS_KEYS = new Set(['maxDisk', 'maxProcesses'])

/** A size in the form a file would write (`2G`, `500M`, or plain bytes), for a floored value built from two files. */
export function formatLimitSize(bytes: number): string {
  if (bytes === 0) return '0'
  for (const [suffix, unit] of [['G', 1024 ** 3], ['M', 1024 ** 2], ['K', 1024]] as const) {
    if (bytes % unit === 0) return `${bytes / unit}${suffix}`
  }
  return `${bytes}`
}

/** True for the explicit-off spelling (`0`, `0B`): the one size `parseSize` refuses that the disk flag and config accept. */
export function isDisabledDiskSize(text: string): boolean {
  return /^0\s*b?$/i.test(text.trim())
}

/**
 * Parse one `limits` object. `path` is the file the value came from and
 * `where` names the key (`"limits"` in a project file,
 * `"agents.claude".limits` in the user configuration), so the refusal names
 * the file and the key.
 */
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

/** The settings as a file would write them, for a merged policy object. */
export function limitsSettingsJson(settings: LimitsSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (settings.maxDiskBytes !== undefined) out.maxDisk = settings.maxDisk ?? formatLimitSize(settings.maxDiskBytes)
  if (settings.maxProcesses !== undefined) out.maxProcesses = settings.maxProcesses
  return out
}

export interface FlooredLimits {
  effective: LimitsSettings
  /** True when a looser part of the project setting was dropped for the user's floor. */
  ignored: boolean
}

/** The disk cap as a number to compare: explicitly off (`0`) is looser than any finite cap. */
function diskRank(bytes: number): number {
  return bytes === 0 ? Infinity : bytes
}

/** The process limit as a number to compare: explicitly off (`0`) is looser than any finite limit, exactly as for disk. */
export function processLimitRank(count: number): number {
  return count === 0 ? Infinity : count
}

/**
 * The limits floor. The user's configuration is a floor the project file
 * cannot loosen: a project may tighten a limit (a smaller disk cap or process
 * limit) but never raise one above the user's, and never turn a finite cap
 * the user set off. Turning a cap off is the loosest setting there is,
 * so a project's `0` against a user's finite cap is dropped to the user's,
 * while a user's own `0` stands unless the project tightens it with a finite
 * cap (a tightening, like a project turning overload protection back on
 * against a user's `enabled: false`). Where the user sets no field, the
 * project's field stands; where neither file sets one, the built-in default
 * applies at launch (see `resolveEffectiveLimits`).
 */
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

/** Where an effective limit came from, in the words `vajra doctor` and `vajra config show` print. */
export type LimitSource = 'flag' | 'user config' | 'project' | 'built-in defaults'

export interface ResolvedLimits {
  /** The limits to hand the guardrails: present only when set and enabled (a disk cap of 0 is off, so absent here). */
  limits: { maxProcesses?: number; maxDiskBytes?: number }
  /** The effective disk cap in bytes, or null when it is off. */
  maxDiskBytes: number | null
  /** The disk cap as written or formatted (`2G`, `0`, or the formatted default), for display. */
  maxDisk: string | null
  maxDiskSource: LimitSource
  /** True when the effective source above explicitly turned the cap off (`0`), as opposed to no limit being set. */
  maxDiskDisabled: boolean
  /** The effective session process limit, or null when none is set (or it is explicitly off). */
  maxProcesses: number | null
  maxProcessesSource: LimitSource
  /** True when the effective source explicitly turned the process limit off (`0`). */
  maxProcessesDisabled: boolean
}

/**
 * The effective limits for one session: a flag wins field by field over the
 * floored file settings (project tightened by the user's floor), and a field
 * no file set takes the built-in default — for disk, the machine-relative cap
 * computed from `freeBytes` at session start; for processes, no limit. The
 * flag's `maxDiskBytes` may be 0, which turns the cap off for that run however
 * the files read; a floored file `0` likewise turns it off unless a tighter
 * file value was floored over it already. `configuredSource` names where a
 * floored file value came from when the caller knows it (`project` for a
 * value only the project file set); the floor itself does not record which
 * file a surviving value came from, so callers that need that distinction
 * resolve their own sources, as `vajra doctor` does for the user file alone.
 */
export function resolveEffectiveLimits(options: {
  flag?: { maxProcesses?: number; maxDiskBytes?: number }
  configured?: LimitsSettings
  configuredSource?: 'user config' | 'project'
  /** Per-field sources, when the caller floored two files field by field and knows each field's origin. */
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
