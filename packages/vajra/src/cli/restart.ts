import { Command } from 'commander'
import { realpathSync } from 'node:fs'
import { findSession, listSessions } from '../activity/log.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
import { printWrapped } from './format.js'
import { findEnclosingProject } from './project-root.js'
import { processLive, restartSession } from './session-control.js'

const USAGE = 'Usage: vajra restart [session]'

function fail(message: string): void {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
  process.exitCode = 1
}

function here(): string {
  try { return realpathSync(process.cwd()) } catch { return process.cwd() }
}

export function restartCommand(): Command {
  return new Command('restart')
    .description('Ask a running confined session to restart now, picking up the rules on disk and resuming its agent')
    .allowExcessArguments(false)
    .argument('[session]', 'a session id or unique prefix; omitted means the one running session in this project or in the enclosing project above this folder')
    .addHelpText('after', `\n${USAGE}\n\nExit codes: 0 restart requested, 1 unknown, stale, headless, several candidates or refused, 125 usage error.\n`)
    .action((id: string | undefined) => {
      if (id !== undefined && id.trim() === '') {
        printWrapped('vajra: restart: a session id or name is required (or omit it for this project\'s one running session)', process.stderr, { indent: ' '.repeat(16) })
        process.exitCode = 125
        return
      }
      if (id !== undefined) {
        let found
        try { found = findSession(id) } catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
        const result = restartSession(found)
        if (result.ok) printWrapped(safe(result.message), process.stdout)
        else fail(result.message)
        return
      }
      const cwd = here()
      const live = listSessions().filter(session => session.meta.endedAt === undefined && processLive(session.meta.pid, session.meta.procStartTime))
      // A session whose project is this folder itself wins over the enclosing project's: the nearest boundary governs, exactly as it does when a session is started from a subdirectory of nested projects.
      const exact = live.filter(session => session.meta.project === cwd)
      const enclosing = exact.length === 0 ? findEnclosingProject(cwd) : undefined
      const running = exact.length > 0 ? exact : live.filter(session => session.meta.project === enclosing)
      if (running.length === 0) return fail(enclosing !== undefined
        ? `no running session in this project or its enclosing project ${enclosing}; start one with \`vajra\`, or name a session id (see \`vajra status\`)`
        : 'no running session in this project; start one with `vajra`, or name a session id (see `vajra status`)')
      if (running.length > 1) return fail(`more than one running session in this project: ${running.map(session => session.meta.id).join(', ')}; name one`)
      const result = restartSession(running[0] as (typeof running)[number])
      if (result.ok) printWrapped(safe(result.message), process.stdout)
      else fail(result.message)
    })
}
