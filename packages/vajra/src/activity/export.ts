import { dirname } from 'node:path'
import { readPermissions, type PermissionRevision } from '../session/permissions-db.js'
import { describePermissions } from '../session/permissions-text.js'
import { chmodSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changesBetween, loadBaseline, snapshotForBaseline } from './changes.js'
import { redactArgv, type ActivityEvent } from './events.js'
import { findSession, readEvents, type StoredSession } from './log.js'
import { safe } from './sanitize.js'
import { sessionDisplayName } from './name.js'
import { deniedFileAttempts, summarize, trafficText, type Summary } from './summary.js'

// Every recorded string is untrusted (agent-chosen file/host/command names, or a hand-edited log): validate events, skip malformed ones, and re-run argv redaction before quoting any of them.
// Markdown output escapes recorded text, so a hostile name cannot forge headings, table cells or markup.

export type ExportFormat = 'md' | 'json'

interface LoadedExport {
  session: StoredSession
  events: ActivityEvent[]
  summary: Summary
  live: boolean
  permissions: PermissionRevision[]
}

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
  return { session, events: redacted, summary: summarize(redacted), live, permissions: readPermissions(dirname(session.dir), session.meta.id) }
}

export function policySource(policy: string): 'file' | 'preset' | 'session' | 'unknown' {
  if (policy === 'balanced' || policy === 'review') return 'preset'
  if (policy === 'imported' || policy === 'dashboard') return 'session'
  if (policy === '.vajra.json' || policy.endsWith('.vajra.json') || policy.includes('/')) return 'file'
  return 'unknown'
}

function iso(ms: number | undefined): string | null {
  return ms !== undefined && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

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

// Escape backslashes before the characters that gain a backslash here, or an original `\|` would escape the escape; safe() first turns controls into visible \xNN text.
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

// The fence must be one longer than the longest backtick run any line holds, or a line could close the fence early.
function commandBlock(lines: readonly string[]): string[] {
  let longest = 0
  for (const line of lines) for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return [fence, ...lines.map(line => safe(line)), fence]
}

interface ExportSession {
  id: string
  name: string | null
  agent: string | null
  command: string[] | null
  project: string
  startedAt: string | null
  endedAt: string | null
  durationMs: number
  exitCode: number | null
  running: boolean
  policy: string
  policySource: ReturnType<typeof policySource>
  network: string
  sources: StoredSession['meta']['sources']
  liveChanges: boolean
}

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
    commands: meta.sources.exec ? { total: summary.commands.total, programs: summary.commands.programs, lines: [...summary.commands.lines] } : null,
    fileOperations: meta.sources.files ? summary.attempts : null,
    notes: [...summary.notes],
    permissions: loaded.permissions.length === 0 ? 'unknown' : loaded.permissions,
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

  lines.push('## Permissions', '')
  if (loaded.permissions.length === 0) lines.push('Unknown: nothing was recorded for this session.', '')
  for (const { revision, recordedAt, record } of loaded.permissions) {
    lines.push(`Revision ${revision}, from ${iso(recordedAt) ?? 'an unknown time'}:`, '')
    for (const line of describePermissions(record, text => text)) lines.push(`- ${mdInline(line)}`)
    lines.push('')
  }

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
    lines.push('| Host | Port | Allowed | Denied | Failed | Data |', '| --- | --- | --- | --- | --- | --- |')
    for (const host of reached) lines.push(`| ${mdInline(host.host)} | ${host.port} | ${host.allowed} | ${host.denied} | ${host.failed} | ${trafficText(host) || 'not recorded'} |`)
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

export function renderExport(loaded: LoadedExport, format: ExportFormat, now = Date.now()): string {
  return format === 'json' ? `${JSON.stringify(exportObject(loaded, now), null, 2)}\n` : renderMarkdown(loaded, now)
}

export function sessionExport(selector: string, format: ExportFormat, now = Date.now(), root?: string): string {
  return renderExport(loadForExport(selector, root), format, now)
}

// Refuse a symlink or non-regular file at the output even with force, so --force can never write through a link to a path the developer did not name.
export function writeSessionExport(content: string, output: string, force: boolean, hint = 'use --force to overwrite it'): void {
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
  if (force && exists) chmodSync(output, 0o600)
  try {
    writeFileSync(output, content, { encoding: 'utf-8', mode: 0o600, flag: force ? 'w' : 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${output} already exists; ${hint}`)
    throw new Error(`could not write ${output}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (force) chmodSync(output, 0o600)
}
