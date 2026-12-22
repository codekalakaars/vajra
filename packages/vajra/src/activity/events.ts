export type Zone = 'project' | 'agent-state' | 'tool-cache' | 'granted' | 'system' | 'outside'

export type FileOp =
  | 'read'
  | 'write'
  | 'create'
  | 'delete'
  | 'rename'
  | 'mkdir'
  | 'rmdir'
  | 'symlink'
  | 'truncate'

export interface ExecEvent {
  kind: 'exec'
  t: number
  pid: number
  ppid?: number
  argv: string[]
  cwd?: string
}

export interface FileEvent {
  kind: 'file'
  t: number
  op: FileOp
  path: string
  path2?: string
  pid?: number
  comm?: string
  zone: Zone
  inView?: boolean
  denied?: { kind: 'hidden' | 'refused'; rule: string; fix: string }
}

export interface NetEvent {
  kind: 'net'
  t: number
  host: string
  port: number
  outcome: 'allowed' | 'denied' | 'failed'
  reason?: string
  count?: number
  tally?: boolean
  // Totals for the session so far, on a tally only. Absent in records made before they were counted.
  sent?: number
  received?: number
}

export interface ChangeEvent {
  kind: 'change'
  t: number
  op: 'created' | 'modified' | 'deleted'
  path: string
}

export interface NoteEvent {
  kind: 'note'
  t: number
  text: string
}

export type ActivityEvent = ExecEvent | FileEvent | NetEvent | ChangeEvent | NoteEvent

export type NewActivityEvent = ActivityEvent extends infer E ? (E extends { t: number } ? Omit<E, 't'> & { t?: number } : never) : never

export interface SessionMeta {
  version: 1
  id: string
  pid: number
  startedAt: number
  endedAt?: number
  exitCode?: number
  project: string
  name?: string
  agent: string | null
  policy: string
  network: 'open' | 'restricted' | 'learning'
  sources: { net: boolean; exec: boolean; files: boolean; changes: boolean }
  command?: string[] | null
  headless?: boolean
  allowlistSize?: number | null
  procStartTime?: string
  policyHash?: string
  // A helper request is waiting for the developer's answer in the dashboard.
  helperWaiting?: true
  overload?: { level: 'warning' | 'critical'; why: string;   actsAt?: number }
  cgroup?: {
    mode: 'auto' | 'explicit' | 'off'
    active: boolean
    path?: string
    parentDir?: string
    reason?: string
    maxProcesses?: number
  }
}

const MAX_ARGS = 64
const MAX_ARG_LENGTH = 512

const SECRET_NAME = /(?:token|secret|passw(?:or)?d|passwd|api[-_]?key|apikey|authorization|credential|bearer|cookie)/i

// Credentials hide inside larger arguments (settings JSON, `-c key=value`, headers, provider-shaped tokens), where whole-argument rules see only a word starting with the name.
// Name runs are bounded so one very long word costs linear time; plain numbers/booleans (max_tokens=4096) are not secrets and stay readable.
const EMBEDDED_PAIR = /((?:token|secret|passw(?:or)?d|passwd|api[-_]?key|apikey|access[-_]?key|private[-_]?key|authorization|credential|bearer|cookie)[A-Za-z0-9_.-]{0,64}["']?\s{0,8}[:=]\s{0,8})("[^"]*"|'[^']*'|[^\s"',}\]]+)/gi
const KEY_SHAPE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pos]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g

export function redactEmbeddedSecrets(text: string): string {
  return redactEmbedded(text)
}

function redactEmbedded(arg: string): string {
  return arg
    .replace(EMBEDDED_PAIR, (whole, name: string, value: string) => /^["']?(?:\d+|true|false|null)["']?$/i.test(value) ? whole : `${name}<redacted>`)
    .replace(KEY_SHAPE, '<redacted>')
}

export function redactArgv(argv: readonly string[]): string[] {
  const out: string[] = []
  let redactNext = false
  for (const raw of argv.slice(0, MAX_ARGS)) {
    let arg = raw.length > MAX_ARG_LENGTH ? `${raw.slice(0, MAX_ARG_LENGTH)}…` : raw
    if (redactNext) {
      out.push('<redacted>')
      redactNext = false
      continue
    }
    const assignment = /^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$/s.exec(arg)
    if (assignment !== null && SECRET_NAME.test(assignment[1] ?? '')) arg = `${assignment[1]}=<redacted>`
    else if (/^-{1,2}[A-Za-z0-9_-]+$/.test(arg) && SECRET_NAME.test(arg)) redactNext = true
    else if (/(?:authorization|cookie)\s*:/i.test(arg)) arg = arg.replace(/(:\s*)(?:bearer\s+|basic\s+|token\s+)?.*$/is, '$1<redacted>')
    else if (/^bearer\s+\S+/i.test(arg)) arg = 'Bearer <redacted>'
    else if (/:\/\/[^/\s:@]+:[^/\s@]+@/.test(arg)) arg = arg.replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/g, '$1<redacted>@')
    out.push(redactEmbedded(arg))
  }
  if (argv.length > MAX_ARGS) out.push(`…(${argv.length - MAX_ARGS} more)`)
  return out
}
