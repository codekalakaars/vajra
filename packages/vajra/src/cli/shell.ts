import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { constants as signalConstants } from 'node:os'
import { currentCapabilities, judgeEnforcement } from '../guard/enforcement.js'
import type { NetworkPolicy } from '../guard/network-policy.js'
import { NetworkSessionManager } from '../network/session.js'
import { finishActivity, getOrStartActivityLog, recordCgroup, recordCgroupLimitHit, recordNet, recordOverload, recordPolicyApplied } from '../activity/session.js'
import type { SessionMeta } from '../activity/events.js'
import { redactArgv } from '../activity/events.js'
import { sessionSummaryLines } from '../activity/session-summary.js'
import { changeScopeForPolicy } from '../activity/scope.js'
import { safe } from '../activity/sanitize.js'
import { defaultSessionName } from '../activity/name.js'
import { displayLine } from './display.js'
import { diskUsage, freeDiskBytes, pollingLimits, startGuardrails, type Limits } from '../session/guardrails.js'
import { createDiskGrowthPublisher } from '../session/disk-registry.js'
import { resolveEffectiveLimits, type ResolvedLimits } from '../guard/limits-policy.js'
import { setPanelBaseNetwork } from '../panel/rights.js'
import { dedupeLoopbackEndpoints, inboundSocketName, startPublishedPort, type Forwarder, type LoopbackEndpoint } from '../network/forward.js'
import { parentLoopbackPorts } from '../network/parent-loopback.js'
import { currentActivityLog } from '../activity/session.js'
import { projectCacheDir } from '../session/caches.js'
import { policyText, presetPolicyObject, rightsFor, savePolicy } from '../panel/rights.js'
import { AGENTS } from '../guard/agents.js'
import { detectEcosystems } from '../ecosystems/index.js'
import {
  askLearnWrite, buildLearnProposal, createLearnCollector, filterValidProposals, learnReportLines,
  learnWriteDecision, mergeLearnPolicy, recordLearnExec, recordLearnFile,
  type LearnCollector,
} from './learn.js'
import type { TraceZones } from '../activity/trace.js'
// The control page server is imported lazily below: a headless run never starts it,
// and loading its module graph for every session turn would be pure startup cost.
import { agentOf, findAgent, findCommand, findShellInnerPid, planRestart, resumeCommand, type RunningAgent } from '../session/resume.js'
import { procStartTime, waitGone } from '../platform/processes.js'
import { auditGitState, formatGitAudit } from '../session/git-audit.js'
import { probeBubblewrap, requireNetworkNamespace } from '../view/launch.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { beginNoPolicySession, enclosingPolicyWarnings, liveMarkerExists, rejectPlantedPolicy, type NoPolicySession } from '../guard/policy-trust.js'
import { loadLaunchPolicy, prepareLaunch, type LaunchPolicyResolution, type SessionLaunch } from './session-launch.js'
import { askProjectConsent, canAsk } from './consent.js'
import { timingMark, timingMeasure, timingMeasureAsync } from '../timing.js'
import { classifyChange, type ChangeReport } from '../session/change.js'
import { startOverloadGuard } from '../session/overload-guard.js'
import { DEFAULT_LIMITS, type OverloadLimits } from '../session/overload.js'
import type { OverloadSettings } from '../guard/overload-policy.js'
import { protectedChain } from '../session/protected.js'
import { controlSocketPath, prepareControlDir, removePanelRecord, stateInsideProject, writePanelRecord } from '../session/control.js'
import { restartPreview } from '../session/preview.js'
import { closeFd } from '@codekalakaars/vajra-sandbox'
import { startTracing } from '../activity/trace.js'
import { canonicalHome, homeProjectWarning, resolveProject } from './project-root.js'
import { availableParallelism } from 'node:os'
import { cgroupLimitHitText, defaultProcessCapTasks, type CgroupLimits, type CgroupMode } from '../session/cgroup.js'
import { displaySafe } from './display.js'

/** The caller-facing choices shared by `vajra`, `vajra run` and `vajra <agent>`. */
export interface SessionRunOptions {
  /** `--no-browser`, kept accepted: it is the default now, so it changes nothing. */
  browser?: boolean
  /** `--open`: open the control page in a browser; by default no browser opens and no address is printed. */
  open?: boolean
  /** `--verbose`: the detailed startup lines instead of one quiet status line. No effect when headless. */
  verbose?: boolean
  /** `--headless`, or `VAJRA_HEADLESS=1` in the caller's environment. The flag wins. */
  headless?: boolean
  /** `--summary`: print the session-end summary even when headless. Interactive runs print it by default. */
  summary?: boolean
  /** `--project <path>`: the project root instead of the current directory. */
  project?: string
  /** `--name <label>`: this session's name; derived as <agent-or-shell>@<folder> when omitted. */
  name?: string
  /** `--preset <balanced|review>`: an in-memory policy when the project has no `.vajra.json`. Omitted means balanced. */
  preset?: 'balanced' | 'review'
  /** `--agent <list>`: the agents this session is granted (plain shell only; `run` carries it on the request). */
  agent?: string
  /** `--no-notice`: no per-agent launcher shims. */
  noNotice?: boolean
  /** `--allow-home-project`: accept a project that is exactly `$HOME`. */
  allowHomeProject?: boolean
  /** `--allow-unscrubbed-git-config`: show the real git config files, credentials included, instead of scrubbed copies. */
  allowUnscrubbedGitConfig?: boolean
  /** `--allow-loopback`: exact host loopback (family, port) pairs a restricted shell may reach. */
  loopbackPorts?: LoopbackEndpoint[]
  /** `--allow-parent-loopback`: also the loopback ports the programs that started Vajra listen on (for example a host program's own MCP endpoint). */
  parentLoopback?: boolean
  /**
   * `--stop-with-parent`: end the session when the program that started Vajra exits, however it exits. Implied by
   * `--allow-parent-loopback`, which hands the session that program's own ports.
   */
  stopWithParent?: boolean
  /** `--publish <port>`: ports of a server inside a restricted shell that the host reaches at the same port. */
  publishPorts?: number[]
  /** `--network open|restricted`: this run's network, replacing the default, the user's file and the project's. */
  networkMode?: 'open' | 'restricted'
  /** `--learn-network`: run behind the egress proxy in learning mode and report the hosts the program used. */
  learnNetwork?: boolean
  /**
   * `--learn`: a file-learning run. Confinement is exactly as usual; full file
   * tracing (reads included) is forced on, and at the end the attempts outside
   * the current rights become proposed `.vajra.json` rights with evidence.
   * Command-line flag only: a project file cannot enable it, and the policy
   * parser refuses a `learn` key there.
   */
  learn?: boolean
  /** `--learn-write`: with `--learn`, write the proposed rights at the end instead of only printing them. */
  learnWrite?: boolean
  /**
   * `--max-processes` and `--max-disk` for this run: stop the session when it crosses a limit.
   * A flag wins over the `limits` in both files; `maxDiskBytes: 0` turns the (default-on) disk
   * cap off for this run.
   */
  limits?: Limits
  /** Overload protection flags (each wins over the configuration and the project file): `enabled` only when `--no-overload-guard` was given. */
  overload?: { enabled?: boolean; limits: Partial<OverloadLimits> }
  /** `--trace` (true) / `--no-trace` (false): record commands and files, or record nothing. Unset is the default in `traceModeFor`. */
  trace?: boolean
  /** `--trace-exec`: record only commands (no file operations, so no file-denial verdicts). */
  traceExecOnly?: boolean
  /** `--trace-reads`: record read opens too. Implies `--trace`; off by default because reads are the expensive half. */
  traceReads?: boolean
  /**
   * `--cgroup-dir <path>`: enforce this session's effective process, memory and CPU limits with
   * cgroup2 under this named delegated parent directory, in addition to the polling guards, and
   * refuse to start (125) when it cannot be applied (`explicit` mode below).
   */
  cgroupDir?: string
  /**
   * How kernel cgroup limits are decided for this run: `auto` (the default — discover a delegated
   * user-owned parent, degrade to the polling guards with the reason recorded when there is none),
   * `explicit` (a `--cgroup-dir` parent must work), or `off` (`--no-cgroup`). `off` together with
   * a `--cgroup-dir` is a refusal (125): the flags contradict each other.
   */
  cgroupMode?: CgroupMode
}

