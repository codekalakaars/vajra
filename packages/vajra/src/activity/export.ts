import { chmodSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changesBetween, loadBaseline, snapshotForBaseline } from './changes.js'
import { redactArgv, type ActivityEvent } from './events.js'
import { findSession, readEvents, type StoredSession } from './log.js'
import { safe } from './sanitize.js'
import { sessionDisplayName } from './name.js'
import { deniedFileAttempts, summarize, type Summary } from './summary.js'

/**
 * A shareable export of one recorded session (`vajra activity export`).
 *
 * The record is private (mode 0600 under the state home); an export is made to
 * be attached to a pull request or sent to a reviewer, so it leaves that
 * protection. Two consequences shape the code below:
 *
 * - Every recorded string is untrusted. The agent chose its file names, host
 *   names and command lines, and the log could also have been hand-edited, so
 *   malformed events are skipped and nothing reaches the output unexamined.
 * - Command lines are redacted again with `redactArgv`, the same redaction
 *   the trace recorder applies before storing them. Re-running it is
 *   idempotent on an already-redacted record, and it means a secret that
 *   reached an older or hand-edited log still cannot leak into a report the
 *   developer is about to share more widely than the record itself.
 *
 * Markdown output escapes recorded text (see `mdInline` and the fenced
 * command block) so a hostile name cannot break out of a table cell, forge a
 * heading, or inject HTML/link markup into the rendered report. JSON output
 * carries the exact stored strings, escaped by JSON itself, and documents
 * that consumers must treat them as untrusted text.
 */

export type ExportFormat = 'md' | 'json'

interface LoadedExport {
  session: StoredSession
  /** Events after validation and argv redaction: the only events a report may quote. */
  events: ActivityEvent[]
  summary: Summary
  /** True when the project changes were computed now against the stored baseline rather than read from the log. */
  live: boolean
}

/**
 * Keep only events shaped the way `summarize` expects. The log is private and
 * written by Vajra alone, but a torn or hand-edited line must not crash — or
 * smuggle a non-string into — an export, so a malformed event is skipped
 * rather than summarised. (The same guard the control page applies.)
 */
function usableEvents(events: readonly ActivityEvent[]): ActivityEvent[] {
  const out: ActivityEvent[] = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.kind === 'exec' && Array.isArray(event.argv) && event.argv.every(arg => typeof arg === 'string')) out.push(event)
    else if (event.kind === 'net' && typeof event.host === 'string' && typeof event.port === 'number') out.push(event)
    else if (event.kind === 'change' && typeof event.path === 'string' && (event.op === 'created' || event.op === 'modified' || event.op === 'deleted')) out.push(event)
    else if (event.kind === 'note' && typeof event.text === 'string') out.push(event)
    else if (event.kind === 'file' && typeof event.path === 'string' && typeof event.op === 'string' && typeof event.zone === 'string') out.push(event)
  }
  return out
}

/**
 * Load one session by id, unique prefix or `last` — exactly as `show` does,
 * including computing a still-running or never-finished session's project
 * changes now against its stored baseline — with command lines redacted.
 * Throws the same errors `findSession` throws for an unknown or ambiguous
 * selector; the caller turns those into exit 1.
 */
export function loadForExport(selector: string, root?: string): LoadedExport {
  const session = root === undefined ? findSession(selector) : findSession(selector, root)
  const events = usableEvents(readEvents(session.dir))
  let live = false
  if (session.meta.sources.changes && !events.some(event => event.kind === 'change')) {
    const baseline = loadBaseline(join(session.dir, 'baseline.json'))
    if (baseline !== null && (session.running || session.meta.endedAt === undefined)) {
      live = true
      for (const change of changesBetween(baseline, snapshotForBaseline(session.meta.project, baseline))) {
        events.push({ kind: 'change', t: Date.now(), op: change.op, path: change.path })
      }
    }
  }
  const redacted = events.map(event => (event.kind === 'exec' ? { ...event, argv: redactArgv(event.argv) } : event))
  return { session, events: redacted, summary: summarize(redacted), live }
}

/** Where the stored policy line came from: a file, an in-memory preset, or not known. */
export function policySource(policy: string): 'file' | 'preset' | 'unknown' {
  // The launch code stores exactly these spellings (see cli/shell.ts): the
  // file name, a preset name, or `unknown` when the line could not be made.
  if (policy === 'balanced' || policy === 'review') return 'preset'
  if (policy === '.vajra.json' || policy.endsWith('.vajra.json') || policy.includes('/')) return 'file'
  return 'unknown'
}

