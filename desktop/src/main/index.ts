import { app, dialog, Notification } from 'electron'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepare, startApp } from './app.js'
import { OpenedProjects } from './projects.js'
import { joinPaths } from './tools.js'
import { choicesFolder, findUsable, grantedPlaces, loginShellPath } from './vajra.js'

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
    // Started from the applications menu, the app has none of what a shell's own files add to PATH.
    const env = { ...process.env, PATH: joinPaths(process.env.PATH ?? '', await loginShellPath(process.env)) }
    const dataDir = choicesFolder(env, homedir())
    // Not from where agents may write: one of them could have made it.
    const find = () => findUsable(env, [...new OpenedProjects(join(dataDir, 'projects.json')).paths, ...grantedPlaces(env, homedir())])
    const running = await startApp({
      ...await find(),
      find,
      env,
      appRoot,
      dataDir,
      show: true,
      pollMs: 2000,
      async chooseFolder(window, inside) {
        const chosen = await dialog.showOpenDialog(window, { title: inside === undefined ? 'Folder of the project' : 'Folder agents may edit', properties: ['openDirectory'], ...(inside === undefined ? {} : { defaultPath: inside }) })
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
