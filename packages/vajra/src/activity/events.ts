/**
 * What Vajra records about a running agent session, so a developer can tune their settings from what the
 * agent actually did: which commands it ran, which files it touched, which hosts it reached.
 *
 * One event per line in `events.jsonl` (JSON Lines), appended while the session runs and never read by
 * the confined process: the directory is under the developer's own state home, which the view hides.
 * Sources, each exact about what it sees and honest about what it does not:
 *  - `net`: the egress proxy sees every CONNECT in restricted and learning mode. In open mode there is no
 *    proxy, so a `note` says domains are not observed.
 *  - `exec` and `file`: the trace supervisor (seccomp user notification) when it is on.
 *  - `change`: the project's files compared before and after the session, which needs no kernel help.
 */

/** Where a path sits relative to the session: decides how a setting could change its handling. */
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
  /** The command line as the program saw it, secret-looking values redacted, bounded in count and length. */
  argv: string[]
  cwd?: string
}

export interface FileEvent {
  kind: 'file'
  t: number
  op: FileOp
  path: string
  /** The destination of a rename or the target of a symlink. */
  path2?: string
  pid?: number
  comm?: string
  zone: Zone
  /** False when the path does not exist in the confined view, so the attempt failed with ENOENT. */
  inView?: boolean
  /**
   * Vajra's policy evaluation of this attempt (see activity/file-denials.ts):
   * present only when the session's own policy would deny the operation.
   * This is an evaluation of the recorded attempt, not an observed kernel
   * verdict — the tracer cannot learn Landlock's answer.
   */
  denied?: { kind: 'hidden' | 'refused'; rule: string; fix: string }
}

export interface NetEvent {
  kind: 'net'
  t: number
  host: string
  port: number
  /** `allowed` is a tunnel that was established; `denied` is policy refusing it; `failed` is an allowed host that did not answer. */
  outcome: 'allowed' | 'denied' | 'failed'
  reason?: string
  /** On a `tally` event: how many times this target was seen in the whole session. */
  count?: number
  /** A tally closes the session's record of one repeated target; the first sighting was its own event. */
  tally?: boolean
}

/** A change in the project's files found by comparing the tree before and after the session. */
export interface ChangeEvent {
  kind: 'change'
  t: number
  op: 'created' | 'modified' | 'deleted'
  /** Relative to the project root. */
  path: string
}

/** A fact about the recording itself: a source that was off, a limit that was hit. */
export interface NoteEvent {
  kind: 'note'
  t: number
  text: string
}

export type ActivityEvent = ExecEvent | FileEvent | NetEvent | ChangeEvent | NoteEvent

/** Distributive omit: the event with `t` left for the log to stamp. */
export type NewActivityEvent = ActivityEvent extends infer E ? (E extends { t: number } ? Omit<E, 't'> & { t?: number } : never) : never

export interface SessionMeta {
  version: 1
  id: string
  /** The Vajra process that owns the session; it is running while the session is. */
  pid: number
  startedAt: number
  endedAt?: number
  exitCode?: number
  project: string
  /** The label naming this session (`--name`, else the derived `<agent-or-shell>@<folder>` at start); absent in older records, whose listings derive the default (see activity/name.ts). */
  name?: string
  /** `claude`, `opencode`, `codex`, or null when no single agent was chosen. */
  agent: string | null
  /** The one-line summary of the policy in force, as the startup status line says it. */
  policy: string
  network: 'open' | 'restricted' | 'learning'
  /** Which sources were recording, so a reader knows what an empty list means. */
  sources: { net: boolean; exec: boolean; files: boolean; changes: boolean }
  /** The directly started command's argv, secret-looking values redacted at write time; null for a shell, absent in older records. */
  command?: string[] | null
  /** Whether the session ran headless (no control page, no restart loop); absent in older records. */
  headless?: boolean
  /** How many hosts a restricted network allowed; null when not restricted, absent in older records. */
  allowlistSize?: number | null
  /** Field 22 of /proc/<pid>/stat for `pid` at start, so `vajra stop` can tell a reused pid from the session's own process; absent in older records. */
  procStartTime?: string
  /** A hash of the policy file the session is running (`none` with no file), moved forward by a live network edit or a restart; `vajra status` and the dashboard compare it to the file now. Absent in older records. */
  policyHash?: string
  /** The worst overload level now (`warning` or `critical`) and why; absent while the session is fine. */
  overload?: { level: 'warning' | 'critical'; why: string; /** Epoch ms when the guard will next act, when known. */ actsAt?: number }
  /**
   * Whether kernel (cgroup2) limits are active for this session, and how that was decided: an
   * automatic discovery, a named `--cgroup-dir`, or off (`--no-cgroup`). Absent in older records.
   * `vajra status` reads this, so a record is judged defensively there like every other field.
   */
  cgroup?: {
    mode: 'auto' | 'explicit' | 'off'
    active: boolean
    /** Host path of the session cgroup, when active. */
    path?: string
    /** The parent it was created under (the named one, or the auto-discovered one). */
    parentDir?: string
    /** Why kernel limits are not active, one line, when inactive. */
    reason?: string
    /** The `pids.max` applied, when active and a process limit is enforced. */
    maxProcesses?: number
  }
}

const MAX_ARGS = 64
const MAX_ARG_LENGTH = 512

// Values after these names are replaced. Best effort: the log is private to the developer, and this is
// about not printing a token to the terminal or into a pasted report, not about hiding it from the owner.
const SECRET_NAME = /(?:token|secret|passw(?:or)?d|passwd|api[-_]?key|apikey|authorization|credential|bearer|cookie)/i

// A credential inside a larger argument: a settings JSON (`{"env":{"MY_TOKEN":"abc"}}`), a Codex `-c key=value` override, a header
// such as `X-Auth-Token: abc`, or a token of a known provider shape anywhere in the word. The whole-argument rules in redactArgv
// only see a word that starts with the name, so these were printed whole. Runs of name characters are bounded so one very long
// word costs linear time. A plain number or boolean after the name (`max_tokens=4096`) is not a secret and is left readable.
const EMBEDDED_PAIR = /((?:token|secret|passw(?:or)?d|passwd|api[-_]?key|apikey|access[-_]?key|private[-_]?key|authorization|credential|bearer|cookie)[A-Za-z0-9_.-]{0,64}["']?\s{0,8}[:=]\s{0,8})("[^"]*"|'[^']*'|[^\s"',}\]]+)/gi
const KEY_SHAPE = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pos]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g

/** Redact secret-looking values embedded in a longer piece of text (a note, a name), leaving the rest readable. */
export function redactEmbeddedSecrets(text: string): string {
  return redactEmbedded(text)
}

function redactEmbedded(arg: string): string {
  return arg
    .replace(EMBEDDED_PAIR, (whole, name: string, value: string) => /^["']?(?:\d+|true|false|null)["']?$/i.test(value) ? whole : `${name}<redacted>`)
    .replace(KEY_SHAPE, '<redacted>')
}

/** Redact the values of secret-looking arguments and bound the argv. */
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
    // `--token=abc`, `TOKEN=abc`, `-H Authorization: Bearer abc`, `Authorization: Bearer abc`.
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
