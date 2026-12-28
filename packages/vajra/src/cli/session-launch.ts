import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOW_DEGRADED, ALLOW_ROOT, currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import { buildShellGuardPolicy, existingShellGrantPaths } from '../guard/shell-policy.js'
import { hasGrants, type PermissionRecord, type SessionGrants } from '../session/permissions-db.js'
import { loadProjectPolicy, parsePolicyText, POLICY_FILE, type ProjectPolicy } from '../guard/project-policy.js'
import type { LooseKey } from '../guard/project-floor.js'
import { canonicalProject, hashPolicyBytes } from '../guard/project-trust.js'
import { readPolicyBytes } from '../guard/policy-trust.js'
import { effectiveUserSettings, loadUserConfig, userConfigPath, validateGrantsForSession, type EffectiveUserSettings, type UserConfig } from '../guard/user-config.js'
import { floorOverload, overloadSettingsJson, type OverloadSettings } from '../guard/overload-policy.js'
import { floorLimits, limitsSettingsJson, processLimitRank, type LimitSource, type LimitsSettings } from '../guard/limits-policy.js'
import { detectEcosystemPresets, detectProject, type InitProposal } from './init-proposal.js'
import { timingMeasure } from '../timing.js'
import { defaultNetwork, effectiveUserNetwork } from '../guard/default-network.js'
import { AGENTS, agentScopeLine, resolveAgents, relativeOverrideNotes, type HelperSettings, type AgentProfile } from '../guard/agents.js'
import { helperLogin, loginFileText } from '../delegate/login.js'
import { OPENCODE_SERVER_REFUSAL, opencodeStandaloneArgs } from '../guard/opencode-args.js'
import { buildConfinedEnv } from '../guard/env-policy.js'
import { createAgentState } from '../session/agent-state.js'
import { removeTree } from '../session/remove-tree.js'
import { endSandbox } from '../session/end-sandbox.js'
import { removeIfKilled } from '../session/reaper.js'
import { compactPaths, displaySafe, labelledLines, listLines, proseLines, terminalWidth, wrapUnits } from './display.js'
import { ensureProjectCache, projectCacheDir } from '../session/caches.js'
import { ensureVajraOpencodeState, realPathAnywhere } from '../session/opencode-state.js'
import { auditGitStateAgainstPrevious, formatGitAudit, readGitAuditSnapshot, snapshotGitState, writeGitAuditSnapshot, type GitAuditSnapshot } from '../session/git-audit.js'
import { BUILT_IN_COMMANDS, resolveCommandRules, type CommandRule, type CommandsPolicy } from '../guard/command-policy.js'
import { commandMasks, programInstalled, writeCommandShims } from '../session/command-shims.js'
import { OPENCODE_CAPTURE_FILE, SHIM_DIR, refreshNotice, writeBlockedCommands, writeClipboardShims, writeNotice, type NoticeInput } from '../session/notice.js'
import type { NetworkSession } from '../network/session.js'
import { dedupeLoopbackEndpoints, loopbackEndpointText, type LoopbackEndpoint } from '../network/forward.js'
import { bubblewrapArgs, SANDBOX_EGRESS_SOCKET } from '../view/launch.js'
import { BWRAP_ENV, resolveBwrapForLaunch } from '../view/bwrap-resolution.js'
import { detectLinkedWorktree, LinkedWorktreeError } from '../view/linked-worktree.js'
import { planView, type ViewPlan } from '../view/plan.js'
import { ScrubbedConfigStore, type ScrubbedConfigMount } from '../view/scrubbed-git-config.js'
import { traceSocketpair } from '@codekalakaars/vajra-sandbox'
import type { TraceZones } from '../activity/trace.js'
import { cleanSessionName, defaultSessionName } from '../activity/name.js'
import { activityRoot } from '../activity/log.js'
import { readProjectDefaults } from '../session/settings-db.js'
import { resolveSettings, SETTINGS, SOURCE_TEXT, settingText, type ResolvedSettings, type SettingValues } from '../settings/registry.js'
import { cliSettingValues, globalSettingValues } from '../settings/layers.js'
import { currentActivityLog } from '../activity/session.js'
import { DELEGATE_DIR } from '../delegate/broker.js'
import { helperCodexHome, serviceFolder } from '../delegate/codex/places.js'
import { ownRecords } from '../delegate/protected.js'
import { writeDelegateShim } from '../delegate/client.js'
import { CLIP_DIR, TYPING_WINDOW_MS, startBroker, terminalInputAge, type Broker } from '../session/clipboard.js'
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
  // Ends what bubblewrap may have left behind when its outer process died early; false when something is still running.
  endLeftovers: () => boolean
  cleanup: () => void
  gitAudit: GitAuditSnapshot | null
  gitConfigScrubbed: ScrubbedConfigMount[]
  settingsFds?: readonly number[]
  // A temporary folder outside the project cache, which the disk cap must count too.
  temporaryRoot?: string
  traceSocket?: { outerFd: number; innerFd: number }
  inbound?: { dir: string; ports: number[] }
  cgroup?: { path: string; name: string; parentDir: string; mode: 'auto' | 'explicit'; limits: CgroupLimits; pidsMaxEvents?: number }
  cgroupUnavailable?: { mode: 'auto'; reason: string; parentDir: string | null }
  traceZones?: TraceZones
  // Present when this launch made a clipboard broker: turns serving images on or off in the running session. Absent when it did not, which a later change to on cannot fix without a restart.
  clipboard?: { setServing: (on: boolean) => void }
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
  // The session policy the developer chose for this run (--policy, or the dashboard's edits): the active policy in place of the preset, handed to the inner guard as this exact object. See LaunchPolicyOptions.
  sessionPolicy?: Record<string, unknown>
  sessionPolicySource?: SessionPolicySource
  sessionPolicyHash?: string
  noConfigGrants?: boolean
  // Folders this session must not reach, checked against everything mounted for it.
  keepOut?: readonly string[]
  keepUnchanged?: readonly string[]
  lockAgentSettings?: boolean
  // With it: a helper of the main agent's own kind, which gets nothing of that agent's folders.
  agentApart?: boolean
  // The one session that gets the sign-in for Codex helpers.
  codexForHelpers?: boolean
  // The login a helper gets, already read by whoever starts it. The session never reads the user's own file.
  agentLogin?: string
  // Where an imported policy came from, for the startup line only (never read, never part of what a resolution is reused for).
  sessionPolicyOrigin?: string
  /** Bind git config files unscrubbed: credentials in them become readable in the shell. */
  allowUnscrubbedGitConfig?: boolean
  loopbackPorts?: readonly LoopbackEndpoint[]
  publishPorts?: readonly number[]
  networkMode?: 'open' | 'restricted'
  gitCommit?: boolean
  // The rules typed for this run (--block-command, --allow-command); they win over every other layer.
  commands?: CommandsPolicy
  grants?: SessionGrants
  settings?: LaunchPolicyOptions['settings']
  // A passed-in resolution is used only when its recorded inputs match this call's preset, command, agent and network mode; anything else resolves fresh, so a resolution can never be reused across a policy edit or a different command.
  resolution?: LaunchPolicyResolution
  cgroup?: { mode: CgroupMode; parentDir?: string; limits: CgroupLimits }
  trace?: boolean
  traceReads?: boolean
  traceExecOnly?: boolean
  // Returns the run's clipboard broker, made the first time it is asked for and kept for the whole run, so the images it saved last through a restart. Not given to a headless run.
  clipboardBroker?: () => Broker
  // The folder of this run's delegation broker, when it was started with --delegate.
  delegateDir?: string
}

