import { hostEnvironment, keepProgramsOutOf, passedOver } from '../guard/host-program.js'
import { configuredWriteGrants } from '../guard/user-config.js'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { constants as signalConstants, homedir } from 'node:os'
import { currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import { NetworkSessionManager } from '../network/session.js'
import { finishActivity, getOrStartActivityLog, recordCgroup, recordCgroupLimitHit, recordNet, recordOverload, recordTraffic } from '../activity/session.js'
import type { SessionMeta } from '../activity/events.js'
import { redactArgv } from '../activity/events.js'
import { sessionSummaryLines } from '../activity/session-summary.js'
import { changeScopeForPolicy } from '../activity/scope.js'
import { safe } from '../activity/sanitize.js'
import { defaultSessionName } from '../activity/name.js'
import { displayLine, proseLines, terminalWidth } from './display.js'
import { diskUsage, freeDiskBytes, pollingLimits, startGuardrails, type Limits } from '../session/guardrails.js'
import { createDiskGrowthPublisher } from '../session/disk-registry.js'
import { resolveEffectiveLimits, type ResolvedLimits } from '../guard/limits-policy.js'
import { setPanelBaseNetwork } from '../panel/rights.js'
import { dedupeLoopbackEndpoints, inboundSocketName, startPublishedPort, type Forwarder, type LoopbackEndpoint } from '../network/forward.js'
import { parentLoopbackPorts } from '../network/parent-loopback.js'
import { currentActivityLog } from '../activity/session.js'
import { activityRoot, assertDirCreatable, newSessionId } from '../activity/log.js'
import { finishPermissions, noGrants, permissionsDbPath, recordPermissions, type PermissionRecord, type SessionGrants } from '../session/permissions-db.js'
import { grantsOfSession } from '../session/permissions-select.js'
import { projectCacheDir } from '../session/caches.js'
import { createSessionPolicyStore, presetPolicyObject, rightsFor, savePolicy, type SessionPolicyStore } from '../panel/rights.js'
import { AGENTS } from '../guard/agents.js'
import { detectEcosystems } from '../ecosystems/index.js'
import {
  askLearnWrite, buildLearnProposal, createLearnCollector, filterValidProposals, learnReportLines,
  learnWriteDecision, mergeLearnPolicy, recordLearnExec, recordLearnFile,
  type LearnCollector,
} from './learn.js'
import type { TraceZones } from '../activity/trace.js'
// The control socket server is imported lazily below: a headless run never starts it.
import { agentOf, findAgent, findCommand, findShellInnerPid, planRestart, readCapturedOpencodeSessionId, reachedByInterrupt, rebuildResumeCommand, resumeCommand, type RunningAgent } from '../session/resume.js'
import { procStartTime, waitGone } from '../platform/processes.js'
import { auditGitState, formatGitAudit } from '../session/git-audit.js'
import { probeBubblewrap, requireNetworkNamespace } from '../view/launch.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { keepSettingsPlace, importedPolicyHash, loadLaunchPolicy, prepareLaunch, readSessionPolicy, startClipboardBroker, type LaunchPolicyOptions, type LaunchPolicyResolution, type SessionLaunch, type SessionPolicySource } from './session-launch.js'
import { timingMark, timingMeasure, timingMeasureAsync } from '../timing.js'
import { classifyChange, type ChangeReport } from '../session/change.js'
import { startOverloadGuard } from '../session/overload-guard.js'
import { DEFAULT_LIMITS, type OverloadLimits } from '../session/overload.js'
import type { OverloadSettings } from '../guard/overload-policy.js'
import { protectedChain } from '../session/protected.js'
import { controlSocketPath, prepareControlDir, stateInsideProject } from '../session/control.js'
import { restartPreview } from '../session/preview.js'
import { closeFd } from '@codekalakaars/vajra-sandbox'
import { startTracing } from '../activity/trace.js'
import { homeProjectWarning, resolveProject } from './project-root.js'
import { availableParallelism } from 'node:os'
import { cgroupLimitHitText, defaultProcessCapTasks, type CgroupLimits, type CgroupMode } from '../session/cgroup.js'
import { displaySafe } from './display.js'
import { createSessionSettings, type SessionSettings } from '../session/settings-state.js'
import { settingDef, SETTINGS, settingText, SettingsError, type ResolvedSettings, type SettingName, type SettingValue } from '../settings/registry.js'
import { settingsView } from '../panel/settings.js'

export interface SessionRunOptions {
  browser?: boolean
  open?: boolean
  verbose?: boolean
  headless?: boolean
  summary?: boolean
  project?: string
  // A session policy file (--policy <path>) read exactly once for this run: naming the path on
  // the command line is the developer's consent to those terms for this session, and the object
  // it yields seeds the session's pending policy. Nothing in the project is read as policy.
  policy?: string
  name?: string
  preset?: 'balanced' | 'review'
  agent?: string
  noNotice?: boolean
  allowHomeProject?: boolean
  allowUnscrubbedGitConfig?: boolean
  loopbackPorts?: LoopbackEndpoint[]
  parentLoopback?: boolean
  stopWithParent?: boolean
  // Set for a helper's session: see LaunchPolicyOptions.noConfigGrants.
  noConfigGrants?: boolean
  keepOut?: string[]
  keepUnchanged?: string[]
  lockAgentSettings?: boolean
  agentApart?: boolean
  codexForHelpers?: boolean
  agentLogin?: string
  publishPorts?: number[]
  networkMode?: 'open' | 'restricted'
  gitMode?: 'commit'
  grants?: SessionGrants
  permissionsFrom?: string
  learnNetwork?: boolean
  learn?: boolean
  learnWrite?: boolean
  limits?: Limits
  commands?: import('../guard/command-policy.js').CommandsPolicy
  overload?: { enabled?: boolean; limits: Partial<OverloadLimits> }
  trace?: boolean
  traceExecOnly?: boolean
  traceReads?: boolean
  clipboardImages?: boolean
  clipboardBroker?: () => import('../session/clipboard.js').Broker
  // The ceiling file typed with --delegate, and what was made from it for this run.
  delegate?: string
  // Started as `vajra claude` or `vajra opencode`, not through `vajra run`.
  namedAgent?: boolean
  delegation?: { dir: string; record: import('../delegate/session.js').DelegateRecord; check: (mounts: readonly string[]) => string | null }
  cgroupDir?: string
  cgroupMode?: CgroupMode
}

export type TraceMode = 'off' | 'exec' | 'full' | 'reads'

// `resolved` is the Recording setting after every layer (flags included) has been applied; without it only the flags and the interactive default are known, which is all a caller outside a session needs.
export function traceModeFor(options: SessionRunOptions, headless: boolean, resolved?: string): TraceMode {
  // A learning run is its trace: reads included, even headless and even over --no-trace — learning with no trace would learn nothing while claiming to.
  if (options.learn === true) return 'reads'
  if (resolved === 'off' || resolved === 'exec' || resolved === 'full' || resolved === 'reads') return resolved
  if (options.traceReads === true) return 'reads'
  if (options.trace === true) return 'full'
  if (options.traceExecOnly === true) return 'exec'
  if (options.trace === false) return 'off'
  return headless ? 'off' : 'exec'
}

// The policy this session runs under and the dashboard edits: a host-side object seeded once per
// run (a --policy import, or the standing policy of the first resolution) and then carried in this
// process across every restart. It is never re-read from disk in the loop, so nothing the confined
// command plants or edits in the project can change it; dashboard edits replace it through the
// store (validated first), which flips the source to 'dashboard' for the next resolution.
interface SessionPolicyState {
  store: SessionPolicyStore
  seeded: boolean
  source?: SessionPolicySource
  importedHash?: string | undefined
}

// The permissions audit's run-scoped facts, filled by startSession as it records and spawns and
// read once at final teardown: the session id every revision was written under (the same across
// restarts and live appends), and whether any segment's command actually spawned.
interface PermissionsRunState {
  id: string | null
  spawned: boolean
}

function plainPolicyTop(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>
  } catch {
    return null
  }
}

// The session-policy fragment of a launch resolution: the exact standing object (sans the one-run
// flags and grants applied around it at each resolution), handed in only once it is somebody's
// choice for this session — imported with --policy, or edited in the dashboard. A seeded default
// standing policy is not handed back: the resolution re-derives it, so it keeps its 'default'
// source instead of being relabelled an import on every restart.
function sessionPolicyOptions(state: SessionPolicyState | undefined): Pick<LaunchPolicyOptions, 'sessionPolicy' | 'sessionPolicySource' | 'sessionPolicyHash'> {
  if (state === undefined || !state.seeded || state.source === undefined) return {}
  return {
    sessionPolicy: state.store.get(), sessionPolicySource: state.source,
    ...(state.source === 'imported' && state.importedHash !== undefined ? { sessionPolicyHash: state.importedHash } : {}),
  }
}

// What this run's flags and the session's own Settings-tab choices contribute to a resolution (see LaunchPolicyOptions.settings). The flags that are not policy words (recording, overload) travel here; --network and --git travel as they always did.
function settingsInputFor(options: SessionRunOptions, headless: boolean, session: SessionSettings | undefined): NonNullable<LaunchPolicyOptions['settings']> {
  return {
    headless,
    session: session?.values() ?? {},
    cli: {
      ...(options.trace !== undefined ? { trace: options.trace } : {}),
      ...(options.traceExecOnly === true ? { traceExecOnly: true } : {}),
      ...(options.traceReads === true ? { traceReads: true } : {}),
      ...(options.overload?.enabled !== undefined ? { overloadEnabled: options.overload.enabled } : {}),
      ...(options.clipboardImages !== undefined ? { clipboardImages: options.clipboardImages } : {}),
    },
  }
}

