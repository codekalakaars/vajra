import { spawn } from 'node:child_process'
import { Command, InvalidArgumentError } from 'commander'
import { parsePort } from '../network/forward.js'
import { usageError } from './session-program.js'

const UI_USAGE = 'Usage: vajra ui [--port <n>] [--open] [--new] [--stop]'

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
          record: !second,
        })
      } catch (error) {
        if (error instanceof DashboardAlreadyRunningError) {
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