function iso(ms: number | undefined): string | null {
  return ms !== undefined && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** `65_000` → `1m 5s`; a sub-second session keeps its milliseconds rather than rounding to nothing. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms))
  if (total < 1000) return `${total}ms`
  const seconds = Math.floor(total / 1000)
  const parts: string[] = []
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (rest > 0 || parts.length === 0) parts.push(`${rest}s`)
  return parts.join(' ')
}

/**
 * Recorded text made safe to render as Markdown: a table cell, a list item,
 * or a heading can no longer be broken out of, and no HTML or link markup can
 * be injected by a file or host name.
 *
 * `safe()` (sanitize.ts) runs first, so control characters — newlines and ESC
 * among them — become visible `\xNN` text and can forge neither a new line
 * nor a terminal escape. Backslashes are then escaped before the characters
 * that gain a backslash here, so an original `\|` stays a literal backslash
 * plus a literal pipe in the render instead of escaping the escape. Pipes
 * (table cells), backticks (code spans) and brackets (links) are escaped, and
 * `&`, `<` and `>` become entities, so embedded markup renders as text.
 */
export function mdInline(value: unknown): string {
  return safe(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Distinct redacted command lines in a fenced block. A fence is only broken
 * by a run of backticks at least as long as itself, so the fence is made one
 * longer than the longest backtick run any line holds; newlines and controls
 * are already `\xNN` text via `safe`, so no line can close the fence early by
 * starting one.
 */
function commandBlock(lines: readonly string[]): string[] {
  let longest = 0
  for (const line of lines) for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [fence, ...lines.map(line => safe(line)), fence]
}

interface ExportSession {
  id: string
  /** The stored name, else the derived default for an older record, else null. JSON carries it exact (escaped by JSON); Markdown escapes it like every recorded string. */
  name: string | null
  agent: string | null
  /** The launch command, redacted again here; null for a plain shell or a record made before commands were kept. */
  command: string[] | null
  project: string
  startedAt: string | null
  endedAt: string | null
  durationMs: number
  exitCode: number | null
  running: boolean
  policy: string
  policySource: 'file' | 'preset' | 'unknown'
  network: string
  sources: StoredSession['meta']['sources']
  liveChanges: boolean
}

/** The stable JSON shape. Keys are documented in docs/activity.md; add keys, never remove or rename them. */
export function exportObject(loaded: LoadedExport, now = Date.now()): Record<string, unknown> {
  const { session, summary, live } = loaded
  const meta = session.meta
  const end = meta.endedAt ?? now
  const hosts = summary.hosts
  return {
    version: 1,
    session: {
      id: meta.id,
      name: sessionDisplayName(meta),
      agent: meta.agent,
      command: Array.isArray(meta.command) ? redactArgv(meta.command) : null,
      project: meta.project,
      startedAt: iso(meta.startedAt),
      endedAt: iso(meta.endedAt),
      durationMs: Math.max(0, Math.round(end - meta.startedAt)),
      exitCode: meta.exitCode ?? null,
      running: session.running,
      policy: meta.policy,
      policySource: policySource(meta.policy),
      network: meta.network,
      sources: { ...meta.sources },
      liveChanges: live,
    } satisfies ExportSession,
    filesChanged: {
      created: [...summary.changes.created],
      modified: [...summary.changes.modified],
      deleted: [...summary.changes.deleted],
    },
    hosts: {
      reached: hosts.filter(host => host.allowed > 0),
      refused: hosts.filter(host => host.denied > 0),
      failed: hosts.filter(host => host.failed > 0),
    },
    // Commands and file operations exist only for a session recorded with
    // --trace; null (not an empty list) says "not looked", so an empty trace
    // and no trace at all can never be confused.
    commands: meta.sources.exec ? { total: summary.commands.total, programs: summary.commands.programs, lines: [...summary.commands.lines] } : null,
    fileOperations: meta.sources.files ? summary.attempts : null,
    notes: [...summary.notes],
  }
}

function renderMarkdown(loaded: LoadedExport, now = Date.now()): string {
  const { session, events, summary, live } = loaded
  const meta = session.meta
  const end = meta.endedAt ?? now
  const durationMs = Math.max(0, Math.round(end - meta.startedAt))
  const source = policySource(meta.policy)
  const yesNo = (on: boolean) => (on ? 'yes' : 'no')
  const lines: string[] = []

  lines.push(`# Vajra session ${mdInline(meta.id)}`, '')
  lines.push('| Field | Value |', '| --- | --- |')
  lines.push(`| Session | ${mdInline(meta.id)} |`)
  lines.push(`| Name | ${mdInline(sessionDisplayName(meta) ?? '-')} |`)
  lines.push(`| Agent | ${mdInline(meta.agent ?? 'none recorded')} |`)
  // Records made before the launch command was kept have no field at all; null means a plain shell.
  const command = meta.command === undefined ? 'not recorded' : meta.command === null ? 'a shell (vajra with no command)' : redactArgv(meta.command).join(' ')
  lines.push(`| Command | ${mdInline(command)} |`)
  lines.push(`| Project | ${mdInline(meta.project)} |`)
  lines.push(`| Started | ${mdInline(iso(meta.startedAt) ?? 'not recorded')} |`)
  lines.push(`| Ended | ${mdInline(iso(meta.endedAt) ?? (session.running ? 'still running' : 'not recorded (interrupted)'))} |`)
  lines.push(`| Duration | ${formatDuration(durationMs)}${meta.endedAt === undefined ? ' (so far)' : ''} |`)
  lines.push(`| Exit code | ${meta.exitCode === undefined ? 'not recorded' : meta.exitCode} |`)
  lines.push(`| Policy | ${mdInline(meta.policy)}${source === 'unknown' ? '' : ` (${source})`} |`)
  lines.push(`| Network | ${mdInline(meta.network)} |`)
  lines.push(`| Recorded | hosts ${yesNo(meta.sources.net)}; commands ${yesNo(meta.sources.exec)}; file operations ${yesNo(meta.sources.files)}; project changes ${yesNo(meta.sources.changes)} |`)
  lines.push('')

  const { created, modified, deleted } = summary.changes
  const changeCount = created.length + modified.length + deleted.length
  lines.push(`## Files changed (${changeCount})`, '')
  if (changeCount === 0) {
    lines.push('No files changed were recorded.', '')
  } else {
    lines.push(`${changeCount} file${changeCount === 1 ? '' : 's'} changed: ${created.length} created, ${modified.length} modified, ${deleted.length} deleted${live ? ' (computed now; the session has not ended)' : ''}.`, '')
    lines.push('| Change | Path |', '| --- | --- |')
    for (const path of created) lines.push(`| created | ${mdInline(path)} |`)
    for (const path of modified) lines.push(`| modified | ${mdInline(path)} |`)
    for (const path of deleted) lines.push(`| deleted | ${mdInline(path)} |`)
    lines.push('')
  }

  const reached = summary.hosts.filter(host => host.allowed > 0)
  const refused = summary.hosts.filter(host => host.denied > 0)
  const failed = summary.hosts.filter(host => host.failed > 0)
  lines.push(`## Hosts reached (${reached.length})`, '')
  if (reached.length === 0) {
    lines.push(meta.sources.net ? 'No hosts were reached.' : 'Hosts were not recorded for this session (no proxy was in the way).', '')
  } else {
    const total = reached.reduce((sum, host) => sum + host.allowed, 0)
    lines.push(`${reached.length} host${reached.length === 1 ? '' : 's'} reached, ${total} connection${total === 1 ? '' : 's'} allowed.`, '')
    lines.push('| Host | Port | Allowed | Denied | Failed |', '| --- | --- | --- | --- | --- |')
    for (const host of reached) lines.push(`| ${mdInline(host.host)} | ${host.port} | ${host.allowed} | ${host.denied} | ${host.failed} |`)
    lines.push('')
  }

  lines.push(`## Hosts refused (${refused.length})`, '')
  if (refused.length === 0) {
    lines.push('No hosts were refused.', '')
  } else {
    const total = refused.reduce((sum, host) => sum + host.denied, 0)
    lines.push(`${refused.length} host${refused.length === 1 ? '' : 's'} refused, ${total} connection${total === 1 ? '' : 's'} denied.`, '')
    lines.push('| Host | Port | Denied | Allowed | Failed |', '| --- | --- | --- | --- | --- |')
    for (const host of refused) lines.push(`| ${mdInline(host.host)} | ${host.port} | ${host.denied} | ${host.allowed} | ${host.failed} |`)
    lines.push('')
  }

  if (failed.length > 0) {
    lines.push(`### Hosts that failed to answer (${failed.length})`, '')
    lines.push('| Host | Port | Failed |', '| --- | --- | --- |')
    for (const host of failed) lines.push(`| ${mdInline(host.host)} | ${host.port} | ${host.failed} |`)
    lines.push('')
  }

  // Commands and file operations are sections only for a session recorded
  // with --trace: their absence means the tracer was off, not that the
  // agent did nothing, and the Recorded row above says which it was.
  if (meta.sources.exec) {
    lines.push(`## Commands run (${summary.commands.total})`, '')
    if (summary.commands.lines.length === 0) {
      lines.push('No commands were recorded.', '')
    } else {
      lines.push(`${summary.commands.lines.length} distinct command line${summary.commands.lines.length === 1 ? '' : 's'}; secret-looking values are redacted.`, '')
      if (summary.commands.programs.length > 0) {
        lines.push('| Program | Times |', '| --- | --- |')
        for (const program of summary.commands.programs) lines.push(`| ${mdInline(program.name)} | ${program.count} |`)
        lines.push('')
      }
      lines.push(...commandBlock(summary.commands.lines), '')
    }
  }

  if (meta.sources.files) {
    const operations = events.filter(event => event.kind === 'file')
    lines.push(`## File operations (${operations.length})`, '')
    if (operations.length === 0) {
      lines.push('No file operations were recorded.', '')
    } else {
      lines.push('| Time | Operation | Path | Destination | Zone | In view | Policy evaluation |', '| --- | --- | --- | --- | --- | --- | --- |')
      for (const event of operations) {
        if (event.kind !== 'file') continue
        const time = typeof event.t === 'number' && Number.isFinite(event.t) ? new Date(event.t).toISOString() : ''
        const inView = event.inView === false ? 'no' : event.inView === true ? 'yes' : '—'
        const verdict = event.denied ? `denied: ${event.denied.kind}` : '—'
        lines.push(`| ${mdInline(time)} | ${mdInline(event.op)} | ${mdInline(event.path)} | ${mdInline(event.path2 ?? '')} | ${mdInline(event.zone)} | ${inView} | ${mdInline(verdict)} |`)
      }
      lines.push('')
    }
    // The grouped denials, with the deciding rule and fix for each path,
    // named as Vajra's policy evaluation: the kernel's verdict is not
    // observed (see docs/activity-trace.md).
    const denied = deniedFileAttempts(summary)
    if (meta.sources.files && denied.length > 0) {
      lines.push(`## File attempts denied by policy evaluation (${denied.length})`, '')
      lines.push('Vajra evaluated each traced attempt against the policy the session ran; the kernel\'s verdict is not observed. `hidden` means the path does not exist in the shell (ENOENT); `refused` means the policy gives no right for the operation.', '')
      lines.push('| Operation | Path | Kind | Times | Rule | Fix |', '| --- | --- | --- | --- | --- | --- |')
      for (const entry of denied) {
        lines.push(`| ${mdInline(entry.op)} | ${mdInline(entry.path)} | ${mdInline(entry.kind)} | ${entry.count} | ${mdInline(entry.rule)} | ${mdInline(entry.fix)} |`)
      }
      lines.push('')
    }
  }

  if (summary.notes.length > 0) {
    lines.push('## Notes', '')
    for (const note of summary.notes) lines.push(`- ${mdInline(note)}`)
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

/** Render one loaded session in the chosen format. `now` is injectable so a running session's duration is testable. */
export function renderExport(loaded: LoadedExport, format: ExportFormat, now = Date.now()): string {
  return format === 'json' ? `${JSON.stringify(exportObject(loaded, now), null, 2)}\n` : renderMarkdown(loaded, now)
}

/** Load, redact and render one session. Throws for an unknown or ambiguous selector. `root` is the activity directory to read, for a caller that resolved its own environment. */
export function sessionExport(selector: string, format: ExportFormat, now = Date.now(), root?: string): string {
  return renderExport(loadForExport(selector, root), format, now)
}

/**
 * Write an export to `output` with mode 0600, refusing to overwrite an
 * existing file unless `force` is given. A symbolic link or a non-regular
 * file at the path is refused either way, so `--force` can never be used to
 * write through a link to somewhere the developer did not name.
 */
export function writeSessionExport(content: string, output: string, force: boolean): void {
  if (output === '') throw new Error('the output path is empty; give --output <file> a file to write')
  let exists = false
  try {
    const info = lstatSync(output)
    exists = true
    if (info.isSymbolicLink()) throw new Error(`refusing to write through the symbolic link ${output}; give --output a regular file`)
    if (!info.isFile()) throw new Error(`refusing to write ${output}: it is not a regular file`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Narrow an existing file before writing over it, so its contents are
  // never held at the wider mode it happened to have.
  if (force && exists) chmodSync(output, 0o600)
  try {
    writeFileSync(output, content, { encoding: 'utf-8', mode: 0o600, flag: force ? 'w' : 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${output} already exists; use --force to overwrite it`)
    throw new Error(`could not write ${output}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (force) chmodSync(output, 0o600)
}
