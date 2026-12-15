import { Command, InvalidArgumentError } from 'commander'
import { activityRoot, findSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { readPermissions, type PermissionRevision } from '../session/permissions-db.js'
import { describePermissions } from '../session/permissions-text.js'
import { briefSafe, displaySafe } from './display.js'
import { printWrapped } from './format.js'

const USAGE = 'Usage: vajra session permissions [id|name|last] [--json]'

function out(line: string): void {
  printWrapped(line, process.stdout, { indent: '    ' })
}

function show(selector: string, json: boolean): void {
  const session = findSession(selector)
  const revisions: PermissionRevision[] = readPermissions(activityRoot(), session.meta.id)
  if (json) {
    console.log(JSON.stringify({ id: session.meta.id, name: sessionDisplayName(session.meta), permissions: revisions.length === 0 ? 'unknown' : revisions }, null, 2))
    return
  }
  out(`Session ${session.meta.id}  (${displaySafe(sessionDisplayName(session.meta) ?? '-')})`)
  if (revisions.length === 0) {
    out('  permissions: unknown (nothing was recorded for this session)')
    return
  }
  for (const { revision, recordedAt, record } of revisions) {
    out('')
    out(`Revision ${revision}${revision === revisions.length ? ' (latest)' : ''}, from ${new Date(recordedAt).toISOString()}`)
    for (const line of describePermissions(record, displaySafe)) out(`  ${line}`)
  }
}

export function sessionCommand(): Command {
  const strict = (command: Command): Command => command.exitOverride().configureOutput({ writeErr: () => {} }).allowExcessArguments(false)
  const command = strict(new Command('session'))
    .description('Show what a recorded session was allowed to do')
    .addHelpText('after', `\n${USAGE}\n\nPermissions are kept in vajra.db under $XDG_STATE_HOME/vajra (else ~/.local/state/vajra), unreachable from the confined shell, and removed with the session's activity record.\n`)
    .action((_options: unknown, self: Command) => {
      if (self.args.length > 0) throw new InvalidArgumentError(`unknown command '${self.args[0]}'`)
      throw new InvalidArgumentError('a subcommand is required: permissions')
    })
  command.addCommand(strict(new Command('permissions')
    .description('Show the permissions in force in one session, each time they changed')
    .argument('[session]', 'a session id or its name (either may be a unique prefix), or "last"', 'last')
    .option('--json', 'Print the records as JSON')
    .action((selector: string, options: { json?: boolean }) => {
      if (selector.trim() === '') throw new InvalidArgumentError('a session id, a session name or "last" is required')
      try { show(selector, options.json === true) } catch (error) {
        printWrapped(`vajra: session: ${briefSafe(error instanceof Error ? error.message : String(error))}`, process.stderr, { indent: ' '.repeat(16) })
        process.exitCode = 1
      }
    })))
  return command
}
