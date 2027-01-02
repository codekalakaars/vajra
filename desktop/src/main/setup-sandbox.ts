// The one-time setup an AppImage may need. Ubuntu 24.04 and later let only programs with an AppArmor
// profile make the user namespaces the window engine's sandbox is built from. A package installs such a
// profile; an AppImage installs nothing, so its launcher (assets/AppRun) starts this instead of the app.
// It runs without that sandbox, so it opens no window and loads no page: only a message box.

import { app, clipboard, dialog } from 'electron'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { BY_HAND, INSTALL, needed, PROFILE, TEXT } from './sandbox-profile.js'

function install(): Promise<string | null> {
  return new Promise(done => {
    const child = spawn('/usr/bin/pkexec', ['/bin/sh', '-c', INSTALL, 'sh', PROFILE], { cwd: '/', stdio: 'ignore' })
    child.on('error', () => done('This system has no pkexec to ask for your password. Copy the commands and run them in a terminal instead.'))
    // 126 and 127: the password box was closed, or refused.
    child.on('exit', code => done(code === 0 ? null : code === 126 || code === 127 ? '' : 'The profile could not be installed. What was there before was kept. Copy the commands and run them in a terminal to see why.'))
  })
}

/** `again` starts the app anew once the permission is there. */
export async function setupSandbox(again: (() => void) | null): Promise<void> {
  const read = (path: string): string | null => { try { return readFileSync(path, 'utf-8') } catch { return null } }
  for (;;) {
    const need = needed(read)
    const buttons = need === 'namespaces-off' ? ['Quit'] : ['Quit', 'Copy commands', 'Allow']
    const { response } = await dialog.showMessageBox({ type: need === 'profile' ? 'question' : 'warning', title: 'Vajra Desktop', ...TEXT[need], buttons, defaultId: 0, cancelId: 0, noLink: true })
    if (response === 0) break
    if (response === 1) {
      clipboard.writeText(BY_HAND)
      await dialog.showMessageBox({ type: 'info', title: 'Vajra Desktop', message: 'Copied', detail: 'Paste them into a terminal and run them. Then press OK, and start Vajra again.', buttons: ['OK'] })
      break
    }
    const problem = await install()
    if (problem === null) {
      if (again === null) await dialog.showMessageBox({ type: 'info', title: 'Vajra Desktop', message: 'Done', detail: 'Start Vajra again.', buttons: ['OK'] })
      again?.()
      break
    }
    if (problem !== '') await dialog.showMessageBox({ type: 'error', title: 'Vajra Desktop', message: 'The permission was not added', detail: problem, buttons: ['OK'] })
  }
  app.exit(0)
}
