import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOW_DEGRADED, ALLOW_ROOT, currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import { buildShellGuardPolicy, existingShellGrantPaths } from '../guard/shell-policy.js'
import { hasGrants, type PermissionRecord, type SessionGrants } from '../session/permissions-db.js'
import { loadProjectPolicy, parsePolicyText, POLICY_FILE, type ProjectPolicy } from '../guard/project-policy.js'
import { builtinNetworkPolicy, floorProject, type FloorResult, type LooseKey } from '../guard/project-floor.js'
import { canonicalProject, hashPolicyBytes, isPolicyTrusted, noteCleanText } from '../guard/project-trust.js'
import { readPolicyBytes } from '../guard/policy-trust.js'
import { defaultDiskCapBytes, freeDiskBytes } from '../session/guardrails.js'
import { effectiveUserSettings, floorEnv, floorNetwork, loadUserConfig, userConfigPath, validateGrantsForSession, type EffectiveUserSettings, type UserConfig } from '../guard/user-config.js'
import { floorOverload, overloadSettingsJson, type OverloadSettings } from '../guard/overload-policy.js'
import { floorLimits, limitsSettingsJson, processLimitRank, type LimitSource, type LimitsSettings } from '../guard/limits-policy.js'
import { detectEcosystemPresets, detectProject, type InitProposal } from './init-proposal.js'
import { timingMeasure } from '../timing.js'
import { defaultNetwork, effectiveUserNetwork } from '../guard/default-network.js'
import { AGENTS, agentScopeLine, resolveAgents, relativeOverrideNotes } from '../guard/agents.js'
import { OPENCODE_SERVER_REFUSAL, opencodeStandaloneArgs } from '../guard/opencode-args.js'
import { buildConfinedEnv } from '../guard/env-policy.js'
import { createAgentState } from '../session/agent-state.js'
import { removeTree } from '../session/remove-tree.js'
import { removeIfKilled } from '../session/reaper.js'
import { compactPaths, displaySafe, labelledLines, listLines, proseLines, terminalWidth, wrapUnits } from './display.js'
import { ensureProjectCache, projectCacheDir } from '../session/caches.js'
import { ensureVajraOpencodeState, realPathAnywhere } from '../session/opencode-state.js'
import { auditGitStateAgainstPrevious, formatGitAudit, readGitAuditSnapshot, snapshotGitState, writeGitAuditSnapshot, type GitAuditSnapshot } from '../session/git-audit.js'
import { OPENCODE_CAPTURE_FILE, SHIM_DIR, refreshNotice, writeNotice, type NoticeInput } from '../session/notice.js'
import type { NetworkSession } from '../network/session.js'
import { dedupeLoopbackEndpoints, type LoopbackEndpoint } from '../network/forward.js'
import { bubblewrapArgs, SANDBOX_EGRESS_SOCKET } from '../view/launch.js'
import { BWRAP_ENV, resolveBwrapForLaunch } from '../view/bwrap-resolution.js'
import { detectLinkedWorktree, LinkedWorktreeError } from '../view/linked-worktree.js'
import { planView, type ViewPlan } from '../view/plan.js'
import { ScrubbedConfigStore, type ScrubbedConfigMount } from '../view/scrubbed-git-config.js'
import { traceSocketpair } from '@codekalakaars/vajra-sandbox'
import type { TraceZones } from '../activity/trace.js'
import { cleanSessionName, defaultSessionName } from '../activity/name.js'
import { cpuMaxValue, parsePidsEvents, resolveSessionCgroup, SANDBOX_CGROUP_DIR, type CgroupLimits, type CgroupMode, type CreatedCgroup } from '../session/cgroup.js'

// Resolve sibling package dirs the way Node will: deriving ../../sandbox from this package's own path computes a nonexistent @codekalakaars/sandbox in an npm install, while realpaths through node_modules give the dirs the view and Landlock must grant in either layout.
export function resolvedPackageRoot(specifier: string, levelsAboveEntry: number): string | null {
  try {
    let dir = realpathSync(fileURLToPath(import.meta.resolve(specifier)))
    for (let i = 0; i < levelsAboveEntry; i += 1) dir = dirname(dir)
    return dir
  } catch {
    return null
  }
}

