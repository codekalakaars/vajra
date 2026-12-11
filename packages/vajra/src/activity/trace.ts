import { startTraceSupervisor, closeFd, type TraceSupervisor } from '@codekalakaars/vajra-sandbox'
import { redactArgv, type FileOp, type Zone } from './events.js'
import { createFileDenialEvaluator, DeniedTracker, MAX_DISTINCT_DENIED, type DenialSnapshot } from './file-denials.js'
import { getOrStartActivityLog, currentActivityLog, type SessionInit } from './session.js'

/**
 * The TypeScript half of seccomp trace recording. The Rust supervisor delivers
 * raw JSON (argv not yet redacted, no zone yet); this side classifies each path
 * against the session's known places, redacts argv, and appends to the
 * session's ActivityLog. Without a log (recording directory unusable, or the
 * session already finished) events are dropped, but the supervisor still runs:
 * the inner guard is waiting for its handshake, and a trace nobody records is
 * still a session that starts.
 */
export interface TraceZones {
  project: string
  /** The developer's home: a path there that no grant named is outside the session's world. */
  home: string
  agentState: readonly string[]
  toolCache: readonly string[]
  granted: readonly string[]
  /** `--learn`: the user grants split by right, so a write attempt at a read-only grant is still learned. */
  grantRead?: readonly string[]
  grantWrite?: readonly string[]
  /** `--learn`: the launch's own policy grants (system/toolchain/runtime paths), split by right. */
  policyRead?: readonly string[]
  policyWrite?: readonly string[]
  /**
   * The launch snapshot the file-denial evaluation judges attempts from
   * (see file-denials.ts). Absent: attempts are recorded without a verdict.
   */
  denials?: DenialSnapshot
}

const SYSTEM_PREFIXES = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/proc', '/sys', '/dev', '/tmp']

function underOrEqual(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

/** Where a path sits for this session: the first known place that contains it wins. */
export function classifyZone(path: string, zones: TraceZones): Zone {
  if (underOrEqual(path, zones.project)) return 'project'
  if (zones.agentState.some(root => underOrEqual(path, root))) return 'agent-state'
  if (zones.toolCache.some(root => underOrEqual(path, root))) return 'tool-cache'
  if (zones.granted.some(root => underOrEqual(path, root))) return 'granted'
  // Before the /tmp system prefix: a throwaway or real home under /tmp is
  // still the developer's home, and an ungranted path there is an attempt
  // outside the session, not a system path.
  if (underOrEqual(path, zones.home)) return 'outside'
  if (SYSTEM_PREFIXES.some(root => underOrEqual(path, root))) return 'system'
  return 'outside'
}

const FILE_OPS: readonly FileOp[] = ['read', 'write', 'create', 'delete', 'rename', 'mkdir', 'rmdir', 'symlink', 'truncate']

export interface TraceHandle {
  /** Stop the supervisor and let its queued events reach the log before returning. */
  stop: () => Promise<void>
}

export interface StartTracingOptions {
  /** The outer end of the trace socketpair, from `prepareLaunch`. */
  socketFd: number
  traceReads?: boolean
  /** Exec-only: record commands and no file operations (the cheap default). */
  execOnly?: boolean
  zones: TraceZones
  /** Meta for the log `getOrStartActivityLog` may create; ignored when one is already running. */
  init: SessionInit
  /** The supervisor gave up mid-session. Pending calls fail with ENOSYS, so end the session. */
  onFatal?: (text: string) => void
  /**
   * `--learn`: a file/exec event sink that runs even when no activity log could
   * be started (the log is a record; learning is the run's whole purpose, so it
   * must not depend on the record's directory being usable).
   */
  onFileEvent?: (event: { op: string; path: string; path2?: string; inView?: boolean }) => void
  onExecEvent?: (event: { argv: string[]; cwd?: string }) => void
}

interface DenialState {
  tracker: DeniedTracker
  /** The cap note has been written to the record. */
  noted: boolean
}

/** Start recording exec and file events for one confined launch. */
export function startTracing(options: StartTracingOptions): TraceHandle | null {
  const log = currentActivityLog() ?? getOrStartActivityLog(options.init)
  // The policy evaluation of each traced attempt (file-denials.ts): computed
  // here, from the launch snapshot, never printed while the agent runs —
  // the verdict lands only in the record, like every other recorded event.
  const denials: DenialState | null = options.zones.denials === undefined
    ? null
    : { tracker: new DeniedTracker(createFileDenialEvaluator(options.zones.denials)), noted: false }
  let handle: TraceSupervisor
  try {
    handle = startTraceSupervisor(options.socketFd, { traceReads: options.traceReads ?? false, execOnly: options.execOnly ?? false }, json => {
      // The supervisor's callback is fatal-strategy: an exception escaping
      // into it can take the process down, and recording must never do that.
      try {
        record(json, options, log !== null ? log : null, denials)
      } catch { /* a malformed event is dropped, never fatal */ }
    })
  } catch (error) {
    // Close our end so a guard waiting on the handshake fails fast and runs untraced.
    closeFd(options.socketFd)
    // The record was started claiming this source; take the claim back, since nothing will be recorded.
    log?.setSources({ exec: false, files: false })
    process.stderr.write(`vajra: tracing could not start (${error instanceof Error ? error.message : String(error)}); continuing without tracing\n`)
    return null
  }
  let stopped = false
  return {
    stop: async () => {
      if (stopped) return
      stopped = true
      handle.stop()
      // Events the supervisor already queued are delivered on this thread's
      // next turns; give them two turns to land before the caller ends the log.
      await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => setImmediate(resolve))
    },
  }
}