const PARENT_GONE_GRACE_MS = 5000

export function isHeadless(flag: boolean | undefined): boolean {
  return flag === true || process.env.VAJRA_HEADLESS === '1'
}

export function diskPollIntervalMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.VAJRA_DISK_POLL_MS
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const ms = Number(raw)
  return ms >= 100 ? ms : undefined
}

interface Ended {
  restart: boolean
  code: number
  resume: string[] | null
  command: string[] | null
  droppedFlags?: string[]
  sessionNote?: string
  agent?: string
}

interface Session {
  pid: number
  request: SessionRequest
  applied: string
  network: NetworkPolicy
  overload: OverloadSettings
  // Every setting as this segment started with it: what the Settings tab compares a pending value against.
  settings: ResolvedSettings
  resolvedLimits: ResolvedLimits
  diskBaselineBytes?: number
  freeAtStartBytes?: number
  temporaryRoot?: string
  startedAt?: number
  refreshNotice?: (allow: readonly string[]) => void
  cgroup?: SessionLaunch['cgroup']
  cgroupUnavailable?: SessionLaunch['cgroupUnavailable']
  finished: Promise<Ended>
  // Adds a revision to the permissions record; throws when it cannot be written.
  recordNetwork: (policy: NetworkPolicy) => void
  // Adds a revision for a setting that took effect with no restart.
  recordSettings: (settings: ResolvedSettings) => void
  // Set when this segment's launch made a clipboard broker: what lets the Settings tab turn images off (and back on) with no restart.
  clipboard?: SessionLaunch['clipboard']
  requestRestart: () => Promise<void>
  learnZones?: TraceZones
  learnTracing?: boolean
}

type SessionRequest =
  | { kind: 'shell'; resume: string[] | null; agent?: string; allowUnscrubbedGitConfig?: boolean }
  | { kind: 'command'; command: string[]; agent?: string; allowUnscrubbedGitConfig?: boolean }