/** How much of a session is traced: nothing, commands only, commands and file writes, or those plus reads. */
export type TraceMode = 'off' | 'exec' | 'full' | 'reads'

/**
 * The tracing a session gets. Interactive sessions record the commands they
 * run by default; recording file operations (and with it the policy verdict
 * on every denied write) is `--trace`. Notifying each file write costs about
 * 0.2 ms, which a create-heavy install (tens of thousands of files) feels as
 * several seconds, so that is a choice rather than a tax on every session
 * (measured in docs/activity-trace.md). Headless ones stay off unless tracing
 * was asked for, so a host program's own runs are unchanged. `--trace-reads` implies
 * the full trace, `--trace` is exec plus file writes, `--trace-exec` is
 * commands only, and `--no-trace` (`trace: false`) turns the default off.
 */
export function traceModeFor(options: SessionRunOptions, headless: boolean): TraceMode {
  // A learning run is its trace: reads included, even headless, and even over
  // `--no-trace` — learning with no trace would learn nothing while claiming to.
  if (options.learn === true) return 'reads'
  if (options.traceReads === true) return 'reads'
  if (options.trace === true) return 'full'
  if (options.traceExecOnly === true) return 'exec'
  if (options.trace === false) return 'off'
  return headless ? 'off' : 'exec'
}

/** How long a session gets to stop after its parent is gone, before it is killed: the same 5 s a host gives an agent. */
const PARENT_GONE_GRACE_MS = 5000

/** Headless is the flag, or the caller's `VAJRA_HEADLESS=1`; the flag wins over any other value. */
export function isHeadless(flag: boolean | undefined): boolean {
  return flag === true || process.env.VAJRA_HEADLESS === '1'
}

/**
 * Test knob only (`VAJRA_DISK_POLL_MS`): shorten the guardrails disk poll so end-to-end tests of
 * the disk caps do not each wait out the production 10 s tick (`DISK_POLL_MS` in
 * `session/guardrails.ts`). Unset, malformed or under 100 ms means the production interval; the
 * poll still measures real `du` growth and assesses real records, only more often.
 */
export function diskPollIntervalMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.VAJRA_DISK_POLL_MS
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined
  const ms = Number(raw)
  return ms >= 100 ? ms : undefined
}

/**
 * Open a shell, or run one command, on the current project, confined three ways:
 *
 *  - bubblewrap decides what exists: `read: false` paths are not in the view and the
 *    project is read-only except where `.vajra.json` says otherwise;
 *  - Landlock, applied inside the view, decides what may be read, written, created and
 *    removed, and blocks everything outside the project and the system paths;
 *  - seccomp closes the calls that would get around the other two.
 *
 * None of these can change while the session runs. To change the rules, the control page edits
 * `.vajra.json` and asks for a restart: the session is stopped, started again from the new file,
 * and an agent that was running is started again with its own "continue" option. A command
 * started directly is started again the same way, or with its resume option when it is a known
 * agent.
 */

interface Ended {
  restart: boolean
  code: number
  /** For a shell restart: the agent command to start again in the new shell. */
  resume: string[] | null
  /** For a direct-run restart: the argv to start again. */
  command: string[] | null
  /** Flag names the rebuilt restart argv did not carry over, for the restart line. Names only, never values. */
  droppedFlags?: string[]
  /** The `--agent` choice to keep for a direct run. */
  agent?: string
}

interface Session {
  pid: number
  /** What this session was started to run; a restart check resolves the policy for the same request. */
  request: SessionRequest
  /** The policy text this session is running: the one it started from, moved forward by each live network edit. */
  applied: string
  /** The validated network policy this session is running, for the control page's applied list; also moved by a live edit. */
  network: NetworkPolicy
  /** The overload limits this session runs with, after the user floor (flags are applied over these). */
  overload: OverloadSettings
  /** The session limits this run resolved (flag over floored files over the built-in disk default), with sources. */
  resolvedLimits: ResolvedLimits
  /** Bytes under the writable roots measured before the confined command started, when a disk cap is on. */
  diskBaselineBytes?: number
  /** Bytes free on the project's filesystem when this session started, for its registry record. */
  freeAtStartBytes?: number
  /** Epoch ms when this session started, for its registry record. */
  startedAt?: number
  /** Rewrites the in-shell notice after a live Allow, when the session has one for a restricted network. */
  refreshNotice?: (allow: readonly string[]) => void
  /** The session cgroup this start created, when kernel limits are active (`pidsMaxEvents` is filled in at teardown). */
  cgroup?: SessionLaunch['cgroup']
  /** Why automatic kernel limits are not active for this start, when they are not. */
  cgroupUnavailable?: SessionLaunch['cgroupUnavailable']
  finished: Promise<Ended>
  requestRestart: () => Promise<void>
  /** `--learn`: the trace zones this start ran with, for the end-of-run proposal. */
  learnZones?: TraceZones
  /** `--learn`: whether the trace supervisor really started (learning with no trace is said plainly, never implied). */
  learnTracing?: boolean
}

/** What one session starts: the person's shell, or one command. */
type SessionRequest =
  | { kind: 'shell'; resume: string[] | null; agent?: string; allowUnscrubbedGitConfig?: boolean }
  | { kind: 'command'; command: string[]; agent?: string; allowUnscrubbedGitConfig?: boolean }

/** An agent killed mid-screen can leave the terminal in a full-screen or raw mode. */
function resetTerminal(): void {
  if (!process.stdout.isTTY) return
  // The write callback swallows the error: after a hangup the pty may already
  // be gone, and resetting a dead terminal must not crash the teardown that
  // still has to close the activity record.
  try { process.stdout.write('\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[0m\r\n', () => {}) } catch { /* terminal gone */ }
  // The shell that just ended was the terminal's foreground group, so this process is now in the background, and
  // changing the terminal from there stops it (the shell reports "Stopped") or fails with an I/O error. A program that
  // ignores SIGTTOU is allowed, and `stty` inherits that.
  spawnSync('sh', ['-c', "trap '' TTOU TTIN; exec stty sane"], { stdio: 'inherit' })
}

/** The directories whose growth the disk cap counts: the project and its per-project tool cache. */
function writableRootsFor(projectRoot: string): string[] {
  return [projectRoot, projectCacheDir(projectRoot, process.env.HOME ?? '')]
}

/** What `vajra status` reads about this start's kernel limits: active (with the cgroup path and any `pids.max`), unavailable auto (with the reason), or off. */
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

/** A proxy decision, in the shape the activity record keeps. */
function recordDecision(decision: { host: string; port: number; kind: 'allowed' | 'denied' | 'failed'; reason: string }): void {
  recordNet({ host: decision.host, port: decision.port, outcome: decision.kind, reason: decision.reason })
}

