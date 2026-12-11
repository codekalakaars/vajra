import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALLOW_DEGRADED, ALLOW_ROOT, currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import { buildShellGuardPolicy, existingShellGrantPaths } from '../guard/shell-policy.js'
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
import { buildConfinedEnv } from '../guard/env-policy.js'
import { createAgentState } from '../session/agent-state.js'
import { removeTree } from '../session/remove-tree.js'
import { removeIfKilled } from '../session/reaper.js'
import { displaySafe } from './display.js'
import { ensureProjectCache, projectCacheDir } from '../session/caches.js'
import { auditGitStateAgainstPrevious, formatGitAudit, readGitAuditSnapshot, snapshotGitState, writeGitAuditSnapshot, type GitAuditSnapshot } from '../session/git-audit.js'
import { SHIM_DIR, refreshNotice, writeNotice, type NoticeInput } from '../session/notice.js'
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

/**
 * The installed directory of a package this build loads, found the way
 * Node will find it again when the inner process starts.
 *
 * The entry point's depth differs by package shape — the sandbox library
 * enters at dist/index.js, the native loader at index.js, a platform
 * addon at its .node file — so `levelsAboveEntry` says how many
 * directories above the entry file the package root sits. Resolving
 * through node_modules (pnpm symlinks in a checkout, real directories
 * in an npm install) and realpath-ing the result gives the directory
 * the view and Landlock must grant, in either layout. Deriving sibling
 * packages from this package's own path (`../../sandbox` from dist/)
 * only works in the checkout: in an npm install it computes
 * `@codekalakaars/sandbox`, which does not exist.
 *
 * Returns null when the package cannot be resolved or its entry file is
 * not there (in a checkout the platform addon package exists but its
 * .node is built into the loader package instead, and is reached
 * through the loader's own directory then).
 */
export function resolvedPackageRoot(specifier: string, levelsAboveEntry: number): string | null {
  try {
    let dir = realpathSync(fileURLToPath(import.meta.resolve(specifier)))
    for (let i = 0; i < levelsAboveEntry; i += 1) dir = dirname(dir)
    return dir
  } catch {
    return null
  }
}

/**
 * The `node_modules` directory containing this package, when it has one
 * (an npm install, local or global). A checkout's packages are workspace
 * siblings with no such ancestor — their own node_modules symlinks are
 * granted separately. The inner process resolves its modules by walking
 * up to this directory, so the view must contain it and Landlock must
 * grant it, or the walk dead-ends at this package's own folder.
 */
