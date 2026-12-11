import { Command, InvalidArgumentError, Option } from 'commander'
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { briefSafe, displaySafe } from './display.js'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { activityRoot, findSession, listSessions, pruneActivity, readEvents, type StoredSession } from '../activity/log.js'
import { formatSize, parseAgeDays, parseKeepCount, parseRetentionSize, type RetentionPolicy } from '../activity/retention.js'
import { changesBetween, loadBaseline, snapshotForBaseline } from '../activity/changes.js'
import { summarize, suggest, type Summary } from '../activity/summary.js'
import type { ExportFormat } from '../activity/export.js'
import { sessionDisplayName } from '../activity/name.js'
import type { ActivityEvent } from '../activity/events.js'
import { shortNetworkReason } from '../guard/network-policy.js'

/**
 * `vajra activity`: what each agent session did, so settings can be tuned from evidence. It reads the
 * records Vajra wrote under the state home and, for `prune` only, deletes the sessions it prints;
 * it prints no environment values.
 */

const USAGE = 'Usage: vajra activity [list | show [id|last] | suggest [id|last] | tail [id|last] | export <id|last> [--format md|json] [--output <file>] [--force] | prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]]'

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
      for (const change of changesBetween(baseline, snapshotForBaseline(session.meta.project, baseline))) events.push({ kind: 'change', t: Date.now(), op: change.op, path: change.path })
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
  out('ID                        STATE         AGE   AGENT        PROJECT  NAME')
  for (const session of sessions.slice(0, 30)) {
    out(`${session.meta.id.padEnd(25)} ${state(session).padEnd(13)} ${ago(Date.now() - session.meta.startedAt).padEnd(5)} ${(session.meta.agent ?? '-').padEnd(12)} ${session.meta.project}  ${sessionDisplayName(session.meta) ?? '-'}`)
  }
  if (sessions.length > 30) out(`… ${sessions.length - 30} older sessions not shown`)
  // The total is over every recorded session, not only the ones listed
  // above: pruning decisions are about the whole record, so the size that
  // matters is the whole record's.
  const total = sessions.reduce((sum, session) => sum + session.sizeBytes, 0)
  out(`Total size: ${formatSize(total)} (${total} bytes) across ${sessions.length} session${sessions.length === 1 ? '' : 's'}`)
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
  out(`  name ${sessionDisplayName(meta) ?? '-'} · agent ${meta.agent ?? 'none chosen'} · project ${meta.project}`)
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
      // The paths are named in every zone, capped as the outside/system ones
      // always were: a count alone cannot say which file a refusal was about.
      for (const [op, paths] of Object.entries(attempt.byOp)) for (const path of (paths ?? []).slice(0, 6)) out(`    ${op} ${path}`)
      if (attempt.denied.length > 0) {
        // The verdicts are Vajra's policy evaluation of the recorded
        // attempts, and the heading says so: the tracer cannot observe
        // Landlock's answer (see docs/activity-trace.md).
        out(`    denied by policy evaluation (the kernel's verdict is not observed):`)
        for (const entry of attempt.denied.slice(0, 6)) {
          const how = entry.kind === 'hidden' ? 'hidden: does not exist in the shell (ENOENT)' : 'refused by the policy'
          out(`      ${entry.op} ${entry.path}${entry.count > 1 ? ` ×${entry.count}` : ''} — ${how}: ${entry.rule}`)
          out(`        fix: ${entry.fix}`)
        }
        if (attempt.denied.length > 6) out(`      … ${attempt.denied.length - 6} more denied paths (use --json for everything)`)
      }
    }
  }

  if (meta.sources.net || summary.hosts.length > 0) {
    printSection('Hosts reached', summary.hosts.map(host => {
      const bits = [host.allowed > 0 ? `allowed ×${host.allowed}` : '', host.denied > 0 ? `DENIED ×${host.denied}` : '', host.failed > 0 ? `failed ×${host.failed}` : ''].filter(bit => bit !== '')
      const why = host.reason === undefined ? '' : ` (${shortNetworkReason(host.reason)})`
      return `${`${host.host}:${host.port}`.padEnd(40)} ${bits.join(', ')}${why}`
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
    case 'file': return `${time} file   ${event.op} ${event.path}${event.path2 ? ` -> ${event.path2}` : ''} [${event.zone}${event.inView === false ? ', not in view' : ''}${event.denied ? `, policy-denied (${event.denied.kind})` : ''}]`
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
  process.stderr.write(`vajra: activity: ${briefSafe(message)}\n`)
  process.exitCode = 1
}

/** An empty selector names no session at all: a usage error (125 via the top-level handler),
 * not the looked-but-not-found 1 an unknown session gets. */
function requireSelector(selector: string): void {
  if (selector.trim() === '') throw new InvalidArgumentError('a session id, a session name or "last" is required')
}

interface PruneOptions {
  keep?: number
  olderThan?: number
  maxSize?: number
  dryRun?: boolean
}

function printPrune(options: PruneOptions): void {
  const policy: RetentionPolicy = {
    ...(options.keep !== undefined ? { keep: options.keep } : {}),
    ...(options.olderThan !== undefined ? { olderThanDays: options.olderThan } : {}),
    ...(options.maxSize !== undefined ? { maxSizeBytes: options.maxSize } : {}),
    ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
  }
  const result = pruneActivity(activityRoot(), policy)
  const freed = result.totalBytesBefore - result.totalBytesAfter
  if (result.removed.length === 0 && result.failures.length === 0) {
    out(`Nothing to prune: ${result.kept} session${result.kept === 1 ? '' : 's'} kept, ${formatSize(result.totalBytesBefore)} (${result.totalBytesBefore} bytes) in total`)
    return
  }
  out(result.dryRun
    ? `Dry run: would remove ${result.removed.length} session${result.removed.length === 1 ? '' : 's'} (${formatSize(freed)} freed):`
    : `Removed ${result.removed.length} session${result.removed.length === 1 ? '' : 's'} (${formatSize(freed)} freed):`)
  for (const candidate of result.removed) {
    out(`  ${candidate.id}  ${formatSize(candidate.sizeBytes)} (${candidate.sizeBytes} bytes)  ${candidate.reasons.join('; ')}`)
  }
  for (const failure of result.failures) {
    out(`  could not remove ${failure.id}: ${failure.message}`)
  }
  out(result.dryRun
    ? `Dry run: nothing was removed. ${result.kept} session${result.kept === 1 ? '' : 's'} would remain, ${formatSize(result.totalBytesAfter)} (${result.totalBytesAfter} bytes) in total`
    : `Kept ${result.kept} session${result.kept === 1 ? '' : 's'}; total size now ${formatSize(result.totalBytesAfter)} (${result.totalBytesAfter} bytes)`)
  // A prune that could not remove everything it selected did not finish
  // its job, even though the rest succeeded: say so in the exit code.
  if (result.failures.length > 0) process.exitCode = 1
}

export function activityCommand(): Command {
  const strict = (command: Command): Command => command.exitOverride().configureOutput({ writeErr: () => {} }).allowExcessArguments(false)
  const command = strict(new Command('activity'))
    .description('Show what each agent session did: the files it changed, the commands it ran, the hosts it reached, and settings to consider')
    .addHelpText('after', `\n${USAGE}\n\nRecords are kept under $XDG_STATE_HOME/vajra/activity (else ~/.local/state/vajra/activity), private to you and unreachable from the confined shell.\n`)
    .action((_options: unknown, self: Command) => {
      // Bare `activity` lists (its documented default), but a word that is no subcommand
      // is an unknown command, not a request for the list.
      if (self.args.length > 0) throw new InvalidArgumentError(`unknown command '${self.args[0]}'`)
      printList()
    })
  command.addCommand(strict(new Command('list')
    .description('List recorded sessions, newest first')
    .action(() => { printList() })))
  command.addCommand(strict(new Command('show')
    .description('Summarise one session: changes, commands, file operations, hosts, and suggested settings')
    .argument('[session]', 'a session id or its name (either may be a unique prefix), or "last"', 'last')
    .option('--json', 'Print the summary as JSON')
    .action((selector: string, options: { json?: boolean }) => {
      requireSelector(selector)
      try {
        const loaded = load(selector)
        if (options.json) {
          console.log(JSON.stringify({ meta: { ...loaded.session.meta, name: sessionDisplayName(loaded.session.meta) }, running: loaded.session.running, summary: loaded.summary, suggestions: suggest(loaded.summary, loaded.session.meta.agent, loaded.session.meta.network) }, null, 2))
        } else printShow(loaded)
      } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  command.addCommand(strict(new Command('suggest')
    .description('Print only the settings suggested by one session')
    .argument('[session]', 'a session id or its name (either may be a unique prefix), or "last"', 'last')
    .action((selector: string) => {
      requireSelector(selector)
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
  command.addCommand(strict(new Command('export')
    .description('Write a shareable report of one session, as Markdown (default) or JSON, to stdout or to a private file')
    .argument('<session>', 'a session id or its name (either may be a unique prefix), or "last"')
    .addOption(new Option('--format <format>', 'Output format: md (a readable Markdown report) or json (one stable object)').choices(['md', 'json']).default('md'))
    .option('--output <file>', 'Write to this file (mode 0600) instead of stdout')
    .option('--force', 'With --output, replace the file if it already exists')
    .action(async (selector: string, options: { format: ExportFormat; output?: string; force?: boolean }, command: Command) => {
      // A bad flag combination is a usage error (125), like every other
      // setup refusal: throwing InvalidArgumentError lets the top-level
      // handler print it that way, where fail() below would exit 1.
      // Commander leaves a second positional untouched here, so it is
      // refused explicitly rather than silently exporting the first session.
      requireSelector(selector)
      if (command.args.length > 1) throw new InvalidArgumentError(`too many arguments: ${command.args.slice(1).join(' ')}`)
      if (options.force === true && options.output === undefined) throw new InvalidArgumentError('--force needs --output <file>: there is nothing to overwrite on stdout')
      if (options.output === '') throw new InvalidArgumentError('give --output <file> a file to write')
      try {
        // The export renderer (and its Markdown escaping) loads only here:
        // listing, showing and pruning a record never need it.
        const { sessionExport, writeSessionExport } = await import('../activity/export.js')
        const content = sessionExport(selector, options.format)
        if (options.output === undefined) process.stdout.write(content)
        else {
          writeSessionExport(content, options.output, options.force ?? false)
          out(`Wrote ${options.output}`)
        }
      } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  command.addCommand(strict(new Command('tail')
    .description('Follow a session\'s events as they happen, until it ends')
    .argument('[session]', 'a session id or its name (either may be a unique prefix), or "last"', 'last')
    .action((selector: string) => {
      // Synchronous up to the throw, so an empty selector reaches the top-level usage
      // handler (125) rather than this action's own looked-but-not-found failure (1).
      requireSelector(selector)
      return tail(selector).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))
    })))
  const parsed = (parse: (value: string) => number) => (value: string): number => {
    try { return parse(value) } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
  }
  command.addCommand(strict(new Command('prune')
    .description('Remove old recorded sessions so the activity record cannot grow without limit; running sessions are never removed')
    .addOption(new Option('--keep <n>', 'Keep at most this many sessions (default: 200)').argParser(parsed(parseKeepCount)))
    .addOption(new Option('--older-than <days>d', 'Remove sessions ended more than this long ago (for example 30d; default: 30d)').argParser(parsed(parseAgeDays)))
    .addOption(new Option('--max-size <size>', 'Keep the total size of all sessions under this size (for example 500M; default: 500M)').argParser(parsed(parseRetentionSize)))
    .option('--dry-run', 'Print what would be removed and remove nothing')
    .action((options: PruneOptions) => {
      try { printPrune(options) } catch (error) { fail(error instanceof Error ? error.message : String(error)) }
    })))
  return command
}
