import { keepProgramsOutOf } from '../guard/host-program.js'
import { configuredWriteGrants } from '../guard/user-config.js'
import { Command, InvalidArgumentError, Option } from 'commander'
import { parsePort } from '../network/forward.js'
import { openBrowser } from '../ui/browser.js'
import { usageError } from './session-program.js'
import type { DashboardRecord } from '../ui/server.js'

const UI_USAGE = 'Usage: vajra ui [--port <n>] [--open] [--new] [--stop] [--foreground]'

export function uiCommand(): Command {
  return new Command('ui')
    .description('Serve a local dashboard over every confined session: what each did, with buttons to stop or restart one, allow a refused host, and apply a pending change; runs in the background until vajra ui --stop')
    .allowExcessArguments(false)
    .option('--port <n>', 'Listen on this loopback port instead of the preferred one (1 to 65535); if it is taken, the dashboard moves to a following free port', (value: string) => {
      try { return parsePort(value, '--port') } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    })
    .option('--open', 'Open the dashboard in a browser (the address is printed either way)')
    .option('--new', 'Start a second dashboard even when one is already running (it stays in this terminal and is not recorded, so vajra status and a later vajra ui still find the first)')
    .option('--stop', 'Stop the running dashboard recorded in the state directory, and exit')
    .option('--foreground', 'Serve from this terminal until Ctrl-C instead of in the background (shows why a dashboard does not start)')
    .addOption(new Option('--idle-exit <seconds>', 'Close after this many seconds with no running session and no viewer (for a dashboard started in the background)').hideHelp().argParser((value: string) => {
      if (!/^[0-9]+$/.test(value)) throw new InvalidArgumentError('--idle-exit needs a positive whole number of seconds')
      const seconds = Number(value)
      if (!Number.isSafeInteger(seconds) || seconds < 1) throw new InvalidArgumentError('--idle-exit needs a positive whole number of seconds')
      return seconds
    }))
    .addHelpText('after', `\n${UI_USAGE}\n\nPrints one line, "vajra: dashboard: http://127.0.0.1:<port>/#<token>". The token is in the page address's fragment. The dashboard runs in the background and the command returns; stop it with \`vajra ui --stop\`. While one is running, another \`vajra ui\` prints its address and starts nothing (unless --new is given).\n`)
    .action(async (options: { port?: number; open?: boolean; new?: boolean; stop?: boolean; idleExit?: number; foreground?: boolean }) => {
      if (options.stop === true && (options.open === true || options.new === true || options.port !== undefined || options.idleExit !== undefined || options.foreground === true)) {
        usageError('--stop cannot be combined with --open, --new, --port, --foreground or --idle-exit: it only stops the running dashboard', UI_USAGE)
        return
      }
      if (options.stop === true) {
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
      const explicitPort = options.port
      const second = options.new === true
      const { DashboardAlreadyRunningError, dashboardBrowserUrl, preferredDashboardPort, runningDashboard, startUiServer } = await import('../ui/server.js')
      // Only a port the person actually asked for counts as asked for: the preferred default must not turn "already running" into a clash when that dashboard had to move.
      const wantedPort = explicitPort ?? preferredDashboardPort()
      const openIfAsked = async (url: string): Promise<void> => {
        if (options.open === true && await openBrowser(url)) {
          process.stderr.write('vajra: dashboard opened in your browser\n')
        }
      }
      const reportRunning = async (running: DashboardRecord): Promise<void> => {
        const url = dashboardBrowserUrl(running)
        if (explicitPort !== undefined && explicitPort !== running.port) {
          process.stderr.write(`vajra: dashboard already running: ${url} (port ${explicitPort} was asked for; nothing started)\n`)
          process.exitCode = 1
          // --open asked for the dashboard in a browser, and the running one is the dashboard there is: open it on this path too.
          await openIfAsked(url)
          return
        }
        process.stderr.write(`vajra: dashboard already running: ${url}\n`)
        await openIfAsked(url)
      }
      if (!second) {
        const running = await runningDashboard()
        if (running !== null) return reportRunning(running)
      }
      const announce = async (url: string, port: number): Promise<void> => {
        if (port !== wantedPort) {
          process.stderr.write(`vajra: warning: port ${wantedPort} is not available; the dashboard is on port ${port}\n`)
        }
        process.stderr.write(`vajra: dashboard: ${url}\n`)
        await openIfAsked(url)
      }
      // A second, unrecorded dashboard stays in the terminal: --stop could not find it, so Ctrl-C has to.
      if (!second && options.foreground !== true) {
        const { startDashboard } = await import('../ui/autostart.js')
        const args = [
          ...(explicitPort !== undefined ? ['--port', String(explicitPort)] : []),
          ...(options.idleExit !== undefined ? ['--idle-exit', String(options.idleExit)] : []),
        ]
        const started = await startDashboard(args)
        if (started === null) {
          process.stderr.write('vajra: ui: could not start the dashboard (run `vajra ui --foreground` to see why)\n')
          process.exitCode = 1
          return
        }
        if (!started.byUs) return reportRunning(started.record)
        await announce(dashboardBrowserUrl(started.record), started.record.port)
        process.stderr.write('vajra: it runs in the background; `vajra ui --stop` stops it\n')
        return
      }
      let resolveStop: () => void = () => {}
      const stopped = new Promise<void>(resolve => { resolveStop = resolve })
      const onSignal = (): void => { resolveStop() }
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
      process.once('SIGHUP', onSignal)
      let server
      // It opens the browser, and is in no session of its own.
      keepProgramsOutOf(configuredWriteGrants())
      try {
        server = await startUiServer({
          port: wantedPort,
          record: !second,
          onStop: () => resolveStop(),
          ...(options.idleExit !== undefined ? { idleExitSeconds: options.idleExit, onIdleExit: () => resolveStop() } : {}),
        })
      } catch (error) {
        if (error instanceof DashboardAlreadyRunningError) {
          const running = await runningDashboard()
          if (running !== null) return reportRunning(running)
        }
        const code = (error as NodeJS.ErrnoException).code
        const detail = code === 'EADDRINUSE'
          ? `port ${wantedPort} is already in use`
          : error instanceof Error ? error.message : String(error)
        process.stderr.write(`vajra: ui: could not start the dashboard: ${detail}\n`)
        process.exitCode = 1
        return
      }
      await announce(server.browserUrl, server.port)
      await stopped
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      process.off('SIGHUP', onSignal)
      await server.close()
    })
}