export function containingNodeModules(packageDir: string): string | null {
  let dir = dirname(packageDir)
  for (;;) {
    if (dir.endsWith('/node_modules')) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Everything the confined shell needs before it starts: the policy as a view, the command that applies
 * Landlock and seccomp inside it, and the bubblewrap command line that builds it. `shell.ts` uses this,
 * and so does the test harness that runs one command through the same stack as the real shell.
 */
export interface SessionLaunch {
  /** The bubblewrap program. */
  command: string
  /** Its arguments: the view, then the inner command. */
  args: string[]
  /** The environment for bubblewrap, including the notice launchers on PATH. */
  env: NodeJS.ProcessEnv
  /** What the view contains, which the notice names. */
  view: ViewPlan
  /** What the shell prints before it starts. Kept here so a test can launch without the messages. */
  messages: string[]
  /** Remove the notice directory. The shell calls it when the confined process has ended. */
  cleanup: () => void
  /** Host-side baseline used after the bubblewrap process exits. */
  gitAudit: GitAuditSnapshot | null
  /** Every scrubbed git config copy bound in the view (project plan and global files). */
  gitConfigScrubbed: ScrubbedConfigMount[]
  /** `--trace`: the socketpair ends for the seccomp supervisor. The outer end stays here; the inner end is fd 3 in the view. */
  traceSocket?: { outerFd: number; innerFd: number }
  /** `--publish`: the host directory holding the shell's inbound sockets, for the outer process's host listeners. */
  inbound?: { dir: string; ports: number[] }
  /** The session cgroup created for this launch (host path and leaf name), when kernel limits are active. `pidsMaxEvents` is filled in by cleanup (see there). */
  cgroup?: { path: string; name: string; parentDir: string; mode: 'auto' | 'explicit'; limits: CgroupLimits; pidsMaxEvents?: number }
  /** Automatic kernel limits were unavailable for this launch: the session runs on the polling guards, and this says why (recorded, never a refusal). */
  cgroupUnavailable?: { mode: 'auto'; reason: string; parentDir: string | null }
  /** `--trace`: the session's known places, for classifying recorded paths. */
  traceZones?: TraceZones
  /** Restricted network only: rewrite the notice with a longer allowlist after a live Allow, so an agent launched later is told the truth. */
  refreshNotice?: (allow: readonly string[]) => void
}

export interface SessionLaunchOptions {
  /**
   * A restricted-network session that the caller has already started. Open mode leaves
   * this out, and is synchronous exactly as before.
   */
  network?: NetworkSession
  /**
   * `--learn-network`: the session runs behind the egress proxy in learning mode, so every host on
   * port 443 is let through and recorded instead of being checked against an allowlist. It never
   * comes from a project file, and it replaces the policy's own network mode for this run.
   */
  learnNetwork?: boolean
  /**
   * `--learn`: a file-learning run. It changes nothing about confinement (same
   * view, same Landlock rules); it only forces full file tracing so the shell
   * can propose rights from the attempts at the end, and says so loudly. The
   * caller forces `trace`/`traceReads` for it. Command-line flag only.
   */
  learn?: boolean
  /**
   * The argv to start inside the view instead of the person's interactive shell. A direct
   * command resolves only its own agent profile, so the view contains only its state.
   */
  command?: readonly string[]
  /** The `--agent` choice for a direct command: a known name, `none`, or undefined to infer it. */
  agent?: string
  /**
   * `--preset`: in-memory policy used only when the project has no
   * `.vajra.json`. `balanced` is exactly the proposal `vajra init --yes`
   * would write; `review` is the read-only policy. Omitting it means
   * `balanced`: with no policy file the balanced proposal is the default,
   * in memory, and nothing is written. A policy file always wins (an
   * explicit preset is ignored and named). Never read from the project or
   * the environment: only the caller supplies it.
   */
  preset?: 'balanced' | 'review'
  /**
   * `--name`: the session's label, shown in the plain shell's prompt. Omitted
   * means the derived default (`<agent-or-shell>@<project folder>`), the same
   * name the activity record stores.
   */
  sessionName?: string
  /**
   * Headless: `messages` holds one status line plus the warnings that
   * matter, instead of the interactive startup chatter.
   */
  headless?: boolean
  /**
   * `--verbose`: an interactive run prints today's detailed startup lines
   * instead of the one quiet status line. It has no effect when headless,
   * whose caller was promised at most one status line.
   */
  verbose?: boolean
  /** `--no-notice`: install no per-agent launcher shims; argv is the caller's exactly. */
  noNotice?: boolean
  /** Where the confined command starts; defaults to the project root. */
  workingDir?: string
  /** Bind git config files unscrubbed: credentials in them become readable in the shell. */
  allowUnscrubbedGitConfig?: boolean
  /** Exact host loopback (family, port) pairs a restricted shell may reach (`--allow-loopback`, `--allow-parent-loopback`); the proxy enforces them. */
  loopbackPorts?: readonly LoopbackEndpoint[]
  /** Ports a server inside a restricted shell listens on that the host reaches at the same port (`--publish`). */
  publishPorts?: readonly number[]
  /** `--network open|restricted`: the developer's choice for this run only; it replaces the default, the user's file and the project's. */
  networkMode?: 'open' | 'restricted'
  /**
   * A policy resolution the caller already computed for this exact session start
   * (the shell resolves it to decide the network session, then launches). Passed
   * so a launch does not resolve — and re-detect the project — a second time for
   * the same inputs in the same process. It is used only when its recorded inputs
   * match this call's preset, command, agent and network mode; anything else
   * resolves fresh, so a resolution can never be reused across a policy edit or
   * a different command.
   */
  resolution?: LaunchPolicyResolution
  /**
   * Kernel limits with cgroup2 (see `session/cgroup.ts`): `explicit` enforces the effective limits
   * under `parentDir` (the `--cgroup-dir` parent) and refuses the launch when they cannot be
   * applied; `auto` (what the real CLI passes by default) discovers a delegated user-owned parent
   * and degrades to the polling guards, with `cgroupUnavailable` saying why, when there is none;
   * `off` (`--no-cgroup`) creates nothing. Absent — the test harness's launches — no cgroup is
   * created and nothing changes, exactly as before this option existed.
   */
  cgroup?: { mode: CgroupMode; parentDir?: string; limits: CgroupLimits }
  /** `--trace`: record exec and file syscalls through the seccomp supervisor. */
  trace?: boolean
  /** `--trace` with reads recorded too; off by default because reads are the expensive half. */
  traceReads?: boolean
  /** Exec-only tracing (`--trace-exec`): record commands, no file operations. */
  traceExecOnly?: boolean
}

/** Everything `prepareLaunch` and the shell's network-session decision need about the policy actually running. */
export interface LaunchPolicyResolution {
  policy: ProjectPolicy
  /** The resolved agent profiles: a direct command's own (or its `--agent` list), a shell's chosen or installed agents. */
  chosen: ReturnType<typeof resolveAgents>
  direct: boolean
  home: string
  hasPolicyFile: boolean
  cliPresetIgnored: boolean
  effectivePreset: 'balanced' | 'review'
  /** The user-config preset was passed over because the project has its own file. */
  userPresetIgnored: boolean
  /** Policy object to hand the inner guard: the in-memory preset, or the user-merged policy when one applied. */
  innerOverride: unknown
  /**
   * The network the same project would get with no `--network` on the command line: what a file written by the control
   * page must start from. `--network open` is for one run, so a first edit on the page must not write it into `.vajra.json`
   * and keep it open after that run.
   */
  standingNetwork: ProjectPolicy['network']
  /** One line per floored key a project file tried to loosen. */
  floorLines: string[]
  /**
   * The developer's consent to this project file (guard/project-trust.ts): whether its exact text was trusted, which of
   * its keys are looser than the floor (the developer's own configuration, else the built-in defaults), and so what was
   * dropped. Keys that are no looser are always applied and never ask anything.
   */
  consent: ProjectConsent
  /**
   * The overload limits this session runs with, after the user configuration's
   * floor is applied to the project file's `overload` key (a project may only
   * tighten, never loosen or switch off). Command-line flags are applied by
   * the shell over this; a flag wins.
   */
  overload: OverloadSettings
  /**
   * The `limits` this session runs with, after the user configuration's floor
   * is applied to the project file's `limits` key (a project may only tighten,
   * never loosen above the user's). Command-line flags and the built-in disk
   * default are applied by the shell over this; a flag wins.
   */
  limits: LimitsSettings
  /** Where each floored limits field came from, for resolving the built-in default and naming the source. */
  limitSources: { maxDisk: LimitSource; maxProcesses: LimitSource }
  /** The status-line name (`claude`, `default`, …) when a user file contributed, else null. */
  configName: string | null
  user: EffectiveUserSettings | null
  userConfig: UserConfig | null
  grantRead: string[]
  grantWrite: string[]
  /**
   * The inputs this resolution was computed from (preset, command, agent, network
   * mode), so a caller handing the resolution to `prepareLaunch` can be checked:
   * the reuse is valid only for the same inputs in the same process.
   */
  resolutionKey: string
}

/**
 * The command that reviews and trusts the project's file, written so it works from wherever the line is read: plain
 * `vajra trust` when the project is the current directory, else with `--project`. The agent is named when the launch had
 * exactly one, so the keys it lists are the ones this launch dropped.
 */
function trustCommandFor(projectRoot: string, agent: string | null): string {
  let here = false
  try { here = realpathSync(process.cwd()) === realpathSync(projectRoot) } catch { here = false }
  const quoted = /^[A-Za-z0-9_./@%+=:,-]+$/.test(projectRoot) ? projectRoot : `'${displaySafe(projectRoot).replace(/'/g, `'\\''`)}'`
  return `vajra trust${agent !== null ? ` --agent ${agent}` : ''}${here ? '' : ` --project ${quoted}`}`
}

export interface ProjectConsent {
  /** The project's real path: what trust is recorded under. */
  project: string
  /** SHA-256 of the file's bytes as this resolution read them, or null when there is no file or it is not a small regular file (a link, a pipe, over 1 MiB), which can never be trusted. */
  fileHash: string | null
  /** The file exists and its exact text was trusted for this project. */
  trusted: boolean
  /** Every part of the file that is looser than the floor, trusted or not. */
  loose: LooseKey[]
  /** The file is untrusted and has looser keys: they were not applied. */
  dropped: boolean
  /** The file asked for `overload.enabled: false`, which is never applied. */
  guardOff: boolean
  /** The command that reviews and trusts this file, as printed in the ignored line. */
  trustCommand: string
  /** The one stderr line that says which keys were ignored and how to trust the file, or null when nothing was dropped. */
  line: string | null
}

/** The inputs a resolution depends on, as one comparable string. */
function resolutionInputsKey(options: { preset?: 'balanced' | 'review'; command?: readonly string[]; agent?: string; networkMode?: 'open' | 'restricted' }): string {
  return JSON.stringify([options.preset ?? null, options.command ?? null, options.agent ?? null, options.networkMode ?? null])
}

/** What an outer resolution pass already learned about this project's ecosystems, for the standing-network second pass. */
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

/**
 * Resolve the policy a session will actually run: the project's `.vajra.json`
 * when it has one, else `--preset`, else the user config's preset, else the
 * balanced default — with the user config's `network` and `env` applied as a
 * floor either way (see `guard/user-config.ts`). The shell uses this same
 * resolution to decide whether to start a restricted-network session, so the
 * session and the launch can never disagree about the mode.
 */
export function loadLaunchPolicy(projectRoot: string, options: { preset?: 'balanced' | 'review'; command?: readonly string[]; agent?: string; networkMode?: 'open' | 'restricted'; detected?: DetectionReuse } = {}): LaunchPolicyResolution {
  const direct = options.command !== undefined && options.command.length > 0

  // Resolve HOME once, as the launch below has always done: the view stages a
  // real directory at this path, so a symlinked HOME must not make the staged
  // tree and the canonical grants disagree about what home is.
  const rawHome = process.env.HOME ?? homedir()
  let home = rawHome
  try { home = realpathSync(rawHome) } catch { /* HOME does not exist yet; the stage still mounts */ }
  if (home === '/') throw new Error('vajra: HOME is the filesystem root; refusing to build a private home directory')

  // A shell resolves its agents here too, not only in the guard policy below, so the network
  // presets, the env variables kept and the user-config sections it gets all follow the same
  // `--agent` list — or, with no choice, the agents installed on this machine.
  const chosen = direct
    ? resolveAgents(options.command ?? [], options.agent, false)
    : resolveAgents([], options.agent, true, { env: process.env, home, projectRoot })
  const agentName = direct && chosen.length === 1 ? chosen[0]!.name : null

  // The user file is read here, in the outer process only, and refused at
  // startup exactly like a bad project policy when it is wrong.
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
  // An explicit `--preset` wins over the user config's preset: it is the
  // developer's choice for this one run, made after the standing config.
  const effectivePreset: 'balanced' | 'review' = options.preset ?? user?.preset ?? 'balanced'
  // The network nobody asked for is restricted: the agent's own model API and the registries of the ecosystems
  // found here (guard/default-network.ts). A shell gets only its granted agents' hosts, like a direct command.
  const agentPresets = chosen.flatMap(profile => [...profile.networkPresets])
  // Detection is lazy, and in two sizes. The full proposal (paths, hidden secrets,
  // workspace members) is needed only for the balanced in-memory policy when the
  // project has no file; every other case needs only the detected ecosystems'
  // registry presets for the default network, which is a root listing. Detecting
  // in full for a project that has its own file walked the whole tree for nothing.
  // An outer pass (the standing-network recursion below) hands its result in, so
  // the second pass detects nothing at all.
  let ecosystems: InitProposal | null = options.detected?.proposal ?? null
  let detectionDone = options.detected?.done ?? false
  let detectedPresets: (string | undefined)[] | null = options.detected?.presets ?? (detectionDone ? (ecosystems?.detectedEcosystems.map(found => found.preset) ?? []) : null)
  const fullDetection = (): InitProposal | null => {
    if (!detectionDone) {
      detectionDone = true
      try {
        ecosystems = timingMeasure('detect-project', () => detectProject(projectRoot, { agentPresets }))
        detectedPresets = ecosystems.detectedEcosystems.map(found => found.preset)
      } catch { /* detection must not stop a launch; the policy loader reports real problems */ ecosystems = null; detectedPresets = [] }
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
  // The user's `network.allow` adds to the built-in default (the agent's presets plus the detected
  // ecosystems'); an explicit user preset list still defines the base, and an explicit open mode still
  // opens. `userEffective` is that resolved list — the raw form `userNetwork` hands the loader, and the
  // policy the project floor below is computed on.
  const userEffective = effectiveUserNetwork(user?.network, () => defaultNet().presets)
  const userNetwork = userEffective === undefined ? undefined : { mode: userEffective.mode, ...(userEffective.presets.length > 0 ? { presets: [...userEffective.presets] } : {}), ...(userEffective.allow.length > 0 ? { allow: [...userEffective.allow] } : {}) }
  // `--network` is the developer at the terminal, for this run only: it replaces every other source, the
  // user's file included, and is never read from a project file or the environment.
  const cliNetwork = options.networkMode === 'open' ? { mode: 'open' } : undefined
  let presetPolicy: Record<string, unknown> | undefined
  if (!hasPolicyFile) {
    presetPolicy = JSON.parse(JSON.stringify(effectivePreset === 'balanced' ? (fullDetection()?.policy ?? { version: 1 }) : { version: 1 })) as Record<string, unknown>
    presetPolicy.network = cliNetwork ?? userNetwork ?? defaultNet()
  }
  // The file's bytes are read once, from one descriptor with no link followed, and these same bytes are hashed for the
  // developer's consent and parsed for the policy, so what is judged is what is used. A link, a pipe or a file over
  // 1 MiB has no bytes here: it can never be trusted (the loader below still reports a file it refuses).
  const policyPath = join(projectRoot, POLICY_FILE)
  const fileBytes = hasPolicyFile ? readPolicyBytes(policyPath) : null
  const fileTop = fileBytes !== null ? parsePolicyText(fileBytes.toString('utf-8')) : undefined
  const basePolicy = loadProjectPolicy(projectRoot, {}, new Set(), presetPolicy ?? fileTop)

  let policy = basePolicy
  let innerOverride: unknown = presetPolicy
  const floorLines: string[] = []
  // A project file with no `network` key took no position, so the default (or the user's own setting) applies;
  // `--network restricted` closes an open one. Both are decided here so the shell and the launch agree.
  let networkOverride: Record<string, unknown> | undefined
  if (cliNetwork !== undefined && hasPolicyFile) networkOverride = cliNetwork
  else if (hasPolicyFile && !basePolicy.networkExplicit && userNetwork === undefined) networkOverride = defaultNet() as unknown as Record<string, unknown>
  else if (options.networkMode === 'restricted' && basePolicy.network.mode === 'open') networkOverride = (userNetwork?.mode === 'restricted' ? userNetwork : defaultNet()) as unknown as Record<string, unknown>

  // The project file's own `git` wins when it writes one; an omitted key is no setting at all, so the user config's
  // opt-in applies there.
  const baseTop: Record<string, unknown> = basePolicy.fromFile
    ? (fileTop !== undefined ? parsePolicyText(fileBytes?.toString('utf-8') ?? '') : JSON.parse(readFileSync(policyPath, 'utf-8')) as Record<string, unknown>)
    : JSON.parse(JSON.stringify(presetPolicy ?? { version: 1 })) as Record<string, unknown>
  const projectGitGiven = basePolicy.fromFile && baseTop.git !== undefined

  // What a project file may not loosen without the developer's say-so, and whether it has it (see project-floor.ts and
  // project-trust.ts). The floor is the user's configuration for a key they set, else the built-in default; a file with
  // no looser key applies as written and never asks.
  const projectReal = canonicalProject(projectRoot)
  const fileHash = fileBytes === null ? null : hashPolicyBytes(fileBytes)
  const trusted = basePolicy.fromFile && isPolicyTrusted(projectReal, fileHash)
  const floorResult: FloorResult | null = basePolicy.fromFile
    ? floorProject({
        project: {
          network: basePolicy.network,
          // `--network` is the developer at the terminal and replaces whatever the file says for this run.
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

  // The settings this launch runs: the file's own where the developer trusted it, the floored ones where not. A launch
  // with no file keeps the user's floors only (there is no file to consent to).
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
  const overloadChanged = !sameOverload(overloadEffective, basePolicy.overload)
  const limitsChanged = !sameLimits(limitsEffective, basePolicy.limits)
  const networkChanged = !sameNetwork(networkEffective, basePolicy.network)
  const envChanged = !sameEnv(envEffective, basePolicy.env)
  const changed = networkOverride !== undefined || (user?.network !== undefined && !basePolicy.networkExplicit) || networkChanged || envChanged || effectiveGit !== basePolicy.git || overloadChanged || limitsChanged
  if (changed) {
    // Re-load through the same loader with the merged object, so the kernel
    // rights (commit mode's `.git` grant above all) are exactly what a file
    // saying this would start with, and the inner guard gets the same
    // object instead of re-reading a looser file inside the view.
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

  // The inner guard (inside the view) is handed the policy the outer process judged, not told to read the file again: a file
  // that changed in the moments between the consent check and the guard's own read (a `git pull` in another terminal)
  // would otherwise be applied without it. An argument is limited to about 128 KiB, so a file larger than that is the one
  // case left to be read again, which the view pins read-only for the whole session.
  if (!changed && basePolicy.fromFile && innerOverride === undefined) {
    const handed = JSON.stringify(baseTop)
    if (handed.length < 100_000) innerOverride = baseTop
  }
  const dropped = floorResult !== null && !trusted && floorResult.loose.length > 0
  const guardOff = floorResult?.guardOff === true
  const trustCommand = trustCommandFor(projectRoot, agentName)
  let consentLine: string | null = null
  if (basePolicy.fromFile && floorResult !== null) {
    const who = agentName !== null ? `your configuration for ${agentName}` : 'your default configuration'
    if (!trusted) {
      // Where the floor is the developer's own configuration, the line has always named the key and that configuration.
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
      const names = floorResult.loose.map(item => item.key).join(', ')
      consentLine = `vajra: ignored .vajra.json ${names}: looser than ${floorResult.loose.every(item => item.userFloor) ? 'your configuration' : 'the built-in defaults'}; to review and apply ${floorResult.loose.length === 1 ? 'it' : 'them'} for this project run: ${trustCommand}\n`
      floorLines.push(consentLine)
    }
  }
  if (floorResult !== null && floorResult.loose.length === 0 && fileHash !== null) noteCleanText(projectReal, fileHash)
  const consent: ProjectConsent = { project: projectReal, fileHash, trusted, loose: floorResult?.loose ?? [], dropped, guardOff, trustCommand, line: consentLine }


  // Resolved again without the one-run flag; the flag is the only input that differs, so this is a plain second pass.
  // It reuses this pass's detection (the flag changes no ecosystem), so the project is not walked twice.
  const standingNetwork = options.networkMode === undefined
    ? policy.network
    : loadLaunchPolicy(projectRoot, { ...(options.preset !== undefined ? { preset: options.preset } : {}), ...(options.command !== undefined ? { command: options.command } : {}), ...(options.agent !== undefined ? { agent: options.agent } : {}), detected: { proposal: ecosystems, done: detectionDone, presets: detectedPresets } }).policy.network

  // Which file a surviving floored limit came from: the user's when the user set the field and the
  // floor kept the user's value (the project set none, or a looser one), else the project's.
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
  }
}

export function prepareLaunch(projectRoot: string, bwrapPath: string, resume: string[] | null, options: SessionLaunchOptions = {}): SessionLaunch {
  // Verify what will be exec'd, at the exec point: `shell.ts` passes the
  // resolved absolute real path from its probe, and it is re-opened and
  // `fstat`-ed here against this project (a bare name handed in by a test
  // harness is resolved safely here instead). A candidate swapped or
  // planted since resolution refuses the launch rather than being run.
  const verifiedBwrapPath = resolveBwrapForLaunch(bwrapPath, { projectRoot, env: process.env })
  // The policy actually running, resolved once: the project file when there
  // is one, else the preset (command line, then user config, then the
  // balanced default), with the user config's network/env floor applied.
  // `loadLaunchPolicy` is also what the shell uses to start the network
  // session, so the two can never disagree about the mode.
  const launchOptions = {
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.command !== undefined ? { command: options.command } : {}),
    ...(options.agent !== undefined ? { agent: options.agent } : {}),
    ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
  }
  // The shell already resolved this session's policy to start its network
  // session; reuse that resolution when it is for these exact inputs, instead
  // of resolving (and re-detecting the project) again in the same process.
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

  // A linked worktree at the project root is validated here, before the confined environment is
  // built, because it changes both: its git metadata outside the project is granted read-only, and
  // git must not take optional locks it cannot take on a read-only index.
  let linkedWorktree: ReturnType<typeof detectLinkedWorktree>
  try {
    linkedWorktree = detectLinkedWorktree(projectRoot, home)
  } catch (error) {
    if (error instanceof LinkedWorktreeError) throw new Error(error.message)
    throw error
  }
  // PATH keeps the spellings the person has, so a symlinked tool directory under HOME is recreated
  // as a symlink in the view (grants themselves are canonical real paths).
  // The developer's environment, before Vajra adds anything: this is the input the
  // env policy counts and filters. `vajraOverrides` are the values Vajra itself
  // computes in the outer process, so they win over the developer's and `deny`
  // can never remove them. The raw merged environment is kept only for resolving
  // grants (agent overrides, PATH and SHELL) exactly as before; the environment
  // handed to the confined process is `shellEnv` below, built once here so a
  // shell, a direct command and the test harness all see the same result.
  const developerEnv = { ...process.env }
  // The bwrap pin is the outer process's alone: it names a host program the
  // confined shell must not be handed (in filtered mode the env builder
  // already drops a developer-supplied `VAJRA_*` value; in passthrough this
  // removal is what keeps it out).
  delete developerEnv[BWRAP_ENV]
  // The inner guard checks the kernel again where the rules are applied, in an environment that the policy's `env` filter may
  // have trimmed. So when the developer knowingly accepted a partly enforced kernel, the outer process hands that decision down
  // as one of Vajra's own variables, which `deny` cannot remove, instead of hoping the original variable survives filtering.
  // The root opt-in travels the same way: the inner guard re-judges the uid it runs as, in that trimmed environment.
  const enforcement = judgeEnforcement(currentCapabilities(process.env), process.env)
  const vajraOverrides: Record<string, string> = { HOME: home, VAJRA: '1', VAJRA_NOTICE_FILE: `${SHIM_DIR}/notice.md`, PATH: `${SHIM_DIR}:${process.env.PATH ?? ''}`, ...(enforcement.degraded ? { [ALLOW_DEGRADED]: '1' } : {}), ...(process.env[ALLOW_ROOT] === '1' ? { [ALLOW_ROOT]: '1' } : {}), ...(linkedWorktree ? { GIT_OPTIONAL_LOCKS: '0' } : {}), ...(process.env.VAJRA_TIMING === '1' ? { VAJRA_TIMING: '1' } : {}) }
  // Variables an agent profile needs set because of the sandbox (setEnv): only the granted
  // agents' (a shell scoped to Claude sets no other agent's variable). They are Vajra's values,
  // so nothing removes them.
  for (const profile of resolution.chosen) Object.assign(vajraOverrides, profile.setEnv ?? {})
  const rawShellEnv = { ...developerEnv, ...vajraOverrides }
  const direct = resolution.direct
  // A direct command names the agent it will start, so its missing state directories can be
  // made here, in the outer process. Only a single resolved profile is created: `--agent all`
  // grants what already exists for every agent but chooses none of them, so the command does
  // not get to create every agent's login just because it was started under Vajra.
  const chosen = resolution.chosen
  // Only a direct run of one agent makes its state (see above); a shell, however it is
  // scoped, creates nothing — a login it needs is made by the direct form or outside Vajra.
  const madeState = createAgentState(direct && chosen.length === 1 ? chosen : [], rawShellEnv)
  // Which agent's own variables filtered mode keeps follows the same resolution as agent
  // state: the granted agents' union (one agent, a list, `all`, or a shell's installed set).
  const envAgentProfiles = chosen
  const confinedEnv = buildConfinedEnv({
    policy: policy.env,
    developerEnv,
    vajraEnv: vajraOverrides,
    agentEnvPatterns: envAgentProfiles.flatMap(profile => profile.env),
  })
  const shellEnv = confinedEnv.env

  // Git config files are shown to the shell from scrubbed copies (see view/scrubbed-git-config.ts):
  // git reads the settings it needs, but credentials in remote URLs, headers and secret-named keys
  // are removed in the outer process first. One store serves the project plan and the global files
  // below, and is removed when the confined process ends.
  const scrubStore = new ScrubbedConfigStore({ allowUnscrubbed: options.allowUnscrubbedGitConfig })
  const envConfigFiles = [developerEnv.GIT_CONFIG_GLOBAL, developerEnv.GIT_CONFIG_SYSTEM].filter((value): value is string => !!value && value.startsWith('/'))
  let view: ViewPlan
  try {
    view = timingMeasure('view-plan', () => planView(projectRoot, policy.config, policy.create, undefined, policy.git, linkedWorktree, { scrubStore, home, extraConfigFiles: envConfigFiles }))
  } catch (error) {
    scrubStore.cleanup()
    throw error
  }
  // The global config files outside the project, bound over the real grants at the same paths.
  // The Landlock grants are unchanged: they name these paths, and inside the view the paths are
  // backed by the scrubbed copies. An env-named config inside the project was scrubbed by the plan.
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
    // Only where the view certainly shows the file can an overlay bind land: the home git config
    // grants and /etc. An env-named file anywhere else is not in the view at all, so git inside
    // cannot read it (the same as before scrubbing existed), and inside the project the plan did it.
    const visibleOutsideProject = path === join(home, '.gitconfig')
      || path.startsWith(`${join(home, '.config/git')}/`)
      || path === '/etc/gitconfig'
    if (visibleOutsideProject) registerGlobal(path)
  }

  // The home directory is denied to the shell, so each project gets its own tool caches below it.
  // This directory is made on the host, then mounted and granted on its own; never a shared parent.
  const cacheDir = projectCacheDir(projectRoot, home)
  ensureProjectCache(cacheDir)
  const auditFile = join(cacheDir, 'git-audit.json')
  const previousAudit = readGitAuditSnapshot(auditFile)
  const hasGitMetadata = existsSync(join(projectRoot, '.git'))
  const gitAudit = hasGitMetadata ? snapshotGitState(projectRoot, [...view.protectedGit, ...view.gitConfigProtected]) : null
  const auditMessages = hasGitMetadata || previousAudit ? formatGitAudit(auditGitStateAgainstPrevious(projectRoot, previousAudit)) : []
  if (gitAudit) writeGitAuditSnapshot(auditFile, gitAudit)

  const shims = mkdtempSync(join(outerTmpdir(), 'vajra-shims-'))
  chmodSync(shims, 0o700)
  const tmpSource = mkdtempSync(join(cacheDir, 'view-tmp-'))
  chmodSync(tmpSource, 0o700)
  const tmpDir = `/tmp/${tmpSource.split('/').at(-1)}`
  const runtimeDir = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'))
  const vajraPackage = dirname(runtimeDir)
  // Sibling packages by resolution, not by checkout-relative path: an npm
  // install lays them out as node_modules/@codekalakaars/vajra-sandbox and
  // .../vajra-native (plus the per-platform addon carrying the .node),
  // which `../../sandbox` from dist/ does not compute. The fallbacks keep
  // the previous paths if resolution ever fails, and the policy probe
  // drops grants that do not exist.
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
  // The launcher and the modules it loads before Landlock is applied. Their node_modules holds the
  // workspace links, so it is granted too: the view must not contain a path Landlock was not given.
  // The Node install is here too, in case it was started by a path that is not on PATH.
  // In an npm install the siblings sit in one shared node_modules (granted
  // via containingNodeModules) and the addon binary in its own platform
  // package; in a checkout the .node lives in the loader package, already
  // granted, and platformPackage resolves to null there.
  const runtimePackages = [
    runtimeDir,
    join(vajraPackage, 'package.json'),
    sandboxPackage,
    nativePackage,
    ...(platformPackage === null ? [] : [platformPackage]),
    // A package's own node_modules exists in a checkout (pnpm links) but
    // not in a flat npm install, where the shared directory below is the
    // one that exists; --allow-read refuses a path that is not there.
    ...(existsSync(join(vajraPackage, 'node_modules')) ? [join(vajraPackage, 'node_modules')] : []),
    ...(existsSync(join(sandboxPackage, 'node_modules')) ? [join(sandboxPackage, 'node_modules')] : []),
    ...(sharedNodeModules === null ? [] : [sharedNodeModules]),
    dirname(nodeBinary),
  ]
  // Commit mode in a linked worktree splits the one read-only grant list: the writable pieces
  // leave the read-only list and are granted write instead, and the common `logs` skeleton is
  // granted read so its reflog pieces can be reached. Read-only mode passes the list unchanged.
  const linkedCommit = linkedWorktree !== null && policy.git === 'commit'
  const linkedReadPaths = linkedWorktree
    ? linkedCommit
      // The protected pins are granted read as well: when the common dir is under HOME, the
      // staged read-only home tree needs a placeholder file for each pin bubblewrap binds at
      // that path, or creating the bind's destination in the read-only staging tree fails.
      // The pins stay inside their writable parent grants, so this adds no write access.
      ? [...linkedWorktree.grants.filter(path => !linkedWorktree.writableBinds.includes(path)), join(linkedWorktree.commonDir, 'logs'), ...linkedWorktree.protectedBinds]
      : linkedWorktree.grants
    : []
  const linkedWritePaths = linkedCommit && linkedWorktree ? linkedWorktree.writableGrants : []
  const grantPolicy = buildShellGuardPolicy(projectRoot, cacheDir, tmpDir, rawShellEnv, [SHIM_DIR], runtimePackages, direct ? options.command ?? null : null, options.agent, linkedReadPaths, { read: resolution.grantRead, write: resolution.grantWrite }, linkedWritePaths)
  const grants = existingShellGrantPaths(grantPolicy, home, tmpDir)
  const workingDir = options.workingDir ?? projectRoot
  // Trailing arguments are the preset policy (when one applies), the working
  // directory, the headless flag and whether the restricted-network banner
  // is already covered by the one status line, read by shell-inner as argv
  // 11..14. The banner is suppressed in exactly the quiet cases (headless,
  // or an interactive run without `--verbose`), never on its own: the
  // signal behaviour the headless flag carries inside is unchanged.
  const quiet = options.headless === true || options.verbose !== true
  // `--trace`: one end of this pair stays with the outer supervisor; the other
  // is passed to bubblewrap as an inherited fd and reaches the inner guard as
  // fd 3 (argv 15/16 to shell-inner), where it is closed before the command runs.
  const traceSocket = options.trace === true ? (() => { const [outerFd, innerFd] = traceSocketpair(); return { outerFd, innerFd } })() : undefined
  // Loopback forwarding exists only for a restricted shell: an open one shares the host's loopback already.
  const loopbackPorts = restricted ? dedupeLoopbackEndpoints(options.loopbackPorts ?? []) : []
  let inbound: { dir: string; ports: number[] } | undefined
  if (restricted && options.network !== undefined && (options.publishPorts?.length ?? 0) > 0) {
    // A private directory beside the egress socket, mounted read-write in the view, where the shell's
    // inbound listeners are made before Landlock; the host listeners connect to the sockets in it.
    const dir = join(dirname(options.network.socketPath), 'inbound')
    mkdirSync(dir, { mode: 0o700, recursive: true })
    chmodSync(dir, 0o700)
    inbound = { dir, ports: [...new Set(options.publishPorts)] }
  }
  // The session name as data for the inner guard's prompt (argv 19; the exec-only trace flag is argv 20): the
  // explicit `--name`, else the same derived default the record stores. It is
  // an argv word, never shell code, and the inner guard escapes it for PS1.
  const effectiveSessionName = cleanSessionName(options.sessionName) ?? defaultSessionName(direct ? (chosen.length === 1 ? chosen[0]?.name ?? null : null) : null, projectRoot)
  const inner = [nodeBinary, join(dirname(fileURLToPath(import.meta.url)), 'shell-inner.js'), projectRoot, JSON.stringify(view.hidden), JSON.stringify(resume ?? []), cacheDir, tmpDir, JSON.stringify(grantPolicy), restricted ? SANDBOX_EGRESS_SOCKET : '', JSON.stringify(learning ? ['*:443'] : restricted ? [...(options.network?.allow ?? [])] : []), JSON.stringify(direct ? options.command : []), resolution.innerOverride === undefined ? '' : JSON.stringify(resolution.innerOverride), workingDir, options.headless ? '1' : '', quiet ? '1' : '', traceSocket === undefined ? '' : '3', options.traceReads === true ? '1' : '', JSON.stringify(restricted ? [...loopbackPorts] : []), JSON.stringify(inbound === undefined ? [] : inbound.ports), JSON.stringify(effectiveSessionName), options.traceExecOnly === true ? '1' : '', policy.fromFile ? '1' : '']
  // The granted profiles decide both: their directories are writable in the view, and the
  // other agents' state is not even in it. More than one granted agent can read each other's
  // state, so that — not merely being a shell — earns the cross-agent warning.
  const grantedNames = AGENTS.filter(agent => grantPolicy.agentState.some(state => state.name === agent.name)).map(agent => agent.name)
  const everyAgent = grantedNames.length === AGENTS.length
  const createdLine = createdStateMessage(madeState.created, home)
  const messages: string[] = createdLine === null ? [] : [createdLine]
  // An override that was ignored is named once, for the profiles this session resolved, before
  // the command starts: a relative path silently becoming a different directory is a surprise.
  const resolved = new Set(grantPolicy.agentState.map(state => state.name))
  for (const note of relativeOverrideNotes(rawShellEnv)) {
    if (resolved.has(note.agent)) messages.push(`${note.message}\n`)
  }
  messages.push(direct ? `vajra: run on ${projectRoot}\n` : `vajra: shell on ${projectRoot}\n`)
  messages.push(agentStateMessage(grantPolicy.agentState, home, everyAgent))
  // A shell (and a multi-agent direct run) names its whole scope and how to change it; a
  // direct run of one agent already names that agent above, byte for byte as before.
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
    ? 'vajra: no .vajra.json here, so the review policy from your configuration applies in memory and nothing was written. Add rules on the control page, or see docs/project-policy.md\n'
    : 'vajra: no .vajra.json here, so the project is read-only (--preset review). Add rules on the control page, or see docs/project-policy.md\n')
  if (view.hidden.length > 0) messages.push(`vajra: hidden: ${view.hidden.join(', ')}\n`)
  if (view.writable.length > 0) messages.push(`vajra: writable: ${view.writable.join(', ')}\n`)
  if (policy.git === 'commit') messages.push('vajra: git commit mode is on; git configuration changes and worktree/submodule setup commands are blocked by policy. Ask the developer to run them outside this shell.\n')
  if (linkedWorktree && policy.git === 'commit') messages.push(`vajra: linked worktree commit mode: this worktree's admin directory and the common objects, refs and logs/refs at ${linkedWorktree.commonDir} are writable, so any branch of the main repository can be moved; its config is shown scrubbed of credentials, and config, hooks, packed-refs and the pointer files stay read-only or absent.\n`)
  else if (linkedWorktree) messages.push(`vajra: linked worktree: read-only git metadata at ${linkedWorktree.commonDir} (its config is shown scrubbed of credentials); git commands that write under .git will fail unless git commit mode is enabled for this project.\n`)
  const scrubLine = scrubStore.summaryLine()
  if (scrubLine) messages.push(scrubLine)
  const scrubWarning = scrubStore.warningLine()
  if (scrubWarning) messages.push(scrubWarning)
  if (view.gitScanDirectories > 0) messages.push(`vajra: protected git metadata in repositories found at startup (${view.gitScanDirectories} writable-folder directories scanned). Repositories created later need a shell restart to be protected.\n`)
  for (const path of view.gitConfigProtected) messages.push(`vajra: git config points at ${JSON.stringify(path)}, kept read-only\n`)
  messages.push(...view.gitWarnings)
  for (const path of view.writable.filter(path => ['node_modules', 'target'].includes(path.split('/').at(-1) ?? ''))) {
    messages.push(`vajra: warning: ${path}/ is writable. Changes there do not show in git diff, and run when you build or test.\n`)
  }
  if (view.creatable.length > 0) messages.push(`vajra: new files allowed in: ${view.creatable.join(', ')}\n`)
  messages.push(`vajra: tool caches for this project: ${cacheDir}\n`)
  // Env warnings name variables only, never values, and sit with the other
  // `vajra:` startup lines on stderr.
  for (const line of confinedEnv.lines) messages.push(`${line}\n`)
  messages.push(...auditMessages)
  if (resume) messages.push(`vajra: resuming ${resume[0]}\n`)
  // The restricted banner is printed by shell-inner after the relay is listening and the
  // guard has been applied, so a failed setup never looks like a restricted shell.
  if (options.learn === true) messages.push('vajra: warning: LEARNING RUN (--learn): file attempts are being recorded to propose policy rights at the end. Confinement is unchanged — nothing is loosened by learning, and this is not a weaker sandbox. Nothing will be written unless you ask with --learn-write or answer yes at the end.\n')
  if (learning) messages.push('vajra: warning: network learning: every host on port 443 is allowed and recorded; this is not a restricted network\n')
  else if (restricted) messages.push('vajra: denied hosts can be allowed on the control page\n')
  else if (options.networkMode === 'open') messages.push('vajra: warning: --network open: the network is not restricted for this run\n')
  else messages.push('vajra: network: NOT restricted\n')
  // The cgroup line is built at creation time below, where the outcome is known: an explicit
  // parent has always been named at startup, while an automatic one is named only in the detailed
  // (non-quiet) startup — in quiet mode the record and `vajra status` carry it, so the one status
  // line stays one line. An unavailable automatic cgroup is never a startup line at all.
  // "Type exit" is advice for an interactive shell; a direct command ends on its own.
  if (!direct) messages.push('vajra: Type exit to leave.\n')

  if (quiet) {
    // One status line, plus only the warnings that matter: ignored overrides,
    // env secret lines, git warnings and audit findings, anything marked
    // warning, and an ignored preset. Suppressed: the run/shell line, agent
    // state and cache lines, created-state, hidden/writable/creatable lists
    // (folded into the status line), the no-policy note, git-mode, scrub,
    // protected-metadata and resume notes, the network lines (the status
    // line names the mode), and "Type exit". The degraded-sandbox warning
    // is shell.ts's, and it is printed before these messages either way.
    // Headless keeps its own `headless:` status wording and its env counts
    // line, because a caller driving Vajra with pipes was promised exactly
    // that shape; an interactive quiet run instead names the project and
    // the policy in use, and its env counts are folded into `env: filtered`
    // while the secret-naming env lines stay as warnings.
    const writableShown = view.writable.length > 0 ? view.writable.join(', ') : 'none (read-only)'
    const creatableShown = view.creatable.length > 0 ? `; create in ${view.creatable.join(', ')}` : ''
    const hiddenShown = view.hidden.length > 0 ? `${view.hidden.length} hidden (${view.hidden.join(', ')})` : '0 hidden'
    const networkShown = learning
      ? 'learning (every host on 443 allowed and logged)'
      : restricted
      ? policy.network.effective.length > 0 ? `restricted to ${policy.network.effective.join(', ')}` : 'restricted: no hosts allowed'
      : 'open'
    const policyShown = policy.fromFile
      ? POLICY_FILE
      : effectivePreset === 'balanced'
        ? 'balanced (not saved; run vajra init to save it)'
        : 'review (read-only, not saved)'
    // A user config that contributed is named in the status line, so a
    // session's restrictions can be traced to where they were set.
    const configShown = resolution.configName !== null ? `; config: ${resolution.configName}` : ''
    // The agents clause rides on the one status line (never a line of its own), except for a
    // direct run of one agent, whose status line is unchanged.
    const agentsShown = !direct || chosen.length > 1 ? `; agents: ${chosen.map(profile => profile.name).join(', ') || 'none'}` : ''
    const status = options.headless
      ? `vajra: headless: writable ${writableShown}${creatableShown}; ${hiddenShown}; network: ${networkShown}${agentsShown}${configShown}\n`
      : `vajra: ${projectRoot}: ${policyShown}; writable ${writableShown}${creatableShown}; ${hiddenShown}; env: ${policy.env.mode}; network: ${networkShown}${agentsShown}${configShown}\n`
    const envLines = new Set(confinedEnv.lines.map(line => `${line}\n`))
    const kept = messages.filter(line =>
      line.includes('warning:')
      || line.includes('ignoring relative')
      || line.includes('ignored because this project has a')
      || line.includes('ignored .vajra.json')
      || (envLines.has(line) && (options.headless === true || line.includes('secret-looking')))
      || auditMessages.includes(line)
      || view.gitWarnings.includes(line)
      || line.startsWith('vajra: git config points at')
      || line.startsWith('vajra: cgroup:'),
    )
    messages.length = 0
    messages.push(status, ...kept)
  }

  // The notice to the agent, and the launchers that hand it over. Made for each session, so it names the rules this shell has.
  // Open mode passes no network block, so the notice keeps exactly its old text and claims no restriction.
  // `--no-notice` installs nothing: the shim directory stays empty, so the
  // agent's argv is exactly what the caller passed, with no launcher in front
  // of it and no blocked-command message either.
  let noticeInput: NoticeInput | null = null
  if (!options.noNotice) {
    noticeInput = {
      writable: view.writable,
      creatable: view.creatable,
      hidden: view.hidden,
      gitCommit: policy.git === 'commit',
      gitLinkedWorktree: linkedWorktree !== null,
      nestedGitScan: view.gitScanDirectories > 0,
      ...(restricted && !learning ? { network: { mode: 'restricted' as const, allow: [...policy.network.effective] } } : {}),
    // A scoped shell gets only its agents' launchers; a direct run of one agent keeps every
    // launcher, exactly as before.
    ...(direct && chosen.length === 1 ? {} : { agents: chosen.map(profile => profile.name) }),
    }
    writeNotice(shims, noticeInput)
  }
  const noticeBase = noticeInput

  const readOnlyMounts = [
    { source: shims, dest: SHIM_DIR },
    ...(gitAudit ? [{ source: auditFile, dest: auditFile }] : []),
    // Scrubbed global git config copies, laid over the real grants at the same paths. The plan's
    // own mounts (project, nested, submodule, included and linked-worktree configs) ride in
    // view.args, after these, because the project binds they overlay are laid there too.
    ...globalScrubMounts,
  ].filter(mount => existsSync(mount.source))
  // The linked worktree's pieces are mounted by the view plan (skeletons, binds and pins), never
  // as generic grants: a generic bind of a writable piece would land before the plan's read-only
  // pins over it. In read-only mode no linked path is in readWrite, so this filter changes nothing.
  const linkedGrantPaths = new Set([...(linkedWorktree?.grants ?? []), ...linkedWritePaths, ...(linkedCommit && linkedWorktree ? [join(linkedWorktree.commonDir, 'logs'), ...linkedWorktree.protectedBinds] : [])])
  const readWriteGrants = [...grants.readWrite.filter(path => !linkedGrantPaths.has(path)).map(path => ({ source: path, dest: path })), { source: tmpSource, dest: tmpDir }]
  // HOME is a private read-only tree. It holds a placeholder for every granted entry under it,
  // and the real entry is bound over the placeholder, so the rest of the host home never appears.
  const homeAliases = grantPolicy.viewAliases.filter(alias => isUnder(home, alias.path))
  // A spelling already inside a bound tree (a system root, /opt, a toolchain grant) arrives with its
  // symlink; only a spelling whose parents are not bound needs one made, and under HOME that goes in
  // the staging tree. Trying to make a symlink inside a read-only bind would fail the launch instead.
  const boundRoots = [...grants.readOnly, ...grants.readWrite, '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', projectRoot]
  const isBound = (path: string) => boundRoots.some(root => path === root || path.startsWith(`${root}/`))
  const symlinkAliases = grantPolicy.viewAliases.filter(alias => !isUnder(home, alias.path) && !isBound(alias.path))
  const homeEntries = [
    ...grants.readOnly.map(path => ({ path, directory: isDirectory(path) })),
    ...grants.readWrite.map(path => ({ path, directory: isDirectory(path) })),
    ...readWriteGrants.map(grant => ({ path: grant.dest, directory: isDirectory(grant.source) })),
    ...readOnlyMounts.map(mount => ({ path: mount.dest, directory: isDirectory(mount.source) })),
    ...(isUnder(home, projectRoot) ? [{ path: projectRoot, directory: true }] : []),
  ]
  const homeStage = stageHome(home, homeEntries, homeAliases)

  // If Vajra is killed (SIGKILL cannot be caught) these would stay behind: a helper removes them when this process is gone.
  const forgetKilled = removeIfKilled([shims, tmpSource, homeStage, ...(scrubStore.directory ? [scrubStore.directory] : [])])

  // The session cgroup is created last, here, so every failure above leaves nothing
  // behind in the delegated parent, and a failure here removes its own half-made directory before
  // throwing (see `createSessionCgroup`). Its bound path rides as one trailing inner argv slot
  // (argv 22), appended after the policy-file slot so older launches keep their positions.
  // `explicit` throws out of the launch (the caller's 125); `auto` degrades to the polling guards
  // with `cgroupUnavailable` carrying the reason for the record.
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
    const line = `vajra: cgroup: kernel limits under ${createdCgroup.parentDir} (${mode}; ${parts.length > 0 ? parts.join(', ') : 'no process, memory or CPU limit set to enforce'}); the polling guards still apply\n`
    if (mode === 'explicit' || !quiet) {
      // Quiet mode's messages are [status, ...kept]: an explicitly asked-for cgroup keeps its
      // startup line right after the status, exactly as before; an automatic one is detailed-only.
      if (quiet) messages.splice(1, 0, line)
      else messages.push(line)
    }
    return { path: createdCgroup.path, name: createdCgroup.name, parentDir: createdCgroup.parentDir, mode, limits: cgroupOptions.limits }
  })()
  let args: string[]
  try {
    // The linked worktree's paths are granted to Landlock above, but bound by the view plan's own
    // skeleton-and-pieces mounts: as generic grants they would bind the whole common directory,
    // other worktrees included. The home staging above still reserves their placeholders.
    args = bubblewrapArgs({ projectRoot, view, command: inner, readOnlyGrants: grants.readOnly.filter(path => path !== SHIM_DIR && !linkedGrantPaths.has(path)), readWriteGrants, viewAliases: symlinkAliases, home: { source: homeStage, dest: home }, readOnlyMounts, workingDir, ...(restricted ? { network: { socketPath: (options.network as NetworkSession).socketPath, sandboxSocketPath: SANDBOX_EGRESS_SOCKET, ...(inbound === undefined ? {} : { inboundDir: inbound.dir }) } } : {}), ...(createdCgroup === undefined ? {} : { cgroup: { source: createdCgroup.path, dest: SANDBOX_CGROUP_DIR } }) })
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
        // The launch snapshot the recorder evaluates traced attempts
        // against (activity/file-denials.ts): this launch's own view plan,
        // policy rights and grant roots, taken once here so recording a
        // verdict per attempt stays lexical.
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
    // After a host is allowed live, the notice a later agent launch reads names it too.
    ...(noticeBase !== null && restricted && !learning ? { refreshNotice: (allow: readonly string[]) => refreshNotice(shims, { ...noticeBase, network: { mode: 'restricted' as const, allow } }) } : {}),
    // removeTree, not rmSync: the program can chmod 0 a directory in its private TMPDIR, and a plain rmSync then threw out
    // of the exit handler, so the Git audit and the summary after the shell never ran.
    cleanup: () => {
      scrubStore.cleanup()
      for (const path of [shims, tmpSource, homeStage]) if (!removeTree(path)) process.stderr.write(`vajra: warning: could not remove ${displaySafe(path)}\n`)
      forgetKilled()
      // The cgroup goes last in its own retrying cleanup: by now the confined process has exited, so
      // it is empty (or holds only a process moving out during teardown, which the cleanup moves on).
      // Before it goes, read its `pids.events` one last time onto the launch record: a short
      // session can hit the kernel process limit and end between the guardrail watcher's polls,
      // and this is the last chance to learn it — the shell turns it into the recorded hit.
      if (createdCgroup !== undefined) {
        const events = parsePidsEvents(((): string | null => { try { return readFileSync(join(createdCgroup.path, 'pids.events'), 'utf-8') } catch { return null } })())
        if (events !== null && launchCgroup !== undefined) launchCgroup.pidsMaxEvents = events
        if (!createdCgroup.cleanup()) process.stderr.write(`vajra: warning: could not remove the session cgroup ${displaySafe(createdCgroup.path)}\n`)
      }
    },
  }
}