function startSession(projectRoot: string, bwrap: string, request: SessionRequest, network: NetworkSessionManager, options: SessionRunOptions & { headless: boolean; workingDir: string; learnCollector?: LearnCollector }): Promise<Session> {
  const applied = policyText(projectRoot)
  // The network mode this session is started from, resolved exactly as
  // prepareLaunch resolves it — project file, preset, and the user config's
  // floor included — so the egress session and the panel's applied list
  // always name the session that actually runs.
  const resolution = timingMeasure('policy-resolution', () => loadLaunchPolicy(projectRoot, {
    ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
    ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
  }))
  const policy = resolution.policy
  // A line printed onto a terminal an agent is drawing on lands in the middle of its screen, and a full-screen agent does
  // not repaint it away. While a known agent runs on a terminal the proxy's denial lines are therefore not printed: they
  // are in the activity record, the control page and the dashboard show them live, and the summary at the end names the
  // hosts that were refused. Everywhere else (a plain shell, a pipe, headless) the line is printed as before.
  let childPid = 0
  const knownAgent = request.kind === 'command' ? agentOf(request.command) : null
  const terminalWrite = (line: string): void => {
    if (!options.headless && process.stderr.isTTY === true && (knownAgent !== null || (childPid > 0 && findAgent(childPid) !== null))) return
    process.stderr.write(displayLine(line))
  }
  // The control page's first edit must start from the network this session really has, except for a one-run `--network`:
  // that is not a setting, and writing it into `.vajra.json` would keep the network open (or closed) after the run.
  setPanelBaseNetwork(resolution.standingNetwork)
  // Host loopback ports the shell may reach: the ones named, plus (asked for by a wrapper) the ports the
  // programs that started Vajra listen on, found now because a caller such as an editor or another host program picks its port at start.
  const loopbackPorts = dedupeLoopbackEndpoints([...(options.loopbackPorts ?? []), ...(options.parentLoopback ? parentLoopbackPorts() : [])])
  return (async (): Promise<Session> => {
    try {
      // The session limits for this run, resolved and their disk baseline started before anything
      // else: a flag wins over the floored file settings, and a field no file set takes the built-in
      // default — the disk cap from the free space on the project's filesystem right now, so the
      // half-free invariant is about the space present at this start. The free space at this start
      // is sampled once: the built-in disk cap is sized from it, and the session's registry record
      // carries it so the aggregate cap can be sized from the smallest free space any live session
      // started with. The baseline `du` starts here too, as a child process, so it walks the tree
      // while this process does its synchronous startup work (the view, the activity baseline)
      // instead of adding its whole walk to the wait for the command to start — on a 150,000-file
      // tree that walk is a few hundred milliseconds. It is awaited before the spawn below, so it
      // still predates every byte the confined command can write; when the cap is off there is
      // nothing to count from, so no `du` runs at all.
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
      // Fail closed before anything starts: a restricted policy without a working
      // namespace or proxy must refuse, never fall back to the shared network.
      if (options.learnNetwork) {
        // Learning replaces the policy's own network mode for this run: the proxy lets every host on
        // port 443 through and records it, still inside a namespace with no other route out.
        timingMeasure('netns-probe', () => requireNetworkNamespace(bwrap))
        await timingMeasureAsync('network-start', () => network.restart({ allow: [], learn: true, loopbackPorts, onDecision: recordDecision, write: terminalWrite }))
      } else if (policy.network.mode === 'restricted') {
        timingMeasure('netns-probe', () => requireNetworkNamespace(bwrap))
        const named = resolution.chosen.length === 1 ? resolution.chosen[0]?.name : undefined
        await timingMeasureAsync('network-start', () => network.restart({ allow: policy.network.effective, loopbackPorts, onDecision: recordDecision, write: terminalWrite, ...(named !== undefined ? { agent: named } : {}) }))
      } else {
        await network.close()
      }
      const traceMode = traceModeFor(options, options.headless)
      // Kernel limits for this start, resolved here because the cgroup must exist (and be
      // configured) before prepareLaunch builds the view that binds it. The mode is `explicit`
      // with a `--cgroup-dir`, `off` with `--no-cgroup`, otherwise the automatic default. The
      // effective limits are the ones the polling guards run with (a flag wins per field over the
      // floored files; a configured memory/CPU limit counts only while overload protection is on,
      // exactly as the poller merge below treats it), with one addition: when this start would
      // run under a cgroup (auto or explicit) and the developer set no process limit, the kernel
      // gets the built-in default process cap instead (`defaultProcessCapTasks`) — bounded in the
      // kernel from the first fork, where the polling overload thresholds are the slower
      // backstop. `0` (`--max-processes 0` / `limits.maxProcesses: 0`) turns even that default
      // off. Memory and CPU get no invented default: a legitimate build may use many GiB and
      // every core, so `memory.max`/`cpu.max` are written only for a limit actually set (see
      // docs/overload.md). Disk is not mapped: cgroup2 has no growth cap (see `session/cgroup.ts`).
      const cgroupMode: CgroupMode = options.cgroupMode ?? (options.cgroupDir !== undefined ? 'explicit' : 'auto')
      const overloadOn = (options.overload?.enabled ?? resolution.overload.enabled) !== false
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
      const launch = timingMeasure('prepare-launch', () => prepareLaunch(projectRoot, bwrap, request.kind === 'shell' ? request.resume : null, {
        // The resolution above, computed for this same session start: prepareLaunch
        // reuses it instead of resolving the policy (and detecting the project) again.
        resolution,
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
        ...(loopbackPorts.length > 0 ? { loopbackPorts } : {}),
        ...(options.publishPorts !== undefined && options.publishPorts.length > 0 ? { publishPorts: options.publishPorts } : {}),
        ...(traceMode === 'off' ? {} : { trace: true, ...(traceMode === 'reads' ? { traceReads: true } : {}), ...(traceMode === 'exec' ? { traceExecOnly: true } : {}) }),
        cgroup: { mode: cgroupMode, limits: cgroupLimits, ...(options.cgroupDir !== undefined ? { parentDir: options.cgroupDir } : {}) },
        workingDir: options.workingDir,
      }))
      for (const line of launch.messages) process.stderr.write(displayLine(line))
      // Only now: a launch that was refused above created nothing, so it leaves no record either.
      startRecording(projectRoot, request, options, resolution)
      // Kernel-limit state for `vajra status` and the record, at every (re)start: whether a
      // cgroup is active, or — automatic only, never printed over a running agent — why it is not,
      // with the fix. One quiet note: the polling guards are unchanged either way.
      recordCgroup(cgroupMetaForLaunch(launch, cgroupMode))
      if (launch.cgroupUnavailable !== undefined) {
        currentActivityLog()?.note(`kernel limits are not active (auto unavailable): ${launch.cgroupUnavailable.reason}`)
      }
      if (options.learn === true) currentActivityLog()?.note('learning run (--learn): file attempts are being recorded for an end-of-run proposal; confinement is unchanged')

      // `--publish`: the host side of each published port, listening on the host's 127.0.0.1 and carrying each
      // connection to the shell's inbound socket. A port already taken on the host is a clear refusal.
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
      // The baseline measurement started above finishes here, before the spawn: growth written in
      // the command's first seconds still counts. A measurement that failed (null) is no baseline,
      // not a zero one: the guard then takes its baseline at its first successful poll, and says so.
      const measuredBaseline = await diskBaselinePromise
      const diskBaselineBytes = measuredBaseline ?? undefined
      if (resolvedLimits.maxDiskBytes !== null && measuredBaseline === null) {
        process.stderr.write('vajra: warning: the disk usage before this session could not be measured, so the disk growth cap counts from the first successful measurement instead\n')
      }
      const child: ChildProcess = spawn(launch.command, launch.args, { stdio: launch.traceSocket === undefined ? 'inherit' : ['inherit', 'inherit', 'inherit', launch.traceSocket.innerFd], env: launch.env })
      childPid = child.pid ?? 0
      timingMark('command-started')
      // `--trace`: the supervisor thread (outer end) starts receiving once the
      // inner guard hands it the listener; it must be started before the guard
      // reaches its handshake, which the spawn above has just begun.
      let traceHandle: { stop: () => Promise<void> } | null = null
      if (launch.traceSocket !== undefined && launch.traceZones !== undefined) {
        closeFd(launch.traceSocket.innerFd)
        traceHandle = startTracing({
          socketFd: launch.traceSocket.outerFd,
          // The mode, not the flag: --learn forces reads through traceModeFor, and the
          // supervisor's read filter must match the inner guard's or reads go unrecorded.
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
          // A dead supervisor leaves pending calls failing with ENOSYS; end the session cleanly instead.
          onFatal: () => { try { child.kill('SIGTERM') } catch { /* already gone */ } },
        })
      }
      let restarting = false
      let agent: RunningAgent | null = null
      // The restart argv rebuilt from the running agent's real argv (see resume.ts), filled in
      // by requestRestart while that process is still there to be read.
      let rebuilt: ReturnType<typeof planRestart>['rebuilt'] = null

      const finished = new Promise<Ended>((resolve, reject) => {
        // Each step on its own: a step that throws must not skip the next ones, and above all not the Git audit and
        // the summary that follow `stop()`, which are how a hook or pointer planted in the session gets noticed.
        const stop = async (): Promise<void> => {
          const attempt = async (what: string, step: () => void | Promise<void>): Promise<void> => {
            try { await step() } catch (error) { process.stderr.write(displayLine(`vajra: warning: ${what} failed during teardown: ${error instanceof Error ? error.message : String(error)}\n`)) }
          }
          for (const forwarder of published) await attempt('closing a published port', () => forwarder.close())
          if (traceHandle !== null) await attempt('stopping the trace', () => (traceHandle as { stop: () => Promise<void> }).stop())
          await attempt('removing the session directories', () => launch.cleanup())
          await attempt('closing the egress proxy', () => network.close())
        }
        child.once('error', error => { void stop().then(() => reject(error)) })
        child.once('exit', (code, signal) => {
          timingMark('command-exited')
          void (async () => {
            await stop()
            const audit = launch.gitAudit ? auditGitState(projectRoot, launch.gitAudit) : []
            for (const line of formatGitAudit(audit)) process.stderr.write(displayLine(line))
            const securityFailure = audit.some(finding => finding.kind === 'security-failure')
            const known = request.kind === 'command' ? agentOf(request.command) : null
            resolve({
              restart: restarting,
              code: securityFailure ? 125 : code ?? (signal ? 128 + (signalConstants.signals[signal] ?? 0) : 1),
              // A rebuilt restart carries the agent's own kept options; without one (no agent
              // was found in time) the old name-plus-resume-option restart is the fallback.
              resume: request.kind === 'shell' && agent ? (rebuilt?.command ?? resumeCommand(agent.name)) : null,
              command: request.kind === 'command' ? (rebuilt?.command ?? (known ? resumeCommand(known) : [...request.command])) : null,
              ...(rebuilt && restarting ? { droppedFlags: [...rebuilt.dropped, ...rebuilt.secretDropped.map(flag => `${flag} (secret-looking)`)] } : {}),
              ...(request.kind === 'command' && known ? { agent: known } : request.kind === 'command' ? { agent: request.agent } : {}),
            })
          })()
        })
      })

      const requestRestart = async (): Promise<void> => {
        if (restarting || child.pid === undefined) return
        restarting = true
        // What a restart is rebuilt from is decided in planRestart: a process that only calls itself an agent must not
        // change which program is restarted or with which options (see there).
        const plan = planRestart(request, findAgent(child.pid))
        agent = plan.agent
        rebuilt = plan.rebuilt
        // The directly started command is the confined main process, not a descendant of a shell,
        // so when it is not a known agent its own argv is how it is found for a polite stop.
        const direct = request.kind === 'command' && agent === null ? findCommand(child.pid, request.command) : null
        const target = agent?.pid ?? direct
        // Ask the command first, so it can finish writing its session before everything is stopped.
        if (target !== null && target !== undefined && target !== child.pid) {
          process.kill(target, 'SIGTERM')
          await waitGone(target, 4000)
        }
        child.kill('SIGTERM')
        if (!(await waitGone(child.pid, 3000))) child.kill('SIGKILL')
      }

      return { pid: child.pid ?? 0, request, applied, network: policy.network, ...(launch.refreshNotice === undefined ? {} : { refreshNotice: launch.refreshNotice }), overload: resolution.overload, resolvedLimits, ...(diskBaselineBytes !== undefined ? { diskBaselineBytes } : {}), freeAtStartBytes, startedAt: Date.now(), finished, requestRestart, ...(launch.traceZones !== undefined ? { learnZones: launch.traceZones } : {}), learnTracing: traceHandle !== null, ...(launch.cgroup === undefined ? {} : { cgroup: launch.cgroup }), ...(launch.cgroupUnavailable === undefined ? {} : { cgroupUnavailable: launch.cgroupUnavailable }) }
    } catch (error) {
      // A setup refusal leaves no helper behind, even when the failure was after the
      // proxy started but before the session did.
      await network.close()
      throw error
    }
  })()
}