// The inner process resolves its modules by walking up to this node_modules directory, so the view must contain it and Landlock must grant it, or the walk dead-ends at this package's own folder.
export function containingNodeModules(packageDir: string): string | null {
  let dir = dirname(packageDir)
  for (;;) {
    if (dir.endsWith('/node_modules')) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export interface SessionLaunch {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  view: ViewPlan
  messages: string[]
  cleanup: () => void
  gitAudit: GitAuditSnapshot | null
  gitConfigScrubbed: ScrubbedConfigMount[]
  traceSocket?: { outerFd: number; innerFd: number }
  inbound?: { dir: string; ports: number[] }
  cgroup?: { path: string; name: string; parentDir: string; mode: 'auto' | 'explicit'; limits: CgroupLimits; pidsMaxEvents?: number }
  cgroupUnavailable?: { mode: 'auto'; reason: string; parentDir: string | null }
  traceZones?: TraceZones
  refreshNotice?: (allow: readonly string[]) => void
  // Where the OpenCode launcher relay notes the session id OpenCode printed as it closed: a file in this session's own tmp folder, which cleanup removes with it. Read before cleanup, never kept.
  opencodeSessionCapture?: string
  // What this launch grants, for the permissions record; the caller adds who and what was run.
  permissions: Omit<PermissionRecord, 'project' | 'name' | 'agent' | 'command' | 'overrides'>
}

export interface SessionLaunchOptions {
  network?: NetworkSession
  learnNetwork?: boolean
  learn?: boolean
  command?: readonly string[]
  agent?: string
  preset?: 'balanced' | 'review'
  sessionName?: string
  headless?: boolean
  verbose?: boolean
  noNotice?: boolean
  workingDir?: string
  // The project was found by walking up from workingDir to its .vajra.json: the startup lines say so, and name --project . as the way to confine only workingDir.
  enclosingProject?: boolean
  /** Bind git config files unscrubbed: credentials in them become readable in the shell. */
  allowUnscrubbedGitConfig?: boolean
  loopbackPorts?: readonly LoopbackEndpoint[]
  publishPorts?: readonly number[]
  networkMode?: 'open' | 'restricted'
  gitCommit?: boolean
  grants?: SessionGrants
  // A passed-in resolution is used only when its recorded inputs match this call's preset, command, agent and network mode; anything else resolves fresh, so a resolution can never be reused across a policy edit or a different command.
  resolution?: LaunchPolicyResolution
  cgroup?: { mode: CgroupMode; parentDir?: string; limits: CgroupLimits }
  trace?: boolean
  traceReads?: boolean
  traceExecOnly?: boolean
}

export interface LaunchPolicyResolution {
  policy: ProjectPolicy
  chosen: ReturnType<typeof resolveAgents>
  direct: boolean
  home: string
  hasPolicyFile: boolean
  cliPresetIgnored: boolean
  effectivePreset: 'balanced' | 'review'
  userPresetIgnored: boolean
  innerOverride: unknown
  standingNetwork: ProjectPolicy['network']
  floorLines: string[]
  consent: ProjectConsent
  overload: OverloadSettings
  limits: LimitsSettings
  limitSources: { maxDisk: LimitSource; maxProcesses: LimitSource }
  configName: string | null
  user: EffectiveUserSettings | null
  userConfig: UserConfig | null
  grantRead: string[]
  grantWrite: string[]
  resolutionKey: string
  // Only for the no-file balanced default: why a folder or root creation is blocked, and which top-level
  // folders it leaves read-only, so startup can name both instead of leaving them to be inferred.
  blockedFolders: InitProposal['blockedFolders']
  readOnlyTopLevel: string[]
}

function trustCommandFor(projectRoot: string, agent: string | null): string {
  let here = false
  try { here = realpathSync(process.cwd()) === realpathSync(projectRoot) } catch { here = false }
  const quoted = /^[A-Za-z0-9_./@%+=:,-]+$/.test(projectRoot) ? projectRoot : `'${displaySafe(projectRoot).replace(/'/g, `'\\''`)}'`
  return `vajra trust${agent !== null ? ` --agent ${agent}` : ''}${here ? '' : ` --project ${quoted}`}`
}

export interface ProjectConsent {
  project: string
  fileHash: string | null
  trusted: boolean
  loose: LooseKey[]
  dropped: boolean
  guardOff: boolean
  trustCommand: string
  line: string | null
}

function resolutionInputsKey(options: { preset?: 'balanced' | 'review'; command?: readonly string[]; agent?: string; networkMode?: 'open' | 'restricted'; gitCommit?: boolean; grants?: SessionGrants }): string {
  return JSON.stringify([options.preset ?? null, options.command ?? null, options.agent ?? null, options.networkMode ?? null, options.gitCommit === true, options.grants ?? null])
}

interface DetectionReuse {
  proposal: InitProposal | null
  done: boolean
  presets: (string | undefined)[] | null
}

const sameNetwork = (a: ProjectPolicy['network'], b: ProjectPolicy['network']): boolean =>
  a.mode === b.mode && a.presets.join('\0') === b.presets.join('\0') && a.allow.join('\0') === b.allow.join('\0')
const sameEnv = (a: ProjectPolicy['env'], b: ProjectPolicy['env']): boolean =>
  a.mode === b.mode && a.allow.join('\0') === b.allow.join('\0') && a.deny.join('\0') === b.deny.join('\0')
const sameOverload = (a: OverloadSettings, b: OverloadSettings): boolean =>
  a.maxMemoryBytes === b.maxMemoryBytes && a.maxCpuCores === b.maxCpuCores && a.graceSeconds === b.graceSeconds && a.enabled === b.enabled
const sameLimits = (a: LimitsSettings, b: LimitsSettings): boolean =>
  a.maxDiskBytes === b.maxDiskBytes && a.maxProcesses === b.maxProcesses

export function loadLaunchPolicy(projectRoot: string, options: { preset?: 'balanced' | 'review'; command?: readonly string[]; agent?: string; networkMode?: 'open' | 'restricted'; gitCommit?: boolean; grants?: SessionGrants; detected?: DetectionReuse } = {}): LaunchPolicyResolution {
  const direct = options.command !== undefined && options.command.length > 0

  const rawHome = process.env.HOME ?? homedir()
  let home = rawHome
  try { home = realpathSync(rawHome) } catch {}
  if (home === '/') throw new Error('vajra: HOME is the filesystem root; refusing to build a private home directory')

  const chosen = direct
    ? resolveAgents(options.command ?? [], options.agent, false)
    : resolveAgents([], options.agent, true, { env: process.env, home, projectRoot })
  const agentName = direct && chosen.length === 1 ? chosen[0]!.name : null

  const userConfig = loadUserConfig(userConfigPath(process.env), process.env)
  const user = userConfig === null ? null : effectiveUserSettings(userConfig, agentName)
  if (userConfig !== null && user !== null) {
    validateGrantsForSession(user, {
      home,
      projectRoot,
      configPath: userConfig.path,
      env: { ...process.env, HOME: home },
      resolvedAgents: chosen.map(profile => profile.name),
    })
  }

  const hasPolicyFile = existsSync(join(projectRoot, POLICY_FILE))
  const cliPresetIgnored = options.preset !== undefined && hasPolicyFile
  const userPresetIgnored = options.preset === undefined && user?.preset !== undefined && hasPolicyFile
  const effectivePreset: 'balanced' | 'review' = options.preset ?? user?.preset ?? 'balanced'
  const agentPresets = chosen.flatMap(profile => [...profile.networkPresets])
  let ecosystems: InitProposal | null = options.detected?.proposal ?? null
  let detectionDone = options.detected?.done ?? false
  let detectedPresets: (string | undefined)[] | null = options.detected?.presets ?? (detectionDone ? (ecosystems?.detectedEcosystems.map(found => found.preset) ?? []) : null)
  const fullDetection = (): InitProposal | null => {
    if (!detectionDone) {
      detectionDone = true
      try {
        ecosystems = timingMeasure('detect-project', () => detectProject(projectRoot, { agentPresets }))
        detectedPresets = ecosystems.detectedEcosystems.map(found => found.preset)
      } catch {   ecosystems = null; detectedPresets = [] }
    }
    return ecosystems
  }
  const ecosystemPresets = (): (string | undefined)[] => {
    if (detectedPresets === null) {
      try { detectedPresets = timingMeasure('detect-ecosystem-presets', () => detectEcosystemPresets(projectRoot)) } catch { detectedPresets = [] }
    }
    return detectedPresets
  }
  let defaultNetCache: ReturnType<typeof defaultNetwork> | undefined
  const defaultNet = (): ReturnType<typeof defaultNetwork> => (defaultNetCache ??= defaultNetwork(agentPresets, ecosystemPresets()))
  const userEffective = effectiveUserNetwork(user?.network, () => defaultNet().presets)
  const userNetwork = userEffective === undefined ? undefined : { mode: userEffective.mode, ...(userEffective.presets.length > 0 ? { presets: [...userEffective.presets] } : {}), ...(userEffective.allow.length > 0 ? { allow: [...userEffective.allow] } : {}) }
  const cliNetwork = options.networkMode === 'open' ? { mode: 'open' } : undefined
  let presetPolicy: Record<string, unknown> | undefined
  if (!hasPolicyFile) {
    presetPolicy = JSON.parse(JSON.stringify(effectivePreset === 'balanced' ? (fullDetection()?.policy ?? { version: 1 }) : { version: 1 })) as Record<string, unknown>
    presetPolicy.network = cliNetwork ?? userNetwork ?? defaultNet()
  }
  const policyPath = join(projectRoot, POLICY_FILE)
  const fileBytes = hasPolicyFile ? readPolicyBytes(policyPath) : null
  const fileTop = fileBytes !== null ? parsePolicyText(fileBytes.toString('utf-8')) : undefined
  const basePolicy = loadProjectPolicy(projectRoot, {}, new Set(), presetPolicy ?? fileTop)

  let policy = basePolicy
  let innerOverride: unknown = presetPolicy
  const floorLines: string[] = []
  let networkOverride: Record<string, unknown> | undefined
  if (cliNetwork !== undefined && hasPolicyFile) networkOverride = cliNetwork
  else if (hasPolicyFile && !basePolicy.networkExplicit && userNetwork === undefined) networkOverride = defaultNet() as unknown as Record<string, unknown>
  else if (options.networkMode === 'restricted' && basePolicy.network.mode === 'open') networkOverride = (userNetwork?.mode === 'restricted' ? userNetwork : defaultNet()) as unknown as Record<string, unknown>

  const baseTop: Record<string, unknown> = basePolicy.fromFile
    ? (fileTop !== undefined ? parsePolicyText(fileBytes?.toString('utf-8') ?? '') : JSON.parse(readFileSync(policyPath, 'utf-8')) as Record<string, unknown>)
    : JSON.parse(JSON.stringify(presetPolicy ?? { version: 1 })) as Record<string, unknown>
  const projectGitGiven = basePolicy.fromFile && baseTop.git !== undefined

  const projectReal = canonicalProject(projectRoot)
  const fileHash = fileBytes === null ? null : hashPolicyBytes(fileBytes)
  const trusted = basePolicy.fromFile && isPolicyTrusted(projectReal, fileHash)
  const floorResult: FloorResult | null = basePolicy.fromFile
    ? floorProject({
        project: {
          network: basePolicy.network,
          networkExplicit: basePolicy.networkExplicit && options.networkMode === undefined,
          env: basePolicy.env,
          envExplicit: baseTop.env !== undefined,
          overload: basePolicy.overload,
          limits: basePolicy.limits,
          git: basePolicy.git,
        },
        user: user === null ? null : { ...(userEffective !== undefined ? { network: userEffective } : {}), ...(user.env !== undefined ? { env: user.env } : {}), ...(user.overload !== undefined ? { overload: user.overload } : {}), ...(user.limits !== undefined ? { limits: user.limits } : {}), ...(user.git !== undefined ? { git: user.git } : {}) },
        builtinNetwork: () => builtinNetworkPolicy(defaultNet().presets),
        defaultDiskCapBytes: () => defaultDiskCapBytes(freeDiskBytes(projectRoot)),
      })
    : null

  let networkEffective: ProjectPolicy['network'] = basePolicy.network
  let envEffective: ProjectPolicy['env'] = basePolicy.env
  let overloadEffective: OverloadSettings = basePolicy.overload
  let limitsEffective: LimitsSettings = basePolicy.limits
  let effectiveGit: ProjectPolicy['git'] = projectGitGiven ? basePolicy.git : (user?.git ?? basePolicy.git)
  if (floorResult !== null) {
    if (trusted) {
      overloadEffective = floorResult.asWritten.overload
      limitsEffective = floorResult.asWritten.limits
    } else {
      networkEffective = floorResult.network.effective
      envEffective = floorResult.env.effective
      overloadEffective = floorResult.overload.effective
      limitsEffective = floorResult.limits.effective
      if (projectGitGiven) effectiveGit = floorResult.git.effective
    }
  } else {
    const networkFloor = user?.network !== undefined && basePolicy.networkExplicit && cliNetwork === undefined
      ? floorNetwork(basePolicy.network, userEffective)
      : { effective: basePolicy.network, ignored: false }
    networkEffective = networkFloor.effective
    if (user?.env !== undefined) envEffective = floorEnv(basePolicy.env, user.env).effective
    overloadEffective = floorOverload(basePolicy.overload, user?.overload).effective
    limitsEffective = floorLimits(basePolicy.limits, user?.limits).effective
  }
  // --git commit is the developer's own typed choice for this run only, like --network open: it overrides the file and the configuration floor for this run, writes and trusts nothing, and still goes through the loader's commit-mode checks and the view's read-only pins below.
  if (options.gitCommit === true) effectiveGit = 'commit'
  const overloadChanged = !sameOverload(overloadEffective, basePolicy.overload)
  const limitsChanged = !sameLimits(limitsEffective, basePolicy.limits)
  const networkChanged = !sameNetwork(networkEffective, basePolicy.network)
  const envChanged = !sameEnv(envEffective, basePolicy.env)
  const changed = networkOverride !== undefined || (user?.network !== undefined && !basePolicy.networkExplicit) || networkChanged || envChanged || effectiveGit !== basePolicy.git || overloadChanged || limitsChanged
  if (changed) {
    // Re-load through the same loader with the merged object, so kernel rights (commit mode's .git grant above all) are exactly what a file saying this would start with, and the inner guard gets the same object instead of re-reading a looser file inside the view.
    const mergedTop: Record<string, unknown> = { ...baseTop }
    if (networkOverride !== undefined) {
      mergedTop.network = networkOverride
    } else if (basePolicy.networkExplicit && (user?.network !== undefined || networkChanged)) {
      mergedTop.network = {
        mode: networkEffective.mode,
        ...(networkEffective.presets.length > 0 ? { presets: [...networkEffective.presets] } : {}),
        ...(networkEffective.allow.length > 0 ? { allow: [...networkEffective.allow] } : {}),
      }
    } else if (user?.network !== undefined && !basePolicy.networkExplicit) {
      mergedTop.network = userNetwork
    }
    if (user?.env !== undefined || envChanged) {
      mergedTop.env = {
        mode: envEffective.mode,
        ...(envEffective.allow.length > 0 ? { allow: [...envEffective.allow] } : {}),
        ...(envEffective.deny.length > 0 ? { deny: [...envEffective.deny] } : {}),
      }
    }
    if (overloadChanged) {
      const overloadJson = overloadSettingsJson(overloadEffective)
      if (Object.keys(overloadJson).length > 0) mergedTop.overload = overloadJson
      else delete mergedTop.overload
    }
    if (limitsChanged) {
      const limitsJson = limitsSettingsJson(limitsEffective)
      if (Object.keys(limitsJson).length > 0) mergedTop.limits = limitsJson
      else delete mergedTop.limits
    }
    if (effectiveGit === 'commit') mergedTop.git = 'commit'
    else delete mergedTop.git
    policy = loadProjectPolicy(projectRoot, {}, new Set(), mergedTop)
    innerOverride = mergedTop
  }

  // --allow-write, --allow-delete and --deny-read are the developer's own typed choice for this session, like --git commit. They go through the same loader, so a rule the kernel cannot express is refused here too.
  if (options.grants !== undefined && hasGrants(options.grants)) {
    const rules = (keys: readonly string[]): string[] => keys.map(key => {
      const full = resolve(projectRoot, key)
      return !key.endsWith('/') && isDirectory(full) ? `${key}/` : key
    })
    policy = loadProjectPolicy(projectRoot, { write: rules(options.grants.allowWrite), delete: rules(options.grants.allowDelete), denyRead: rules(options.grants.denyRead) }, new Set(), innerOverride ?? baseTop)
    innerOverride = JSON.parse(policy.json) as unknown
  }

  // The inner guard is handed the policy the outer process judged, not told to read the file again: a file changed between the consent check and the guard's own read (a git pull elsewhere) would otherwise be applied without consent. An argument is limited to about 128 KiB, so a larger file is the one case left to be read again, which the view pins read-only.
  if (!changed && basePolicy.fromFile && innerOverride === undefined) {
    const handed = JSON.stringify(baseTop)
    if (handed.length < 100_000) innerOverride = baseTop
  }
  // A --git commit run has already answered for the git key, so it is not listed as dropped or put to the developer again; every other looser key keeps its consent step.
  const looseKeys = floorResult === null ? [] : options.gitCommit === true ? floorResult.loose.filter(item => item.key !== 'git') : floorResult.loose
  const dropped = floorResult !== null && !trusted && looseKeys.length > 0
  const guardOff = floorResult?.guardOff === true
  const trustCommand = trustCommandFor(projectRoot, agentName)
  let consentLine: string | null = null
  if (basePolicy.fromFile && floorResult !== null) {
    const who = agentName !== null ? `your configuration for ${agentName}` : 'your default configuration'
    if (!trusted) {
      for (const key of ['network', 'env'] as const) {
        if (floorResult.loose.some(item => item.key === key && item.userFloor)) floorLines.push(`vajra: ignored .vajra.json ${key}: it is looser than ${who}\n`)
      }
    }
    if (floorResult.guardOff || (!trusted && floorResult.loose.some(item => item.key === 'overload' && item.userFloor))) {
      floorLines.push(user?.overload !== undefined
        ? `vajra: ignored .vajra.json overload: it is looser than ${who}\n`
        : 'vajra: ignored .vajra.json overload: a project file cannot turn off overload protection\n')
    }
    if (!trusted && floorResult.loose.some(item => item.key === 'limits' && item.userFloor)) floorLines.push(`vajra: ignored .vajra.json limits: it is looser than ${who}\n`)
    if (dropped) {
      const names = looseKeys.map(item => item.key).join(', ')
      consentLine = `vajra: ignored .vajra.json ${names}: looser than ${looseKeys.every(item => item.userFloor) ? 'your configuration' : 'the built-in defaults'}; to review and apply ${looseKeys.length === 1 ? 'it' : 'them'} for this project run: ${trustCommand}\n`
      floorLines.push(consentLine)
    }
  }
  if (floorResult !== null && floorResult.loose.length === 0 && fileHash !== null) noteCleanText(projectReal, fileHash)
  const consent: ProjectConsent = { project: projectReal, fileHash, trusted, loose: looseKeys, dropped, guardOff, trustCommand, line: consentLine }

  const standingNetwork = options.networkMode === undefined
    ? policy.network
    : loadLaunchPolicy(projectRoot, { ...(options.preset !== undefined ? { preset: options.preset } : {}), ...(options.command !== undefined ? { command: options.command } : {}), ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.gitCommit !== undefined ? { gitCommit: options.gitCommit } : {}), ...(options.grants !== undefined ? { grants: options.grants } : {}), detected: { proposal: ecosystems, done: detectionDone, presets: detectedPresets } }).policy.network

  const diskRank = (bytes: number): number => (bytes === 0 ? Infinity : bytes)
  const limitSources: LaunchPolicyResolution['limitSources'] = {
    maxDisk: policy.limits.maxDiskBytes === undefined
      ? 'built-in defaults'
      : user?.limits?.maxDiskBytes !== undefined && policy.limits.maxDiskBytes === user.limits.maxDiskBytes && (basePolicy.limits.maxDiskBytes === undefined || diskRank(user.limits.maxDiskBytes) <= diskRank(basePolicy.limits.maxDiskBytes))
        ? 'user config'
        : 'project',
    maxProcesses: policy.limits.maxProcesses === undefined
      ? 'built-in defaults'
      : user?.limits?.maxProcesses !== undefined && policy.limits.maxProcesses === user.limits.maxProcesses && (basePolicy.limits.maxProcesses === undefined || processLimitRank(user.limits.maxProcesses) <= processLimitRank(basePolicy.limits.maxProcesses))
        ? 'user config'
        : 'project',
  }
  const configName = userConfig !== null && user !== null && (user.agentContributed || user.defaultContributed)
    ? (user.agentContributed && agentName !== null ? agentName : 'default')
    : null
  return {
    policy,
    chosen,
    direct,
    home,
    hasPolicyFile,
    cliPresetIgnored,
    effectivePreset,
    userPresetIgnored,
    innerOverride,
    standingNetwork,
    floorLines,
    consent,
    overload: policy.overload,
    limits: policy.limits,
    limitSources,
    configName,
    user,
    userConfig,
    grantRead: user?.grantsRead.map(grant => grant.path) ?? [],
    grantWrite: user?.grantsWrite.map(grant => grant.path) ?? [],
    resolutionKey: resolutionInputsKey(options),
    blockedFolders: !hasPolicyFile && effectivePreset === 'balanced' ? ecosystems?.blockedFolders ?? [] : [],
    readOnlyTopLevel: !hasPolicyFile && effectivePreset === 'balanced' ? ecosystems?.readOnlyTopLevel ?? [] : [],
  }
}

export function prepareLaunch(projectRoot: string, bwrapPath: string, resume: string[] | null, options: SessionLaunchOptions = {}): SessionLaunch {
  // Verify what will be exec'd, at the exec point: re-opened and fstat-ed here against this project, so a candidate swapped or planted since resolution refuses the launch rather than being run.
  const verifiedBwrapPath = resolveBwrapForLaunch(bwrapPath, { projectRoot, env: process.env })
  const launchOptions = {
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.command !== undefined ? { command: options.command } : {}),
    ...(options.agent !== undefined ? { agent: options.agent } : {}),
    ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
    ...(options.gitCommit !== undefined ? { gitCommit: options.gitCommit } : {}),
    ...(options.grants !== undefined ? { grants: options.grants } : {}),
  }
  const resolution = options.resolution !== undefined && options.resolution.resolutionKey === resolutionInputsKey(launchOptions)
    ? options.resolution
    : loadLaunchPolicy(projectRoot, launchOptions)
  const policy = resolution.policy
  const presetIgnored = resolution.cliPresetIgnored
  const effectivePreset = resolution.effectivePreset
  const home = resolution.home
  const learning = options.learnNetwork === true
  const restricted = policy.network.mode === 'restricted' || learning
  if (restricted && options.network === undefined) {
    throw new Error('vajra: restricted networking needs a started egress session; refusing to open a shell without one')
  }
  if (!restricted && options.network !== undefined) {
    throw new Error('vajra: an egress session was given for a project whose network mode is open; refusing to mix the two')
  }

  let linkedWorktree: ReturnType<typeof detectLinkedWorktree>
  try {
    linkedWorktree = detectLinkedWorktree(projectRoot, home)
  } catch (error) {
    if (error instanceof LinkedWorktreeError) throw new Error(error.message)
    throw error
  }
  const developerEnv = { ...process.env }
  // The bwrap pin is the outer process's alone: it names a host program the confined shell must not be handed (the env filter may trim it inside), so the outer decision is handed down explicitly and the inner guard re-checks the kernel where the rules are applied.
  delete developerEnv[BWRAP_ENV]
  const enforcement = judgeEnforcement(currentCapabilities(process.env), process.env)
  const vajraOverrides: Record<string, string> = { HOME: home, VAJRA: '1', VAJRA_NOTICE_FILE: `${SHIM_DIR}/notice.md`, PATH: `${SHIM_DIR}:${process.env.PATH ?? ''}`, ...(enforcement.degraded ? { [ALLOW_DEGRADED]: '1' } : {}), ...(process.env[ALLOW_ROOT] === '1' ? { [ALLOW_ROOT]: '1' } : {}), ...(linkedWorktree ? { GIT_OPTIONAL_LOCKS: '0' } : {}), ...(process.env.VAJRA_TIMING === '1' ? { VAJRA_TIMING: '1' } : {}) }
  for (const profile of resolution.chosen) Object.assign(vajraOverrides, profile.setEnv ?? {})
  const rawShellEnv = { ...developerEnv, ...vajraOverrides }
  const direct = resolution.direct
  const chosen = resolution.chosen
  // A directly started OpenCode gets its private server (see guard/opencode-args.ts); the launcher shim does
  // the same for OpenCode typed in the shell. Refused here, before anything is created, when it names a server.
  let standaloneAdded = false
  let launchCommand: readonly string[] | undefined = options.command
  if (direct && options.command !== undefined && options.command.length > 0 && basename(options.command[0] as string) === 'opencode') {
    const adjusted = opencodeStandaloneArgs(options.command.slice(1))
    if (adjusted === null) throw new Error(OPENCODE_SERVER_REFUSAL)
    standaloneAdded = adjusted.length !== options.command.length - 1
    launchCommand = [options.command[0] as string, ...adjusted]
  }
  const madeState = createAgentState(direct && chosen.length === 1 ? chosen : [], rawShellEnv)
  const envAgentProfiles = chosen
  const confinedEnv = buildConfinedEnv({
    policy: policy.env,
    developerEnv,
    vajraEnv: vajraOverrides,
    agentEnvPatterns: envAgentProfiles.flatMap(profile => profile.env),
  })
  const shellEnv = confinedEnv.env

  const scrubStore = new ScrubbedConfigStore({ allowUnscrubbed: options.allowUnscrubbedGitConfig })
  const envConfigFiles = [developerEnv.GIT_CONFIG_GLOBAL, developerEnv.GIT_CONFIG_SYSTEM].filter((value): value is string => !!value && value.startsWith('/'))
  let view: ViewPlan
  try {
    view = timingMeasure('view-plan', () => planView(projectRoot, policy.config, policy.create, undefined, policy.git, linkedWorktree, { scrubStore, home, extraConfigFiles: envConfigFiles }))
  } catch (error) {
    scrubStore.cleanup()
    throw error
  }
  const globalScrubMounts: ScrubbedConfigMount[] = []
  const registerGlobal = (path: string, kind: 'config' | 'ignore' = 'config'): void => {
    try {
      const mount = scrubStore.register(path, kind)
      if (mount) globalScrubMounts.push(mount)
    } catch (error) {
      scrubStore.cleanup()
      throw error
    }
  }
  registerGlobal(join(home, '.gitconfig'))
  registerGlobal(join(home, '.config/git/config'))
  registerGlobal(join(home, '.config/git/ignore'), 'ignore')
  registerGlobal('/etc/gitconfig')
  for (const path of envConfigFiles) {
    const visibleOutsideProject = path === join(home, '.gitconfig')
      || path.startsWith(`${join(home, '.config/git')}/`)
      || path === '/etc/gitconfig'
    if (visibleOutsideProject) registerGlobal(path)
  }

  const cacheDir = projectCacheDir(projectRoot, home)
  ensureProjectCache(cacheDir)
  // Startup lines are built for the terminal they will be printed on: wrapped to its width there, and one stable line per label when stderr is piped.
  const outputWidth = terminalWidth(process.stderr)
  const auditFile = join(cacheDir, 'git-audit.json')
  const previousAudit = readGitAuditSnapshot(auditFile)
  const hasGitMetadata = existsSync(join(projectRoot, '.git'))
  const gitAudit = hasGitMetadata ? snapshotGitState(projectRoot, [...view.protectedGit, ...view.gitConfigProtected]) : null
  const auditMessages = hasGitMetadata || previousAudit ? formatGitAudit(auditGitStateAgainstPrevious(projectRoot, previousAudit), outputWidth) : []
  if (gitAudit) writeGitAuditSnapshot(auditFile, gitAudit)

  const shims = mkdtempSync(join(outerTmpdir(), 'vajra-shims-'))
  chmodSync(shims, 0o700)
  const tmpSource = mkdtempSync(join(cacheDir, 'view-tmp-'))
  chmodSync(tmpSource, 0o700)
  const tmpDir = `/tmp/${tmpSource.split('/').at(-1)}`
  const runtimeDir = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'))
  const vajraPackage = dirname(runtimeDir)
  const sandboxPackage = resolvedPackageRoot('@codekalakaars/vajra-sandbox', 2) ?? join(runtimeDir, '../../sandbox')
  const nativePackage = resolvedPackageRoot('@codekalakaars/vajra-native', 1) ?? join(runtimeDir, '../../native')
  const platformPackageName = process.arch === 'x64'
    ? '@codekalakaars/vajra-native-linux-x64-gnu'
    : process.arch === 'arm64'
      ? '@codekalakaars/vajra-native-linux-arm64-gnu'
      : null
  const platformPackage = platformPackageName === null ? null : resolvedPackageRoot(platformPackageName, 1)
  const sharedNodeModules = containingNodeModules(vajraPackage)
  const nodeBinary = realpathSync(process.execPath)
  // The launcher and the modules it loads before Landlock is applied; their node_modules holds the workspace links, so it is granted too: the view must not contain a path Landlock was not given.
  const runtimePackages = [
    runtimeDir,
    join(vajraPackage, 'package.json'),
    sandboxPackage,
    nativePackage,
    ...(platformPackage === null ? [] : [platformPackage]),
    ...(existsSync(join(vajraPackage, 'node_modules')) ? [join(vajraPackage, 'node_modules')] : []),
    ...(existsSync(join(sandboxPackage, 'node_modules')) ? [join(sandboxPackage, 'node_modules')] : []),
    ...(sharedNodeModules === null ? [] : [sharedNodeModules]),
    dirname(nodeBinary),
  ]
  const linkedCommit = linkedWorktree !== null && policy.git === 'commit'
  const linkedReadPaths = linkedWorktree
    ? linkedCommit
      ? [...linkedWorktree.grants.filter(path => !linkedWorktree.writableBinds.includes(path)), join(linkedWorktree.commonDir, 'logs'), ...linkedWorktree.protectedBinds]
      : linkedWorktree.grants
    : []
  const linkedWritePaths = linkedCommit && linkedWorktree ? linkedWorktree.writableGrants : []
  const grantPolicy = buildShellGuardPolicy(projectRoot, cacheDir, tmpDir, rawShellEnv, [SHIM_DIR], runtimePackages, direct ? launchCommand ?? null : null, options.agent, linkedReadPaths, { read: resolution.grantRead, write: resolution.grantWrite }, linkedWritePaths)
  const grants = existingShellGrantPaths(grantPolicy, home, tmpDir)
  // Folders whose registration files must not exist in the shell (OpenCode's background service): rebuilt in
  // the view from a tmpfs with only the staying entries bound back, so a registration written on the host
  // during the session is as invisible as one that was there at launch. A folder outside HOME cannot be
  // rebuilt (its parent is not in the view), so a granted one there refuses the start instead of leaking.
  const concealedMounts: { dir: string; writable: boolean; entries: { source: string; dest: string }[] }[] = []
  const concealedPaths = new Set<string>()
  for (const spec of grantPolicy.concealedDirs) {
    let dir: string
    try { dir = realpathSync(spec.dir) } catch { continue }
    if (!isDirectory(dir)) continue
    if (!isUnder(home, dir)) {
      throw new Error(`vajra: ${dir} holds OpenCode background-service files that must stay unreadable in the shell, but the folder is outside HOME, where the view cannot hide them exactly; refusing to start rather than expose them. Point the folder under HOME, or move the server's files there`)
    }
    const entries = spec.entries
      .map(name => join(dir, name))
      .filter(path => existsSync(path))
      .map(path => ({ source: path, dest: path }))
    concealedMounts.push({ dir, writable: spec.writable, entries })
    concealedPaths.add(dir)
    for (const entry of entries) concealedPaths.add(entry.dest)
  }
  // Writable folders bound from a Vajra-owned persistent copy instead (OpenCode's state folder): the host
  // folder is not mounted at all, so no registration file of an outside server can enter, whenever it
  // starts, and the folder in the shell is a real one whose changes persist in the copy. Seeding happens
  // here, on the host, before anything is mounted; a copy that cannot be made refuses the start rather
  // than fall back to a session whose state would vanish or leak.
  const redirectedMounts: { source: string; dest: string }[] = []
  const redirectedSkipped: string[] = []
  let redirectedSkippedCount = 0
  {
    const underOrEqual = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)
    const projectAnywhere = realPathAnywhere(projectRoot)
    const systemRoots = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/proc', '/dev', '/sys', '/run', '/opt']
    for (const spec of grantPolicy.redirectedDirs) {
      const dest = realPathAnywhere(spec.dir)
      const sourceAnywhere = realPathAnywhere(spec.source)
      if (dest === '/') throw new Error(`refusing to start: OpenCode's state folder resolves to the filesystem root, where Vajra cannot mount its private copy. Point XDG_STATE_HOME at a folder under your home`)
      for (const root of systemRoots) {
        if (underOrEqual(dest, root)) throw new Error(`refusing to start: OpenCode's state folder ${spec.dir} resolves to ${dest}, under ${root}, where the view cannot mount Vajra's private copy over it. Point XDG_STATE_HOME at a folder under your home or another writable place`)
      }
      // A destination merely inside the project is not refused here: it is the shape of a home inside the
      // project (the test harness, an allowed home project), and the launch entry point already refuses a
      // Vajra state directory inside the project, which sits beside this folder under the same base.
      // Landlock also drops grants inside the project as usual. Only a destination covering the project
      // could shadow it wholesale, and that stays a refusal.
      if (underOrEqual(projectAnywhere, dest)) throw new Error(`refusing to start: OpenCode's state folder ${spec.dir} resolves to ${dest}, which contains the project, where Vajra cannot mount its private copy without covering project files. Point XDG_STATE_HOME at a folder outside the project`)
      if (dest === home || underOrEqual(home, dest)) throw new Error(`refusing to start: OpenCode's state folder ${spec.dir} resolves to ${dest}, which is your home directory or contains it, where Vajra cannot mount its private copy. Point XDG_STATE_HOME at a folder under your home, such as ~/.local/state`)
      if (sourceAnywhere === dest || underOrEqual(sourceAnywhere, dest) || underOrEqual(dest, sourceAnywhere)) throw new Error(`refusing to start: Vajra's private OpenCode copy at ${spec.source} resolves onto or inside OpenCode's state folder ${dest}, so mounting it there would expose the host folder instead. Point XDG_STATE_HOME at a folder whose vajra subfolder is separate`)
      concealedPaths.add(dest)
      // Inside the project the mountpoint must already exist in the read-only project mount (the staged
      // home placeholder is covered by that mount), so a folder that is not there on this machine keeps
      // the old behaviour — no mount — rather than failing the launch over a folder nothing will use.
      // Real launches never reach this shape: the entry point refuses a state directory in the project.
      if (underOrEqual(dest, projectAnywhere) && !isDirectory(spec.dir)) continue
      const seeded = ensureVajraOpencodeState(spec.dir, spec.source)
      redirectedSkipped.push(...seeded.skipped)
      redirectedSkippedCount += seeded.skippedCount
      redirectedMounts.push({ source: realpathSync(spec.source), dest })
    }
  }
  const viewReadOnlyGrants = grants.readOnly.filter(path => !concealedPaths.has(path))
  const viewReadWriteGrants = grants.readWrite.filter(path => !concealedPaths.has(path))
  const workingDir = options.workingDir ?? projectRoot
  const quiet = options.headless === true || options.verbose !== true
  // `--trace`: one end stays with the outer supervisor; the other is passed to bubblewrap as an inherited fd and reaches the inner guard as fd 3, where it is closed before the command runs.
  const traceSocket = options.trace === true ? (() => { const [outerFd, innerFd] = traceSocketpair(); return { outerFd, innerFd } })() : undefined
  const loopbackPorts = restricted ? dedupeLoopbackEndpoints(options.loopbackPorts ?? []) : []
  let inbound: { dir: string; ports: number[] } | undefined
  if (restricted && options.network !== undefined && (options.publishPorts?.length ?? 0) > 0) {
    // Inbound listeners are made before Landlock; the host listeners connect to the sockets in it.
    const dir = join(dirname(options.network.socketPath), 'inbound')
    mkdirSync(dir, { mode: 0o700, recursive: true })
    chmodSync(dir, 0o700)
    inbound = { dir, ports: [...new Set(options.publishPorts)] }
  }
  // The session name as data for the inner guard's prompt (an argv word, never shell code), and the inner guard escapes it for PS1.
  const effectiveSessionName = cleanSessionName(options.sessionName) ?? defaultSessionName(direct ? (chosen.length === 1 ? chosen[0]?.name ?? null : null) : null, projectRoot)
  const inner = [nodeBinary, join(dirname(fileURLToPath(import.meta.url)), 'shell-inner.js'), projectRoot, JSON.stringify(view.hidden), JSON.stringify(resume ?? []), cacheDir, tmpDir, JSON.stringify(grantPolicy), restricted ? SANDBOX_EGRESS_SOCKET : '', JSON.stringify(learning ? ['*:443'] : restricted ? [...(options.network?.allow ?? [])] : []), JSON.stringify(direct ? launchCommand ?? [] : []), resolution.innerOverride === undefined ? '' : JSON.stringify(resolution.innerOverride), workingDir, options.headless ? '1' : '', quiet ? '1' : '', traceSocket === undefined ? '' : '3', options.traceReads === true ? '1' : '', JSON.stringify(restricted ? [...loopbackPorts] : []), JSON.stringify(inbound === undefined ? [] : inbound.ports), JSON.stringify(effectiveSessionName), options.traceExecOnly === true ? '1' : '', policy.fromFile ? '1' : '']
  const grantedNames = AGENTS.filter(agent => grantPolicy.agentState.some(state => state.name === agent.name)).map(agent => agent.name)
  const everyAgent = grantedNames.length === AGENTS.length
  const messages: string[] = createdStateMessage(madeState.created, home, outputWidth).map(line => `${line}\n`)
  const resolved = new Set(grantPolicy.agentState.map(state => state.name))
  for (const note of relativeOverrideNotes(rawShellEnv)) {
    if (resolved.has(note.agent)) messages.push(`${note.message}\n`)
  }
  messages.push(direct ? `vajra: run on ${projectRoot}\n` : `vajra: shell on ${projectRoot}\n`)
  // The project boundary is named whenever the command starts below the project root, so a launch from a subdirectory never looks like a launch of the subdirectory alone.
  if (options.enclosingProject === true && workingDir !== projectRoot) {
    messages.push(`vajra: enclosing project: ${projectRoot} (.vajra.json above ${workingDir}); working directory kept: ${workingDir}. Pass --project . to confine only the current folder\n`)
  } else if (workingDir !== projectRoot && workingDir.startsWith(`${projectRoot}/`)) {
    messages.push(`vajra: working directory: ${workingDir} (inside the project at ${projectRoot})\n`)
  }
  messages.push(...agentStateMessage(grantPolicy.agentState, home, everyAgent, outputWidth).map(line => `${line}\n`))
  if (standaloneAdded) messages.push('vajra: opencode runs with its own private server (--standalone) in this sandbox\n')
  if (concealedMounts.length > 0) messages.push('vajra: opencode background-service registration files are hidden in this shell\n')
  if (redirectedMounts.length > 0) messages.push('vajra: opencode state in this shell is Vajra\u2019s own persistent copy at its usual path: the folder on this machine is not mounted, so an outside server\u2019s registration files never enter, and changes made here stay in the copy. Saved conversations still come from the shared data folder\n')
  if (redirectedSkippedCount > 0) messages.push(`vajra: warning: ${redirectedSkippedCount} ${redirectedSkippedCount === 1 ? 'entry' : 'entries'} in your opencode state folder could not be copied into Vajra's private copy and will be missing inside: ${redirectedSkipped.map(name => displaySafe(name)).join(', ')}${redirectedSkippedCount > redirectedSkipped.length ? ` and ${redirectedSkippedCount - redirectedSkipped.length} more` : ''}\n`)
  if (!direct || chosen.length > 1) messages.push(`vajra: ${agentScopeLine(chosen)}\n`)
  if (grantedNames.length > 1) {
    messages.push(everyAgent
      ? `vajra: warning: this ${direct ? 'command' : 'shell'} grants every agent's state, so one agent can read another agent's login; start one agent directly with: vajra claude\n`
      : `vajra: warning: this ${direct ? 'command' : 'shell'} grants the state of ${grantedNames.join(', ')}, so one agent can read another agent's login; start one agent directly with: vajra claude\n`)
  }
  if (presetIgnored) messages.push(`vajra: --preset ${options.preset} ignored because this project has a ${POLICY_FILE}; the project's own policy wins\n`)
  if (resolution.userPresetIgnored) messages.push(`vajra: preset from your configuration ignored because this project has a ${POLICY_FILE}; the project's own policy wins\n`)
  messages.push(...resolution.floorLines)
  if (!policy.fromFile && effectivePreset === 'balanced') messages.push(options.preset === undefined && resolution.user?.preset === undefined
    ? 'vajra: no .vajra.json here, so the balanced default policy applies in memory and nothing was written; pass --preset review for a read-only project\n'
    : options.preset !== undefined
      ? 'vajra: no .vajra.json here, so the --preset balanced policy applies in memory and nothing was written\n'
      : 'vajra: no .vajra.json here, so the balanced policy from your configuration applies in memory and nothing was written\n')
  else if (!policy.fromFile) messages.push(options.preset === undefined && resolution.user?.preset === 'review'
    ? 'vajra: no .vajra.json here, so the review policy from your configuration applies in memory and nothing was written. Add rules in the dashboard (vajra ui), or see docs/project-policy.md\n'
    : 'vajra: no .vajra.json here, so the project is read-only (--preset review). Add rules in the dashboard (vajra ui), or see docs/project-policy.md\n')
  if (view.hidden.length > 0) messages.push(...listLines('vajra: hidden:', view.hidden, outputWidth, { compact: true }).map(line => `${line}\n`))
  if (view.writable.length > 0) messages.push(...listLines('vajra: writable:', view.writable, outputWidth, { compact: true }).map(line => `${line}\n`))
  // Said as warnings so the quiet status keeps them: a missing writable folder or a missing create right is
  // otherwise only inferable from the writable and hidden lists on their own.
  const boundedSecretNames = (names: readonly string[], shown: number): string => names.length <= shown ? names.join(', ') : `${names.slice(0, shown).join(', ')} and ${names.length - shown} more`
  for (const blocked of resolution.blockedFolders) {
    const secrets = boundedSecretNames(blocked.secrets, 3)
    const several = blocked.secrets.length > 1
    const moveHelp = `Move the hidden name${several ? 's' : ''} into a folder hidden as a whole (such as secrets/), or remove ${several ? 'them' : 'it'}`
    messages.push(...proseLines(`vajra: warning: new files cannot be created at the project root because hidden ${secrets} ${several ? 'are' : 'is'} there. ${moveHelp}, to allow creating files at the root again.`, outputWidth).map(line => `${line}\n`))
  }
  if (resolution.readOnlyTopLevel.length > 0) {
    const shown = resolution.readOnlyTopLevel.slice(0, 8).map(name => `${name}/`)
    const rest = resolution.readOnlyTopLevel.length - shown.length
    messages.push(...proseLines(`vajra: warning: read-only folders in the default policy: ${shown.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}. Run vajra init to choose folders to make writable, or allow them in the dashboard (vajra ui).`, outputWidth).map(line => `${line}\n`))
  }
  if (policy.git === 'commit') messages.push('vajra: git commit mode is on; git configuration changes and worktree/submodule setup commands are blocked by policy. Ask the developer to run them outside this shell.\n')
  if (linkedWorktree && policy.git === 'commit') messages.push(`vajra: linked worktree commit mode: this worktree's admin directory and the common objects, refs and logs/refs at ${linkedWorktree.commonDir} are writable, so any branch of the main repository can be moved; its config is shown scrubbed of credentials, and config, hooks, packed-refs and the pointer files stay read-only or absent.\n`)
  else if (linkedWorktree) messages.push(`vajra: linked worktree: read-only git metadata at ${linkedWorktree.commonDir} (its config is shown scrubbed of credentials); git commands that write under .git will fail unless the developer enables git commit mode for this project (the dashboard's Git mode, "git": "commit" in .vajra.json trusted with vajra trust, or --git commit for this run).\n`)
  else if (hasGitMetadata && policy.git !== 'commit') messages.push('vajra: git is read-only: git add, commit, branch and other commands that write under .git will fail. The developer can enable git commit mode (the dashboard\'s Git mode, "git": "commit" in .vajra.json trusted with vajra trust, or --git commit for this run).\n')
  const scrubLine = scrubStore.summaryLine()
  if (scrubLine) messages.push(scrubLine)
  const scrubWarning = scrubStore.warningLine()
  if (scrubWarning) messages.push(scrubWarning)
  if (view.gitScanDirectories > 0) messages.push(`vajra: protected git metadata in repositories found at startup (${view.gitScanDirectories} writable-folder directories scanned). Repositories created later need a shell restart to be protected.\n`)
  for (const path of view.gitConfigProtected) messages.push(`vajra: git config points at ${JSON.stringify(path)}, kept read-only\n`)
  messages.push(...view.gitWarnings)
  // Said once for every such folder, with the folders listed after it, instead of repeating the same sentence per folder.
  const riskyFolders = compactPaths(view.writable.filter(path => ['node_modules', 'target'].includes(path.split('/').at(-1) ?? '')).map(path => `${path}/`))
  if (riskyFolders.length > 0) {
    const words = 'vajra: warning: these folders are writable. Changes there do not show in git diff, and run when you build or test:'.split(' ')
    const units = [
      ...words.map(word => ({ text: word, sep: ' ' })),
      ...riskyFolders.map((path, index) => ({ text: path, sep: index < riskyFolders.length - 1 ? ', ' : '' })),
    ]
    messages.push(...wrapUnits(units, '', '  ', outputWidth).map(line => `${line}\n`))
  }
  if (view.creatable.length > 0) messages.push(...listLines('vajra: new files allowed in:', view.creatable, outputWidth, { compact: true }).map(line => `${line}\n`))
  messages.push(`vajra: tool caches for this project: ${cacheDir}\n`)
  // The first physical line of each env line the quiet filter keeps, judged on the whole logical line before wrapping.
  const keptEnvFirstLines = new Set<string>()
  for (const line of confinedEnv.lines) {
    const physical = proseLines(line, outputWidth).map(physicalLine => `${physicalLine}\n`)
    if (options.headless === true || line.includes('secret-looking')) keptEnvFirstLines.add(physical[0]!)
    messages.push(...physical)
  }
  messages.push(...auditMessages)
  if (resume) messages.push(`vajra: resuming ${resume[0]}\n`)
  // The restricted banner is printed by shell-inner only after the relay is listening and the guard has been applied, so a failed setup never looks like a restricted shell.
  if (options.learn === true) messages.push('vajra: warning: LEARNING RUN (--learn): file attempts are being recorded to propose policy rights at the end. Confinement is unchanged — nothing is loosened by learning, and this is not a weaker sandbox. Nothing will be written unless you ask with --learn-write or answer yes at the end.\n')
  if (learning) messages.push('vajra: warning: network learning: every host on port 443 is allowed and recorded; this is not a restricted network\n')
  else if (restricted) messages.push('vajra: denied hosts can be allowed in the dashboard (vajra ui)\n')
  else if (options.networkMode === 'open') messages.push('vajra: warning: --network open: the network is not restricted for this run\n')
  else messages.push('vajra: network: NOT restricted\n')
  if (!direct) messages.push('vajra: Type exit to leave.\n')

  let quietStatusCount = 0
  if (quiet) {
    // One labelled line per fact (wrapped to the terminal when there is one), instead of every fact joined into a single line that runs off the screen on a large project. No path or host is dropped: long lists wrap, and shared parents are compacted by compactPaths.
    const policyShown = policy.fromFile
      ? POLICY_FILE
      : effectivePreset === 'balanced'
        ? 'balanced (not saved; run vajra init to save it)'
        : 'review (read-only, not saved)'
    const statusLines: string[] = []
    if (options.headless) {
      statusLines.push('vajra: headless:')
    } else {
      statusLines.push(...labelledLines('vajra: project:', projectRoot, outputWidth))
      statusLines.push(...labelledLines('  policy:', policyShown, outputWidth))
    }
    statusLines.push(...listLines('  writable:', view.writable.length > 0 ? view.writable : ['none (read-only)'], outputWidth, { compact: true }))
    if (view.creatable.length > 0) statusLines.push(...listLines('  create in:', view.creatable, outputWidth, { compact: true }))
    statusLines.push(...listLines('  hidden:', view.hidden.length > 0 ? view.hidden : ['none'], outputWidth, { compact: true }))
    if (hasGitMetadata && policy.git !== 'commit') statusLines.push(...labelledLines('  git:', 'read-only (commits blocked; developer: dashboard Git mode, "git": "commit" + vajra trust, or --git commit)', outputWidth))
    if (!options.headless) statusLines.push(...labelledLines('  env:', policy.env.mode, outputWidth))
    if (learning) {
      statusLines.push(...labelledLines('  network:', 'learning (every host on 443 allowed and logged)', outputWidth))
    } else if (restricted && policy.network.effective.length > 0) {
      statusLines.push(...listLines('  network: restricted to', policy.network.effective, outputWidth))
    } else if (restricted) {
      statusLines.push(...labelledLines('  network:', 'restricted: no hosts allowed', outputWidth))
    } else {
      statusLines.push(...labelledLines('  network:', 'open', outputWidth))
    }
    if (!direct || chosen.length > 1) statusLines.push(...listLines('  agents:', chosen.length > 0 ? chosen.map(profile => profile.name) : ['none'], outputWidth))
    if (resolution.configName !== null) statusLines.push(...labelledLines('  config:', resolution.configName, outputWidth))
    // A wrapped message is several physical lines: the first decides whether it is kept in quiet mode, and its indented continuations follow it.
    const kept: string[] = []
    let keeping = false
    for (const line of messages) {
      if (line.startsWith('vajra:')) {
        keeping = line.includes('warning:')
          || line.includes('ignoring relative')
          || line.includes('ignored because this project has a')
          || line.includes('ignored .vajra.json')
          || line.startsWith('vajra: enclosing project:')
          || line.startsWith('vajra: working directory:')
          || keptEnvFirstLines.has(line)
          || auditMessages.includes(line)
          || view.gitWarnings.includes(line)
          || line.startsWith('vajra: git config points at')
          || line.startsWith('vajra: cgroup:')
      }
      if (keeping) kept.push(line)
    }
    messages.length = 0
    quietStatusCount = statusLines.length
    messages.push(...statusLines.map(line => `${line}\n`), ...kept)
  }

  let noticeInput: NoticeInput | null = null
  if (!options.noNotice) {
    noticeInput = {
      writable: view.writable,
      creatable: view.creatable,
      hidden: view.hidden,
      gitCommit: policy.git === 'commit',
      gitReadOnly: hasGitMetadata && policy.git !== 'commit',
      gitLinkedWorktree: linkedWorktree !== null,
      nestedGitScan: view.gitScanDirectories > 0,
      ...(restricted && !learning ? { network: { mode: 'restricted' as const, allow: [...policy.network.effective] } } : {}),
    ...(direct && chosen.length === 1 ? {} : { agents: chosen.map(profile => profile.name) }),
    }
    writeNotice(shims, noticeInput)
  }
  const noticeBase = noticeInput

  const readOnlyMounts = [
    { source: shims, dest: SHIM_DIR },
    ...(gitAudit ? [{ source: auditFile, dest: auditFile }] : []),
    // Scrubbed global git config copies, laid over the real grants at the same paths; the plan's own mounts ride in view.args after these because the project binds they overlay are laid there too.
    ...globalScrubMounts,
  ].filter(mount => existsSync(mount.source))
  // The linked worktree's pieces are mounted by the view plan, never as generic grants: a generic bind of a writable piece would land before the plan's read-only pins over it.
  const linkedGrantPaths = new Set([...(linkedWorktree?.grants ?? []), ...linkedWritePaths, ...(linkedCommit && linkedWorktree ? [join(linkedWorktree.commonDir, 'logs'), ...linkedWorktree.protectedBinds] : [])])
  const readWriteGrants = [...viewReadWriteGrants.filter(path => !linkedGrantPaths.has(path)).map(path => ({ source: path, dest: path })), { source: tmpSource, dest: tmpDir }]
  const homeAliases = grantPolicy.viewAliases.filter(alias => isUnder(home, alias.path))
  const boundRoots = [...grants.readOnly, ...grants.readWrite, '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', projectRoot]
  const isBound = (path: string) => boundRoots.some(root => path === root || path.startsWith(`${root}/`))
  const symlinkAliases = grantPolicy.viewAliases.filter(alias => !isUnder(home, alias.path) && !isBound(alias.path))
  const homeEntries = [
    ...grants.readOnly.map(path => ({ path, directory: isDirectory(path) })),
    ...grants.readWrite.map(path => ({ path, directory: isDirectory(path) })),
    ...readWriteGrants.map(grant => ({ path: grant.dest, directory: isDirectory(grant.source) })),
    ...readOnlyMounts.map(mount => ({ path: mount.dest, directory: isDirectory(mount.source) })),
    ...(isUnder(home, projectRoot) ? [{ path: projectRoot, directory: true }] : []),
    // A redirected folder under home needs its placeholder dir in the staged home even when the folder on
    // this machine does not exist yet (then no grant above names it): the late bind mounts over it.
    ...redirectedMounts.filter(mount => isUnder(home, mount.dest)).map(mount => ({ path: mount.dest, directory: true })),
  ]
  const homeStage = stageHome(home, homeEntries, homeAliases)

  // If Vajra is killed (SIGKILL cannot be caught) these would stay behind: a helper removes them when this process is gone.
  const forgetKilled = removeIfKilled([shims, tmpSource, homeStage, ...(scrubStore.directory ? [scrubStore.directory] : [])])

  let createdCgroup: CreatedCgroup | undefined
  let cgroupUnavailable: SessionLaunch['cgroupUnavailable']
  const launchCgroup: SessionLaunch['cgroup'] = ((): SessionLaunch['cgroup'] => {
    const cgroupOptions = options.cgroup
    if (cgroupOptions === undefined || cgroupOptions.mode === 'off') return undefined
    const mode: 'auto' | 'explicit' = cgroupOptions.mode
    const resolution = resolveSessionCgroup({
      mode,
      ...(cgroupOptions.parentDir !== undefined ? { parentDir: cgroupOptions.parentDir } : {}),
      limits: cgroupOptions.limits,
    })
    if (resolution.created === undefined) {
      if (resolution.mode === 'auto') {
        cgroupUnavailable = { mode: 'auto', reason: resolution.reason ?? 'kernel limits are not active for this session', parentDir: resolution.parentDir }
      }
      return undefined
    }
    createdCgroup = resolution.created
    inner.push(JSON.stringify({ dir: SANDBOX_CGROUP_DIR, name: createdCgroup.name }))
    const parts = [
      ...(cgroupOptions.limits.maxProcesses !== undefined ? [`pids.max ${cgroupOptions.limits.maxProcesses}`] : []),
      ...(cgroupOptions.limits.maxCpuCores !== undefined ? [`cpu.max ${cpuMaxValue(cgroupOptions.limits.maxCpuCores)}`] : []),
      ...(cgroupOptions.limits.maxMemoryBytes !== undefined ? [`memory.max ${cgroupOptions.limits.maxMemoryBytes} bytes (swap off)`] : []),
    ]
    const cgroupLines = proseLines(`vajra: cgroup: kernel limits under ${createdCgroup.parentDir} (${mode}; ${parts.length > 0 ? parts.join(', ') : 'no process, memory or CPU limit set to enforce'}); the polling guards still apply`, outputWidth).map(line => `${line}\n`)
    if (mode === 'explicit' || !quiet) {
      if (quiet) messages.splice(quietStatusCount, 0, ...cgroupLines)
      else messages.push(...cgroupLines)
    }
    return { path: createdCgroup.path, name: createdCgroup.name, parentDir: createdCgroup.parentDir, mode, limits: cgroupOptions.limits }
  })()
  let args: string[]
  try {
    args = bubblewrapArgs({ projectRoot, view, command: inner, readOnlyGrants: viewReadOnlyGrants.filter(path => path !== SHIM_DIR && !linkedGrantPaths.has(path)), readWriteGrants, viewAliases: symlinkAliases, home: { source: homeStage, dest: home }, readOnlyMounts, concealedDirs: concealedMounts, redirectedMounts, workingDir, ...(restricted ? { network: { socketPath: (options.network as NetworkSession).socketPath, sandboxSocketPath: SANDBOX_EGRESS_SOCKET, ...(inbound === undefined ? {} : { inboundDir: inbound.dir }) } } : {}), ...(createdCgroup === undefined ? {} : { cgroup: { source: createdCgroup.path, dest: SANDBOX_CGROUP_DIR } }) })
  } catch (error) {
    createdCgroup?.cleanup()
    throw error
  }

  return {
    // The verified absolute real path, never the caller's spelling: nothing downstream re-resolves it through PATH.
    command: verifiedBwrapPath,
    args,
    env: shellEnv,
    view,
    permissions: {
      policySource: policy.fromFile ? POLICY_FILE : effectivePreset,
      rules: JSON.parse(policy.json) as unknown,
      network: learning
        ? { mode: 'learning', hosts: ['*:443'] }
        : { mode: policy.network.mode, hosts: restricted ? [...(options.network?.allow ?? [])] : [] },
      env: { mode: policy.env.mode, allow: [...policy.env.allow], deny: [...policy.env.deny] },
      git: policy.git,
      view: { writable: [...view.writable], creatable: [...view.creatable], hidden: [...view.hidden] },
      kernel: { project: policy.kernel, readOnly: [...grants.readOnly], readWrite: [...grants.readWrite], cache: cacheDir, tmp: tmpDir },
      ignored: resolution.floorLines.map(line => line.trim()),
      consent: { trusted: resolution.consent.trusted, fileHash: resolution.consent.fileHash, looser: resolution.consent.loose.map(item => item.key) },
    },
    gitAudit,
    gitConfigScrubbed: [...view.gitConfigScrubbed, ...globalScrubMounts],
    ...(traceSocket === undefined ? {} : {
      traceSocket,
      traceZones: {
        project: projectRoot,
        home,
        agentState: grantPolicy.agentState.flatMap(state => state.paths),
        toolCache: [cacheDir, tmpDir],
        granted: [...resolution.grantRead, ...resolution.grantWrite],
        grantRead: [...resolution.grantRead],
        grantWrite: [...resolution.grantWrite],
        policyRead: [...grants.readOnly],
        policyWrite: [...grants.readWrite],
        denials: {
          project: projectRoot,
          hidden: view.hidden,
          protectedPaths: [...view.protectedGit, ...view.gitConfigProtected],
          creatable: view.creatable,
          files: policy.config.files ?? {},
          defaultRights: policy.config.default,
          fromFile: policy.fromFile,
          preset: resolution.effectivePreset,
          git: policy.git,
          policyFile: join(projectRoot, POLICY_FILE),
          readOnlyGrants: grants.readOnly,
          readWriteGrants: grants.readWrite,
          agentState: grantPolicy.agentState.flatMap(state => state.paths),
          toolCache: [cacheDir, tmpDir],
          grantedRead: resolution.grantRead,
          grantedWrite: resolution.grantWrite,
        },
      },
    }),
    ...(inbound === undefined ? {} : { inbound }),
    ...(launchCgroup === undefined ? {} : { cgroup: launchCgroup }),
    ...(cgroupUnavailable === undefined ? {} : { cgroupUnavailable }),
    messages,
    ...(noticeBase !== null && restricted && !learning ? { refreshNotice: (allow: readonly string[]) => refreshNotice(shims, { ...noticeBase, network: { mode: 'restricted' as const, allow } }) } : {}),
    opencodeSessionCapture: join(tmpSource, OPENCODE_CAPTURE_FILE),
    cleanup: () => {
      scrubStore.cleanup()
      for (const path of [shims, tmpSource, homeStage]) if (!removeTree(path)) process.stderr.write(`vajra: warning: could not remove ${displaySafe(path)}\n`)
      forgetKilled()
      if (createdCgroup !== undefined) {
        const events = parsePidsEvents(((): string | null => { try { return readFileSync(join(createdCgroup.path, 'pids.events'), 'utf-8') } catch { return null } })())
        if (events !== null && launchCgroup !== undefined) launchCgroup.pidsMaxEvents = events
        if (!createdCgroup.cleanup()) process.stderr.write(`vajra: warning: could not remove the session cgroup ${displaySafe(createdCgroup.path)}\n`)
      }
    },
  }
}