// The grants an earlier session of this project was given by hand, added to the ones typed now. Only those
// are reused: everything else is resolved again from today's policy, so reuse can never skip a floor.
// grantsOfSession finds the session in the permissions rows themselves, so a session whose activity
// recording was off (audit-only) can be reused exactly like a recorded one.
function reusedGrants(selector: string, projectRoot: string, typed: SessionGrants): SessionGrants {
  let earlier: ReturnType<typeof grantsOfSession>
  try {
    earlier = grantsOfSession(selector, projectRoot, activityRoot())
  } catch (error) {
    throw new Error(`vajra: --permissions-from ${displaySafe(selector)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const merge = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])]
  return { allowWrite: merge(earlier.grants.allowWrite, typed.allowWrite), allowDelete: merge(earlier.grants.allowDelete, typed.allowDelete), denyRead: merge(earlier.grants.denyRead, typed.denyRead) }
}

// Entering the alternate screen first saves the cursor where it is. Without that, leaving a screen the agent has already left
// moves the cursor back to an older place (seen in tmux), and what follows is printed over the agent's last lines.
function resetTerminal(): void {
  if (!process.stdout.isTTY) return
  try { process.stdout.write('\x1b[?1049h\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[0m\r\n', () => {}) } catch {}
  spawnSync('/bin/sh', ['-c', "trap '' TTOU TTIN; exec stty sane"], { stdio: 'inherit', env: hostEnvironment() })
}

function writableRootsFor(projectRoot: string): string[] {
  return [projectRoot, projectCacheDir(projectRoot, process.env.HOME ?? '')]
}

function cgroupMetaForLaunch(launch: SessionLaunch, mode: CgroupMode): NonNullable<SessionMeta['cgroup']> {
  if (launch.cgroup !== undefined) {
    return {
      mode: launch.cgroup.mode, active: true, path: launch.cgroup.path, parentDir: launch.cgroup.parentDir,
      ...(launch.cgroup.limits.maxProcesses !== undefined ? { maxProcesses: launch.cgroup.limits.maxProcesses } : {}),
    }
  }
  if (launch.cgroupUnavailable !== undefined) {
    return {
      mode: 'auto', active: false, reason: launch.cgroupUnavailable.reason,
      ...(launch.cgroupUnavailable.parentDir !== null ? { parentDir: launch.cgroupUnavailable.parentDir } : {}),
    }
  }
  if (mode === 'off') return { mode: 'off', active: false, reason: 'kernel cgroup limits are off for this session (--no-cgroup)' }
  return { mode, active: false, reason: 'kernel limits are not active for this session' }
}

function recordDecision(decision: { host: string; port: number; kind: 'allowed' | 'denied' | 'failed'; reason: string }): void {
  recordNet({ host: decision.host, port: decision.port, outcome: decision.kind, reason: decision.reason })
}

function startSession(projectRoot: string, bwrap: string, request: SessionRequest, network: NetworkSessionManager, options: SessionRunOptions & { headless: boolean; workingDir: string; learnCollector?: LearnCollector; policyState: SessionPolicyState; permissionsRun: PermissionsRunState; settingsState: SessionSettings }): Promise<Session> {
  const policyState = options.policyState
  const policyInput = sessionPolicyOptions(policyState)
  const settingsInput = settingsInputFor(options, options.headless, options.settingsState)
  const resolution = timingMeasure('policy-resolution', () => loadLaunchPolicy(projectRoot, {
    settings: settingsInput,
    ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
    ...(options.gitMode !== undefined ? { gitCommit: true } : {}),
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(options.grants !== undefined ? { grants: options.grants } : {}),
    ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
    ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
    ...policyInput,
  }))
  // Seed (first launch) or re-seed (a restart) the pending policy from the resolution's standing
  // object: exact, sans the one-run flags and grants resolved around it, so dashboard edits land
  // on the standing terms and the next resolution re-applies the one-run choices on top. A
  // resolution that names no standing object falls back to what it handed the inner guard.
  if (policyState !== undefined) {
    const standing = plainPolicyTop(resolution.standingPolicy) ?? plainPolicyTop(resolution.innerOverride)
    if (standing !== null) {
      policyState.store.seed(standing)
      policyState.seeded = true
    }
  }
  const applied = policyState !== undefined ? policyState.store.text() : ''
  const policy = resolution.policy
  let childPid = 0
  const knownAgent = request.kind === 'command' ? agentOf(request.command) : null
  const terminalWrite = (line: string): void => {
    if (!options.headless && process.stderr.isTTY === true && (knownAgent !== null || (childPid > 0 && findAgent(childPid) !== null))) return
    process.stderr.write(displayLine(line))
  }
  // Start dashboard edits from the standing network so CLI flags retain their own precedence.
  setPanelBaseNetwork(resolution.standingNetwork)
  const loopbackPorts = dedupeLoopbackEndpoints([...(options.loopbackPorts ?? []), ...(options.parentLoopback ? parentLoopbackPorts() : [])])
  return (async (): Promise<Session> => {
    try {
      const freeAtStartBytes = freeDiskBytes(projectRoot)
      const resolvedLimits = resolveEffectiveLimits({
        ...(options.limits !== undefined ? { flag: options.limits } : {}),
        configured: resolution.limits,
        configuredSources: resolution.limitSources,
        freeBytes: freeAtStartBytes,
      })
      const diskBaselinePromise: Promise<number | null | undefined> = resolvedLimits.maxDiskBytes === null
        ? Promise.resolve(undefined)
        : diskUsage(writableRootsFor(projectRoot))
      // Fail closed before anything starts: a restricted policy without a working namespace or proxy must refuse, never fall back to the shared network.
      if (options.learnNetwork) {
        timingMeasure('netns-probe', () => requireNetworkNamespace(bwrap))
        await timingMeasureAsync('network-start', () => network.restart({ allow: [], learn: true, loopbackPorts, onDecision: recordDecision, onTraffic: recordTraffic, write: terminalWrite }))
      } else if (policy.network.mode === 'restricted') {
        timingMeasure('netns-probe', () => requireNetworkNamespace(bwrap))
        const named = resolution.chosen.length === 1 ? resolution.chosen[0]?.name : undefined
        await timingMeasureAsync('network-start', () => network.restart({ allow: policy.network.effective, loopbackPorts, onDecision: recordDecision, onTraffic: recordTraffic, write: terminalWrite, ...(named !== undefined ? { agent: named } : {}) }))
      } else {
        await network.close()
      }
      const traceMode = traceModeFor(options, options.headless, resolution.settings.tracing.value as string)
      // The cgroup must exist (and be configured) before prepareLaunch builds the view that binds it.
      // With no developer process limit, the kernel gets the built-in default process cap — bounded in the kernel from the first fork, where the polling overload thresholds are the slower backstop.
      const cgroupMode: CgroupMode = options.cgroupMode ?? (options.cgroupDir !== undefined ? 'explicit' : 'auto')
      const overloadOn = resolution.settings.overloadGuard.value !== false
      const kernelMaxProcesses = resolvedLimits.maxProcessesDisabled
        ? undefined
        : resolvedLimits.maxProcesses ?? (cgroupMode === 'off' ? undefined : defaultProcessCapTasks(availableParallelism()))
      const configuredMaxMemoryBytes = options.overload?.limits.maxMemoryBytes ?? (overloadOn ? resolution.overload.maxMemoryBytes : undefined)
      const configuredMaxCpuCores = options.overload?.limits.maxCpuCores ?? (overloadOn ? resolution.overload.maxCpuCores : undefined)
      const cgroupLimits: CgroupLimits = {
        ...(kernelMaxProcesses !== undefined ? { maxProcesses: kernelMaxProcesses } : {}),
        ...(configuredMaxMemoryBytes !== undefined ? { maxMemoryBytes: configuredMaxMemoryBytes } : {}),
        ...(configuredMaxCpuCores !== undefined ? { maxCpuCores: configuredMaxCpuCores } : {}),
      }
      keepSettingsPlace(projectRoot)
      const launch = timingMeasure('prepare-launch', () => prepareLaunch(projectRoot, bwrap, request.kind === 'shell' ? request.resume : null, {
        resolution,
        settings: settingsInput,
        ...(request.kind === 'command' ? { command: request.command } : {}),
        ...(request.kind === 'command' && request.agent !== undefined ? { agent: request.agent } : {}),
        ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
        ...(request.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}),
        ...(network.current === null ? {} : { network: network.current }),
        ...(options.headless ? { headless: true } : {}),
        ...(options.verbose ? { verbose: true } : {}),
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        ...(options.name !== undefined ? { sessionName: options.name } : {}),
        ...(options.noNotice ? { noNotice: true } : {}),
        ...(options.learnNetwork ? { learnNetwork: true } : {}),
        ...(options.learn ? { learn: true } : {}),
        ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
        ...(options.gitMode !== undefined ? { gitCommit: true } : {}),
        ...(options.commands !== undefined ? { commands: options.commands } : {}),
        ...(options.grants !== undefined ? { grants: options.grants } : {}),
        ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
        ...(options.lockAgentSettings === true ? { lockAgentSettings: true } : {}),
        ...(options.agentApart === true ? { agentApart: true } : {}),
        ...(options.codexForHelpers === true ? { codexForHelpers: true } : {}),
        ...(options.agentLogin !== undefined ? { agentLogin: options.agentLogin } : {}),
        ...(options.keepOut !== undefined ? { keepOut: options.keepOut } : {}),
        ...(options.keepUnchanged !== undefined ? { keepUnchanged: options.keepUnchanged } : {}),
        ...(options.clipboardBroker !== undefined ? { clipboardBroker: options.clipboardBroker } : {}),
        ...(options.delegation !== undefined ? { delegateDir: options.delegation.dir } : {}),
        ...policyInput,
        ...(policyState?.source === 'imported' && options.policy !== undefined ? { sessionPolicyOrigin: options.policy } : {}),
        ...(loopbackPorts.length > 0 ? { loopbackPorts } : {}),
        ...(options.publishPorts !== undefined && options.publishPorts.length > 0 ? { publishPorts: options.publishPorts } : {}),
        ...(traceMode === 'off' ? {} : { trace: true, ...(traceMode === 'reads' ? { traceReads: true } : {}), ...(traceMode === 'exec' ? { traceExecOnly: true } : {}) }),
        cgroup: { mode: cgroupMode, limits: cgroupLimits, ...(options.cgroupDir !== undefined ? { parentDir: options.cgroupDir } : {}) },
        workingDir: options.workingDir,
      }))
      // With the finished mounts in hand: a session that could reach what decides about its helpers has none. The command is there and says so.
      const helpersOff = options.delegation?.check(launch.args) ?? null
      if (helpersOff !== null) launch.messages.push(`vajra: helpers are off in this session: ${helpersOff}`)
      for (const line of launch.messages) process.stderr.write(displayLine(line))
      if (options.permissionsRun.id === null || currentActivityLog() !== null) startRecording(projectRoot, request, options, resolution)
      // A restart can turn recording on that the first start left off (the Settings tab changes it). The record's sources only ever widen: events already recorded stay visible when a later restart records less.
      const recordedLog = currentActivityLog()
      if (recordedLog !== null) {
        const wantExec = traceMode !== 'off'
        const wantFiles = traceMode === 'full' || traceMode === 'reads'
        if ((wantExec && !recordedLog.sources.exec) || (wantFiles && !recordedLog.sources.files)) recordedLog.setSources({ exec: recordedLog.sources.exec || wantExec, files: recordedLog.sources.files || wantFiles })
      }
      recordCgroup(cgroupMetaForLaunch(launch, cgroupMode))
      // Written before the command starts, and required: a session whose rights cannot be recorded does not run.
      const sessionId = options.permissionsRun.id ?? currentActivityLog()?.id ?? newSessionId()
      const permissions: PermissionRecord = {
        ...launch.permissions,
        project: projectRoot,
        name: options.name ?? currentActivityLog()?.name ?? defaultSessionName(knownAgent, projectRoot),
        agent: currentActivityLog()?.agent ?? knownAgent,
        command: request.kind === 'command' ? redactArgv(request.command) : null,
        ...(options.delegation !== undefined && helpersOff === null ? { delegate: options.delegation.record } : {}),
        overrides: { ...(options.grants ?? noGrants()), from: options.permissionsFrom ?? null, network: options.networkMode ?? null, git: options.gitMode ?? null },
      }
      // Each revision starts from the one before it: a settings change must not bring back a host removed since the start, nor a network change an old setting.
      let latest: PermissionRecord = permissions
      const revise = (changes: Partial<PermissionRecord>): void => {
        const next: PermissionRecord = { ...latest, policySource: 'dashboard', ...changes }
        recordPermissions(activityRoot(), sessionId, next)
        latest = next
      }
      const recordNetwork = (policy: NetworkPolicy): void => {
        const rule = { mode: policy.mode, presets: [...policy.presets], allow: [...policy.allow] }
        revise({
          rules: { ...(latest.rules as Record<string, unknown>), network: rule },
          network: { ...latest.network, hosts: [...policy.effective] },
        })
      }
      const recordSettings = (resolved: ResolvedSettings): void => {
        revise({
          settings: Object.fromEntries(SETTINGS.map(def => [def.name, { value: resolved[def.name].value, source: resolved[def.name].source }])),
          // The broker still exists after a live "off", but the session can no longer be handed an image, which is what this field says.
          ...(permissions.clipboard === undefined ? {} : { clipboard: { images: permissions.clipboard.images && resolved.clipboardImages.value === true } }),
        })
      }
      try {
        const activity = activityRoot()
        assertDirCreatable(dirname(activity), 'the permissions state directory', 'point XDG_STATE_HOME at a writable directory')
        recordPermissions(activity, sessionId, permissions)
      } catch (error) {
        launch.cleanup()
        throw new Error(`vajra: this session's permissions cannot be recorded in ${permissionsDbPath(activityRoot())} (${error instanceof Error ? error.message : String(error)}); refusing to start`)
      }
      // The id every revision of this run is written under, noted for the one finishPermissions
      // call at teardown: the same id across restarts (the activity log's, or the one unrecorded
      // id), so a restart and a live append are revisions of one session, never new sessions.
      options.permissionsRun.id = sessionId
      if (launch.cgroupUnavailable !== undefined) {
        // Short on purpose: the full reason is in the session's cgroup record, which status and the Overview tab show.
        currentActivityLog()?.note('hard resource limits are off; Vajra’s own checks are still on (`vajra status` says why)')
      }
      if (options.learn === true) currentActivityLog()?.note('learning run (--learn): file attempts are being recorded for an end-of-run proposal; confinement is unchanged')

      const published: Forwarder[] = []
      for (const port of launch.inbound?.ports ?? []) {
        try {
          published.push(await startPublishedPort(port, join((launch.inbound as { dir: string }).dir, inboundSocketName(port))))
        } catch (error) {
          for (const forwarder of published) await forwarder.close()
          launch.cleanup()
          throw new Error(`vajra: --publish ${port}: the host port cannot be opened (${error instanceof Error ? error.message : String(error)})`)
        }
      }
      const measuredBaseline = await diskBaselinePromise
      const diskBaselineBytes = measuredBaseline ?? undefined
      if (resolvedLimits.maxDiskBytes !== null && measuredBaseline === null) {
        process.stderr.write('vajra: warning: the disk usage before this session could not be measured, so the disk growth cap counts from the first successful measurement instead\n')
      }
      const child: ChildProcess = spawn(launch.command, launch.args, {
        stdio: launch.traceSocket === undefined && launch.settingsFds === undefined
          ? 'inherit'
          : ['inherit', 'inherit', 'inherit', launch.traceSocket?.innerFd ?? 'ignore', ...(launch.settingsFds ?? [])],
        env: launch.env,
      })
      // 'spawn' is the proof a segment's command actually started; a recorded launch whose
      // command never spawned (a refused port, an exec that never got going) stays not-started.
      child.once('spawn', () => { options.permissionsRun.spawned = true })
      childPid = child.pid ?? 0
      timingMark('command-started')
      // The supervisor must be started before the guard hands it the listener, or nothing receives.
      let traceHandle: { stop: () => Promise<void> } | null = null
      if (launch.traceSocket !== undefined && launch.traceZones !== undefined) {
        closeFd(launch.traceSocket.innerFd)
        traceHandle = startTracing({
          socketFd: launch.traceSocket.outerFd,
          // The supervisor's read filter must match the inner guard's or reads go unrecorded: the mode, not the flag (--learn forces reads through traceModeFor).
          traceReads: traceMode === 'reads',
          execOnly: traceMode === 'exec',
          zones: launch.traceZones,
          ...(options.learnCollector === undefined ? {} : {
            onFileEvent: (event: { op: string; path: string; path2?: string; inView?: boolean }) => recordLearnFile(options.learnCollector as LearnCollector, event),
            onExecEvent: (event: { argv: string[]; cwd?: string }) => recordLearnExec(options.learnCollector as LearnCollector, event),
          }),
          init: {
            project: projectRoot,
            agent: request.kind === 'command' ? agentOf(request.command) : null,
            policy: applied,
            network: options.learnNetwork ? 'learning' : policy.network.mode,
            sources: { net: options.learnNetwork === true || policy.network.mode !== 'open', exec: true, files: traceMode !== 'exec', changes: true },
          },
          onFatal: () => { try { child.kill('SIGTERM') } catch {} },
        })
      }
      let restarting = false
      let agent: RunningAgent | null = null
      let rebuilt: ReturnType<typeof planRestart>['rebuilt'] = null

      const finished = new Promise<Ended>((resolve, reject) => {
        // Each teardown step on its own: a step that throws must not skip the next ones, and above all not the Git audit.
        const stop = async (): Promise<void> => {
          const attempt = async (what: string, step: () => void | Promise<void>): Promise<void> => {
            try { await step() } catch (error) { process.stderr.write(displayLine(`vajra: warning: ${what} failed during teardown: ${error instanceof Error ? error.message : String(error)}\n`)) }
          }
          // First, so that nothing confined is still running while the rest is taken away from under it.
          await attempt('ending the sandbox', () => { if (!launch.endLeftovers()) throw new Error('a sandbox process is still running') })
          for (const forwarder of published) await attempt('closing a published port', () => forwarder.close())
          if (traceHandle !== null) await attempt('stopping the trace', () => (traceHandle as { stop: () => Promise<void> }).stop())
          await attempt('removing the session directories', () => launch.cleanup())
          await attempt('closing the egress proxy', () => network.close())
        }
        child.once('error', error => { void stop().then(() => reject(error)) })
        child.once('exit', (code, signal) => {
          timingMark('command-exited')
          // The OpenCode relay notes the id OpenCode printed as it closed before this child exits, and cleanup removes the folder it is in, so a restart reads it here, before any teardown. It is set only when the command that just ended was OpenCode's.
          let finalRebuilt = rebuilt
          if (restarting) {
            const knownForCapture = request.kind === 'command' ? agentOf(request.command) : agent?.name
            if (knownForCapture === 'opencode') {
              const captured = readCapturedOpencodeSessionId(launch.opencodeSessionCapture)
              if (captured !== null) {
                finalRebuilt = request.kind === 'shell'
                  ? (agent !== null ? rebuildResumeCommand('opencode', agent.argv, { exact: agent.argvExact, capturedSessionId: captured }) : null)
                  : rebuildResumeCommand('opencode', request.command, { capturedSessionId: captured })
              }
            }
          }
          void (async () => {
            await stop()
            const audit = launch.gitAudit ? auditGitState(projectRoot, launch.gitAudit) : []
            for (const line of formatGitAudit(audit, terminalWidth(process.stderr))) process.stderr.write(displayLine(line))
            const securityFailure = audit.some(finding => finding.kind === 'security-failure')
            const known = request.kind === 'command' ? agentOf(request.command) : null
            resolve({
              restart: restarting,
              code: securityFailure ? 125 : code ?? (signal ? 128 + (signalConstants.signals[signal] ?? 0) : 1),
              resume: request.kind === 'shell' && agent ? (finalRebuilt?.command ?? resumeCommand(agent.name)) : null,
              command: request.kind === 'command' ? (finalRebuilt?.command ?? (known ? resumeCommand(known) : [...request.command])) : null,
              ...(finalRebuilt && restarting ? { droppedFlags: [...finalRebuilt.dropped, ...finalRebuilt.secretDropped.map(flag => `${flag} (secret-looking)`)] } : {}),
              ...(finalRebuilt?.sessionNote !== undefined && restarting ? { sessionNote: finalRebuilt.sessionNote } : {}),
              ...(request.kind === 'command' && known ? { agent: known } : request.kind === 'command' ? { agent: request.agent } : {}),
            })
          })()
        })
      })

      const requestRestart = async (): Promise<void> => {
        if (restarting || child.pid === undefined) return
        restarting = true
        const plan = planRestart(request, findAgent(child.pid))
        agent = plan.agent
        rebuilt = plan.rebuilt
        const direct = request.kind === 'command' && agent === null ? findCommand(child.pid, request.command) : null
        const target = agent?.pid ?? direct
        if (target !== null && target !== undefined && target !== child.pid) {
          // For OpenCode the target is its launcher relay when one is running (the foreground agent process above); the relay turns this SIGTERM into OpenCode's own Ctrl+C quit, which prints the session line the relay notes for the restart. The wait and the harder escalation below are unchanged, so an OpenCode that ignores it is still stopped.
          process.kill(target, 'SIGTERM')
          await waitGone(target, 4000)
        }
        child.kill('SIGTERM')
        if (!(await waitGone(child.pid, 3000))) child.kill('SIGKILL')
      }

      return { pid: child.pid ?? 0, request, applied, network: policy.network, ...(launch.refreshNotice === undefined ? {} : { refreshNotice: launch.refreshNotice }), overload: resolution.overload, resolvedLimits, ...(diskBaselineBytes !== undefined ? { diskBaselineBytes } : {}), freeAtStartBytes, ...(launch.temporaryRoot === undefined ? {} : { temporaryRoot: launch.temporaryRoot }), startedAt: Date.now(), finished, requestRestart, recordNetwork, recordSettings, settings: resolution.settings, ...(launch.clipboard === undefined ? {} : { clipboard: launch.clipboard }), ...(launch.traceZones !== undefined ? { learnZones: launch.traceZones } : {}), learnTracing: traceHandle !== null, ...(launch.cgroup === undefined ? {} : { cgroup: launch.cgroup }), ...(launch.cgroupUnavailable === undefined ? {} : { cgroupUnavailable: launch.cgroupUnavailable }) }
    } catch (error) {
      await network.close()
      throw error
    }
  })()
}