export interface LaunchPolicyResolution {
  policy: ProjectPolicy
  chosen: ReturnType<typeof resolveAgents>
  direct: boolean
  home: string
  // Always false: a project's .vajra.json is never an active policy, so nothing here reports on one. Kept for callers that still ask.
  hasPolicyFile: boolean
  // Where the active rules came from: the in-memory preset, a policy the developer imported with --policy, or the dashboard's edits.
  policySource: 'default' | SessionPolicySource
  // SHA-256 of the handed-in policy (null for the default): of the imported file's own bytes when they are known, else of the snapshot's JSON. Recorded with the session's permissions.
  policyHash: string | null
  cliPresetIgnored: boolean
  effectivePreset: 'balanced' | 'review'
  userPresetIgnored: boolean
  // The exact effective policy (standing policy plus this run's flags and grants), always set: the inner guard is handed this object and never reads a file.
  innerOverride: Record<string, unknown>
  // The effective defaults, configuration and edits without anything typed for one run (--network, --git, --allow-write, --allow-delete, --deny-read): the base the dashboard edits and saves.
  standingPolicy: Record<string, unknown>
  standingNetwork: ProjectPolicy['network']
  floorLines: string[]
  consent: ProjectConsent
  overload: OverloadSettings
  limits: LimitsSettings
  limitSources: { maxDisk: LimitSource; maxProcesses: LimitSource }
  // Every command rule in force and the layer it came from, in deciding order.
  commands: CommandRule[]
  configName: string | null
  user: EffectiveUserSettings | null
  userConfig: UserConfig | null
  grantRead: string[]
  grantWrite: string[]
  // Every registered setting's value and the layer that decided it for this resolution (see settings/registry.ts).
  settings: ResolvedSettings
  // Lines about stored project defaults that could not be used, for the startup output.
  settingsNotes: string[]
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

function resolutionInputsKey(options: { preset?: 'balanced' | 'review'; command?: readonly string[]; agent?: string; networkMode?: 'open' | 'restricted'; gitCommit?: boolean; commands?: CommandsPolicy; grants?: SessionGrants; settings?: LaunchPolicyOptions['settings']; sessionPolicy?: Record<string, unknown>; sessionPolicySource?: SessionPolicySource; sessionPolicyHash?: string; noConfigGrants?: boolean }): string {
  return JSON.stringify([options.settings === undefined ? null : [options.settings.session ?? null, options.settings.cli ?? null, options.settings.project ?? null, options.settings.headless === true], options.preset ?? null, options.command ?? null, options.agent ?? null, options.networkMode ?? null, options.gitCommit === true, options.commands ?? null, options.grants ?? null, options.sessionPolicy === undefined ? null : [options.sessionPolicySource ?? 'imported', hashPolicyBytes(JSON.stringify(options.sessionPolicy)), options.sessionPolicyHash ?? null], options.noConfigGrants === true])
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

export type SessionPolicySource = 'imported' | 'dashboard'

export interface LaunchPolicyOptions {
  // Leaves out the folders granted in the user configuration (grants.read, grants.write).
  noConfigGrants?: boolean
  preset?: 'balanced' | 'review'
  command?: readonly string[]
  agent?: string
  networkMode?: 'open' | 'restricted'
  gitCommit?: boolean
  // The rules typed for this run (--block-command, --allow-command); they win over every other layer.
  commands?: CommandsPolicy
  grants?: SessionGrants
  // Per-session settings (see settings/registry.ts). `session` is what the dashboard's Settings tab set for this one session and wins over everything, flags included; `cli` carries the recording and overload flags typed for this run (--network and --git arrive as networkMode and gitCommit); `project` is for tests, since the stored project defaults are otherwise read from the state directory here.
  settings?: { session?: SettingValues; cli?: { trace?: boolean; traceExecOnly?: boolean; traceReads?: boolean; overloadEnabled?: boolean; clipboardImages?: boolean }; project?: SettingValues; headless?: boolean }
  // The policy the developer chose for this session: read with readSessionPolicy (--policy) or built by the dashboard. It replaces the preset as the base, is applied as given (naming it is the consent), and is never floored by the user configuration; keys it leaves out still take the configuration's and the built-in defaults.
  sessionPolicy?: Record<string, unknown>
  sessionPolicySource?: SessionPolicySource
  // SHA-256 of the file's own bytes for an imported policy (importedPolicyHash(snapshot)), kept for provenance; without it the hash is of the snapshot's JSON. Ignored for any other source.
  sessionPolicyHash?: string
  detected?: DetectionReuse
}

// One argv word is limited to 128 KiB by the kernel; the effective policy rides in one, so a larger one is refused up front instead of failing as an obscure exec error.
export const MAX_HANDED_POLICY_BYTES = 100_000

const MAX_SESSION_POLICY_FILE_BYTES = 1024 * 1024

// The one place a policy file is read for a session, and only for a path the developer typed (--policy): one snapshot, validated here, that the outer view and the inner guard are then both handed, so nothing is read a second time. The path is relative to the host's current directory; a link, a pipe, a directory or a file over 1 MiB is refused, never followed.
export function readSessionPolicy(path: string): Record<string, unknown> {
  if (path.trim() === '') throw new Error('--policy needs a file path, not an empty string')
  const file = resolve(path)
  const shown = displaySafe(path)
  let kind: 'missing' | 'link' | 'other' | 'file'
  try {
    const info = lstatSync(file)
    kind = info.isSymbolicLink() ? 'link' : info.isFile() ? 'file' : 'other'
  } catch (error) {
    kind = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'other'
  }
  if (kind === 'missing') throw new Error(`--policy ${shown}: no such file`)
  if (kind === 'link') throw new Error(`--policy ${shown}: is a symbolic link; name the file it points to`)
  if (kind === 'other') throw new Error(`--policy ${shown}: is not a regular file that can be read`)
  const bytes = readPolicyBytes(file)
  if (bytes === null) throw new Error(`--policy ${shown}: cannot be read as a regular file of at most ${MAX_SESSION_POLICY_FILE_BYTES / 1024 / 1024} MiB`)
  let top: Record<string, unknown>
  try {
    top = parsePolicyText(bytes.toString('utf-8'))
  } catch (error) {
    throw new Error(`--policy ${shown}: ${error instanceof Error ? error.message : String(error)}`)
  }
  FILE_HASHES.set(top, hashPolicyBytes(bytes))
  return top
}

// The hash of the bytes a snapshot was read from, for provenance: kept beside the object (not in it) so readSessionPolicy still returns the plain policy. A copy of the object has no entry, so a caller that copies it passes the hash along itself (sessionPolicyHash).
const FILE_HASHES = new WeakMap<object, string>()
export function importedPolicyHash(snapshot: Record<string, unknown>): string | undefined {
  return FILE_HASHES.get(snapshot)
}

const clonePlain = (value: Record<string, unknown>): Record<string, unknown> => JSON.parse(JSON.stringify(value)) as Record<string, unknown>

const networkJson = (network: ProjectPolicy['network']): Record<string, unknown> => ({
  mode: network.mode,
  ...(network.presets.length > 0 ? { presets: [...network.presets] } : {}),
  ...(network.allow.length > 0 ? { allow: [...network.allow] } : {}),
})

// An env policy with the mode replaced and the lists kept where the mode allows them: the loader refuses an allow list beside passthrough, so a switch to passthrough drops it and a switch back starts with none.
function envWith(base: { mode?: string; allow?: readonly string[]; deny?: readonly string[] } | undefined, mode: 'filtered' | 'passthrough' | undefined): Record<string, unknown> {
  const chosen: 'filtered' | 'passthrough' = mode ?? (base?.mode === 'passthrough' ? 'passthrough' : 'filtered')
  return {
    mode: chosen,
    ...(chosen === 'filtered' && (base?.allow?.length ?? 0) > 0 ? { allow: [...(base?.allow ?? [])] } : {}),
    ...((base?.deny?.length ?? 0) > 0 ? { deny: [...(base?.deny ?? [])] } : {}),
  }
}

export function loadLaunchPolicy(projectRoot: string, options: LaunchPolicyOptions = {}): LaunchPolicyResolution {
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
  const configured = userConfig === null ? null : effectiveUserSettings(userConfig, agentName)
  // A helper gets its copy and nothing else, so folders the developer granted this agent for their own sessions are left out.
  const user = configured !== null && options.noConfigGrants === true ? { ...configured, grantsRead: [], grantsWrite: [] } : configured
  if (userConfig !== null && user !== null) {
    validateGrantsForSession(user, {
      home,
      projectRoot,
      configPath: userConfig.path,
      env: { ...process.env, HOME: home },
      resolvedAgents: chosen.map(profile => profile.name),
    })
  }

  // The defaults stored for this project sit between the global (user configuration) values and what is typed for a run. They are read from the state directory the shell cannot see, never from the checkout.
  let projectDefaults: { values: SettingValues; ignored: string[] }
  try {
    projectDefaults = options.settings?.project !== undefined ? { values: options.settings.project, ignored: [] } : readProjectDefaults(activityRoot(process.env), projectRoot)
  } catch (error) {
    // Starting without them could run looser or tighter than the developer chose, so an unreadable store is a refusal, not a silent fallback to the built-in values.
    throw new Error(`vajra: the stored defaults for this project cannot be read (${error instanceof Error ? error.message : String(error)}); refusing to start rather than run with settings you did not choose`)
  }
  const projectValues = projectDefaults.values
  const sessionValues = options.settings?.session ?? {}

  // A .vajra.json in the project is an ordinary file here: it is never looked for, read or hashed. The only policy besides the in-memory default is one the developer handed in.
  const given = options.sessionPolicy
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) throw new Error('vajra: the session policy must be an object')
  const policySource: LaunchPolicyResolution['policySource'] = given === undefined ? 'default' : options.sessionPolicySource ?? 'imported'
  const fileHash = policySource === 'imported' ? (options.sessionPolicyHash !== undefined && /^[0-9a-f]{64}$/.test(options.sessionPolicyHash) ? options.sessionPolicyHash : given === undefined ? undefined : FILE_HASHES.get(given)) : undefined
  const policyHash = given === undefined ? null : fileHash ?? hashPolicyBytes(JSON.stringify(given))
  const hasSessionPolicy = given !== undefined
  const cliPresetIgnored = options.preset !== undefined && hasSessionPolicy
  const userPresetIgnored = options.preset === undefined && user?.preset !== undefined && hasSessionPolicy
  const effectivePreset: 'balanced' | 'review' = options.preset ?? user?.preset ?? 'balanced'
  const agentPresets = chosen.flatMap(profile => [...profile.networkPresets])
  let ecosystems: InitProposal | null = options.detected?.proposal ?? null
  let detectionDone = options.detected?.done ?? false
  let detectedPresets: (string | undefined)[] | null = options.detected?.presets ?? (detectionDone ? (ecosystems?.detectedEcosystems.map(found => found.preset) ?? []) : null)
  let detectionError: unknown = null
  const fullDetection = (): InitProposal | null => {
    if (!detectionDone) {
      detectionDone = true
      try {
        ecosystems = timingMeasure('detect-project', () => detectProject(projectRoot, { agentPresets }))
        detectedPresets = ecosystems.detectedEcosystems.map(found => found.preset)
      } catch (error) { detectionError = error; ecosystems = null; detectedPresets = [] }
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
  const standardRestricted = (): Record<string, unknown> => (userNetwork?.mode === 'restricted' ? userNetwork : defaultNet()) as unknown as Record<string, unknown>

  // Without the scan nothing would be hidden and the environment passed on whole, so there is no falling back.
  const balanced = (): Record<string, unknown> => {
    const proposal = fullDetection()
    if (proposal === null) throw new Error(`vajra: the project could not be searched for secrets to hide${detectionError === null ? '' : ` (${detectionError instanceof Error ? detectionError.message : String(detectionError)})`}; refusing to start`)
    return proposal.policy as unknown as Record<string, unknown>
  }
  // The standing policy: what this session has apart from anything typed for one run. It starts from the chosen policy (or the preset) and fills only the keys that policy leaves out from the configuration and the built-in defaults; a key it states is never changed.
  const standing: Record<string, unknown> = hasSessionPolicy
    ? clonePlain(given)
    : clonePlain(effectivePreset === 'balanced' ? balanced() : { version: 1 })
  // Validated as the loader would, so a refused rule stops here with its own message, and the parsed pieces below start from what was written.
  const written = loadProjectPolicy(projectRoot, {}, new Set(), standing)
  let overloadGuardNote: string | null = null
  // With no policy handed in, the preset's own network, env, overload, limits and git are floored by the user configuration exactly as before (the configuration's network replaces the detected one). A handed-in policy states what it states: only keys it leaves out are filled in.
  const floorAll = !hasSessionPolicy
  if (floorAll || standing.network === undefined) {
    standing.network = userNetwork ?? defaultNet()
    // The project's own default replaces the global one; a handed-in policy that states a network is never touched.
    if (projectValues.network === 'open') standing.network = { mode: 'open' }
    else if (projectValues.network === 'restricted' && (standing.network as { mode?: unknown }).mode === 'open') standing.network = defaultNet()
  }
  if ((floorAll || standing.env === undefined) && (user?.env !== undefined || projectValues.env !== undefined)) {
    standing.env = envWith(user?.env, projectValues.env === 'filtered' || projectValues.env === 'passthrough' ? projectValues.env : undefined)
  }
  // A policy that says nothing about env must not quietly hand the shell every host secret: the omitted key takes the balanced default (filtered), and only an explicit "mode": "passthrough" loosens it. Network above is filled the same way.
  if (hasSessionPolicy && standing.env === undefined) standing.env = { mode: 'filtered' }
  if (floorAll || standing.overload === undefined) {
    const json = overloadSettingsJson(floorOverload(written.overload, user?.overload).effective)
    if (Object.keys(json).length > 0) standing.overload = json
  } else if (written.overload.enabled === false && user?.overload?.enabled !== false) {
    // A policy file or dashboard edit cannot turn overload protection off, as before: only --no-overload-guard or the developer's own configuration can. The rest of its overload settings stand.
    const kept = { ...written.overload }
    delete kept.enabled
    const json = overloadSettingsJson(kept)
    if (Object.keys(json).length > 0) standing.overload = json
    else delete standing.overload
    overloadGuardNote = 'vajra: warning: overload.enabled: false in the session policy was ignored: only --no-overload-guard or your own configuration turns overload protection off\n'
  }
  if (floorAll || standing.limits === undefined) {
    const json = limitsSettingsJson(floorLimits(written.limits, user?.limits).effective)
    if (Object.keys(json).length > 0) standing.limits = json
  }
  if (floorAll || standing.git === undefined) {
    const defaultGit = projectValues.git ?? user?.git
    if (defaultGit === 'commit') standing.git = 'commit'
    // A project default of read-only beats a global commit, so it is written down rather than left to the built-in.
    else if (user?.git === 'commit') standing.git = 'read-only'
  }
  const base = loadProjectPolicy(projectRoot, {}, new Set(), standing)

  // What was typed for this run only: --network, --git commit and the path grants. They go through the same loader, so a rule the kernel cannot express is refused here too, and none of them is part of the standing policy the dashboard edits.
  const effective: Record<string, unknown> = clonePlain(standing)
  if (cliNetwork !== undefined) effective.network = cliNetwork
  else if (options.networkMode === 'restricted' && base.network.mode === 'open') effective.network = standardRestricted()
  if (options.gitCommit === true) effective.git = 'commit'
  // What the Settings tab set for this session is applied last, so it beats a flag typed for the run as well as every default.
  if (sessionValues.network === 'open') effective.network = { mode: 'open' }
  else if (sessionValues.network === 'restricted' && (effective.network as { mode?: unknown } | undefined)?.mode === 'open') effective.network = standardRestricted()
  if (sessionValues.git === 'commit' || sessionValues.git === 'read-only') effective.git = sessionValues.git
  if (sessionValues.env === 'filtered' || sessionValues.env === 'passthrough') effective.env = envWith(effective.env as Record<string, unknown> | undefined, sessionValues.env)
  const grantRules = (keys: readonly string[]): string[] => keys.map(key => {
    const full = resolve(projectRoot, key)
    return !key.endsWith('/') && isDirectory(full) ? `${key}/` : key
  })
  const grants = options.grants !== undefined && hasGrants(options.grants)
    ? { write: grantRules(options.grants.allowWrite), delete: grantRules(options.grants.allowDelete), denyRead: grantRules(options.grants.denyRead) }
    : {}
  const defaultBalanced = !hasSessionPolicy && effectivePreset === 'balanced'
  // A name hidden at the top of the project takes away making new files there, as a secret the default hides itself does: a folder that can be written shows every name in it. Only in the built-in default: a policy that says both is still refused.
  const hiddenAtTop = !defaultBalanced ? [] : (options.grants?.denyRead ?? []).map(key => relative(projectRoot, resolve(projectRoot, key))).filter(rel => rel !== '' && !rel.includes('/') && rel !== '..')
  const rootDefault = effective.default as Record<string, unknown> | undefined
  const closedByFlag = hiddenAtTop.length > 0 && rootDefault?.create === true
  if (closedByFlag) effective.default = { ...rootDefault, create: false }
  const policy = loadProjectPolicy(projectRoot, grants, new Set(), effective)
  // The exact object the inner guard is handed: what the outer process judged, serialised from the loaded policy so grants are in it, never a path to read again.
  const innerOverride = JSON.parse(policy.json) as Record<string, unknown>

  const trustCommand = trustCommandFor(projectRoot, agentName)
  const consent: ProjectConsent = { project: canonicalProject(projectRoot), fileHash: policyHash, trusted: hasSessionPolicy, loose: [], dropped: false, guardOff: false, trustCommand, line: null }

  const diskRank = (bytes: number): number => (bytes === 0 ? Infinity : bytes)
  const limitSources: LaunchPolicyResolution['limitSources'] = {
    maxDisk: policy.limits.maxDiskBytes === undefined
      ? 'built-in defaults'
      : user?.limits?.maxDiskBytes !== undefined && policy.limits.maxDiskBytes === user.limits.maxDiskBytes && (written.limits.maxDiskBytes === undefined || diskRank(user.limits.maxDiskBytes) <= diskRank(written.limits.maxDiskBytes))
        ? 'user config'
        : 'project',
    maxProcesses: policy.limits.maxProcesses === undefined
      ? 'built-in defaults'
      : user?.limits?.maxProcesses !== undefined && policy.limits.maxProcesses === user.limits.maxProcesses && (written.limits.maxProcesses === undefined || processLimitRank(user.limits.maxProcesses) <= processLimitRank(written.limits.maxProcesses))
        ? 'user config'
        : 'project',
  }
  const configName = userConfig !== null && user !== null && (user.agentContributed || user.defaultContributed)
    ? (user.agentContributed && agentName !== null ? agentName : 'default')
    : null
  const global = globalSettingValues(user)
  const settings = resolveSettings({
    global: global.values,
    globalFrom: global.from,
    project: projectValues,
    cli: cliSettingValues({ ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}), ...(options.gitCommit === true ? { gitCommit: true } : {}), ...(options.settings?.cli ?? {}) }),
    session: sessionValues,
    // The three that a handed-in policy can state: what the launch really uses, so a value that came from the policy is named as such.
    actual: { network: policy.network.mode, git: policy.git, env: policy.env.mode },
    // The review preset has no env section, which the loader reads as the whole environment; a headless run records nothing unless asked.
    builtIn: { env: !hasSessionPolicy && effectivePreset === 'review' ? 'passthrough' : 'filtered', tracing: options.settings?.headless === true ? 'off' : 'exec' },
  })
  return {
    settings,
    settingsNotes: projectDefaults.ignored.map(note => `vajra: warning: a stored project default was ignored: ${displaySafe(note)}\n`),
    policy,
    chosen,
    direct,
    home,
    hasPolicyFile: false,
    policySource,
    policyHash,
    cliPresetIgnored,
    effectivePreset,
    userPresetIgnored,
    innerOverride,
    standingPolicy: standing,
    standingNetwork: base.network,
    floorLines: overloadGuardNote === null ? [] : [overloadGuardNote],
    consent,
    overload: policy.overload,
    limits: policy.limits,
    limitSources,
    commands: resolveCommandRules([
      { source: 'built-in', ...BUILT_IN_COMMANDS },
      ...(user?.commands ?? []),
      { source: 'policy', ...policy.commands },
      { source: 'flag', ...(options.commands ?? {}) },
    ]),
    configName,
    user,
    userConfig,
    grantRead: user?.grantsRead.map(grant => grant.path) ?? [],
    grantWrite: user?.grantsWrite.map(grant => grant.path) ?? [],
    resolutionKey: resolutionInputsKey(options),
    blockedFolders: defaultBalanced ? [...ecosystems?.blockedFolders ?? [], ...(closedByFlag ? [{ folder: '', secrets: hiddenAtTop }] : [])] : [],
    // A folder this run was told about is not one to be warned of.
    readOnlyTopLevel: defaultBalanced ? (ecosystems?.readOnlyTopLevel ?? []).filter(name => ![...options.grants?.allowWrite ?? [], ...options.grants?.denyRead ?? []].some(key => relative(projectRoot, resolve(projectRoot, key)) === name)) : [],
  }
}

// The last word on a helper's view: read from the mounts bubblewrap is about to make, so it holds for every way a folder can get in. Nothing writable may overlap a folder the session must not reach, and nothing readable may hold one. A readable folder inside one is left alone: that is where its program may be installed.
export function refuseReach(
  keepOut: readonly string[],
  bwrapArgs: readonly string[],
  pinnedSettings: readonly { path: string; number: number }[] = [],
  helperHomes: readonly string[] = [],
  unchanged: readonly string[] = [],
): void {
  if (keepOut.length === 0 && helperHomes.length === 0 && unchanged.length === 0) return
  const holds = (folder: string, path: string): boolean => folder === '/' || path === folder || path.startsWith(`${folder}/`)
  const end = bwrapArgs.indexOf('--')
  for (const [index, flag] of bwrapArgs.slice(0, end < 0 ? undefined : end).entries()) {
    if (!flag.startsWith('--') || !/bind|overlay/.test(flag)) continue
    // Another kind of mount would need reading in its own way, so it is refused until someone adds it here.
    const pinned = flag === '--ro-bind-fd'
      ? pinnedSettings.find(entry => String(entry.number) === bwrapArgs[index + 1] && entry.path === bwrapArgs[index + 2])
      : undefined
    if (flag !== '--bind' && flag !== '--ro-bind' && pinned === undefined) throw new Error(`vajra: this session uses ${flag}, which cannot be checked against the folders it must not reach; refusing to start`)
    const source = pinned?.path ?? realPathAnywhere(bwrapArgs[index + 1] as string)
    for (const wanted of keepOut) {
      const kept = realPathAnywhere(wanted)
      if (holds(source, kept) || (flag === '--bind' && holds(kept, source))) throw new Error(`vajra: this session would reach ${kept} through ${source}, which it must not; refusing to start`)
    }
    for (const wanted of flag === '--bind' ? unchanged : []) {
      const kept = realPathAnywhere(wanted)
      if (holds(source, kept) || holds(kept, source)) throw new Error(`vajra: this session could change ${kept} through ${source}, which it must not; refusing to start`)
    }
    for (const home of helperHomes) {
      if (pinned === undefined && (holds(source, home) || holds(home, source))) {
        throw new Error(`vajra: this session would expose the original agent home ${home} through ${source}; refusing to start`)
      }
    }
  }
}

// An agent can be installed inside a folder it writes: Codex's own installer uses ~/.codex/packages. Its program runs outside the sandbox the next time the developer starts it, so the part of the folder that holds it, or a link on the way to it, is read-only in every session.
// The same goes for a folder of PATH in there, whatever is in it now: a program put there would be found by its name.
export function programPins(profiles: readonly AgentProfile[], pathValue: string, writable: readonly string[], agentFolders: readonly string[]): string[] {
  const pins = new Set<string>()
  const folders = pathValue.split(delimiter).filter(isAbsolute)
  const names = profiles.flatMap(profile => profile.commands)
  // A link that leads nowhere yet counts too: the session could make what it leads to.
  const programs = folders.flatMap(folder => names.map(name => join(folder, name))).filter(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined)
  const pin = (path: string, roots: readonly string[]): void => {
    for (const place of placesAlong(path)) {
      const root = roots.find(folder => place === folder || place.startsWith(`${folder}/`))
      if (root === undefined) continue
      if (place === root) {
        if (realPathAnywhere(path) === root) throw new Error(`vajra: PATH names ${root}, which this session can write, so it could put a program there under any name; refusing to start. Take it off PATH`)
        continue
      }
      const top = join(root, place.slice(root.length + 1).split('/')[0] as string)
      const info = lstatSync(top, { throwIfNoEntry: false })
      if (info?.isSymbolicLink()) throw new Error(`vajra: ${path} is reached through the link ${top}, which this session could change; refusing to start. Put a real folder there, or install the program somewhere else`)
      // Nothing can be mounted over what is not there.
      if (info === undefined) mkdirSync(top, { mode: 0o700 })
      pins.add(top)
    }
  }
  for (const program of programs) pin(program, writable)
  for (const folder of folders) pin(folder, agentFolders)
  return [...pins].sort()
}

// Every place the kernel passes on its way along a path, the end last, also when that is not there yet. Whoever can change one of them, link or folder, decides where the path leads next time.
export function placesAlong(path: string): string[] {
  const places: string[] = []
  const left = resolve(path).split('/')
  let at = '/'
  let links = 0
  while (left.length > 0) {
    const part = left.shift() as string
    if (part === '' || part === '.') continue
    if (part === '..') { at = dirname(at); continue }
    const next = join(at, part)
    places.push(next)
    let target: string | null = null
    try { target = readlinkSync(next) } catch { /* not a link */ }
    // The kernel gives up after 40, and so does the path.
    if (target === null || (links += 1) > 40) { at = next; continue }
    if (isAbsolute(target)) at = '/'
    left.unshift(...target.split('/'))
  }
  return places
}

// Vajra's settings and records are out of view in the default places. XDG_CONFIG_HOME, XDG_STATE_HOME or a PATH entry beside them can put them in a folder an agent gets, so every session is checked, by its finished mounts.
export function refuseOwnPlaces(bwrapArgs: readonly string[], projectRoot: string, create: readonly string[], env: NodeJS.ProcessEnv = process.env, forHelpers = false): void {
  const holds = (folder: string, path: string): boolean => folder === '/' || path === folder || path.startsWith(`${folder}/`)
  // The file, not its folder: records and what stands in for an agent's folder may be kept beside it.
  const settings = join(realPathAnywhere(dirname(userConfigPath(env))), basename(userConfigPath(env)))
  // Records inside the project are refused before a launch is prepared (stateInsideProject).
  const service = realPathAnywhere(serviceFolder(env))
  const signIn = realPathAnywhere(helperCodexHome(env))
  const all = [...new Set([...ownRecords(env).map(realPathAnywhere), service])]
  // The state folder in a project is refused earlier; this is the other way round.
  if (all.some(place => holds(place, projectRoot))) throw new Error(`the project ${displaySafe(projectRoot)} is one of Vajra's own folders, with its records or sign-ins, so no session starts there`)
  // Said below for the sign-in, more strictly.
  const records = all.filter(place => place !== service && !holds(projectRoot, place))
  const refuse = (what: string, through: string, fix: string): never => { throw new Error(`this session ${what} through ${displaySafe(through)}, so it does not start. Set ${fix} to a folder that no agent gets, or take away the PATH entry or grant that opens this one`) }
  const along = { settings: placesAlong(userConfigPath(env)), records: placesAlong(dirname(activityRoot(env))) }
  const end = bwrapArgs.indexOf('--')
  for (const [index, flag] of bwrapArgs.slice(0, end < 0 ? undefined : end).entries()) {
    if (flag !== '--bind' && flag !== '--ro-bind') continue
    const source = realPathAnywhere(bwrapArgs[index + 1] as string)
    // The sign-in for Codex helpers and the socket beside it: not a part of that folder either, however it comes in, but for the one session that is that Codex.
    if (!holds(projectRoot, service) && (holds(source, service) || holds(service, source)) && !(forHelpers && source === signIn)) refuse('could reach the sign-in kept for Codex helpers', source, 'XDG_STATE_HOME')
    // Reading is enough here: a control socket answers whoever can open it.
    if (records.some(place => holds(source, place) || (flag === '--bind' && holds(place, source))) || (flag === '--bind' && source !== projectRoot && along.records.some(place => holds(source, place)))) refuse(`could reach Vajra's records and control sockets in ${displaySafe(dirname(records[0] as string))}`, source, 'XDG_STATE_HOME')
    // The project itself is mounted whole and is never writable as a whole; each part that is has a mount of its own.
    if (flag === '--bind' && source !== projectRoot && along.settings.some(place => holds(source, place))) refuse(`could change Vajra's settings in ${displaySafe(settings)}`, source, 'XDG_CONFIG_HOME')
  }
  if (!holds(projectRoot, settings)) return
  // A right to add files is not a mount. What is not there yet can be added where the last folder that is there allows it; and a file that is there loses its read-only mount when the host replaces it, and is then one more file to add.
  let last = dirname(settings)
  while (last !== projectRoot && !existsSync(last)) last = dirname(last)
  const folder = relative(projectRoot, last)
  if (create.includes(folder === '' ? '' : `${folder}/`)) refuse(`could change Vajra's settings in ${displaySafe(settings)}`, 'the files it may add in the project', 'XDG_CONFIG_HOME')
}

// In a project that would hold the settings, such as the home folder, the agent may add files at the top. Vajra's folder is made first, before the rights are laid out, and is then like any folder that was there: not the agent's to fill.
// It stays if the start then fails: taking it away could take it from another session that has just started.
export function keepSettingsPlace(projectRoot: string, env: NodeJS.ProcessEnv = process.env): void {
  const folder = realPathAnywhere(dirname(userConfigPath(env)))
  if (!folder.startsWith(`${projectRoot}/`) || existsSync(folder)) return
  // If it cannot be made, refuseOwnPlaces decides.
  try { mkdirSync(folder, { recursive: true, mode: 0o700 }) } catch { /* see above */ }
}

// A bind of the Codex home preserves ordinary saves, including rename. A child mount on that
// bind needs a real directory at its destination, even if the host service has never run.
function preparePrivateServiceDirs(paths: readonly string[], projectRoot: string, writableBinds: readonly string[]): string[] {
  const mounts = paths.flatMap(path => {
    let parent: string
    try {
      parent = realpathSync(dirname(path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error(`vajra: cannot resolve the parent of ${path}; refusing to start: ${error}`)
    }
    const dest = join(parent, basename(path))
    if ((!writableBinds.includes(parent) && parent !== projectRoot && !isUnder(projectRoot, parent)) ||
        projectRoot === dest || isUnder(dest, projectRoot)) {
      throw new Error(`vajra: cannot cover the Codex service directory ${dest} in the session view; refusing to start`)
    }
    return [dest]
  })
  const directoryExists = (path: string): boolean => {
    try {
      if (lstatSync(path).isDirectory()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new Error(`vajra: cannot inspect service directory ${path}; refusing to start: ${error}`)
    }
    throw new Error(`vajra: Codex service path ${path} must be a directory and cannot be a symbolic link; refusing to start`)
  }
  // Validate both existing paths before creating either mountpoint.
  for (const path of mounts.filter(path => !directoryExists(path))) {
    const mask = process.umask(0o077)
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !directoryExists(path)) {
        throw new Error(`vajra: cannot create service directory ${path}; refusing to start: ${error}`)
      }
    } finally {
      process.umask(mask)
    }
  }
  return mounts
}

interface HelperSettingsMount {
  host: string
  source: string
  entries: { fd: number; path: string }[]
}

function emptyHome(host: string, temp: string, name: string): HelperSettingsMount {
  const source = join(temp, `agent-home-${name}`)
  mkdirSync(source, { mode: 0o700 })
  chmodSync(source, 0o700)
  return { host, source, entries: [] }
}

function prepareHelperSettings(spec: HelperSettings, temp: string, index: number, fds: number[], agentLogin: string | undefined): HelperSettingsMount {
  const host = realPathAnywhere(spec.home)
  const source = join(temp, `agent-home-${index}`)
  mkdirSync(source, { mode: 0o700 })
  chmodSync(source, 0o700)
  for (const name of spec.serviceDirs) mkdirSync(join(source, name), { mode: 0o700 })
  const entries: HelperSettingsMount['entries'] = []
  const result = { host, source, entries }
  if (agentLogin !== undefined && spec.login !== undefined) {
    // Beside the helper's home, where nothing in the session can reach it but through this mount.
    const copy = join(temp, `agent-login-${index}`)
    writeFileSync(copy, loginFileText(helperLogin(agentLogin, spec.loginFormat)), { flag: 'wx', mode: 0o600 })
    const fd = openSync(copy, constants.O_RDONLY | constants.O_NOFOLLOW)
    fds.push(fd)
    writeFileSync(join(source, spec.login), '', { flag: 'wx', mode: 0o600 })
    entries.push({ path: join(host, spec.login), fd })
  }
  let homeFd: number
  try {
    homeFd = openSync(host, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    throw new Error(`vajra: cannot open agent settings folder ${host}; refusing to start: ${error}`)
  }
  try {
    // Resolve the entries through the open home and hand bubblewrap their checked descriptors.
    // Host saves can replace names without changing what the helper initially gets.
    const openedHome = `/proc/self/fd/${homeFd}`
    const files = new Set([...spec.files, ...readdirSync(openedHome).filter(name => spec.existingFile?.(name) === true)])
    for (const [name, directory] of [...Array.from(files, name => [name, false] as const), ...spec.directories.map(name => [name, true] as const)]) {
      const path = join(host, name)
      const candidate = join(openedHome, name)
      const info = lstatSync(candidate, { throwIfNoEntry: false })
      if (info === undefined) continue
      if (info.isSymbolicLink()) throw new Error(`vajra: agent settings path ${path} is a symbolic link. Replace it with a real ${directory ? 'directory' : 'file'}`)
      if (directory ? !info.isDirectory() : !info.isFile()) {
        throw new Error(`vajra: agent settings path ${path} must be a ${directory ? 'directory' : 'regular file'}`)
      }
      // A second name could be of a file the helper must not read, such as a saved conversation.
      if (!directory && info.nlink > 1) throw new Error(`vajra: agent settings path ${path} has a second name (a hard link). Replace it with a copy`)
      const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0))
      fds.push(fd)
      const opened = fstatSync(fd)
      if (opened.dev !== info.dev || opened.ino !== info.ino) throw new Error(`vajra: agent settings path ${path} changed while opening it`)
      const placeholder = join(source, name)
      if (directory) mkdirSync(placeholder, { mode: 0o700 })
      else writeFileSync(placeholder, '', { flag: 'wx', mode: 0o600 })
      entries.push({ path, fd })
    }
  } finally {
    closeSync(homeFd)
  }
  return result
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
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(options.grants !== undefined ? { grants: options.grants } : {}),
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
    ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
    ...(options.sessionPolicy !== undefined ? { sessionPolicy: options.sessionPolicy, ...(options.sessionPolicySource !== undefined ? { sessionPolicySource: options.sessionPolicySource } : {}), ...(options.sessionPolicyHash !== undefined ? { sessionPolicyHash: options.sessionPolicyHash } : {}) } : {}),
  }
  const resolution = options.resolution !== undefined && options.resolution.resolutionKey === resolutionInputsKey(launchOptions)
    ? options.resolution
    : loadLaunchPolicy(projectRoot, launchOptions)
  const policy = resolution.policy
  // The effective policy travels as one argv word (never a file the shell could read or a second read of anything on disk); the kernel caps a word at 128 KiB, so a larger policy is refused here, before anything is created, with a reason rather than a bare exec failure.
  const handedPolicy = JSON.stringify(resolution.innerOverride)
  if (Buffer.byteLength(handedPolicy) > MAX_HANDED_POLICY_BYTES) {
    throw new Error(`vajra: the effective policy is ${Buffer.byteLength(handedPolicy)} bytes, more than the ${MAX_HANDED_POLICY_BYTES} bytes that can be handed to the confined shell; remove path rules (a folder rule covers what is inside it) and start again`)
  }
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
  for (const profile of options.lockAgentSettings === true ? resolution.chosen : []) {
    for (const name of profile.helperSettings?.({ home, env: developerEnv }, options.agentApart)?.withoutEnv ?? []) delete developerEnv[name]
  }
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
  const isolatedProfiles = options.lockAgentSettings === true ? chosen.filter(profile => profile.helperSettings?.({ home, env: rawShellEnv }, options.agentApart) !== undefined) : []
  const madeState = createAgentState(direct && chosen.length === 1 && isolatedProfiles.length === 0 ? chosen : [], rawShellEnv)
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
  for (const profile of isolatedProfiles) {
    const spec = profile.helperSettings?.({ home, env: rawShellEnv }, options.agentApart)
    if (spec === undefined) continue
    const cache = realPathAnywhere(cacheDir)
    for (const agentHome of [spec.home, ...spec.extraHomes ?? []].map(realPathAnywhere)) {
      if (agentHome === '/' || agentHome === cache || isUnder(agentHome, cache)) {
        throw new Error(`vajra: the project cache is inside the original agent home ${agentHome}; refusing to start`)
      }
    }
  }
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
  // The run's clipboard broker is made on first use in runSession, so the images it saved last through a restart. Whether this launch's shell gets it is the setting's decision (off unless --clipboard-images, a default or the Settings tab turns it on), and a headless run never does.
  const clipboardOn = options.clipboardBroker !== undefined && resolution.settings.clipboardImages.value === true && options.headless !== true
  const broker: Broker | null = clipboardOn && options.clipboardBroker !== undefined ? options.clipboardBroker() : null
  broker?.setServing(true)
  const isolatedHome = isolatedProfiles.length !== 0
  const tmpSource = mkdtempSync(join(isolatedHome ? '/tmp' : cacheDir, 'view-tmp-'))
  const forgetTmp = isolatedHome ? removeIfKilled([tmpSource]) : undefined
  const sessionTmpSource = isolatedHome ? join(tmpSource, 'tmp') : tmpSource
  if (isolatedHome) mkdirSync(sessionTmpSource, { mode: 0o700 })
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
  // Folders holding a socket the shell may ask something of Vajra through.
  const askDirs = [...(broker === null ? [] : [CLIP_DIR]), ...(options.delegateDir === undefined ? [] : [DELEGATE_DIR])]
  const grantPolicy = buildShellGuardPolicy(projectRoot, cacheDir, tmpDir, rawShellEnv, [SHIM_DIR, ...askDirs], runtimePackages, direct ? launchCommand ?? null : null, options.agent, linkedReadPaths, { read: [...resolution.grantRead, ...askDirs], write: resolution.grantWrite }, linkedWritePaths, options.lockAgentSettings === true, options.agentApart === true)
  const grants = existingShellGrantPaths(grantPolicy, home, tmpDir)
  const privateServiceMounts = preparePrivateServiceDirs(grantPolicy.privateServiceDirs, projectRoot, grants.readWrite)
  const settingsFds: number[] = []
  const helperHomes: HelperSettingsMount[] = []
  const closeSettingsFds = (): void => {
    for (const fd of settingsFds.splice(0)) closeSync(fd)
  }
  const overlaps = (first: string, second: string): boolean => first === second || isUnder(first, second) || isUnder(second, first)
  try {
    for (const [index, spec] of (grantPolicy.helperSettings ?? []).entries()) {
      const homes = [spec.home, ...spec.extraHomes ?? []].map(realPathAnywhere)
      for (const [at, helperHome] of homes.entries()) {
        if (helperHome === '/' || overlaps(projectRoot, helperHome) || helperHome === home || isUnder(helperHome, home) || overlaps(helperHome, tmpSource) || homes.some((other, position) => position !== at && overlaps(other, helperHome))) {
          throw new Error(`vajra: cannot mount a temporary agent home at ${helperHome}; refusing to start`)
        }
      }
      for (const mount of [prepareHelperSettings(spec, tmpSource, index, settingsFds, options.agentLogin), ...homes.slice(1).map((host, extra) => emptyHome(host, tmpSource, `${index}-${extra}`))]) {
        helperHomes.push(mount)
        grantPolicy.readWrite = [...grantPolicy.readWrite.filter(path => !overlaps(path, mount.host)), mount.host]
        grantPolicy.readExecute = [...grantPolicy.readExecute.filter(path => path !== mount.host && !isUnder(mount.host, path)), ...mount.entries.map(entry => entry.path)]
      }
    }
  } catch (error) {
    closeSettingsFds()
    for (const dir of [shims, tmpSource]) rmSync(dir, { recursive: true, force: true })
    forgetTmp?.()
    scrubStore.cleanup()
    throw error
  }
  // Landlock's rule on the host-backed parent does not reach the tmpfs mounted at each child.
  for (const path of privateServiceMounts) {
    if (grants.readWrite.includes(dirname(path)) && !grantPolicy.readWrite.includes(path)) grantPolicy.readWrite.push(path)
  }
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
  const redirectedMounts: { source: string; dest: string }[] = helperHomes.map(({ source, host }) => ({ source, dest: host }))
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
  const inHelperHome = (path: string): boolean => helperHomes.some(({ host }) => path === host || isUnder(host, path))
  const viewReadOnlyGrants = grants.readOnly.filter(path => !concealedPaths.has(path) && !inHelperHome(path))
  const viewReadWriteGrants = grants.readWrite.filter(path => !concealedPaths.has(path) && !inHelperHome(path))
  const reportedReadOnlyGrants = [...grants.readOnly.filter(path => !inHelperHome(path)), ...helperHomes.flatMap(mount => mount.entries.map(entry => entry.path))]
  const reportedReadWriteGrants = [...grants.readWrite.filter(path => !inHelperHome(path)), ...helperHomes.map(mount => mount.host)]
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
  const inner = [nodeBinary, join(dirname(fileURLToPath(import.meta.url)), 'shell-inner.js'), projectRoot, JSON.stringify(view.hidden), JSON.stringify(resume ?? []), cacheDir, tmpDir, JSON.stringify(grantPolicy), restricted ? SANDBOX_EGRESS_SOCKET : '', JSON.stringify(learning ? ['*:443'] : restricted ? [...(options.network?.allow ?? [])] : []), JSON.stringify(direct ? launchCommand ?? [] : []), handedPolicy, workingDir, options.headless ? '1' : '', quiet ? '1' : '', traceSocket === undefined ? '' : '3', options.traceReads === true ? '1' : '', JSON.stringify(restricted ? [...loopbackPorts] : []), JSON.stringify(inbound === undefined ? [] : inbound.ports), JSON.stringify(effectiveSessionName), options.traceExecOnly === true ? '1' : '', '']
  const grantedNames = AGENTS.filter(agent => grantPolicy.agentState.some(state => state.name === agent.name)).map(agent => agent.name)
  const everyAgent = grantedNames.length === AGENTS.length
  const messages: string[] = createdStateMessage(madeState.created, home, outputWidth).map(line => `${line}\n`)
  const resolved = new Set(grantPolicy.agentState.map(state => state.name))
  for (const note of relativeOverrideNotes(rawShellEnv)) {
    if (resolved.has(note.agent)) messages.push(`${note.message}\n`)
  }
  messages.push(direct ? `vajra: run on ${projectRoot}\n` : `vajra: shell on ${projectRoot}\n`)
  if (workingDir !== projectRoot && workingDir.startsWith(`${projectRoot}/`)) {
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
  const sourceShown = resolution.policySource === 'dashboard' ? 'the dashboard\'s policy for this session' : `the policy you imported${options.sessionPolicyOrigin !== undefined ? ` from ${displaySafe(options.sessionPolicyOrigin)}` : ''} (sha256 ${(resolution.policyHash ?? '').slice(0, 12)})`
  if (resolution.policySource !== 'default') messages.push(`vajra: ${sourceShown} applies as given for this run; no project file is read\n`)
  if (presetIgnored) messages.push(`vajra: --preset ${options.preset} ignored because a session policy is in force; the policy wins\n`)
  if (resolution.userPresetIgnored) messages.push('vajra: preset from your configuration ignored because a session policy is in force; the policy wins\n')
  messages.push(...resolution.floorLines)
  messages.push(...resolution.settingsNotes)
  if (resolution.settings.clipboardImages.source === 'cli' && clipboardOn) messages.push('vajra: warning: --clipboard-images: the agent can read any image you copy while this session runs, even while you are away\n')
  // A default (or a Settings-tab choice) that loosens something is said at the start, with where it came from, so it is never a surprise: a flag typed for the run already prints its own warning.
  for (const def of SETTINGS) {
    const chosen = resolution.settings[def.name]
    if (chosen.source !== 'global' && chosen.source !== 'project' && chosen.source !== 'session') continue
    if (def.loosens(chosen.value) === null) continue
    messages.push(`vajra: warning: ${def.label.toLowerCase()} is ${settingText(chosen.value)}, set by the ${SOURCE_TEXT[chosen.source]}${chosen.source === 'global' && chosen.globalFrom !== undefined ? ` (${displaySafe(chosen.globalFrom)})` : ''}; vajra settings shows each one\n`)
  }
  if (resolution.policySource === 'default' && effectivePreset === 'balanced') messages.push(options.preset === undefined && resolution.user?.preset === undefined
    ? 'vajra: the balanced default policy applies in memory and nothing was written; pass --preset review for a read-only project, or --policy <file> to import a saved policy\n'
    : options.preset !== undefined
      ? 'vajra: the --preset balanced policy applies in memory and nothing was written\n'
      : 'vajra: the balanced policy from your configuration applies in memory and nothing was written\n')
  else if (resolution.policySource === 'default') messages.push(options.preset === undefined && resolution.user?.preset === 'review'
    ? 'vajra: the review policy from your configuration applies in memory and nothing was written. Add rules in the dashboard (vajra ui), or import a saved policy with --policy <file>; see docs/project-policy.md\n'
    : 'vajra: the project is read-only (--preset review). Add rules in the dashboard (vajra ui), or import a saved policy with --policy <file>; see docs/project-policy.md\n')
  if (view.hidden.length > 0) messages.push(...listLines('vajra: hidden:', view.hidden, outputWidth, { compact: true }).map(line => `${line}\n`))
  if (view.writable.length > 0) messages.push(...listLines('vajra: writable:', view.writable, outputWidth, { compact: true }).map(line => `${line}\n`))
  // Said as warnings so the quiet status keeps them: a missing writable folder or a missing create right is
  // otherwise only inferable from the writable and hidden lists on their own.
  const boundedSecretNames = (names: readonly string[], shown: number): string => names.length <= shown ? names.join(', ') : `${names.slice(0, shown).join(', ')} and ${names.length - shown} more`
  for (const blocked of resolution.blockedFolders) {
    if (blocked.names !== undefined) {
      messages.push(...proseLines(`vajra: warning: new files cannot be created at the project root because it holds ${blocked.names} names, more than Vajra can protect one by one. Give the session a folder for them with --allow-edit.`, outputWidth).map(line => `${line}\n`))
      continue
    }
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
  else if (linkedWorktree) messages.push(`vajra: linked worktree: read-only git metadata at ${linkedWorktree.commonDir} (its config is shown scrubbed of credentials); git commands that write under .git will fail unless the developer enables git commit mode for this project (the dashboard's Git mode or --git commit for this run).\n`)
  else if (hasGitMetadata && policy.git !== 'commit') messages.push('vajra: git is read-only: git add, commit, branch and other commands that write under .git will fail. The developer can enable git commit mode (the dashboard\'s Git mode or --git commit for this run).\n')
  const scrubLine = scrubStore.summaryLine()
  if (scrubLine) messages.push(scrubLine)
  const scrubWarning = scrubStore.warningLine()
  if (scrubWarning) messages.push(scrubWarning)
  if (view.gitScanDirectories > 0) messages.push(`vajra: protected git metadata in repositories found at startup (${view.gitScanDirectories} writable-folder directories scanned). Repositories created later need a shell restart to be protected.\n`)
  for (const path of view.gitConfigProtected) messages.push(view.gitHookTargets?.includes(path) ? `vajra: a Git hook links to ${JSON.stringify(path)}, kept read-only\n` : `vajra: git config points at ${JSON.stringify(path)}, kept read-only\n`)
  messages.push(...view.gitWarnings)
  // Most editors and agents save by writing a new file and renaming it over the old one, which needs delete on the folder.
  const noReplace = view.writable.filter(path => { const rights = policy.config.files[`${path}/`]; return rights?.write === true && rights.delete !== true })
  if (noReplace.length > 0) {
    // Each folder is one unit, so a name with spaces is shown as it is. No ready-made command is offered: the right one depends on the rules already there.
    const shown = noReplace.slice(0, 8).map(path => `${displaySafe(path)}/`)
    const words = (text: string): { text: string; sep: string }[] => text.split(' ').map(word => ({ text: word, sep: ' ' }))
    messages.push(...wrapUnits([
      ...words('vajra: warning: files can be changed but not replaced or deleted in:'),
      ...shown.map((path, index) => ({ text: path, sep: index < shown.length - 1 ? ', ' : ' ' })),
      ...words(`${noReplace.length > 8 ? `(+${noReplace.length - 8} more) ` : ''}- many edit tools save by replacing the file and will fail there. To let them work, give the folder delete as well: --allow-edit in place of --allow-write, "delete": true in a policy file, or delete in the dashboard (vajra ui).`),
    ], '', '  ', outputWidth).map(line => `${line}\n`))
  }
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
    const policyShown = resolution.policySource === 'imported'
      ? `imported (sha256 ${(resolution.policyHash ?? '').slice(0, 12)})`
      : resolution.policySource === 'dashboard'
        ? 'dashboard (this session)'
        : effectivePreset === 'balanced'
          ? 'balanced (in memory, not saved)'
          : 'review (read-only, in memory, not saved)'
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
    if (hasGitMetadata && policy.git !== 'commit') statusLines.push(...labelledLines('  git:', 'read-only (commits blocked; developer: dashboard Git mode or --git commit)', outputWidth))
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
          || line.includes('ignored because a session policy')
          || line.includes('was ignored:')
          || line.includes('applies as given for this run')
          || line.startsWith('vajra: working directory:')
          || keptEnvFirstLines.has(line)
          || auditMessages.includes(line)
          || view.gitWarnings.includes(line)
          || line.startsWith('vajra: git config points at')
          || line.startsWith('vajra: a Git hook links to')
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
      inPlace: view.writable.filter(path => noReplace.includes(path) || policy.config.files[path]?.write === true),
      replaceable: view.writable.filter(path => policy.config.files[`${path}/`]?.delete === true && noReplace.some(folder => path.startsWith(`${folder}/`))),
      hidden: view.hidden,
      gitCommit: policy.git === 'commit',
      gitReadOnly: hasGitMetadata && policy.git !== 'commit',
      gitLinkedWorktree: linkedWorktree !== null,
      nestedGitScan: view.gitScanDirectories > 0,
      ...(restricted && !learning ? { network: { mode: 'restricted' as const, allow: [...policy.network.effective] } } : {}),
    ...(direct && chosen.length === 1 ? {} : { agents: chosen.map(profile => profile.name) }),
      ...(broker === null ? {} : { clipboard: { node: nodeBinary } }),
      ...(options.delegateDir === undefined ? {} : { delegate: { node: nodeBinary, ...(direct && chosen.length === 1 ? { main: chosen[0]?.name } : {}) } }),
      // The agent is told what it could run into: every rule the developer wrote, and a built-in one only when its program is installed.
      commands: resolution.commands.filter(rule => rule.source !== 'built-in' || programInstalled(rule.rule.split(' ')[0] as string, process.env.PATH ?? '')),
    }
    writeNotice(shims, noticeInput)
  } else {
    // Without the notice there are still the refusals and the shims that reach the broker.
    writeBlockedCommands(shims)
    if (broker !== null) writeClipboardShims(shims, nodeBinary)
    if (options.delegateDir !== undefined) writeDelegateShim(shims, nodeBinary)
  }
  const noticeBase = noticeInput
  // Written whether or not the notice is: --no-notice leaves out what the agent is told, not what is refused.
  writeCommandShims(shims, resolution.commands, { pathValue: process.env.PATH ?? '' })
  const viewRoots = [...grants.readOnly, ...grants.readWrite, '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64']
  let commandMounts: ReturnType<typeof commandMasks>
  try {
    commandMounts = commandMasks(resolution.commands, {
      shimDir: shims,
      pathValue: process.env.PATH ?? '',
      projectRoot,
      visible: path => viewRoots.some(root => path === root || path.startsWith(`${root}/`)),
    })
  } catch (error) {
    // A rule over something the session needs stops the start here, before the helper that clears these exists.
    for (const dir of [shims, tmpSource]) rmSync(dir, { recursive: true, force: true })
    scrubStore.cleanup()
    throw error
  }
  const { masks, notes: maskNotes } = commandMounts
  let programFolders: string[]
  try {
    programFolders = programPins(chosen, process.env.PATH ?? '', viewReadWriteGrants, chosen.flatMap(profile => profile.write({ home, env: rawShellEnv })).map(realPathAnywhere).filter(path => viewReadWriteGrants.includes(path)))
  } catch (error) {
    for (const dir of [shims, tmpSource]) rmSync(dir, { recursive: true, force: true })
    scrubStore.cleanup()
    throw error
  }
  messages.push(...maskNotes.flatMap(note => proseLines(`vajra: warning: ${displaySafe(note)}`, outputWidth).map(line => `${line}\n`)))