function agentStateMessage(state: { name: string; paths: string[] }[], home: string, everyAgent: boolean, width: number | null): string[] {
  if (state.length === 0) return ['vajra: agent state granted: none']
  const shown = (path: string) => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path)
  const parts = state.map(agent => agent.paths.length > 0
    ? `${agent.name} (${agent.paths.map(shown).join(', ')})`
    : `${agent.name} (none of its directories exist yet)`)
  return proseLines(`vajra: agent state granted: ${parts.join(', ')}${everyAgent ? ' (all known agents)' : ''}`, width)
}

function createdStateMessage(created: { agent: string; path: string }[], home: string, width: number | null): string[] {
  if (created.length === 0) return []
  const shown = (path: string) => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path)
  const byAgent = new Map<string, string[]>()
  for (const item of created) {
    const paths = byAgent.get(item.agent) ?? []
    paths.push(shown(item.path))
    byAgent.set(item.agent, paths)
  }
  const parts = [...byAgent].map(([agent, paths]) => `${agent} state ${paths.length === 1 ? 'directory' : 'directories'} ${paths.join(', ')}`)
  return proseLines(`vajra: created ${parts.join('; ')}`, width)
}

function isUnder(root: string, path: string): boolean {
  return path !== root && path.startsWith(`${root}/`)
}