async function runSession(request: SessionRequest, options: SessionRunOptions): Promise<number> {
  timingMark('session-start')
  // A terminal that closes (SIGHUP) turns this process's own writes into stream errors, and an unhandled one kills the process mid-teardown — before the activity record is closed. The errors are the terminal's business, not a crash.
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  const headless = isHeadless(options.headless)
  if (process.env.VAJRA_GUARD !== undefined && process.env.VAJRA_GUARD !== '') {
    throw new Error(`already inside a Vajra session (VAJRA_GUARD is set, to ${displaySafe(process.env.VAJRA_GUARD)}). A session cannot start another one; run vajra from outside it. If you did not start this from a Vajra shell, the variable is left over in your environment: unset it`)
  }
  // `--no-cgroup` with `--cgroup-dir` contradicts itself: refuse before anything is created rather than let one silently win.
  if (options.cgroupMode === 'off' && options.cgroupDir !== undefined) {
    throw new Error('--no-cgroup and --cgroup-dir cannot be used together: --no-cgroup turns kernel limits off, --cgroup-dir forces them on under a named parent')
  }
  // The project is the folder named (or the working directory): no enclosing .vajra.json is
  // discovered or offered, because a checkout cannot configure a session; a policy for this run
  // comes only from --policy, the standing terms, or the dashboard during the run.
  const resolved = resolveProject({
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.allowHomeProject ? { allowHomeProject: true } : {}),
  })
  const projectRoot = resolved.projectRoot
  keepProgramsOutOf([projectRoot, ...configuredWriteGrants()])
  const otherGit = passedOver('git')
  if (otherGit !== null) process.stderr.write(displayLine(`vajra: warning: Vajra's own checks use ${otherGit.used ?? 'no git'}, not ${otherGit.first}: it is in a folder an agent may write or in a Git checkout. If its settings differ, Vajra may miss a hook or include that only your git uses`))
  if (options.permissionsFrom !== undefined) options = { ...options, grants: reusedGrants(options.permissionsFrom, projectRoot, options.grants ?? noGrants()) }
  if (resolved.allowedHomeProject) process.stderr.write(homeProjectWarning(projectRoot))
  if (stateInsideProject(projectRoot)) {
    throw new Error('the state directory is inside the project, where the confined shell could read Vajra\'s record and reach a session\'s control socket to allow its own hosts. Set XDG_STATE_HOME to a folder outside the project (the default, under your home, is fine)')
  }

  // The one read of a policy file for this run, and only the file the developer named: passing
  // --policy is the consent for its terms. It seeds the pending policy the dashboard edits; every
  // restart after this resolves from that in-memory object, never from disk again.
  const importedPolicy = options.policy !== undefined ? readSessionPolicy(options.policy) : null
  const policyState = {
    seeded: importedPolicy !== null,
    ...(importedPolicy !== null ? { source: 'imported' as const, importedHash: importedPolicyHash(importedPolicy) } : {}),
  } as SessionPolicyState
  // A dashboard edit is the developer's own choice for this session: from then on the pending
  // policy resolves as dashboard-sourced, where replace() (the panel's edit door) flips it.
  policyState.store = createSessionPolicyStore(projectRoot, importedPolicy ?? { version: 1 }, {
    onReplace: () => { policyState.source = 'dashboard' },
    ...(request.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}),
  })
  const permissionsRun: PermissionsRunState = { id: null, spawned: false }
  // What the Settings tab sets for this session, kept here across every restart of it.
  const settingsState = createSessionSettings()
  // The overload guard of the segment now running, when it can be started and stopped by the Settings tab (see the loop below).
  let overloadLive: { set: (on: boolean) => boolean } | null = null
  // Live settings: each handler returns true only when the running session now has the whole effect of the value, so a change that needs the restart is never reported as applied.
  settingsState.onLive('clipboardImages', value => {
    const clipboard = current?.clipboard
    // No broker was made at launch (it started off, or headless), so turning images on needs the restart that builds one.
    if (clipboard === undefined) return false
    clipboard.setServing(value === true)
    currentActivityLog()?.note(`clipboard images turned ${value === true ? 'on' : 'off'} from the dashboard, with no restart`)
    return true
  })
  settingsState.onLive('overloadGuard', value => overloadLive?.set(value === true) ?? false)

  // First of all, before a proxy, a cache or a state directory exists: a kernel that enforces Landlock only partly is a refusal unless the developer opted in by name.
  const enforcement = timingMeasure('enforcement', () => judgeEnforcement(currentCapabilities(), process.env))
  if (!enforcement.allowed) throw new Error(enforcement.message)
  if (enforcement.degraded) process.stderr.write(`vajra: warning: ${enforcement.message}\n`)

  // An unavailable view is a refusal, never a quieter shell: a shell that looks confined and is not is worse than none.
  const bubblewrap = timingMeasure('bwrap-probe', () => probeBubblewrap(process.env.PATH ?? '', { projectRoot, env: process.env }))
  if (!bubblewrap.works || !bubblewrap.path) {
    const rejected = (bubblewrap.rejected?.length ?? 0) > 0
    throw new Error(rejected
      ? `${bubblewrap.detail}\nVajra will not open a shell it cannot confine. Run \`vajra doctor\` to see the Bubblewrap row.`
      : `${bubblewrap.detail}\nVajra will not open a shell it cannot confine. Run \`vajra doctor --fix\`.`)
  }

  // No policy file is consulted or watched for during the run: the pending policy above is the
  // only terms a restart resolves from, so a file the confined command writes has no effect.
  const learnCollector = options.learn === true ? createLearnCollector() : null
  let learnSessionStarted = false

  let current: Session | undefined
  let controlsReady = false
  const network = new NetworkSessionManager()
  process.once('exit', () => network.closeSync())
  // The resolution the next start would use: the pending policy, the stored defaults, this run's flags and the session's own settings, read again now.
  const resolveNow = (request: SessionRequest): LaunchPolicyResolution => loadLaunchPolicy(projectRoot, {
    ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
    ...(options.gitMode !== undefined ? { gitCommit: true } : {}),
    ...(options.commands !== undefined ? { commands: options.commands } : {}),
    ...(options.grants !== undefined ? { grants: options.grants } : {}),
    ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
    ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
    settings: settingsInputFor(options, headless, settingsState),
    ...sessionPolicyOptions(policyState),
  })
  // Names a setting whose pending value differs from what the running shell has, for the restart reasons. A setting whose own change is already named by the policy comparison (the network mode, Git access, the environment) is not named twice.
  const settingChanges = (applied: ResolvedSettings, pending: ResolvedSettings, already: readonly string[]): string[] => {
    const covered: Partial<Record<SettingName, RegExp>> = { network: /network mode/, git: /git access/, env: /environment/ }
    const out: string[] = []
    for (const def of SETTINGS) {
      if (!def.wired || applied[def.name].value === pending[def.name].value) continue
      if (already.some(reason => covered[def.name]?.test(reason) === true)) continue
      out.push(`${def.label.toLowerCase()} changed (${settingText(applied[def.name].value)} to ${settingText(pending[def.name].value)})`)
    }
    return out
  }
  const checkChange = (): { report: ChangeReport; pending: NetworkPolicy | null; pendingText: string } => {
    const session = current
    if (session === undefined) return { report: { kind: 'restart', reasons: ['no session is running'], added: [] }, pending: null, pendingText: '' }
    try {
      const nextResolution = resolveNow(session.request)
      const next = nextResolution.policy.network
      const pendingText = policyState.store.text()
      const report = classifyChange({
        appliedText: session.applied,
        // Both texts are the store's, seeded and never empty in a running session; the baseline
        // only stands in for an empty text, which cannot occur here.
        appliedBaseline: () => ({ version: 1 }),
        pendingText,
        appliedNetwork: session.network,
        pendingNetwork: next,
        liveAllowed: options.learnNetwork !== true,
      })
      // The settings that are fixed as a shell starts (all of those wired today) turn a change into a restart, with the reason named.
      const changed = settingChanges(session.settings, nextResolution.settings, report.reasons)
      if (changed.length > 0) return { report: { kind: 'restart', reasons: [...report.reasons, ...changed], added: report.added }, pending: next, pendingText }
      return { report, pending: next, pendingText }
    } catch {
      return { report: { kind: 'restart', reasons: ['the policy could not be resolved'], added: [] }, pending: null, pendingText: '' }
    }
  }

  // The Settings tab's reads and writes. A change that needs a restart waits in memory (and shows as pending) until one applies it and records the revision; one that can be live is applied and recorded at once.
  const settingsPort: import('../panel/control-server.js').SettingsPort = {
    view: () => {
      const session = current
      if (session === undefined) throw new SettingsError('the session is not running')
      return settingsView(resolveNow(session.request).settings, session.settings, name => settingsState.has(name))
    },
    set: (name, value) => {
      const before = settingsState.values()[name]
      settingsState.set(name, value)
      keepOnlyIfUsable(name, before)
      return afterSettingChange(name, value)
    },
    clear: name => {
      const before = settingsState.values()[name]
      settingsState.clear(name)
      keepOnlyIfUsable(name, before)
      return afterSettingChange(name, undefined)
    },
    overridden: name => settingsState.has(name),
  }
  // A choice the next start would refuse (Git commit mode in a folder that has no .git, say) is put back and refused here with the loader's own reason, so an unusable value is never kept to fail a restart later.
  const keepOnlyIfUsable = (name: SettingName, before: SettingValue | undefined): void => {
    const session = current
    if (session === undefined) return
    try {
      resolveNow(session.request)
    } catch (error) {
      if (before === undefined) settingsState.clear(name)
      else settingsState.set(name, before)
      throw new SettingsError(error instanceof Error ? error.message : 'the session cannot use that value')
    }
  }
  const afterSettingChange = (name: SettingName, value: SettingValue | undefined): 'live' | 'restart' => {
    const session = current
    if (session === undefined || settingDef(name).apply !== 'live') return 'restart'
    const next = value ?? resolveNow(session.request).settings[name].value
    // Nothing to apply when the running session already has this value; the choice is kept for the restart and the record.
    if (session.settings[name].value === next || !settingsState.tryLive(name, next)) return 'restart'
    // The handler took it: the running session now has the value, so it is recorded as a revision and is no longer pending.
    // Only this one: another setting may be waiting for the restart, and the record says what is running.
    const running = { ...session.settings, [name]: resolveNow(session.request).settings[name] }
    try { session.recordSettings(running) } catch { return 'restart' }
    session.settings = running
    return 'live'
  }

  let control: Awaited<ReturnType<(typeof import('../panel/control-server.js'))['startControlServer']>> | null = null
  let controlAttempted = false
  let controlFailed = false
  let delegation: import('../delegate/session.js').DelegationSession | null = null
  // The helpers of the segment about to start: none when they were switched off since the last one.
  const anyDelegation = (): import('../delegate/session.js').DelegationSession | null => delegation
  const delegationNow = (): import('../delegate/session.js').DelegationSession | null => ((anyDelegation()?.desk.ceiling() ?? null) !== null ? anyDelegation() : null)
  const startControlOnce = async (): Promise<typeof control> => {
    if (headless || controlAttempted) return null
    controlAttempted = true
    try {
      if (prepareControlDir() === null) throw new Error('the control directory cannot be made private')
      const socket = controlSocketPath(process.pid)
      if (socket === null) throw new Error('the state directory path is too long for a control socket')
      return await (await import('../panel/control-server.js')).startControlServer({
        projectRoot,
        sessionPolicyStore: policyState.store,
        settings: settingsPort,
        grants: () => options.grants ?? noGrants(),
        // Asked each time: helpers saved in the dashboard may be switched on only at a restart.
        delegation: {
          pending: () => delegation?.desk.pending() ?? null,
          decide: (id, digest, allow) => delegation?.desk.decide(id, digest, allow) ?? false,
          ceiling: () => delegation?.desk.ceiling() ?? null,
          revoke: () => { delegation?.revoke() },
          helpers: () => delegation?.desk.helpers() ?? [],
          stop: id => delegation?.desk.stop(id) ?? false,
        },
        controlSocket: socket,
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        appliedPolicy: () => current?.applied ?? '',
        ...(options.gitMode !== undefined ? { gitFlag: true } : {}),
        agent: () => (current ? findAgent(current.pid)?.name ?? null : null),
        onApply: () => { void current?.requestRestart() },
        change: () => checkChange().report,
        applyLive: () => {
          const session = current
          const checked = checkChange()
          if (!controlsReady || session === undefined || network.current === null || checked.report.kind !== 'live' || checked.pending === null) return false
          try { session.recordNetwork(checked.pending) } catch { return false }
          const { added, removed = [] } = checked.report
          if (!network.removeAllow(removed) || !network.addAllow(added)) return false
          session.applied = checked.pendingText
          session.network = checked.pending
          try { session.refreshNotice?.([...checked.pending.effective]) } catch {}
          if (added.length > 0) currentActivityLog()?.note(`network allowlist extended while the session ran (no restart): ${added.join(', ')}`)
          if (removed.length > 0) currentActivityLog()?.note(`network allowlist reduced while the session ran (no restart): ${removed.join(', ')}`)
          return true
        },
        ready: () => controlsReady,
        preview: () => (current ? restartPreview(current.pid, current.request.kind === 'shell' ? { kind: 'shell' } : { kind: 'command', command: current.request.command }) : null),
        network: () => current === undefined
          ? null
          : { applied: current.network, pending: checkChange().pending, learning: options.learnNetwork === true, denials: network.current?.denials ?? [] },
      })
    } catch (error) {
      process.stderr.write(displayLine(`vajra: warning: the dashboard cannot control this session (${error instanceof Error ? error.message : String(error)}); the session runs without it\n`))
      controlFailed = true
      // Asked before it was known that nobody can answer.
      const asked = delegation?.desk.pending() ?? null
      if (asked !== null) delegation?.desk.decide(asked.id, asked.digest, false)
      return null
    }
  }

  // Headless has no terminal: a parent signalling this process must reach the confined one, so SIGINT is forwarded there too, like SIGTERM and SIGHUP.
  const ignoreInterrupt = () => {}
  // Never signal pid 0: that is this whole process group.
  let pendingSignal: NodeJS.Signals | null = null
  const stop = (signal: NodeJS.Signals) => () => {
    if (!current || current.pid <= 0) { pendingSignal ??= signal; return }
    const session = current
    void (async (): Promise<void> => {
      // Signal shell-inner, not the bubblewrap monitor: the monitor dies on a signal without forwarding it, and the confined command would then get SIGKILL from namespace teardown with no chance to finish.
      if (!headless && session.request.kind === 'shell' && signal !== 'SIGINT') {
        const running = findAgent(session.pid)
        if (running !== null) {
          try { process.kill(running.pid, signal) } catch {}
          await waitGone(running.pid, 4000)
        }
      }
      const inner = findShellInnerPid(session.pid)
      // A shell that waits for a program puts its own Ctrl-C off until that program ends, so the program has to get it as well. They are told from here and not through shell-inner, which would reach the shell too late.
      const reached = inner !== null && signal === 'SIGINT' ? reachedByInterrupt(inner) : []
      for (const pid of reached.length > 0 ? reached : [inner ?? session.pid]) try { process.kill(pid, signal) } catch {}
      // A command that ignores the signal (interactive bash ignores SIGTERM) would otherwise leave the session running unattended, so after a grace the monitor is killed and namespace teardown follows.
      if (!(await waitGone(session.pid, 3000))) {
        try { process.kill(session.pid, 'SIGKILL') } catch {}
      }
    })()
  }
  const onTerminate = stop('SIGTERM')
  const onHangup = stop('SIGHUP')
  const onInterrupt = headless ? stop('SIGINT') : ignoreInterrupt
  const onRestartRequest = () => { if (!headless) void current?.requestRestart() }
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  process.on('SIGHUP', onHangup)
  process.on('SIGUSR2', onRestartRequest)

  // Polled because a process cannot ask the kernel for a notification here without a native helper; once the parent is gone nobody is left to send the harder signal, so after the same grace Vajra sends it to the sandbox itself.
  let parentWatch: ReturnType<typeof setInterval> | null = null
  if (options.stopWithParent === true || options.parentLoopback === true) {
    const parent = process.ppid
    parentWatch = setInterval(() => {
      if (process.ppid === parent) return
      if (parentWatch !== null) clearInterval(parentWatch)
      process.stderr.write('vajra: the program that started this session is gone; stopping the session\n')
      onTerminate()
      setTimeout(() => {
        if (current && current.pid > 0) { try { process.kill(current.pid, 'SIGKILL') } catch {} }
      }, PARENT_GONE_GRACE_MS).unref()
    }, 500)
    parentWatch.unref()
  }

  let lastCode: number | null = null
  let dashboardAttempted = false
  // Made the first time a launch needs it (the setting decides, and can change at a restart), then kept and closed with the run: a restart keeps the same folder, so a path the agent was given still works.
  let clipboardBroker: import('../session/clipboard.js').Broker | undefined
  const ensureClipboardBroker = (): import('../session/clipboard.js').Broker => (clipboardBroker ??= startClipboardBroker())
  let stopWatchingDashboard: (() => void) | null = null
  try {
    const agentOfRequest = (asked: SessionRequest): string | undefined => (asked.kind === 'command' ? asked.agent : undefined)
    const foldersOf = (resolution: ReturnType<typeof resolveNow>): { read: string[]; write: string[] } => ({ read: resolution.grantRead, write: [...resolution.grantWrite, projectCacheDir(projectRoot, resolution.home)] })
    // Helpers saved in the dashboard are for a person at a terminal who started that agent by name. Not for a helper's own session (always headless), a script, `vajra run`, or a session whose rights came from a policy file.
    const savedHelpersApply = options.delegate === undefined && options.namedAgent === true && !headless && process.stdin.isTTY === true && importedPolicy === null
    // Before the agent first runs, also when helpers are switched on only for a later restart.
    const homes = savedHelpersApply ? (await import('../delegate/run.js')).openAgentHomes({ home: process.env.HOME ?? homedir(), env: process.env }) : undefined
    const openHelpers = async (limits: Parameters<(typeof import('../delegate/session.js'))['openDelegation']>[0]['limits'], asked: SessionRequest, resolution: ReturnType<typeof resolveNow>): Promise<void> => {
      const own = resolution.policy.config
      const { openDelegation } = await import('../delegate/session.js')
      const { reserveRun, usedToday } = await import('../delegate/usage.js')
      const main = agentOfRequest(asked)
      delegation = await openDelegation({
        limits, projectRoot, agent: main, headless, ...(homes !== undefined ? { homes } : {}), home: process.env.HOME ?? homedir(),
        own: { default: own.default, files: own.files }, note: text => { currentActivityLog()?.note(text) },
        folders: foldersOf(resolution),
        ledger: { today: () => usedToday(activityRoot()), reserve: (job, ceiling) => reserveRun(activityRoot(), { id: job.id, main: main ?? '', project: projectRoot, request: job.request }, ceiling) },
        canApprove: () => !headless && !controlFailed,
        onWaiting: waiting => { currentActivityLog()?.setHelperWaiting(waiting) },
      })
      for (const line of delegation.messages) process.stderr.write(displayLine(`vajra: ${line}`))
    }
    if (options.delegate !== undefined) await openHelpers({ file: options.delegate }, request, resolveNow(request))
    // Looked up at every start and restart. A problem with helpers leaves them off and says so; the session itself still runs.
    const useSavedHelpers = async (asked: SessionRequest): Promise<void> => {
      const { isHelperMain, withinSession } = await import('../delegate/stored.js')
      const main = agentOfRequest(asked)
      if (!isHelperMain(main)) { delegation?.update(null, { read: [], write: [] }); return }
      try {
        const resolution = resolveNow(asked)
        const { readProjectHelpers } = await import('../session/settings-db.js')
        const forProject = readProjectHelpers(activityRoot(), projectRoot, main)
        const chosen = (forProject ?? resolution.user?.helpers)?.ceiling ?? null
        const ceiling = chosen === null ? null : withinSession(chosen, { default: resolution.policy.config.default, files: resolution.policy.config.files })
        const limits = ceiling === null ? null : { ceiling, saved: forProject !== null ? 'this project' as const : 'every project' as const }
        if (delegation !== null) delegation.update(limits, foldersOf(resolution))
        else if (limits !== null) await openHelpers(limits, asked, resolution)
      } catch (error) {
        anyDelegation()?.desk.setCeiling(null)
        process.stderr.write(displayLine(`vajra: helpers are off in this session: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
    let next: SessionRequest = request
    for (;;) {
      // Each iteration resolves from the in-memory pending policy: no file is re-read, no consent
      // is prompted for, and no planted-file marker is handled here. An imported or dashboard
      // policy was consented to when it was given; the standing terms need no prompt.
      // Before the sandbox starts, so nothing is printed over the agent's screen. Imported here to keep headless and scripted starts free of the cost.
      if (!headless && !dashboardAttempted) {
        dashboardAttempted = true
        const { autoDashboardWanted, ensureDashboard, watchDashboard } = await import('../ui/autostart.js')
        const autoWanted = autoDashboardWanted({ headless, stdinTty: process.stdin.isTTY === true, stderrTty: process.stderr.isTTY === true })
        // An explicit --open asked for a tab, so it is honoured even where the automatic start would not happen (VAJRA_DASHBOARD=0, no terminal): the dashboard starts if needed and this one call opens one tab even if another is already watching. --no-browser still wins, and this whole block is skipped under --headless, which means no dashboard or browser at all, so --headless wins over --open too.
        const explicitOpen = options.open === true && options.browser !== false
        if (autoWanted || explicitOpen) {
          const browser = options.browser !== false
          await ensureDashboard({ browser, ...(explicitOpen ? { explicitOpen: true } : {}) })
          // Crash recovery keeps the automatic rule (open only when nothing is watching the restarted dashboard); the explicit tab above is this command's one.
          stopWatchingDashboard = watchDashboard({ browser })
        }
      }
      if (savedHelpersApply) await useSavedHelpers(next)
      current = await startSession(projectRoot, bubblewrap.path, next, network, { ...options, headless, ...(headless ? {} : { clipboardBroker: ensureClipboardBroker }), ...(delegationNow() !== null ? { delegation: { dir: delegationNow()!.broker.dir, record: delegationNow()!.record(), check: delegationNow()!.check } } : {}), workingDir: resolved.workingDir, policyState, permissionsRun, settingsState, ...(learnCollector !== null ? { learnCollector } : {}) })
      controlsReady = true
      learnSessionStarted = true
      control ??= await startControlOnce()
      // A restart opens a new record, and a request may still be waiting from before it.
      if (delegation !== null && anyDelegation()?.desk.pending() !== null) currentActivityLog()?.setHelperWaiting(true)
      if (pendingSignal !== null) {
        const early = pendingSignal
        pendingSignal = null
        stop(early)()
      }
      let breached = false
      let overloadWarning: { level: 'ok' | 'warning' | 'critical'; why: string; actsAt: number | null } = { level: 'ok', why: '', actsAt: null }
      let diskAggregateWarning: string | null = null
      const publishWarning = (): void => {
        if (overloadWarning.level !== 'ok') recordOverload(overloadWarning.level, overloadWarning.why, overloadWarning.actsAt)
        else if (diskAggregateWarning !== null) recordOverload('warning', diskAggregateWarning)
        else recordOverload('ok', '')
      }
      const diskGrowth = current.resolvedLimits.maxDiskBytes !== null && current.diskBaselineBytes !== undefined && current.freeAtStartBytes !== undefined
        ? createDiskGrowthPublisher({
            version: 1,
            pid: process.pid,
            procStartTime: procStartTime(process.pid) ?? '',
            startedAt: current.startedAt ?? Date.now(),
            freeAtStartBytes: current.freeAtStartBytes,
            capBytes: current.resolvedLimits.maxDiskBytes,
            baselineBytes: current.diskBaselineBytes,
          })
        : undefined
      if (diskGrowth !== undefined && !diskGrowth.publish(0)) {
        process.stderr.write('vajra: warning: this session cannot publish to the disk-growth registry in the state directory, so the aggregate disk cap cannot count it; its own disk cap still applies\n')
      }
      const startedSession = current
      const kernelHitText = (): string | null => {
        const applied = startedSession.cgroup?.limits.maxProcesses
        if (applied === undefined) return null
        return cgroupLimitHitText({ maxProcesses: applied, source: startedSession.resolvedLimits.maxProcesses !== null ? 'user' : 'built-in default' })
      }
      const testDiskPollMs = diskPollIntervalMs()
      const stopWatch = startGuardrails({
        rootPid: current.pid,
        limits: pollingLimits(current.resolvedLimits.limits, current.cgroup?.limits.maxProcesses),
        writableRoots: [...writableRootsFor(projectRoot), ...(current.temporaryRoot === undefined ? [] : [current.temporaryRoot])],
        ...(testDiskPollMs !== undefined ? { diskIntervalMs: testDiskPollMs } : {}),
        ...(current.cgroup !== undefined && current.cgroup.limits.maxProcesses !== undefined ? {
          cgroupPids: {
            path: current.cgroup.path,
            onHit: () => {
              const text = kernelHitText()
              if (text !== null && recordCgroupLimitHit(text) && (headless || process.stderr.isTTY !== true)) {
                process.stderr.write(displayLine(`vajra: ${text}`))
              }
            },
          },
        } : {}),
        ...(current.diskBaselineBytes !== undefined ? { diskBaselineBytes: current.diskBaselineBytes } : {}),
        ...(diskGrowth !== undefined ? { diskGrowth } : {}),
        onAggregateWarning: warning => {
          diskAggregateWarning = warning
          if (warning !== null) {
            currentActivityLog()?.note(warning)
            if (headless || process.stderr.isTTY !== true) process.stderr.write(displayLine(`vajra: ${warning}`))
          }
          publishWarning()
        },
        onBreach: breach => {
          breached = true
          process.stderr.write(`vajra: limit reached: ${breach.message}; stopping the session\n`)
          currentActivityLog()?.note(`stopped by a limit: ${breach.message}`)
          const pid = current?.pid ?? 0
          if (pid > 0) {
            try { process.kill(pid, 'SIGTERM') } catch {}
            setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch {} }, 3000).unref()
          }
        },
      })
      const overloadSession = current
      const startGuard = (): (() => void) => startOverloadGuard({
        rootPid: overloadSession.pid,
        limits: {
          ...(overloadSession.overload.maxMemoryBytes !== undefined ? { maxMemoryBytes: overloadSession.overload.maxMemoryBytes } : {}),
          ...(overloadSession.overload.maxCpuCores !== undefined ? { maxCpuCores: overloadSession.overload.maxCpuCores } : {}),
          ...(overloadSession.overload.graceSeconds !== undefined ? { graceMs: overloadSession.overload.graceSeconds * 1000 } : {}),
          ...(overloadSession.resolvedLimits.maxProcesses !== null ? { processesHard: Math.max(DEFAULT_LIMITS.processesHard, overloadSession.resolvedLimits.maxProcesses) } : {}),
          ...(options.overload?.limits ?? {}),
        },
        protectedPids: () => protectedChain(current?.pid ?? 0),
        onEvent: (event, text) => {
          currentActivityLog()?.note(text)
          if (headless || process.stderr.isTTY !== true || event.type === 'stop') process.stderr.write(displayLine(`vajra: ${text}`))
        },
        onLevel: (level, why, actsAt) => { overloadWarning = { level, why, actsAt }; publishWarning() },
        onStop: () => {
          breached = true
          const pid = current?.pid ?? 0
          if (pid > 0) {
            try { process.kill(pid, 'SIGTERM') } catch {}
            setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch {} }, 3000).unref()
          }
        },
      })
      let stopOverload: () => void = () => {}
      let guardRunning = false
      if (overloadSession.settings.overloadGuard.value !== false) { stopOverload = startGuard(); guardRunning = true }
      // The Settings tab can start or stop this guard in the running session, but only when that is the whole effect: memory and CPU limits given to the kernel (the session's cgroup) as it started stay until a restart, and a guard that started off has no cgroup to give them to.
      overloadLive = {
        set: on => {
          const kernel = overloadSession.cgroup?.limits
          const kernelHolds = kernel?.maxMemoryBytes !== undefined || kernel?.maxCpuCores !== undefined
          const wantsKernel = overloadSession.overload.maxMemoryBytes !== undefined || overloadSession.overload.maxCpuCores !== undefined
          if (!on) {
            if (kernelHolds) return false
            if (guardRunning) { stopOverload(); stopOverload = () => {}; guardRunning = false }
            overloadWarning = { level: 'ok', why: '', actsAt: null }
            publishWarning()
            currentActivityLog()?.note('overload protection turned off from the dashboard, with no restart')
            return true
          }
          if (overloadSession.cgroup !== undefined && wantsKernel && !kernelHolds) return false
          if (!guardRunning) { stopOverload = startGuard(); guardRunning = true }
          currentActivityLog()?.note('overload protection turned on from the dashboard, with no restart')
          return true
        },
      }
      const ended = await current.finished
      overloadLive = null
      controlsReady = false
      if ((current.cgroup?.pidsMaxEvents ?? 0) > 0) {
        const text = kernelHitText()
        if (text !== null) recordCgroupLimitHit(text)
      }
      stopOverload()
      stopWatch()
      lastCode = breached ? 124 : ended.code
      if (breached) return 124
      if (headless || !ended.restart) return ended.code
      resetTerminal()
      // Names only on this line: a dropped flag's value may be a credential.
      const droppedNote = ended.droppedFlags?.length ? ` without ${ended.droppedFlags.map(flag => displaySafe(flag)).join(', ')} (not carried over)` : ''
      if (next.kind === 'shell') {
        process.stderr.write(`vajra: rules changed, restarting the shell${droppedNote}\n`)
        next = { kind: 'shell', resume: ended.resume, ...(next.agent !== undefined ? { agent: next.agent } : {}), ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      } else {
        const known = agentOf(ended.command ?? [])
        process.stderr.write(`vajra: rules changed, restarting ${known ? `agent ${known}` : 'the command'}${known ? droppedNote : ''}\n`)
        next = { kind: 'command', command: ended.command ?? next.command, ...(ended.agent !== undefined ? { agent: ended.agent } : {}), ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      }
      if (ended.sessionNote !== undefined) process.stderr.write(displayLine(`vajra: opencode: ${ended.sessionNote}\n`))
    }
  } finally {
    controlsReady = false
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
    process.removeListener('SIGHUP', onHangup)
    process.removeListener('SIGUSR2', onRestartRequest)
    if (parentWatch !== null) clearInterval(parentWatch)
    stopWatchingDashboard?.()
    clipboardBroker?.close()
    // Waits for a running helper to end. What helpers changed is said here, once the agent's screen is gone.
    const helperLines = await anyDelegation()?.close().catch(() => []) ?? []
    await network.close()
    if (control !== null) await control.close()
    resetTerminal()
    for (const line of helperLines) process.stderr.write(displayLine(`vajra: ${line}`))
    const finished = timingMeasure('activity-finish', () => finishActivity(lastCode))
    // The one permissions finish for the whole run, under the same id every revision used: how
    // it ended and, when it ended, its exit code. A run that recorded its rights but whose
    // command never spawned claims no rights in force ('not-started'). A failure here is warned
    // about, never allowed to change the run's own outcome.
    if (permissionsRun.id !== null) {
      try {
        finishPermissions(activityRoot(), permissionsRun.id, permissionsRun.spawned ? { exitCode: lastCode } : { outcome: 'not-started' })
      } catch (error) {
        process.stderr.write(displayLine(`vajra: warning: this session's permissions record could not be finished (${error instanceof Error ? error.message : String(error)})\n`))
      }
    }
    if (options.learnNetwork) for (const line of learnedReport(network.learned)) process.stderr.write(`${line}\n`)
    if (learnCollector !== null && learnSessionStarted) {
      try {
        await finishLearnRun(projectRoot, options, current?.request ?? request, learnCollector, current?.learnZones, current?.learnTracing === true, policyState)
      } catch (error) {
        process.stderr.write(`vajra: warning: LEARNING RUN (--learn): the end-of-run proposal failed (${error instanceof Error ? error.message : String(error)}); nothing was written\n`)
      }
    }
    try {
      if (finished !== null && (!headless || options.summary === true)) {
        for (const line of sessionSummaryLines(finished)) {
          for (const physical of proseLines(line, terminalWidth(process.stderr))) process.stderr.write(displayLine(physical))
        }
      }
    } catch {}
    timingMark('session-done')
  }
}

export function learnedReport(hosts: readonly string[]): string[] {
  if (hosts.length === 0) return ['vajra: network learning: the program made no connection through the proxy, so there is nothing to allow']
  // A name that reached this list by any other route must not forge a line.
  const sorted = [...hosts].map(host => displaySafe(host)).sort()
  return [
    `vajra: network learning: ${sorted.length} host${sorted.length === 1 ? '' : 's'} used (review them; a path this run did not exercise is not listed):`,
    ...sorted.map(host => `  ${safe(host)}`),
    'vajra: to run restricted to exactly these, use this network value in a file passed with --policy:',
    `  "network": { "mode": "restricted", "allow": [${sorted.map(host => `"${safe(host)}"`).join(', ')}] }`,
  ]
}

// The base policy is the one that actually ran (the session's standing policy with its floors
// merged, or the in-memory preset), so writing the merged result never silently drops rights the
// run relied on. Writing it is the explicit --learn-write act, and stays a file write.
async function finishLearnRun(projectRoot: string, options: SessionRunOptions, request: SessionRequest, collector: LearnCollector, zones: TraceZones | undefined, tracingActive: boolean, policyState?: SessionPolicyState): Promise<void> {
  const header = 'vajra: LEARNING RUN (--learn) ended: the command ran under the normal policy — nothing was loosened, and the file attempts below are attempts the tracer saw, not Landlock verdicts.'
  const footer = 'vajra: LEARNING RUN (--learn) ended.'
  const print = (lines: readonly string[]): void => { for (const line of lines) process.stderr.write(`${displaySafe(line)}\n`) }
  if (!tracingActive) {
    print([header, 'vajra: warning: the trace supervisor could not start, so no file attempts were recorded: nothing was learned and nothing is proposed', footer])
    return
  }
  let resolution: LaunchPolicyResolution
  try {
    resolution = loadLaunchPolicy(projectRoot, {
      ...(options.preset !== undefined ? { preset: options.preset } : {}),
      ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
      ...(options.gitMode !== undefined ? { gitCommit: true } : {}),
      ...(options.commands !== undefined ? { commands: options.commands } : {}),
      ...(options.grants !== undefined ? { grants: options.grants } : {}),
      ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
      ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
      ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
      ...sessionPolicyOptions(policyState),
    })
  } catch (error) {
    print([header, `vajra: warning: the policy that ran could not be resolved again (${error instanceof Error ? error.message : String(error)}), so nothing is proposed and nothing was written`, footer])
    return
  }
  const plain = (value: unknown): Record<string, unknown> | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  let base: Record<string, unknown> | null = plain(resolution.innerOverride) ?? plain(resolution.standingPolicy)
    ?? (policyState?.seeded === true ? policyState.store.get() : null)
  if (base === null && existsSync(join(projectRoot, POLICY_FILE))) {
    try { base = plain(JSON.parse(readFileSync(join(projectRoot, POLICY_FILE), 'utf-8')) as unknown) } catch { base = null }
  }
  if (base === null) base = presetPolicyObject(projectRoot, options.preset)
  let projectReal = projectRoot
  try { projectReal = realpathSync(projectRoot) } catch {}
  const home = resolution.home
  const createSet = new Set(resolution.policy.create)
  const agentEnv = { home, env: process.env }
  const allAgentStatePaths = AGENTS.flatMap(profile => {
    try { return [...profile.read(agentEnv), ...profile.write(agentEnv)] } catch { return [] }
  })
  const proposal = buildLearnProposal(collector, {
    projectRoot: projectReal,
    home,
    rightsFor: (rel, isDir) => rightsFor(resolution.policy.config, rel, isDir, createSet).rights,
    rootCreateGranted: createSet.has(''),
    grantRead: zones?.grantRead ?? resolution.grantRead,
    grantWrite: zones?.grantWrite ?? resolution.grantWrite,
    policyRead: zones?.policyRead ?? [],
    policyWrite: zones?.policyWrite ?? [],
    agentStatePaths: zones?.agentState ?? [],
    toolCachePaths: zones?.toolCache ?? [],
    allAgentStatePaths,
    ecosystemOutputs: detectEcosystems(projectReal).flatMap(detected => detected.outputs.map(name => ({ name: name.replace(/\/+$/, ''), label: detected.label }))),
  })
  const { result, rejected } = filterValidProposals(projectReal, base, proposal)
  print(learnReportLines(result, rejected))
  const decision = learnWriteDecision({ learnWrite: options.learnWrite === true, isTTY: process.stdin.isTTY === true, hasProposals: result.proposals.length > 0 })
  if (decision === 'never') {
    if (result.proposals.length > 0) process.stderr.write('vajra: learning: nothing was written. Re-run with --learn-write to save exactly these rights.\n')
    return
  }
  let confirmed = decision === 'write'
  if (decision === 'ask') confirmed = await askLearnWrite(process.stdin, process.stderr)
  if (!confirmed) {
    process.stderr.write('vajra: learning: nothing was written.\n')
    return
  }
  try {
    savePolicy(projectRoot, mergeLearnPolicy(base, result))
    process.stderr.write(`vajra: learning: wrote the proposed rights to ${POLICY_FILE} (the previous file is in policy history; vajra undo reverts it). Review the file and pass --policy ${POLICY_FILE} to use it for a run.\n`)
  } catch (error) {
    process.stderr.write(`vajra: warning: learning: the proposed rights were not written (${error instanceof Error ? error.message : String(error)}); ${POLICY_FILE} is unchanged\n`)
  }
}

export async function runProtectedShell(options: SessionRunOptions = {}): Promise<void> {
  try {
    process.exitCode = await runSession({ kind: 'shell', resume: null, ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options)
  } catch (error) {
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 125
  }
}

export async function runCommand(options: SessionRunOptions & { command: string[]; agent?: string }): Promise<number> {
  try {
    return await runSession({ kind: 'command', command: options.command, ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options)
  } catch (error) {
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
    return 125
  }
}

function startRecording(projectRoot: string, request: SessionRequest, options: SessionRunOptions & { policyState?: SessionPolicyState }, resolution?: LaunchPolicyResolution): void {
  let policyLine = 'unknown'
  let network: 'open' | 'restricted' | 'learning' = 'open'
  let allowlistSize: number | null = null
  let named: string | null = null
  let walkScope: ReturnType<typeof changeScopeForPolicy>
  const traceMode = traceModeFor(options, isHeadless(options.headless), resolution?.settings.tracing.value as string | undefined)
  try {
    const agent = request.kind === 'command' ? request.agent : undefined
    const loaded = resolution ?? loadLaunchPolicy(projectRoot, {
      ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
      ...(options.gitMode !== undefined ? { gitCommit: true } : {}),
      ...(options.commands !== undefined ? { commands: options.commands } : {}),
      ...(options.grants !== undefined ? { grants: options.grants } : {}),
      ...(options.noConfigGrants === true ? { noConfigGrants: true } : {}),
      ...(options.preset !== undefined ? { preset: options.preset } : {}),
      ...(request.kind === 'command' ? { command: request.command } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...sessionPolicyOptions(options.policyState),
    })
    policyLine = loaded.policySource === 'default' ? loaded.effectivePreset : loaded.policySource
    network = options.learnNetwork ? 'learning' : loaded.policy.network.mode === 'restricted' ? 'restricted' : 'open'
    allowlistSize = network === 'restricted' ? loaded.policy.network.effective.length : null
    if (loaded.chosen.length === 1) named = loaded.chosen[0]?.name ?? null
    const extraRoots: string[] = []
    for (const grant of loaded.grantWrite) {
      if (!isAbsolute(grant)) continue
      const rel = relative(projectRoot, grant)
      if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`)) extraRoots.push(rel.split(sep).join('/'))
    }
    walkScope = changeScopeForPolicy(loaded.policy, extraRoots)
  } catch {
  }
  timingMeasure('activity-baseline', () => getOrStartActivityLog({
    project: projectRoot,
    name: options.name ?? defaultSessionName(request.kind === 'command' ? (named ?? request.agent ?? null) : null, projectRoot),
    agent: named,
    policy: policyLine,
    network,
    sources: { net: network !== 'open', exec: traceMode !== 'off', files: traceMode === 'full' || traceMode === 'reads', changes: true },
    command: request.kind === 'command' ? redactArgv(request.command) : null,
    headless: isHeadless(options.headless),
    allowlistSize,
  }, undefined, walkScope === undefined ? {} : { scope: walkScope }))
}
