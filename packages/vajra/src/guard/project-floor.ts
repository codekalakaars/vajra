import { effectiveAllowList, type NetworkPolicy } from './network-policy.js'
import type { EnvPolicy } from './env-policy.js'
import { floorLimits, formatLimitSize, processLimitRank, type LimitsSettings } from './limits-policy.js'
import { floorOverload, type OverloadSettings } from './overload-policy.js'
import { floorEnv, floorNetwork, type Floored } from './user-config.js'

/**
 * What a project's `.vajra.json` may not loosen without the developer's consent, and how looseness is judged.
 *
 * The floor for each key is the developer's own setting when their configuration has one (`guard/user-config.ts`), and
 * the built-in balanced default when it does not. So a repository that ships a permissive file gets nothing it asks
 * for beyond the defaults on the very first run, whether or not the developer ever wrote a configuration, until the
 * developer trusts that exact file (`guard/project-trust.ts`). A file as strict as the floor, or stricter, is applied as
 * written and never asks anything.
 *
 * The keys that have a floor:
 *  - `network`: the floor is the agent's model API plus the registries of the ecosystems found in the project, or the
 *    developer's own effective list.
 *  - `env`: filtered, with no extra variables allowed and nothing un-denied.
 *  - `overload`: a limit may not be raised above the developer's, nor the grace past the built-in 60 seconds.
 *  - `limits`: the disk cap may not exceed the default (half the free space, at least 1 GiB) or be turned off; the
 *    process limit may not exceed the developer's.
 *  - `git`: commit mode is looser than read-only, because it makes `.git` writable (see docs/git-access.md).
 *
 * Not floored, on purpose: the rights inside the project (`paths`, `default`). They are the project's to state; the
 * kernel enforces them and nothing outside the project is reachable through them.
 *
 * One looseness is never consentable: `overload.enabled: false`. The guard that stops a runaway session is turned off
 * only by the developer's flag or own configuration, never by a file in a repository, trusted or not.
 */

export type FloorKey = 'network' | 'env' | 'overload' | 'limits' | 'git'

/** One part of a project file that is looser than its floor. */
export interface LooseKey {
  key: FloorKey
  /** One plain sentence for the developer: `network: open — the agent can reach any host`. */
  text: string
  /** True when the floor is the developer's own configuration; false when it is the built-in default. */
  userFloor: boolean
}

export interface ProjectFloorInput {
  project: {
    network: NetworkPolicy
    networkExplicit: boolean
    env: EnvPolicy
    envExplicit: boolean
    overload: OverloadSettings
    limits: LimitsSettings
    git: 'read-only' | 'commit'
  }
  /** The developer's own settings for this launch; a key they did not set is floored by the built-in default. */
  user: { network?: NetworkPolicy; env?: EnvPolicy; overload?: OverloadSettings; limits?: LimitsSettings; git?: 'read-only' | 'commit' } | null
  /** The restricted network a launch gets with nothing set: the agent's model API plus the project's registries. Asked for only when the file states a network. */
  builtinNetwork: () => NetworkPolicy
  /** The default disk cap in bytes: half the free space at the session's start, at least 1 GiB. Asked for only when the file states a disk cap. */
  defaultDiskCapBytes: () => number
}

export interface FloorResult {
  network: Floored<NetworkPolicy>
  env: Floored<EnvPolicy>
  overload: Floored<OverloadSettings>
  limits: Floored<LimitsSettings>
  /** The git mode to run when the project's `commit` is not consented to. */
  git: { effective: 'read-only' | 'commit'; ignored: boolean }
  /**
   * The settings when the developer consented to the file: each key as the file states it, with the developer's own
   * settings filling what the file leaves out. The one exception is `overload.enabled: false`, which is never applied.
   */
  asWritten: { network: NetworkPolicy; env: EnvPolicy; overload: OverloadSettings; limits: LimitsSettings; git: 'read-only' | 'commit' }
  /** Every looser part, with the sentence for it. Empty means the file is no looser than the floor. */
  loose: LooseKey[]
  /** The file says `overload.enabled: false`: never applied, trusted or not. */
  guardOff: boolean
}

/** The built-in grace period before overload protection acts, in seconds (docs/overload.md). */
export const BUILTIN_GRACE_SECONDS = 60

/** The default network as a policy value: restricted to these presets, nothing added. */
export function builtinNetworkPolicy(presets: readonly string[]): NetworkPolicy {
  const list = [...presets]
  return { mode: 'restricted', presets: list, allow: [], effective: effectiveAllowList({ presets: list, allow: [] }) }
}

