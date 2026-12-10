import { Command } from 'commander'
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { displaySafe } from './display.js'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { findSession, listSessions, readEvents, type StoredSession } from '../activity/log.js'
import { diffSnapshots, loadBaseline, snapshotTree } from '../activity/changes.js'
import { summarize, suggest, type Summary } from '../activity/summary.js'
import type { ActivityEvent } from '../activity/events.js'

/**
 * `vajra activity`: what each agent session did, so settings can be tuned from evidence. It reads the
 * records Vajra wrote under the state home; it changes nothing and prints no environment values.
 */

const USAGE = 'Usage: vajra activity [list | show [id|last] | suggest [id|last] | tail [id|last]]'

/** Every human-readable line passes through here: recorded text is untrusted (see sanitize.ts). */
function out(line = ''): void {
  // Every line here carries agent-controlled strings (file names, command
  // lines, hosts, reasons); displaySafe makes controls and escapes inert
  // and visible instead of letting them act on the developer's terminal.
  console.log(displaySafe(line))
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m}m`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.round(h / 24)}d`
}

function duration(session: StoredSession): string {
  const end = session.meta.endedAt ?? Date.now()
  return ago(end - session.meta.startedAt)
}

function state(session: StoredSession): string {
  if (session.running) return 'running'
  if (session.meta.endedAt === undefined) return 'interrupted'
  return session.meta.exitCode === undefined ? 'ended' : `ended, exit ${session.meta.exitCode}`
}

interface Loaded {
  session: StoredSession
  events: ActivityEvent[]
  summary: Summary
  /** True when the project changes were computed now against the stored baseline rather than read from the log. */
  live: boolean
}

/** Events plus, for a session still running or never finished, the project changes found right now. */
function load(selector: string): Loaded {
  const session = findSession(selector)
  const events = readEvents(session.dir)
  let live = false
  if (session.meta.sources.changes && !events.some(event => event.kind === 'change')) {
    const baseline = loadBaseline(join(session.dir, 'baseline.json'))
    if (baseline !== null && (session.running || session.meta.endedAt === undefined)) {
      live = true
      for (const change of diffSnapshots(baseline.files, snapshotTree(session.meta.project).files)) events.push({ kind: 'change', t: Date.now(), op: change.op, path: change.path })
    }
  }
  return { session, events, summary: summarize(events), live }
}

function recorded(session: StoredSession): string {
  const { sources } = session.meta
  const mark = (on: boolean) => (on ? 'yes' : 'no')
  return `hosts ${mark(sources.net)}, commands ${mark(sources.exec)}, file operations ${mark(sources.files)}, project changes ${mark(sources.changes)}`
}

function printList(): void {
  const sessions = listSessions()
  if (sessions.length === 0) {
    out('No recorded sessions yet. Run an agent with vajra, then run: vajra activity')
    return
  }
  out('ID                        STATE         AGE   AGENT        PROJECT')
  for (const session of sessions.slice(0, 30)) {
    out(`${session.meta.id.padEnd(25)} ${state(session).padEnd(13)} ${ago(Date.now() - session.meta.startedAt).padEnd(5)} ${(session.meta.agent ?? '-').padEnd(12)} ${session.meta.project}`)
  }
  if (sessions.length > 30) out(`… ${sessions.length - 30} older sessions not shown`)
}

function printSection(title: string, lines: string[], limit = 25): void {
  out()
  out(title)
  for (const line of lines.slice(0, limit)) out(`  ${line}`)
  if (lines.length > limit) out(`  … ${lines.length - limit} more (use --json for everything)`)
}

function printShow(loaded: Loaded): void {
  const { session, summary } = loaded
  const meta = session.meta
  out(`Session ${meta.id}  (${state(session)})`)
  out(`  agent ${meta.agent ?? 'none chosen'} · project ${meta.project}`)
  out(`  started ${ago(Date.now() - meta.startedAt)} ago, ${duration(session)} long · policy ${meta.policy} · network ${meta.network}`)
  out(`  recorded: ${recorded(session)}`)
  for (const note of summary.notes) out(`  note: ${note}`)

  if (meta.sources.exec) {
    printSection(`Commands run (${summary.commands.total}, ${summary.commands.lines.length} distinct)`, [
      summary.commands.programs.slice(0, 12).map(program => `${program.name} ×${program.count}`).join('   '),
      ...summary.commands.lines.slice(0, 20).map(line => `$ ${line}`),
    ].filter(line => line !== ''), 40)
  }

  const { created, modified, deleted } = summary.changes
  const changeCount = created.length + modified.length + deleted.length
  out()
  out(`Files changed in the project${loaded.live ? ' (so far)' : ''}: ${created.length} created, ${modified.length} modified, ${deleted.length} deleted`)
  const changeLines = [...created.map(path => `+ ${path}`), ...modified.map(path => `~ ${path}`), ...deleted.map(path => `- ${path}`)]
  if (changeCount === 0) out('  none')
  for (const line of changeLines.slice(0, 40)) out(`  ${line}`)
  if (changeLines.length > 40) out(`  … ${changeLines.length - 40} more (use --json for everything)`)

  if (meta.sources.files && summary.attempts.length > 0) {
    out()
    out('File operations the agent attempted, by where the path is')
    for (const attempt of summary.attempts) {
      const parts = Object.entries(attempt.byOp).map(([op, paths]) => `${op} ${(paths ?? []).length}`).join(', ')
      out(`  ${attempt.zone.padEnd(12)} ${parts}${attempt.notInView.length > 0 ? `  (${attempt.notInView.length} not in the view)` : ''}`)
      if (attempt.zone === 'outside' || attempt.zone === 'system') {
        for (const [op, paths] of Object.entries(attempt.byOp)) for (const path of (paths ?? []).slice(0, 6)) out(`    ${op} ${path}`)
      }
    }
  }

  if (meta.sources.net || summary.hosts.length > 0) {
    printSection('Hosts reached', summary.hosts.map(host => {
      const bits = [host.allowed > 0 ? `allowed ×${host.allowed}` : '', host.denied > 0 ? `DENIED ×${host.denied}` : '', host.failed > 0 ? `failed ×${host.failed}` : ''].filter(bit => bit !== '')
      return `${`${host.host}:${host.port}`.padEnd(40)} ${bits.join(', ')}`
    }))
    if (summary.hosts.length === 0) out('  none')
  }

  const suggestions = suggest(summary, meta.agent, meta.network)
  if (suggestions.length > 0) {
    out()
    out('To tune your settings (review each; a suggestion is a starting point, not an instruction):')
    for (const item of suggestions) {
      out(`  - ${item.why}`)
      if (item.command !== null) for (const line of item.command.split('\n')) out(`      ${line}`)
    }
  }
}