/**
 * The startup line naming the agent state this session can reach: the granted profiles, and
 * `none` means the view has no agent state at all. The paths
 * are shortened to `~` because that is how a person names them, and only what actually exists is
 * listed: a missing directory cannot be granted.
 */
function agentStateMessage(state: { name: string; paths: string[] }[], home: string, everyAgent: boolean): string {
  if (state.length === 0) return 'vajra: agent state granted: none\n'
  const shown = (path: string) => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path)
  const parts = state.map(agent => agent.paths.length > 0
    ? `${agent.name} (${agent.paths.map(shown).join(', ')})`
    : `${agent.name} (none of its directories exist yet)`)
  return `vajra: agent state granted: ${parts.join(', ')}${everyAgent ? ' (all known agents)' : ''}\n`
}

/**
 * The one line naming the state directories a direct run just made. A direct run names one
 * agent, so this is normally a single clause; the plural form keeps it honest for each path.
 */
function createdStateMessage(created: { agent: string; path: string }[], home: string): string | null {
  if (created.length === 0) return null
  const shown = (path: string) => (path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path)
  const byAgent = new Map<string, string[]>()
  for (const item of created) {
    const paths = byAgent.get(item.agent) ?? []
    paths.push(shown(item.path))
    byAgent.set(item.agent, paths)
  }
  const parts = [...byAgent].map(([agent, paths]) => `${agent} state ${paths.length === 1 ? 'directory' : 'directories'} ${paths.join(', ')}`)
  return `vajra: created ${parts.join('; ')}\n`
}

