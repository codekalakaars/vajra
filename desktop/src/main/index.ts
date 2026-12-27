import { app, dialog, Notification } from 'electron'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepare, startApp } from './app.js'
import { findUsable } from './vajra.js'

try {
  prepare()
} catch (error) {
  // Left uncaught, Electron would show the error and keep the program running.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void app.whenReady().then(async () => {
    // Installed, the app is the whole folder around its program, not only the archive its code is in.
    const appRoot = app.isPackaged ? dirname(process.execPath) : fileURLToPath(new URL('../..', import.meta.url))
    const running = await startApp({
      ...await findUsable(process.env),
      env: process.env,
      appRoot,
      show: true,
      pollMs: 2000,
      async chooseFolder(window) {
        const chosen = await dialog.showOpenDialog(window, { title: 'Folder the agent may work in', properties: ['openDirectory'] })
        return chosen.canceled ? null : chosen.filePaths[0] ?? null
      },
      async confirm(window, message, action) {
        const answer = await dialog.showMessageBox(window, { type: 'question', message, buttons: ['Cancel', action], defaultId: 0, cancelId: 0, noLink: true })
        return answer.response === 1
      },
      tell(window, message) {
        void dialog.showMessageBox(window, { type: 'warning', message, buttons: ['OK'] })
      },
      notify(title, body, clicked) {
        if (!Notification.isSupported()) return
        const notification = new Notification({ title, body })
        notification.on('click', clicked)
        notification.show()
      },
    })
    app.on('second-instance', () => { running.window.show(); running.window.focus() })
    // scripts/dev.mjs says what was saved.
    if (!app.isPackaged && process.env.VAJRA_DESKTOP_DEV === '1') {
      process.on('message', message => {
        if (message === 'pages') running.reloadPages()
        else if (message === 'vajra') running.restartDashboard()
      })
    }
  })
  app.on('window-all-closed', () => app.quit())
}