function describe(event: ActivityEvent): string {
  const time = new Date(event.t).toTimeString().slice(0, 8)
  switch (event.kind) {
    case 'exec': return `${time} exec   ${event.argv.join(' ')}`
    case 'file': return `${time} file   ${event.op} ${event.path}${event.path2 ? ` -> ${event.path2}` : ''} [${event.zone}${event.inView === false ? ', not in view' : ''}]`
    case 'net': return `${time} net    ${event.outcome} ${event.host}:${event.port}${event.count ? ` ×${event.count}` : ''}${event.reason && event.outcome !== 'allowed' ? ` (${event.reason.replace(/\n/g, ' ').slice(0, 80)})` : ''}`
    case 'change': return `${time} change ${event.op} ${event.path}`
    case 'note': return `${time} note   ${event.text}`
  }
}

/** Print events as they are appended, until the session ends. */
async function tail(selector: string): Promise<void> {
  const session = findSession(selector)
  const file = join(session.dir, 'events.jsonl')
  let offset = 0
  let pending = ''
  for (;;) {
    let fd: number
    try {
      // A planted symlink at the events path is never followed, and each
      // poll reads at most 1 MiB so a suddenly huge log cannot force one
      // huge allocation; the pending partial line is bounded the same way.
      if (lstatSync(file).isSymbolicLink()) break
      fd = openSync(file, 'r')
    } catch { break }
    try {
      const size = fstatSync(fd).size
      if (size > offset) {
        const wanted = Math.min(size - offset, 1024 * 1024)
        const buffer = Buffer.alloc(wanted)
        const read = readSync(fd, buffer, 0, wanted, offset)
        offset += read
        pending += buffer.subarray(0, read).toString('utf-8')
        if (pending.length > 4 * 1024 * 1024 && !pending.includes('\n')) pending = ''
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        if (pending.length > 4 * 1024 * 1024) pending = ''
        for (const line of lines) {
          if (line === '') continue
          try { out(describe(JSON.parse(line) as ActivityEvent)) } catch { /* torn line */ }
        }
      }
    } finally {
      closeSync(fd)
    }
    const now = findSession(session.meta.id)
    if (!now.running) break
    await delay(500)
  }
}

function fail(message: string): void {
  process.stderr.write(`vajra: activity: ${displaySafe(message)}\n`)
  process.exitCode = 1
}

export function activityCommand(): Command {
  const strict = (command: Command): Command => command.exitOverride().configureOutput({ writeErr: () => {} })
  const command = strict(new Command('activity'))
    .description('Show what each agent session did: the files it changed, the commands it ran, the hosts it reached, and settings to consider')
    .addHelpText('after', `\n${USAGE}\n\nRecords are kept under $XDG_STATE_HOME/vajra/activity (else ~/.local/state/vajra/activity), private to you and unreachable from the confined shell.\n`)
    .action(() => { printList() })
  command.addCommand(strict(new Command('list')
    .description('List recorded sessions, newest first')
    .action(() => { printList() })))
  command.addCommand(strict(new Command('show')
    .description('Summarise one session: changes, commands, file operations, hosts, and suggested settings')
    .argument('[session]', 'a session id, a unique prefix of one, or "last"', 'last')
    .option('--json', 'Print the summary as JSON')
    .action((selector: string, options: { json?: boolean }) => {
      try {
        const loaded = load(selector)
        if (options.json) {
          console.log(JSON.stringify({ meta: loaded.session.meta, running: loaded.session.running, summary: loaded.summary, suggestions: suggest(loaded.summary, loaded.session.meta.agent, loaded.session.meta.network) }, null, 2))
        } else printShow(loaded)
      } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  command.addCommand(strict(new Command('suggest')
    .description('Print only the settings suggested by one session')
    .argument('[session]', 'a session id, a unique prefix of one, or "last"', 'last')
    .action((selector: string) => {
      try {
        const loaded = load(selector)
        const suggestions = suggest(loaded.summary, loaded.session.meta.agent, loaded.session.meta.network)
        if (suggestions.length === 0) out('Nothing to suggest from this session.')
        for (const item of suggestions) {
          out(`- ${item.why}`)
          if (item.command !== null) for (const line of item.command.split('\n')) out(`    ${line}`)
        }
      } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  command.addCommand(strict(new Command('tail')
    .description('Follow a session\'s events as they happen, until it ends')
    .argument('[session]', 'a session id, a unique prefix of one, or "last"', 'last')
    .action(async (selector: string) => {
      try { await tail(selector) } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  return command
}