/** True for a path strictly below `root`, which is the only part of HOME the view stages. */
function isUnder(root: string, path: string): boolean {
  return path !== root && path.startsWith(`${root}/`)
}

/**
 * Where Vajra stages its own temporary directories in the outer process. The
 * developer's `TMPDIR` is filtered out of the confined environment and replaced
 * with a private directory, so a `TMPDIR` naming a missing directory must not
 * break staging before that replacement can happen.
 */
function outerTmpdir(): string {
  const candidate = tmpdir()
  try {
    if (statSync(candidate).isDirectory()) return candidate
  } catch { /* fall through to the system temporary directory */ }
  return '/tmp'
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/**
 * Build the read-only HOME tree that bubblewrap mounts. It has a placeholder for each path the
 * shell is granted there and nothing else, so listing HOME names only what Vajra granted and the
 * directory itself cannot be written. `entries` say whether the bind source is a file or a
 * directory; symlinked spellings are kept as symlinks in the staging tree.
 */
function stageHome(home: string, entries: readonly { path: string; directory: boolean }[], aliases: readonly { path: string; target: string }[]): string {
  const stage = mkdtempSync(join(outerTmpdir(), 'vajra-home-'))
  chmodSync(stage, 0o700)
  const relative = (path: string) => path.slice(home.length + 1)
  const ensureParents = (path: string) => mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  // Every ancestor of an entry has to exist to hold its mount. Deepest-first creation is not
  // needed: mkdir with recursive makes the parents, and the set keeps the loop honest.
  const dirs = new Set<string>()
  for (const entry of entries) {
    if (!isUnder(home, entry.path)) continue
    // A file mount needs only its parents; a directory mount needs the directory too.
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
  // A symlink in the staging tree would be followed by later mkdir calls, which would write into
  // the host target. Nested aliases are skipped; the outer symlink already names the same tree.
  for (const alias of aliases) {
    if (!isUnder(home, alias.path) || below(alias.path)) continue
    ensureParents(join(stage, relative(alias.path)))
    symlinkSync(alias.target, join(stage, relative(alias.path)))
    linked.add(alias.path)
  }
  return stage
}
