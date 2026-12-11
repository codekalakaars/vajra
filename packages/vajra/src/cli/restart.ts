import { Command } from 'commander'
import { realpathSync } from 'node:fs'
import { findSession, listSessions } from '../activity/log.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
import { procStartTime, processLive, restartSession } from './session-control.js'

/**
 * `vajra restart [session]`: ask a running session to restart from any terminal, the same way the control page's
 * "Apply and restart shell" does. Useful after editing `.vajra.json` by hand. With no argument it means the one running
 * session in the current project; with several it names them and asks which.
 */

const USAGE = 'Usage: vajra restart [session]'

function fail(message: string): void {
  process.stderr.write(`vajra: ${briefSafe(message)}\n`)
  process.exitCode = 1
}

function here(): string {
  try { return realpathSync(process.cwd()) } catch { return process.cwd() }
}

export function restartCommand(): Command {
  return new Command('restart')
    .description('Ask a running confined session to restart now, picking up the rules on disk and resuming its agent')
    .allowExcessArguments(false)
    .argument('[session]', 'a session id or unique prefix; omitted means the one running session in this project')
    .addHelpText('after', `\n${USAGE}\n\nExit codes: 0 restart requested, 1 unknown, stale, headless, several candidates or refused, 125 usage error.\n`)
    .action((id: string | undefined) => {
      if (id !== undefined && id.trim() === '') {
        process.stderr.write('vajra: restart: a session id or name is required (or omit it for this project\'s one running session)\n')
        process.exitCode = 125
        return
      }
      if (id !== undefined) {
        let found
        try { found = findSession(id) } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
        const result = restartSession(found)
        if (result.ok) console.log(safe(result.message))
        else fail(result.message)
        return
      }
      const project = here()
      // A live pid is this session only when it is still the same process:
      // a reused pid must not count as this project's running session.
      const running = listSessions().filter(session => session.meta.endedAt === undefined && processLive(session.meta.pid) && (typeof session.meta.procStartTime !== 'string' || session.meta.procStartTime === '' || procStartTime(session.meta.pid) === session.meta.procStartTime) && (session.meta.project === project))
      if (running.length === 0) return fail('no running session in this project; start one with `vajra`, or name a session id (see `vajra status`)')
      if (running.length > 1) return fail(`more than one running session in this project: ${running.map(session => session.meta.id).join(', ')}; name one`)
      const result = restartSession(running[0] as (typeof running)[number])
      if (result.ok) console.log(safe(result.message))
      else fail(result.message)
    })
}