/** Ask the desktop to open a page. False when there is no way to, so the address is printed instead. */
async function openBrowser(url: string): Promise<boolean> {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.BROWSER) return false
  return new Promise<boolean>(resolve => {
    const opener = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    const timer = setTimeout(() => resolve(true), 3000)
    opener.once('error', () => { clearTimeout(timer); resolve(false) })
    opener.once('exit', code => { clearTimeout(timer); resolve(code === 0) })
    opener.unref()
  })
}

/**
 * Run one session, restarting it from the new rules when the control page asks. The return value is
 * the confined process's exit code, which the caller propagates: a command that exits by itself ends
 * the loop, and a setup refusal is the caller's to map to its documented code.
 */
async function runSession(request: SessionRequest, options: SessionRunOptions): Promise<number> {
  timingMark('session-start')
  // A terminal that closes (SIGHUP) or a reader that goes away turns this
  // process's own writes into stream errors, and an unhandled one kills the
  // process mid-teardown -- before the activity record is closed. A session
  // process then has no reader left to report to, so the errors are the
  // terminal's business, not a crash.
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  const headless = isHeadless(options.headless)
  // A session cannot start another: the inner one would build its view inside the first and fail with an error that says
  // nothing about why. The guard sets VAJRA_GUARD for everything it runs, so its presence names the situation.
  if (process.env.VAJRA_GUARD !== undefined && process.env.VAJRA_GUARD !== '') {
    throw new Error(`already inside a Vajra session (VAJRA_GUARD is set, to ${displaySafe(process.env.VAJRA_GUARD)}). A session cannot start another one; run vajra from outside it. If you did not start this from a Vajra shell, the variable is left over in your environment: unset it`)
  }
  // `--no-cgroup` with `--cgroup-dir` contradicts itself (off against a named, mandatory parent):
  // refuse before anything is created rather than let one silently win.
  if (options.cgroupMode === 'off' && options.cgroupDir !== undefined) {
    throw new Error('--no-cgroup and --cgroup-dir cannot be used together: --no-cgroup turns kernel limits off, --cgroup-dir forces them on under a named parent')
  }
  // The project refusal comes before anything is created, in every mode:
  // `--project` names it, else the current directory is the project, and
  // home itself (or a parent, `/`, a system directory) is refused either way.
  const resolved = resolveProject({
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.allowHomeProject ? { allowHomeProject: true } : {}),
  })
  const projectRoot = resolved.projectRoot
  if (resolved.allowedHomeProject) process.stderr.write(homeProjectWarning(projectRoot))
  // Vajra's own state is hidden from the shell only by being outside what the view shows (see stateInsideProject).
  if (stateInsideProject(projectRoot)) {
    throw new Error('the state directory is inside the project, where the confined shell could read Vajra\'s record and reach a session\'s control socket to allow its own hosts. Set XDG_STATE_HOME to a folder outside the project (the default, under your home, is fine)')
  }

  // First of all, before a proxy, a cache or a state directory exists: a kernel that enforces Landlock only
  // partly is a refusal unless the developer opted in by name, and then the weaker sandbox is announced.
  const enforcement = timingMeasure('enforcement', () => judgeEnforcement(currentCapabilities(), process.env))
  if (!enforcement.allowed) throw new Error(enforcement.message)
  if (enforcement.degraded) process.stderr.write(`vajra: warning: ${enforcement.message}\n`)

  // An unavailable view is a refusal, never a quieter shell: a shell that looks confined and is not is worse than none.
  // The probe resolves `bwrap` against this project (see view/bwrap-resolution.ts), so a repository's own
  // `bwrap` first on PATH is refused or skipped for the system one, and the path it returns — an absolute
  // real path, `fstat`-verified — is the one every later start (restarts included) execs.
  const bubblewrap = timingMeasure('bwrap-probe', () => probeBubblewrap(process.env.PATH ?? '', { projectRoot, env: process.env }))
  if (!bubblewrap.works || !bubblewrap.path) {
    const rejected = (bubblewrap.rejected?.length ?? 0) > 0
    throw new Error(rejected
      ? `${bubblewrap.detail}\nVajra will not open a shell it cannot confine. Run \`vajra doctor\` to see the Bubblewrap row.`
      : `${bubblewrap.detail}\nVajra will not open a shell it cannot confine. Run \`vajra doctor --fix\`.`)
  }

  // A policy file a confined command wrote while a session here ran without one is never loaded (see policy-trust.ts).
  const planted = rejectPlantedPolicy(projectRoot)
  if (planted !== null) process.stderr.write(planted)
  for (const warning of enclosingPolicyWarnings(projectRoot, canonicalHome())) process.stderr.write(warning)
  let noPolicy: NoPolicySession | null = null
  // `--learn`: one collector for the whole run (panel restarts included), fed by
  // every start's trace supervisor and read once, at the end, in the finally below.
  const learnCollector = options.learn === true ? createLearnCollector() : null
  let learnSessionStarted = false

  let current: Session | undefined
  const network = new NetworkSessionManager()
  // Whatever ends this process, the socket and private directory do not survive it.
  process.once('exit', () => network.closeSync())
  // The policy a restart of the current session would run, and what that means for the running one. Never throws:
  // a policy that cannot be resolved is a restart reason (the restart reports the real problem).
  const checkChange = (): { report: ChangeReport; pending: NetworkPolicy | null; pendingText: string } => {
    const session = current
    if (session === undefined) return { report: { kind: 'restart', reasons: ['no session is running'], added: [] }, pending: null, pendingText: '' }
    try {
      const request = session.request
      const next = loadLaunchPolicy(projectRoot, {
        ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
      }).policy.network
      // The text that is classified is the text that is recorded as applied: a file edited a moment later is a new change.
      const pendingText = policyText(projectRoot)
      const report = classifyChange({
        appliedText: session.applied,
        appliedBaseline: () => presetPolicyObject(projectRoot, options.preset),
        pendingText,
        appliedNetwork: session.network,
        pendingNetwork: next,
        liveAllowed: options.learnNetwork !== true,
      })
      return { report, pending: next, pendingText }
    } catch {
      return { report: { kind: 'restart', reasons: ['the policy could not be resolved'], added: [] }, pending: null, pendingText: '' }
    }
  }

  // Headless starts no control page at all: no listener, no browser attempt,
  // no token URL, and no restart loop below. The caller owns the lifecycle.
  // An interactive session starts its page only once the first session is
  // spawned (see `startPanelOnce` in the loop below): loading the server
  // module and its page before the spawn put roughly a hundred milliseconds
  // between the terminal and the first prompt, for a page nobody can use
  // until a session is running anyway. The page's callbacks all read the
  // running session through `current`, so starting it then changes nothing
  // it can do; a page that cannot start then is one warning line, and the
  // confined session — confined by the view, Landlock and seccomp, not by
  // its page — runs without it rather than not at all.
  let panel: Awaited<ReturnType<(typeof import('../panel/server.js'))['startPanel']>> | null = null
  let panelAttempted = false
  const startPanelOnce = async (): Promise<typeof panel> => {
    if (headless || panelAttempted) return null
    panelAttempted = true
    try {
      const startedPanel = await (await import('../panel/server.js')).startPanel({
        projectRoot,
        // The page starts from the policy actually running: with no file, the
        // named preset, or the balanced default when none was named.
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        appliedPolicy: () => current?.applied ?? '',
        agent: () => (current ? findAgent(current.pid)?.name ?? null : null),
        onApply: () => { void current?.requestRestart() },
        // What a change needs: nothing, a host added to the running proxy, or a restart. Resolved the way a restart would
        // resolve it (same preset, command, agent and network mode), so a live edit never differs from what the restart runs.
        change: () => checkChange().report,
        applyLive: () => {
          const session = current
          const checked = checkChange()
          if (session === undefined || checked.report.kind !== 'live' || checked.pending === null) return false
          if (!network.addAllow(checked.report.added)) return false
          session.applied = checked.pendingText
          recordPolicyApplied(session.applied)
          session.network = checked.pending
          try { session.refreshNotice?.([...checked.pending.effective]) } catch { /* the allowed host already works; only the text for a later agent launch is stale */ }
          if (checked.report.added.length > 0) currentActivityLog()?.note(`network allowlist extended while the session ran (no restart): ${checked.report.added.join(', ')}`)
          return true
        },
        ready: () => current !== undefined,
        preview: () => (current ? restartPreview(current.pid, current.request.kind === 'shell' ? { kind: 'shell' } : { kind: 'command', command: current.request.command }) : null),
        // A snapshot: the page gets the running session's policy and denial log, never the
        // proxy or the session, so it has no way to control the socket or the allowlist.
        network: () => current === undefined
          ? null
          : { applied: current.network, denials: network.current?.denials ?? [] },
      })
      // The page runs but its token URL is no longer printed at startup, so the
      // session leaves its address in a private record `vajra status` reads on
      // demand (see session/control.ts). Written only now that the page is
      // listening, and best effort: a record that cannot be written loses only
      // that on-demand address, never the session.
      const started = procStartTime(process.pid)
      if (started !== null) writePanelRecord({ version: 1, pid: process.pid, port: startedPanel.port, token: startedPanel.token, procStartTime: started })
      // No browser opens itself: only `--open` asks for one, and `--no-browser`
      // (the default now) still turns that ask off, so scripts written against
      // the old default keep working unchanged. By default nothing about the
      // page is printed at all: its token address used to scroll past on every
      // start, in terminal logs and copied output alike. The page is there on
      // demand instead — `vajra status` shows its address for a running
      // session — and this startup prints the address only when `--open` was
      // asked for and the opener could not open it.
      const asked = options.open === true && options.browser !== false
      const opened = asked && await openBrowser(startedPanel.browserUrl)
      if (opened) process.stderr.write('vajra: control page opened in your browser\n')
      else if (asked) process.stderr.write(`vajra: control page: ${startedPanel.browserUrl}\n`)
      return startedPanel
    } catch (error) {
      process.stderr.write(displayLine(`vajra: warning: the control page could not start (${error instanceof Error ? error.message : String(error)}); the session runs without it\n`))
      return null
    }
  }

  // The terminal sends Ctrl-C to the whole foreground group, so the confined process gets it itself.
  // Headless has no terminal: a parent signalling this process must reach the
  // confined one, so SIGINT is forwarded there too, like SIGTERM and SIGHUP.
  const ignoreInterrupt = () => {}
  // Never signal pid 0: that is this whole process group.
  // A stop that arrives while the session is still starting has nobody to go to yet. It is kept, not dropped, and
  // delivered the moment the session exists: a thread stopped just after it began must not run on unattended.
  let pendingSignal: NodeJS.Signals | null = null
  const stop = (signal: NodeJS.Signals) => () => {
    if (!current || current.pid <= 0) { pendingSignal ??= signal; return }
    const session = current
    void (async (): Promise<void> => {
      // Signal the inner guard on this host, not the bubblewrap monitor,
      // which dies on a signal without forwarding it: the confined command
      // then gets SIGKILL from the namespace teardown, with no chance to
      // save its session or restore a full-screen terminal. The inner
      // guard forwards to the command (SIGINT included, headless).
      // In a shell the agent is the shell's child, not the guard's, and an
      // interactive shell ignores SIGTERM, so a shell session's running
      // agent is stopped politely first (the same order a restart uses).
      if (!headless && session.request.kind === 'shell' && signal !== 'SIGINT') {
        const running = findAgent(session.pid)
        if (running !== null) {
          try { process.kill(running.pid, signal) } catch { /* already gone */ }
          await waitGone(running.pid, 4000)
        }
      }
      const target = findShellInnerPid(session.pid) ?? session.pid
      try { process.kill(target, signal) } catch { /* already gone */ }
      // A command that ignores the signal (interactive bash ignores
      // SIGTERM) would otherwise leave the session running unattended, so
      // after a grace the monitor is killed: the namespace teardown then
      // ends the confined tree, as it always has as a last resort.
      if (!(await waitGone(session.pid, 3000))) {
        try { process.kill(session.pid, 'SIGKILL') } catch { /* already gone */ }
      }
    })()
  }
  const onTerminate = stop('SIGTERM')
  const onHangup = stop('SIGHUP')
  const onInterrupt = headless ? stop('SIGINT') : ignoreInterrupt
  // `vajra restart` asks for the same restart the control page's Apply does. SIGUSR1 is Node's debugger signal, so SIGUSR2.
  // A headless session has no restart loop, so it ignores the request (the command refuses to send it).
  const onRestartRequest = () => { if (!headless) void current?.requestRestart() }
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  process.on('SIGHUP', onHangup)
  process.on('SIGUSR2', onRestartRequest)

  // The program that started this one can die without a signal (killed, or crashed): nothing then tells the
  // session to stop, and the confined agent would run on with nobody to read its output. The parent changing is how
  // that is seen. Polled because a process cannot ask the kernel for a notification here without a native helper,
  // and half a second is short next to the 5 s grace a host gives an agent anyway. Once the parent is gone nobody
  // is left to send the harder signal either, so after the same grace Vajra sends it to the sandbox itself.
  let parentWatch: ReturnType<typeof setInterval> | null = null
  if (options.stopWithParent === true || options.parentLoopback === true) {
    const parent = process.ppid
    parentWatch = setInterval(() => {
      if (process.ppid === parent) return
      if (parentWatch !== null) clearInterval(parentWatch)
      process.stderr.write('vajra: the program that started this session is gone; stopping the session\n')
      onTerminate()
      setTimeout(() => {
        if (current && current.pid > 0) { try { process.kill(current.pid, 'SIGKILL') } catch { /* already gone */ } }
      }, PARENT_GONE_GRACE_MS).unref()
    }, 500)
    parentWatch.unref()
  }

  let lastCode: number | null = null
  let declinedConsent: string | null = null
  try {
    let next: SessionRequest = request
    for (;;) {
      // A restart reloads the policy file, so the same check runs again first: the control page's own writes are
      // recorded as trusted, and anything else that appeared during the session before is moved aside.
      // The same check, again, immediately before the policy is loaded. The
      // check at process start is seconds behind this by now (the control
      // page has started since): a session that began without a policy file
      // in another process may have planted one in between, and this start
      // must not load it. It runs when this session began without one, or
      // while another no-policy session is live here; with neither, a file
      // on disk is the developer's own and is left exactly as it is.
      if (noPolicy !== null || liveMarkerExists(projectRoot)) {
        const moved = rejectPlantedPolicy(projectRoot, { ownSession: true })
        if (moved !== null) process.stderr.write(moved)
      }
      if (noPolicy === null && !existsSync(join(projectRoot, POLICY_FILE))) noPolicy = beginNoPolicySession(projectRoot)
      // The keys of this project's file that are looser than the built-in protections (or than the developer's own
      // configuration) apply only if the developer trusted this exact file (guard/project-trust.ts). On a terminal, ask
      // once, here, before anything starts; a restart asks again only if the file changed since a no. Everywhere else the
      // launch below simply drops them and says how to trust the file. The answer is recorded for the file's exact bytes,
      // so the launch (which reads the file again) applies it only if the file is still the one that was shown.
      if (canAsk(headless)) {
        try {
          const asked = loadLaunchPolicy(projectRoot, {
            ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
            ...(options.preset !== undefined ? { preset: options.preset } : {}),
            ...(next.kind === 'command' ? { command: next.command, ...(next.agent !== undefined ? { agent: next.agent } : {}) } : {}),
            ...(next.kind === 'shell' && next.agent !== undefined ? { agent: next.agent } : {}),
          }).consent
          if (asked.dropped && asked.fileHash !== null && asked.fileHash !== declinedConsent) {
            if (!(await askProjectConsent(asked, process.env.HOME))) declinedConsent = asked.fileHash
          }
        } catch { /* a policy that cannot be loaded is reported by the start below, in its own words */ }
      }
      current = await startSession(projectRoot, bubblewrap.path, next, network, { ...options, headless, workingDir: resolved.workingDir, ...(learnCollector !== null ? { learnCollector } : {}) })
      learnSessionStarted = true
      // The record keeps the rules this start is running, so status and the dashboard can say when the file has moved on.
      recordPolicyApplied(current.applied)
      // The control page starts only now that a session exists for it to
      // describe: the shell's first prompt (inside the spawn above) no
      // longer waits for the server module to load. A headless run never
      // starts one, and a restart reuses the page already running.
      panel ??= await startPanelOnce()
      // The dashboard acts on this session through a private socket in the state directory (session/control.ts). It is made
      // only now that the session has started: the launch above refuses an unsafe state directory first and creates nothing.
      if (panel !== null) {
        const socket = prepareControlDir() === null ? null : controlSocketPath(process.pid)
        if (socket !== null) await panel.listenControl(socket).catch(() => {})
      }
      if (pendingSignal !== null) {
        const early = pendingSignal
        pendingSignal = null
        stop(early)()
      }
      let breached = false
      // The aggregate disk warning and the overload guard share one status-visible field
      // (`meta.overload`, the LOAD column), so this loop is the one writer of it: each guard
      // reports its own state here, and the worst of the two is what is recorded. Without this,
      // the two guards would clear each other's warnings as each sees only its own level.
      let overloadWarning: { level: 'ok' | 'warning' | 'critical'; why: string; actsAt: number | null } = { level: 'ok', why: '', actsAt: null }
      let diskAggregateWarning: string | null = null
      const publishWarning = (): void => {
        if (overloadWarning.level !== 'ok') recordOverload(overloadWarning.level, overloadWarning.why, overloadWarning.actsAt)
        else if (diskAggregateWarning !== null) recordOverload('warning', diskAggregateWarning)
        else recordOverload('ok', '')
      }
      // The disk-growth registry publisher exists only when this session's disk cap is active:
      // a session with the cap off (`--max-disk 0`, or `"maxDisk": "0"`) neither publishes a
      // record nor is counted in any other session's aggregate. Its pid is this vajra process,
      // the outer pid the registry file is named for.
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
      // The kernel-limit hit line for this start, when its cgroup enforces a process limit: the
      // source is the developer's own limit when they set one, the built-in auto default otherwise.
      const startedSession = current
      const kernelHitText = (): string | null => {
        const applied = startedSession.cgroup?.limits.maxProcesses
        if (applied === undefined) return null
        return cgroupLimitHitText({ maxProcesses: applied, source: startedSession.resolvedLimits.maxProcesses !== null ? 'user' : 'built-in default' })
      }
      // The resolved limits are always watched: the disk cap is on by default (its baseline was
      // measured before the command started, in startSession), and the guard no-ops only when
      // the cap was turned off and no process limit was set. When the kernel already enforces
      // this start's process limit, the poller's own immediate process stop stands down (the two
      // count differently and disagree about what crossing means — see `pollingLimits`); the
      // kernel limit, its `pids.events` watcher and the overload guard bound processes instead.
      const testDiskPollMs = diskPollIntervalMs()
      const stopWatch = startGuardrails({
        rootPid: current.pid,
        limits: pollingLimits(current.resolvedLimits.limits, current.cgroup?.limits.maxProcesses),
        writableRoots: writableRootsFor(projectRoot),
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
            // Recorded and shown by `vajra status` like an overload warning, and printed only
            // where nothing is being drawn: a line over a full-screen agent's screen would land
            // in the middle of it and stay there.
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
            try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
            setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }, 3000).unref()
          }
        },
      })
      // Overload protection: on by default. It warns, then stops the heaviest branch, and only then the session.
      // The session's configured limits (user floor over the project file) are the base; a flag wins per field.
      const stopOverload = (options.overload?.enabled ?? current.overload.enabled) === false ? () => {} : startOverloadGuard({
        rootPid: current.pid,
        limits: {
          ...(current.overload.maxMemoryBytes !== undefined ? { maxMemoryBytes: current.overload.maxMemoryBytes } : {}),
          ...(current.overload.maxCpuCores !== undefined ? { maxCpuCores: current.overload.maxCpuCores } : {}),
          ...(current.overload.graceSeconds !== undefined ? { graceMs: current.overload.graceSeconds * 1000 } : {}),
          // A developer-raised process limit raises the overload guard's hard process threshold
          // with it: acting at the built-in 3000 against a session explicitly allowed more would
          // contradict the setting they raised. A lower limit leaves the threshold alone (the
          // kernel/polling limit binds first). The warning threshold stays as it is.
          ...(current.resolvedLimits.maxProcesses !== null ? { processesHard: Math.max(DEFAULT_LIMITS.processesHard, current.resolvedLimits.maxProcesses) } : {}),
          ...(options.overload?.limits ?? {}),
        },
        protectedPids: () => protectedChain(current?.pid ?? 0),
        onEvent: (event, text) => {
          currentActivityLog()?.note(text)
          // A line printed onto a terminal an agent is drawing on lands in the middle of its screen; the record, the
          // dashboard and `vajra status` carry the warning there. Where nothing is drawn (headless, a pipe) it is printed.
          if (headless || process.stderr.isTTY !== true || event.type === 'stop') process.stderr.write(displayLine(`vajra: ${text}`))
        },
        onLevel: (level, why, actsAt) => { overloadWarning = { level, why, actsAt }; publishWarning() },
        // The reason was already said by onEvent (printed, and recorded as a note): this only ends the session, as a limit does.
        onStop: () => {
          breached = true
          const pid = current?.pid ?? 0
          if (pid > 0) {
            try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
            setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }, 3000).unref()
          }
        },
      })
      const ended = await current.finished
      // The launch read the cgroup's `pids.events` at teardown (before removing it): a hit the
      // watcher's polls missed — a short session at the cap — is recorded and summarised here,
      // while the record is still open. The kernel limit never stopped this session by itself.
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
      // Names only on this line: a dropped flag's value may be a credential, and the line is
      // read on a terminal and possibly kept in a log.
      const droppedNote = ended.droppedFlags?.length ? ` without ${ended.droppedFlags.map(flag => displaySafe(flag)).join(', ')} (not carried over)` : ''
      if (next.kind === 'shell') {
        process.stderr.write(`vajra: rules changed, restarting the shell${droppedNote}\n`)
        next = { kind: 'shell', resume: ended.resume, ...(next.agent !== undefined ? { agent: next.agent } : {}), ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      } else {
        const known = agentOf(ended.command ?? [])
        process.stderr.write(`vajra: rules changed, restarting ${known ? `agent ${known}` : 'the command'}${known ? droppedNote : ''}\n`)
        next = { kind: 'command', command: ended.command ?? next.command, ...(ended.agent !== undefined ? { agent: ended.agent } : {}), ...(next.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }
      }
    }
  } finally {
    // Close the activity record (change events and the end mark). A no-op
    // when no record was started, and safe when tracing stopped above.
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
    process.removeListener('SIGHUP', onHangup)
    process.removeListener('SIGUSR2', onRestartRequest)
    if (parentWatch !== null) clearInterval(parentWatch)
    await network.close()
    if (panel !== null) {
      removePanelRecord(process.pid, panel.token)
      await panel.close()
    }
    // Every exit path, not only a restart: an agent that ended, was killed
    // mid-screen, or was stopped by SIGTERM/SIGHUP may have left the
    // alternate screen, a hidden cursor and raw mode behind, and Vajra's
    // own closing lines below must land on the restored terminal, not on
    // the dead agent's screen. On a plain shell exit this is a no-op
    // handful of bytes (and nothing at all when stdout is not a terminal).
    resetTerminal()
    // The confined command is gone: a policy file it wrote is moved aside now, while the developer is looking.
    if (noPolicy !== null) {
      try {
        const moved = rejectPlantedPolicy(projectRoot, { ownSession: true })
        if (moved !== null) process.stderr.write(moved)
        // Only a check that finished clears the marker. If the file could not be moved aside, or could not be judged,
        // the marker stays, so the next start here runs the check again and refuses, instead of loading a file the
        // confined command may have written.
        noPolicy.end()
      } catch (error) {
        process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    const finished = timingMeasure('activity-finish', () => finishActivity(lastCode))
    if (options.learnNetwork) for (const line of learnedReport(network.learned)) process.stderr.write(`${line}\n`)
    // The learning report comes after the planted-policy check above (a file the
    // command planted is already moved aside, so the proposal builds on the
    // developer's real policy) and never changes the exit code: the command's
    // result stays the command's, and a refused write is a loud warning.
    if (learnCollector !== null && learnSessionStarted) {
      try {
        await finishLearnRun(projectRoot, options, current?.request ?? request, learnCollector, current?.learnZones, current?.learnTracing === true)
      } catch (error) {
        process.stderr.write(`vajra: warning: LEARNING RUN (--learn): the end-of-run proposal failed (${error instanceof Error ? error.message : String(error)}); nothing was written\n`)
      }
    }
    // The summary is a notice, never part of the outcome: it reuses what
    // finishActivity computed, headless runs skip it unless --summary was
    // given, and any failure here is swallowed so the exit code is unchanged.
    try {
      if (finished !== null && (!headless || options.summary === true)) {
        for (const line of sessionSummaryLines(finished)) process.stderr.write(displayLine(line))
      }
    } catch { /* printing a summary must never delay or change the exit */ }
    timingMark('session-done')
  }
}

/**
 * What a `--learn-network` run saw: the exact hosts to put in a `network` allowlist so the same
 * program runs restricted next time. The list is a starting point to review, not a verdict: a host
 * needed only on a path the run did not exercise (an update, a login) is not in it.
 */
export function learnedReport(hosts: readonly string[]): string[] {
  if (hosts.length === 0) return ['vajra: network learning: the program made no connection through the proxy, so there is nothing to allow']
  // The proxy only ever records normalised DNS names, but the report is
  // printed verbatim, so each host is still made terminal-safe here: a
  // name that reached this list by any other route must not forge a line.
  const sorted = [...hosts].map(host => displaySafe(host)).sort()
  return [
    `vajra: network learning: ${sorted.length} host${sorted.length === 1 ? '' : 's'} used (review them; a path this run did not exercise is not listed):`,
    ...sorted.map(host => `  ${safe(host)}`),
    'vajra: to run restricted to exactly these, put this in the network key of .vajra.json:',
    `  "network": { "mode": "restricted", "allow": [${sorted.map(host => `"${safe(host)}"`).join(', ')}] }`,
  ]
}

/**
 * The end of a `--learn` run: turn the recorded attempts into proposed rights,
 * print them with their evidence, and write only what was asked for
 * (`--learn-write`, or a yes at a terminal). The base policy is the one that
 * actually ran — the file's object with any user-config floor merged in, or
 * the in-memory preset when there is no file — so writing the merged result
 * never silently drops rights the run relied on. `savePolicy` is the same
 * validate-before-keep path `vajra init` and the control page use, history
 * copy included, so `vajra undo` reverts a learned write like any other edit.
 */
async function finishLearnRun(projectRoot: string, options: SessionRunOptions, request: SessionRequest, collector: LearnCollector, zones: TraceZones | undefined, tracingActive: boolean): Promise<void> {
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
      ...(request.kind === 'command' ? { command: request.command, ...(request.agent !== undefined ? { agent: request.agent } : {}) } : {}),
      ...(request.kind === 'shell' && request.agent !== undefined ? { agent: request.agent } : {}),
    })
  } catch (error) {
    print([header, `vajra: warning: the policy that ran could not be resolved again (${error instanceof Error ? error.message : String(error)}), so nothing is proposed and nothing was written`, footer])
    return
  }
  const plain = (value: unknown): Record<string, unknown> | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  let base: Record<string, unknown> | null = plain(resolution.innerOverride)
  if (base === null && existsSync(join(projectRoot, POLICY_FILE))) {
    try { base = plain(JSON.parse(readFileSync(join(projectRoot, POLICY_FILE), 'utf-8')) as unknown) } catch { base = null }
  }
  if (base === null) base = presetPolicyObject(projectRoot, options.preset)
  let projectReal = projectRoot
  try { projectReal = realpathSync(projectRoot) } catch { /* the paths below are then spelled as given */ }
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
    process.stderr.write(`vajra: learning: wrote the proposed rights to ${POLICY_FILE} (the previous file is in policy history; vajra undo reverts it)\n`)
  } catch (error) {
    process.stderr.write(`vajra: warning: learning: the proposed rights were not written (${error instanceof Error ? error.message : String(error)}); ${POLICY_FILE} is unchanged\n`)
  }
}

