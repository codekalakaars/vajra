import { spawn } from 'node:child_process'
import { hostCommand, hostEnvironment } from '../guard/host-program.js'

/** Ask the desktop to open `url`. False when there is no desktop to ask or the opener failed. */
export async function openBrowser(url: string): Promise<boolean> {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.BROWSER) return false
  return new Promise<boolean>(resolve => {
    const opener = spawn(hostCommand('xdg-open'), [url], { env: hostEnvironment(), stdio: 'ignore', detached: true })
    // An opener that runs the browser itself never exits, so silence after a moment counts as opened.
    const timer = setTimeout(() => resolve(true), 3000)
    opener.once('error', () => { clearTimeout(timer); resolve(false) })
    opener.once('exit', code => { clearTimeout(timer); resolve(code === 0) })
    opener.unref()
  })
}