// The developer's TMPDIR is filtered out of the confined environment and replaced with a private directory, so a TMPDIR naming a missing directory must not break staging before that replacement can happen.
function outerTmpdir(): string {
  const candidate = tmpdir()
  try {
    if (statSync(candidate).isDirectory()) return candidate
  } catch {}
  return '/tmp'
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

// It has a placeholder for each path the shell is granted there and nothing else, so listing HOME names only what Vajra granted and the directory itself cannot be written.
function stageHome(home: string, entries: readonly { path: string; directory: boolean }[], aliases: readonly { path: string; target: string }[]): string {
  const stage = mkdtempSync(join(outerTmpdir(), 'vajra-home-'))
  chmodSync(stage, 0o700)
  const relative = (path: string) => path.slice(home.length + 1)
  const ensureParents = (path: string) => mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  const dirs = new Set<string>()
  for (const entry of entries) {
    if (!isUnder(home, entry.path)) continue
    let current = entry.directory ? entry.path : dirname(entry.path)
    while (current !== home && current.startsWith(`${home}/`)) {
      dirs.add(current)
      current = dirname(current)
    }
  }
  for (const path of dirs) mkdirSync(join(stage, relative(path)), { recursive: true, mode: 0o755 })
  for (const entry of entries) {
    if (!isUnder(home, entry.path) || entry.directory) continue
    ensureParents(join(stage, relative(entry.path)))
    writeFileSync(join(stage, relative(entry.path)), '', { mode: 0o644 })
  }
  const linked = new Set<string>()
  const below = (path: string) => {
    let current = dirname(path)
    while (current !== home && current.startsWith(`${home}/`)) {
      if (linked.has(current)) return true
      current = dirname(current)
    }
    return false
  }
  // A symlink in the staging tree would be followed by later mkdir calls, which would write into the host target; nested aliases are skipped (the outer symlink already names the same tree).
  for (const alias of aliases) {
    if (!isUnder(home, alias.path) || below(alias.path)) continue
    ensureParents(join(stage, relative(alias.path)))
    symlinkSync(alias.target, join(stage, relative(alias.path)))
    linked.add(alias.path)
  }
  return stage
}