/** `vajra`: the interactive shell, unchanged, with the same setup refusals (125) as `vajra run`. */
export async function runProtectedShell(options: SessionRunOptions = {}): Promise<void> {
  try {
    process.exitCode = await runSession({ kind: 'shell', resume: null, ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options)
  } catch (error) {
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 125
  }
}

/**
 * `vajra run` and the `vajra <agent>` sugar: one command confined to the project, with only the
 * state its own profile needs. The command's stdin, stdout, stderr and exit code are its own;
 * Vajra's messages go to stderr, and a setup refusal is 125 like the guard's.
 */
export async function runCommand(options: SessionRunOptions & { command: string[]; agent?: string }): Promise<number> {
  try {
    return await runSession({ kind: 'command', command: options.command, ...(options.agent !== undefined ? { agent: options.agent } : {}), ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}) }, options)
  } catch (error) {
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
    return 125
  }
}

/**
 * Start the session's activity record. The sources it can have depend on the mode: proxy decisions exist
 * only when the network is restricted or learning, and the before/after project comparison always does.
 * Recording never stops a session, so a failure here is one stderr line inside `getOrStartActivityLog`.
 */
function startRecording(projectRoot: string, request: SessionRequest, options: SessionRunOptions, resolution?: LaunchPolicyResolution): void {
  let policyLine = 'unknown'
  let network: 'open' | 'restricted' | 'learning' = 'open'
  let allowlistSize: number | null = null
  let named: string | null = null
  let walkScope: ReturnType<typeof changeScopeForPolicy>
  // Commands and file operations are real records only when the tracer is on; otherwise the lists are empty because nothing looked.
  const traceMode = traceModeFor(options, isHeadless(options.headless))
  try {
    const agent = request.kind === 'command' ? request.agent : undefined
    // The session's own resolution, when the caller has it: recording names the policy and
    // agent that are actually running, and resolving again would only re-read them.
    const loaded = resolution ?? loadLaunchPolicy(projectRoot, {
      ...(options.networkMode !== undefined ? { networkMode: options.networkMode } : {}),
      ...(options.preset !== undefined ? { preset: options.preset } : {}),
      ...(request.kind === 'command' ? { command: request.command } : {}),
      ...(agent !== undefined ? { agent } : {}),
    })
    policyLine = loaded.policy.fromFile ? '.vajra.json' : (options.preset ?? 'balanced')
    network = options.learnNetwork ? 'learning' : loaded.policy.network.mode === 'restricted' ? 'restricted' : 'open'
    allowlistSize = network === 'restricted' ? loaded.policy.network.effective.length : null
    if (loaded.chosen.length === 1) named = loaded.chosen[0]?.name ?? null
    // The baseline walk covers only what this session could write (see
    // activity/scope.ts); rights inside the project come only from the
    // policy file, and a user-config write grant inside it is refused at
    // launch, so the extra roots here are a belt-and-braces for a grant
    // spelled inside the project by any future path.
    const extraRoots: string[] = []
    for (const grant of loaded.grantWrite) {
      if (!isAbsolute(grant)) continue
      const rel = relative(projectRoot, grant)
      if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`)) extraRoots.push(rel.split(sep).join('/'))
    }
    walkScope = changeScopeForPolicy(loaded.policy, extraRoots)
  } catch {
    // The launch below reports a real policy problem properly; the record just says unknown.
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