function record(json: string, options: StartTracingOptions, log: ReturnType<typeof currentActivityLog>, denials: DenialState | null): void {
  let event: unknown
  try { event = JSON.parse(json) as unknown } catch { return }
  if (typeof event !== 'object' || event === null) return
  const raw = event as Record<string, unknown>
  if (raw.kind === '__fatal') {
    const text = typeof raw.text === 'string' ? raw.text : 'the trace supervisor stopped'
    log?.note(`tracing stopped: ${text}; the session is being ended`)
    options.onFatal?.(text)
    return
  }
  if (raw.kind === 'note') {
    if (log !== null && typeof raw.text === 'string') {
      // The guard could not install the filter (an old kernel, a refused
      // handshake): the session runs untraced (the guard already said so on
      // stderr), and the record must not claim a source that never recorded.
      if (raw.text.startsWith('tracing could not start')) log.setSources({ exec: false, files: false })
      log.note(raw.text)
    }
    return
  }
  if (raw.kind === 'exec') {
    if (!Array.isArray(raw.argv) || !raw.argv.every(word => typeof word === 'string')) return
    const pid = raw.pid
    if (typeof pid !== 'number') return
    const argv = redactArgv(raw.argv as string[])
    options.onExecEvent?.({ argv, ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}) })
    log?.append({
      kind: 'exec',
      pid,
      ...(typeof raw.ppid === 'number' ? { ppid: raw.ppid } : {}),
      argv,
      ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    })
    return
  }
  if (raw.kind === 'file') {
    const op = raw.op
    if (typeof op !== 'string' || !(FILE_OPS as readonly string[]).includes(op)) return
    if (typeof raw.path !== 'string' || raw.path === '') return
    const pid = typeof raw.pid === 'number' ? raw.pid : undefined
    const inView = typeof raw.inView === 'boolean' ? raw.inView : undefined
    const path2 = typeof raw.path2 === 'string' ? raw.path2 : undefined
    options.onFileEvent?.({
      op,
      path: raw.path,
      ...(path2 !== undefined ? { path2 } : {}),
      ...(inView !== undefined ? { inView } : {}),
    })
    const denied = denials === null
      ? null
      : denials.tracker.verdict(raw.path, op as FileOp, path2, inView)
    if (denials !== null && denials.tracker.capped && !denials.noted) {
      // Past the cap the record keeps the plain attempts and says plainly
      // that their verdicts stopped being marked, once, in the record.
      denials.noted = true
      log?.note(`file-denial verdicts reached the cap of ${MAX_DISTINCT_DENIED} distinct denied paths; later denied attempts are recorded without a policy verdict`)
    }
    log?.append({
      kind: 'file',
      op: op as FileOp,
      path: raw.path,
      ...(path2 !== undefined ? { path2 } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(typeof raw.comm === 'string' && raw.comm !== '' ? { comm: raw.comm } : {}),
      zone: classifyZone(raw.path, options.zones),
      ...(inView !== undefined ? { inView } : {}),
      ...(denied !== null ? { denied } : {}),
    })
  }
}