function hostsText(hosts: readonly string[]): string {
  return hosts.length <= 4 ? hosts.join(', ') : `${hosts.slice(0, 4).join(', ')} and ${hosts.length - 4} more`
}

function sizeText(bytes: number): string {
  return formatLimitSize(bytes)
}

/** Judge a project file's keys against the floor, and compute what each key becomes if the looser parts are dropped. */
export function floorProject(input: ProjectFloorInput): FloorResult {
  const { project, user } = input
  const loose: LooseKey[] = []

  // Network. A file with no `network` key took no position: the default (or the developer's own) applies, which is no loosening.
  const networkFloor = project.networkExplicit ? (user?.network ?? input.builtinNetwork()) : (user?.network ?? { mode: 'open' as const, presets: [], allow: [], effective: [] })
  const networkFromUser = user?.network !== undefined
  const network: Floored<NetworkPolicy> = project.networkExplicit ? floorNetwork(project.network, networkFloor) : { effective: project.network, ignored: false }
  if (network.ignored) {
    if (project.network.mode === 'open') {
      loose.push({ key: 'network', userFloor: networkFromUser, text: 'network: open — the agent can reach any host' })
    } else {
      const allowed = new Set(networkFloor.effective)
      const extra = project.network.effective.filter(host => !allowed.has(host))
      loose.push({ key: 'network', userFloor: networkFromUser, text: `network: also allows ${hostsText(extra)} — beyond ${networkFromUser ? 'the hosts in your configuration' : 'the agent\'s model API and this project\'s registries'}` })
    }
  }

  // Env. A file with no `env` key is passthrough (the older meaning of an omitted key), which is looser than filtered.
  const envFloor: EnvPolicy = user?.env ?? { mode: 'filtered', allow: [], deny: [] }
  const envFromUser = user?.env !== undefined
  const env = floorEnv(project.env, envFloor)
  if (env.ignored) {
    if (project.env.mode === 'passthrough' && envFloor.mode === 'filtered') {
      loose.push({ key: 'env', userFloor: envFromUser, text: project.envExplicit
        ? 'env: passthrough — every variable in your environment, API keys and tokens included, reaches the agent'
        : 'env: not filtered (the file does not set env) — every variable in your environment, API keys and tokens included, reaches the agent' })
    } else {
      const extra = project.env.allow.filter(pattern => !env.effective.allow.includes(pattern))
      const droppedDeny = envFloor.deny.filter(pattern => !project.env.deny.includes(pattern))
      const parts: string[] = []
      if (extra.length > 0) parts.push(`also passes ${extra.join(', ')} through to the agent, which ${envFromUser ? 'your configuration does not allow' : 'the default filter drops'}`)
      if (droppedDeny.length > 0) parts.push(`does not deny ${droppedDeny.join(', ')}, which your configuration denies`)
      loose.push({ key: 'env', userFloor: envFromUser, text: `env: ${parts.join('; ')}` })
    }
  }

  // Overload. Memory and CPU limits can only add a stop, so with no developer limit there is nothing to exceed; the grace is judged against the built-in 60 s.
  const guardOff = project.overload.enabled === false
  const overloadFloored = floorOverload(project.overload, user?.overload)
  const overloadParts: string[] = []
  let overloadFromUser = false
  if (project.overload.maxMemoryBytes !== undefined && user?.overload?.maxMemoryBytes !== undefined && project.overload.maxMemoryBytes > user.overload.maxMemoryBytes) {
    overloadParts.push(`maxMemory ${project.overload.maxMemory ?? ''} is above your ${user.overload.maxMemory ?? ''}`.replace(/\s+/g, ' '))
    overloadFromUser = true
  }
  if (project.overload.maxCpuCores !== undefined && user?.overload?.maxCpuCores !== undefined && project.overload.maxCpuCores > user.overload.maxCpuCores) {
    overloadParts.push(`maxCpu ${project.overload.maxCpuCores} is above your ${user.overload.maxCpuCores}`)
    overloadFromUser = true
  }
  const graceLimit = user?.overload?.graceSeconds ?? BUILTIN_GRACE_SECONDS
  if (project.overload.graceSeconds !== undefined && project.overload.graceSeconds > graceLimit) {
    overloadParts.push(`graceSeconds ${project.overload.graceSeconds} is longer than ${user?.overload?.graceSeconds !== undefined ? 'your' : 'the default'} ${graceLimit}`)
    if (user?.overload?.graceSeconds !== undefined) overloadFromUser = true
  }
  let overloadEffective: OverloadSettings = overloadFloored.effective
  if (project.overload.graceSeconds !== undefined && project.overload.graceSeconds > graceLimit && user?.overload?.graceSeconds === undefined) {
    overloadEffective = { ...overloadEffective }
    delete overloadEffective.graceSeconds
  }
  if (overloadParts.length > 0) {
    loose.push({ key: 'overload', userFloor: overloadFromUser, text: `overload: ${overloadParts.join('; ')} — the guard waits longer or allows more before it acts` })
  }
  const overload: Floored<OverloadSettings> = { effective: overloadEffective, ignored: overloadParts.length > 0 || guardOff }

  // Limits. The disk cap's built-in value depends on the free space at the start, so it is passed in.
  let limitsFromUser = false
  const limitsFloored = floorLimits(project.limits, user?.limits)
  let limitsEffective: LimitsSettings = limitsFloored.effective
  const limitParts: string[] = []
  const userDisk = user?.limits?.maxDiskBytes
  const projectDisk = project.limits.maxDiskBytes
  if (projectDisk !== undefined && userDisk !== undefined) {
    if (limitsFloored.effective.maxDiskBytes !== projectDisk) {
      limitsFromUser = true
      limitParts.push(projectDisk === 0 ? 'maxDisk 0 — the disk growth cap is off' : `maxDisk ${project.limits.maxDisk ?? sizeText(projectDisk)} is above your ${user?.limits?.maxDisk ?? sizeText(userDisk)}`)
    }
  } else if (projectDisk !== undefined && userDisk === undefined) {
    if (projectDisk === 0) {
      limitParts.push('maxDisk 0 — the disk growth cap is off')
      limitsEffective = { ...limitsEffective }
      delete limitsEffective.maxDisk
      delete limitsEffective.maxDiskBytes
    } else if (projectDisk > input.defaultDiskCapBytes()) {
      limitParts.push(`maxDisk ${project.limits.maxDisk ?? sizeText(projectDisk)} is above the default cap of ${sizeText(input.defaultDiskCapBytes())} for this disk`)
      limitsEffective = { ...limitsEffective }
      delete limitsEffective.maxDisk
      delete limitsEffective.maxDiskBytes
    }
  }
  const projectProcesses = project.limits.maxProcesses
  const userProcesses = user?.limits?.maxProcesses
  if (projectProcesses !== undefined && userProcesses !== undefined && processLimitRank(projectProcesses) > processLimitRank(userProcesses)) {
    limitParts.push(projectProcesses === 0 ? 'maxProcesses 0 — the process limit is off' : `maxProcesses ${projectProcesses} is above your ${userProcesses}`)
    limitsFromUser = true
  } else if (projectProcesses === 0 && userProcesses === undefined) {
    // `0` turns the built-in process cap (the kernel cap where a cgroup is active) off: looser than the default.
    limitParts.push('maxProcesses 0 — the built-in process cap is off')
    limitsEffective = { ...limitsEffective }
    delete limitsEffective.maxProcesses
  }
  if (limitParts.length > 0) {
    loose.push({ key: 'limits', userFloor: limitsFromUser, text: `limits: ${limitParts.join('; ')}` })
  }
  const limits: Floored<LimitsSettings> = { effective: limitsEffective, ignored: limitParts.length > 0 }

  // Git. Commit mode makes `.git` writable, and Git later runs on what the agent leaves there, outside the sandbox.
  const gitFloor = user?.git ?? 'read-only'
  const gitIgnored = project.git === 'commit' && gitFloor !== 'commit'
  if (gitIgnored) {
    loose.push({ key: 'git', userFloor: user?.git !== undefined, text: 'git: commit — the agent can write commits, branches and tags into .git, and Git later runs on what it leaves there, outside the sandbox (hooks and config stay read-only)' })
  }

  const writtenOverload: OverloadSettings = { ...(user?.overload ?? {}), ...project.overload }
  writtenOverload.enabled = guardOff ? (user?.overload?.enabled ?? true) : (project.overload.enabled ?? user?.overload?.enabled)
  if (writtenOverload.enabled === undefined) delete writtenOverload.enabled
  const asWritten = { network: project.network, env: project.env, overload: writtenOverload, limits: { ...(user?.limits ?? {}), ...project.limits }, git: project.git }

  return { network, env, overload, limits, git: { effective: gitIgnored ? gitFloor : project.git, ignored: gitIgnored }, asWritten, loose, guardOff }
}
