import { spawn } from 'node:child_process'
import { Command, InvalidArgumentError } from 'commander'
import { parsePort } from '../network/forward.js'
import { usageError } from './session-program.js'

/**
 * `vajra ui`: one dashboard over every recorded session, where each
 * session otherwise serves only its own control page. It stays up until
 * Ctrl-C. The dashboard is read-only apart from stopping a session (the
 * verified stop `vajra stop` uses); it never changes policy. See
 * `src/ui/server.ts` for the protections it copies from the control page.
 */

const UI_USAGE = 'Usage: vajra ui [--port <n>] [--open] [--new] [--stop]'

/** Ask the desktop to open a page. False when there is no way to, so the address printed instead stands. */
async function openBrowser(url: string): Promise<boolean> {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.BROWSER) return false
  return new Promise<boolean>(resolve => {
    const opener = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    const timer = setTimeout(() => resolve(true), 3000)
    opener.once('error', () => { clearTimeout(timer); resolve(false) })
    opener.once('exit', code => { clearTimeout(timer); resolve(code === 0) })
    opener.unref()
  })
}

export function uiCommand(): Command {
  return new Command('ui')
    .description('Serve a local dashboard over every confined session: what each did, with buttons to stop or restart one, allow a refused host, and apply a pending change; stays up until Ctrl-C')
    .allowExcessArguments(false)
    .option('--port <n>', 'Listen on this loopback port instead of a free one (1 to 65535)', (value: string) => {
      try { return parsePort(value, '--port') } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    })
    .option('--open', 'Open the dashboard in a browser (the address is printed either way)')
    .option('--new', 'Start a second dashboard even when one is already running (it is not recorded, so vajra status and a later vajra ui still find the first)')
    .option('--stop', 'Stop the running dashboard recorded in the state directory, and exit')
    .addHelpText('after', `\n${UI_USAGE}\n\nPrints one line, "vajra: dashboard: http://127.0.0.1:<port>/#<token>". The token is in the page address's fragment; stop the dashboard with Ctrl-C or \`vajra ui --stop\`. While one is running, another \`vajra ui\` prints its address and starts nothing (unless --new is given).\n`)
    .action(async (options: { port?: number; open?: boolean; new?: boolean; stop?: boolean }) => {
      if (options.stop === true && (options.open === true || options.new === true || options.port !== undefined)) {
        usageError('--stop cannot be combined with --open, --new or --port: it only stops the running dashboard', UI_USAGE)
        return
      }
      if (options.stop === true) {
        // The dashboard server module (and the page it serves) loads only
        // inside the action that runs it: building the command tree for
        // help, completion or another command never needs it.
        const { stopRunningDashboard } = await import('../ui/server.js')
        const { stopped, record } = await stopRunningDashboard()
        if (!stopped) {
          process.stderr.write(record === null
            ? 'vajra: ui: the dashboard is not running\n'
            : `vajra: ui: the dashboard (process ${record.pid}) is still running after SIGTERM\n`)
          process.exitCode = 1
          return
        }
        process.stderr.write(`vajra: dashboard stopped: http://127.0.0.1:${record?.port}/\n`)
        return
      }
      // The stop handlers are registered before anything is started, not at the wait below: a stop that
      // arrives while the dashboard is starting (its record already written) must still close it cleanly.
      // Registered only at the wait, the default disposition would kill the process first and leave the
      // record behind — the next start clears it, but a graceful stop should not depend on winning that race.
      let resolveStop: () => void = () => {}
      const stopped = new Promise<void>(resolve => { resolveStop = resolve })
      const onSignal = (): void => { resolveStop() }
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
      process.once('SIGHUP', onSignal)
      const wantedPort = options.port
      const second = options.new === true
      const { DashboardAlreadyRunningError, dashboardBrowserUrl, runningDashboard, startUiServer } = await import('../ui/server.js')
      if (!second) {
        // One dashboard at a time: a record whose pid is still that vajra
        // process and whose port still answers names the running one, and
        // starting another would only fork the token and the port. A
        // record that fails either check is stale and already cleared.
        const running = await runningDashboard()
        if (running !== null) {
          const url = dashboardBrowserUrl(running)
          if (wantedPort !== undefined && wantedPort !== running.port) {
            process.stderr.write(`vajra: dashboard already running: ${url} (port ${wantedPort} was asked for; nothing started)\n`)
            process.exitCode = 1
            return
          }
          process.stderr.write(`vajra: dashboard already running: ${url}\n`)
          if (options.open === true && await openBrowser(url)) {
            process.stderr.write('vajra: dashboard opened in your browser\n')
          }
          return
        }
      }
      let server
      try {
        server = await startUiServer({
          ...(wantedPort !== undefined ? { port: wantedPort } : {}),
          // A --new dashboard is deliberate and second: it must not take over the record the first one's finders read.
          record: !second,
        })
      } catch (error) {
        if (error instanceof DashboardAlreadyRunningError) {
          // Lost the race to record this dashboard: another `vajra ui`
          // started at the same instant and won the record. Report that
          // one and start nothing, exactly as the already-running check
          // above does for a dashboard that was up first.
          const running = await runningDashboard()
          if (running !== null) {
            const url = dashboardBrowserUrl(running)
            if (wantedPort !== undefined && wantedPort !== running.port) {
              process.stderr.write(`vajra: dashboard already running: ${url} (port ${wantedPort} was asked for; nothing started)\n`)
              process.exitCode = 1
              return
            }
            process.stderr.write(`vajra: dashboard already running: ${url}\n`)
            if (options.open === true && await openBrowser(url)) {
              process.stderr.write('vajra: dashboard opened in your browser\n')
            }
            return
          }
        }
        const code = (error as NodeJS.ErrnoException).code
        const detail = code === 'EADDRINUSE'
          ? `port ${wantedPort} is already in use`
          : error instanceof Error ? error.message : String(error)
        process.stderr.write(`vajra: ui: could not start the dashboard: ${detail}\n`)
        process.exitCode = 1
        return
      }
      process.stderr.write(`vajra: dashboard: ${server.browserUrl}\n`)
      if (options.open === true && await openBrowser(server.browserUrl)) {
        process.stderr.write('vajra: dashboard opened in your browser\n')
      }
      await stopped
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      process.off('SIGHUP', onSignal)
      await server.close()
    })
}
