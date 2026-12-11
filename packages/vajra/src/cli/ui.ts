import { spawn } from 'node:child_process'
import { Command, InvalidArgumentError } from 'commander'
import { parsePort } from '../network/forward.js'
import { startUiServer } from '../ui/server.js'

/**
 * `vajra ui`: one dashboard over every recorded session, where each
 * session otherwise serves only its own control page. It stays up until
 * Ctrl-C. The dashboard is read-only apart from stopping a session (the
 * verified stop `vajra stop` uses); it never changes policy. See
 * `src/ui/server.ts` for the protections it copies from the control page.
 */

const UI_USAGE = 'Usage: vajra ui [--port <n>] [--open]'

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
    .description('Serve a local dashboard over every confined session (read-only, plus a verified stop); stays up until Ctrl-C')
    .allowExcessArguments(false)
    .option('--port <n>', 'Listen on this loopback port instead of a free one (1 to 65535)', (value: string) => {
      try { return parsePort(value, '--port') } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    })
    .option('--open', 'Open the dashboard in a browser (the address is printed either way)')
    .addHelpText('after', `\n${UI_USAGE}\n\nPrints one line, "vajra: dashboard: http://127.0.0.1:<port>/#<token>". The token is in the page address's fragment; stop the dashboard with Ctrl-C.\n`)
    .action(async (options: { port?: number; open?: boolean }) => {
      const wantedPort = options.port
      let server
      try {
        server = await startUiServer(wantedPort !== undefined ? { port: wantedPort } : {})
      } catch (error) {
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
      await new Promise<void>(resolve => {
        const done = (): void => {
          process.off('SIGINT', done)
          process.off('SIGTERM', done)
          process.off('SIGHUP', done)
          resolve()
        }
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
        process.once('SIGHUP', done)
      })
      await server.close()
    })
}