  const readOnlyMounts = [
    { source: shims, dest: SHIM_DIR },
    ...programFolders.map(path => ({ source: path, dest: path })),
    ...(broker === null ? [] : [{ source: broker.dir, dest: CLIP_DIR }]),
    ...(options.delegateDir === undefined ? [] : [{ source: options.delegateDir, dest: DELEGATE_DIR }]),
    ...(gitAudit ? [{ source: auditFile, dest: auditFile }] : []),
    // Scrubbed global git config copies, laid over the real grants at the same paths; the plan's own mounts ride in view.args after these because the project binds they overlay are laid there too.
    ...globalScrubMounts,
    // Over the tool folders mounted before these, so a program blocked whole is refused by its full path as well.
    ...masks.map(({ source, dest }) => ({ source, dest })),
  ].filter(mount => existsSync(mount.source))
  // The linked worktree's pieces are mounted by the view plan, never as generic grants: a generic bind of a writable piece would land before the plan's read-only pins over it.
  const linkedGrantPaths = new Set([...(linkedWorktree?.grants ?? []), ...linkedWritePaths, ...(linkedCommit && linkedWorktree ? [join(linkedWorktree.commonDir, 'logs'), ...linkedWorktree.protectedBinds] : [])])
  const readWriteGrants = [...viewReadWriteGrants.filter(path => !linkedGrantPaths.has(path)).map(path => ({ source: path, dest: path })), { source: sessionTmpSource, dest: tmpDir }]
  const homeAliases = grantPolicy.viewAliases.filter(alias => isUnder(home, alias.path))
  const boundRoots = [...viewReadOnlyGrants, ...viewReadWriteGrants, '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', projectRoot]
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
  const forgetKilled = removeIfKilled([shims, ...(isolatedHome ? [] : [tmpSource]), homeStage, ...(broker === null ? [] : [broker.dir]), ...(options.delegateDir === undefined ? [] : [options.delegateDir]), ...(scrubStore.directory ? [scrubStore.directory] : [])])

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
  // fd 3 stays available for tracing. Each bind consumes its descriptor before the guard runs.
  const pinnedSettings = helperHomes.flatMap(mount => mount.entries).map((entry, index) => ({ ...entry, number: index + 4 }))
  let args: string[]
  try {
    if (pinnedSettings.some(({ fd }, index) => fd !== settingsFds[index]) || pinnedSettings.length !== settingsFds.length) throw new Error('vajra: the agent settings to mount do not match the files that were checked; refusing to start')
    args = bubblewrapArgs({ projectRoot, view, command: inner, readOnlyGrants: viewReadOnlyGrants.filter(path => path !== SHIM_DIR && !linkedGrantPaths.has(path)), readWriteGrants, viewAliases: symlinkAliases, home: { source: homeStage, dest: home }, readOnlyMounts, concealedDirs: concealedMounts, redirectedMounts, privateServiceMounts, lockedSettings: pinnedSettings.map(({ path, number }) => ({ path, fd: number })), workingDir, ...(restricted ? { network: { socketPath: (options.network as NetworkSession).socketPath, sandboxSocketPath: SANDBOX_EGRESS_SOCKET, ...(inbound === undefined ? {} : { inboundDir: inbound.dir }) } } : {}), ...(createdCgroup === undefined ? {} : { cgroup: { source: createdCgroup.path, dest: SANDBOX_CGROUP_DIR } }) })
    // Everything the agent keeps on this machine, not only its home: a program linked into its cache would open that.
    const agentState = isolatedProfiles.flatMap(profile => profile.write({ home, env: rawShellEnv })).map(realPathAnywhere)
    refuseReach(options.keepOut ?? [], args, pinnedSettings, [...helperHomes.map(mount => mount.host), ...agentState], options.keepUnchanged ?? [])
    refuseOwnPlaces(args, projectRoot, policy.create, process.env, options.codexForHelpers === true)
  } catch (error) {
    closeSettingsFds()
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
      policySource: resolution.policySource === 'imported' ? `imported (sha256 ${(resolution.policyHash ?? '').slice(0, 12)})` : resolution.policySource === 'dashboard' ? 'dashboard' : effectivePreset,
      ...(resolution.configName === null ? {} : { userConfig: resolution.configName }),
      rules: JSON.parse(policy.json) as unknown,
      network: {
        mode: learning ? 'learning' : policy.network.mode,
        hosts: learning ? ['*:443'] : restricted ? [...(options.network?.allow ?? [])] : [],
        loopback: loopbackPorts.map(loopbackEndpointText),
        published: inbound?.ports ?? [],
      },
      env: { mode: policy.env.mode, allow: [...policy.env.allow], deny: [...policy.env.deny] },
      git: policy.git,
      commands: resolution.commands,
      commandMasks: masks.map(({ program, dest }) => ({ program, dest })),
      clipboard: { images: broker !== null },
      view: { writable: [...view.writable], creatable: [...view.creatable], hidden: [...view.hidden] },
      kernel: { project: policy.kernel, readOnly: reportedReadOnlyGrants, readWrite: reportedReadWriteGrants, cache: cacheDir, tmp: tmpDir },
      ignored: resolution.floorLines.map(line => line.trim()),
      settings: Object.fromEntries(SETTINGS.map(def => [def.name, { value: resolution.settings[def.name].value, source: resolution.settings[def.name].source }])),
      consent: { trusted: resolution.consent.trusted, fileHash: resolution.consent.fileHash, looser: resolution.consent.loose.map(item => item.key) },
    },
    gitAudit,
    gitConfigScrubbed: [...view.gitConfigScrubbed, ...globalScrubMounts],
    ...(settingsFds.length === 0 ? {} : { settingsFds }),
    ...(isolatedHome ? { temporaryRoot: tmpSource } : {}),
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
        policyRead: reportedReadOnlyGrants,
        policyWrite: reportedReadWriteGrants,
        denials: {
          project: projectRoot,
          hidden: view.hidden,
          protectedPaths: [...view.protectedGit, ...view.gitConfigProtected],
          creatable: view.creatable,
          files: policy.config.files ?? {},
          defaultRights: policy.config.default,
          fromFile: false,
          preset: resolution.effectivePreset,
          sessionPolicyLabel: resolution.policySource === 'imported' ? 'the imported session policy'
            : resolution.policySource === 'dashboard' ? 'the dashboard policy' : `the ${resolution.effectivePreset} session policy`,
          git: policy.git,
          policyFile: join(projectRoot, POLICY_FILE),
          readOnlyGrants: reportedReadOnlyGrants,
          readWriteGrants: reportedReadWriteGrants,
          agentState: grantPolicy.agentState.flatMap(state => state.paths),
          toolCache: [cacheDir, tmpDir],
          grantedRead: resolution.grantRead,
          grantedWrite: resolution.grantWrite,
        },
      },
    }),
    ...(inbound === undefined ? {} : { inbound }),
    ...(broker === null ? {} : { clipboard: { setServing: (on: boolean) => { broker.setServing(on) } } }),
    ...(launchCgroup === undefined ? {} : { cgroup: launchCgroup }),
    ...(cgroupUnavailable === undefined ? {} : { cgroupUnavailable }),
    messages,
    ...(noticeBase !== null && restricted && !learning ? { refreshNotice: (allow: readonly string[]) => refreshNotice(shims, { ...noticeBase, network: { mode: 'restricted' as const, allow } }) } : {}),
    opencodeSessionCapture: join(sessionTmpSource, OPENCODE_CAPTURE_FILE),
    endLeftovers: () => endSandbox(homeStage),
    cleanup: () => {
      closeSettingsFds()
      scrubStore.cleanup()
      for (const path of [shims, tmpSource, homeStage]) if (!removeTree(path)) process.stderr.write(`vajra: warning: could not remove ${displaySafe(path)}\n`)
      forgetKilled()
      forgetTmp?.()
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
// One broker for a whole run: a restart gets the same folder and socket, so an image saved before it can still be read after it. The caller closes it when the run ends.
export function startClipboardBroker(): Broker {
  // Only a smaller window than the default is accepted from the environment, which lets a test show a refusal quickly and cannot loosen the check.
  const asked = Number(process.env.VAJRA_TEST_TYPING_WINDOW_MS)
  const windowMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, TYPING_WINDOW_MS) : TYPING_WINDOW_MS
  let lastRefusalNote = 0
  return startBroker({
    parent: outerTmpdir(),
    env: process.env,
    enabled: () => true,
    typing: { age: () => terminalInputAge(0), windowMs },
    // A refusal is worth seeing (an agent asking while nobody is typing) but not worth a line per attempt.
    refused: reason => {
      const now = Date.now()
      if (now - lastRefusalNote < 60_000) return
      lastRefusalNote = now
      currentActivityLog()?.note(`clipboard: a request for an image was refused: ${reason}`)
    },
    served: ({ op, type, bytes }) => { currentActivityLog()?.note(op === 'types' ? 'clipboard: the session asked whether an image is copied' : `clipboard: the session was given a ${type} image (${Math.max(1, Math.round(bytes / 1024))} KiB)${op === 'save' ? ', saved for it to read' : ''}`) },
  })
}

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
