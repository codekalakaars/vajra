import { startTraceSupervisor, closeFd, type TraceSupervisor } from '@codekalakaars/vajra-sandbox'
import { redactArgv, type FileOp, type Zone } from './events.js'
import { createFileDenialEvaluator, DeniedTracker, MAX_DISTINCT_DENIED, type DenialSnapshot } from './file-denials.js'
import { getOrStartActivityLog, currentActivityLog, type SessionInit } from './session.js'

// Without a log, events are dropped but the supervisor still runs: the inner guard is waiting for its handshake, and a trace nobody records is still a session that starts.
export interface TraceZones {
  project: string
  home: string
  agentState: readonly string[]
  toolCache: readonly string[]
  granted: readonly string[]
  grantRead?: readonly string[]
  grantWrite?: readonly string[]
  policyRead?: readonly string[]
  policyWrite?: readonly string[]
  denials?: DenialSnapshot
}

const SYSTEM_PREFIXES = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/proc', '/sys', '/dev', '/tmp']

function underOrEqual(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

export function classifyZone(path: string, zones: TraceZones): Zone {
  if (underOrEqual(path, zones.project)) return 'project'
  if (zones.agentState.some(root => underOrEqual(path, root))) return 'agent-state'
  if (zones.toolCache.some(root => underOrEqual(path, root))) return 'tool-cache'
  if (zones.granted.some(root => underOrEqual(path, root))) return 'granted'
  // The home check comes before the /tmp system prefix: a throwaway or real home under /tmp is still the developer's home, not a system path.
  if (underOrEqual(path, zones.home)) return 'outside'
  if (SYSTEM_PREFIXES.some(root => underOrEqual(path, root))) return 'system'
  return 'outside'
}

const FILE_OPS: readonly FileOp[] = ['read', 'write', 'create', 'delete', 'rename', 'mkdir', 'rmdir', 'symlink', 'truncate']

export interface TraceHandle {
  stop: () => Promise<void>
}

export interface StartTracingOptions {
  socketFd: number
  traceReads?: boolean
  execOnly?: boolean
  zones: TraceZones
  init: SessionInit
  onFatal?: (text: string) => void
  onFileEvent?: (event: { op: string; path: string; path2?: string; inView?: boolean }) => void
  onExecEvent?: (event: { argv: string[]; cwd?: string }) => void
}

interface DenialState {
  tracker: DeniedTracker
  noted: boolean
}

export function startTracing(options: StartTracingOptions): TraceHandle | null {
  const log = currentActivityLog() ?? getOrStartActivityLog(options.init)
  const denials: DenialState | null = options.zones.denials === undefined
    ? null
    : { tracker: new DeniedTracker(createFileDenialEvaluator(options.zones.denials)), noted: false }
  let handle: TraceSupervisor
  try {
    handle = startTraceSupervisor(options.socketFd, { traceReads: options.traceReads ?? false, execOnly: options.execOnly ?? false }, json => {
      // The supervisor callback must never throw into it: an escaping exception can take the process down, and recording must never stop a session.
      try {
        record(json, options, log !== null ? log : null, denials)
      } catch {   }
    })
  } catch (error) {
    closeFd(options.socketFd)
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
