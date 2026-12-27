// The window: a bar, one view for each terminal and one for the dashboard. Each is a separate,
// sandboxed web page with its own origin, so what an agent prints in a terminal cannot reach the
// buttons that change what agents may do.

import { app, BaseWindow, clipboard, Menu, nativeTheme, protocol, session as electronSession, WebContentsView, type Session, type WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ViewRegistry, type Channel } from './access.js'
import { ALERTS, Attention, fetchSessions, startDashboard, type Address, type Dashboard, type Watched } from './dashboard.js'
import { cleanPaste, clipboardKey, lineCount } from './paste.js'
import { spawnPty } from './pty.js'
import { Sessions } from './sessions.js'
import { checkProject, isAgent, launchArgs, sessionEnv, titleOf, type Agent, type Usable } from './vajra.js'

const DIST = fileURLToPath(new URL('..', import.meta.url))
const SCHEME = 'vajra-app'
const BAR_HEIGHT = 44
const DASHBOARD_PARTITION = 'vajra-dashboard'
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; webrtc 'block'"
/** Nobody but root can listen here, so whatever is sent through it goes nowhere. */
const NOWHERE = '127.0.0.1:1'

const FILES: Record<string, [string, string]> = {
  '/bar.js': ['views/bar.js', 'text/javascript'],
  '/terminal.js': ['views/terminal.js', 'text/javascript'],
  '/style.css': ['views/style.css', 'text/css'],
  '/vendor/xterm.js': ['views/vendor/xterm.js', 'text/javascript'],
  '/vendor/addon-fit.js': ['views/vendor/addon-fit.js', 'text/javascript'],
  '/vendor/xterm.css': ['views/vendor/xterm.css', 'text/css'],
}

/** Must run before Electron is ready. */
export function prepare(): void {
  if (app.commandLine.hasSwitch('no-sandbox') || process.env.ELECTRON_DISABLE_SANDBOX !== undefined) {
    throw new Error('Vajra will not run with the sandbox of its window engine turned off.')
  }
  app.enableSandbox()
  // Every address the app uses is a number, so a name being looked up is something trying to get out.
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND , EXCLUDE 127.0.0.1')
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }])
}

export interface AppHost extends Usable {
  env: NodeJS.ProcessEnv
  appRoot: string
  chooseFolder(window: BaseWindow): Promise<string | null>
  confirm(window: BaseWindow, message: string, action: string): Promise<boolean>
  tell(window: BaseWindow, message: string): void
  notify(title: string, body: string, clicked: () => void): void
  show: boolean
  pollMs: number
}

interface Terminal {
  view: WebContentsView
  label: string
  exited: number | null
}

export interface BarState {
  problem: string | null
  sessions: { key: number; label: string; exited: number | null; waiting: boolean; selected: boolean }[]
  dashboard: boolean
  waiting: number
  overloaded: number
}

function webPreferences(extra: Electron.WebPreferences): Electron.WebPreferences {
  return { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false, disableDialogs: true, devTools: process.env.VAJRA_DESKTOP_DEVTOOLS === '1', ...extra }
}

/** No new windows, and no leaving `allowed`: a page that could navigate could become another page. */
function lockDown(contents: WebContents, allowed: () => string | null): void {
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const hold = (event: { preventDefault(): void; url: string }): void => {
    const prefix = allowed()
    if (prefix === null || !event.url.startsWith(prefix)) event.preventDefault()
  }
  contents.on('will-navigate', hold)
  contents.on('will-redirect', hold)
  contents.on('will-frame-navigate', hold)
  contents.on('will-attach-webview', event => event.preventDefault())
}

function denyPermissions(session: Session, allow: (permission: string, origin: string) => boolean): void {
  const originOf = (url: string): string => { try { return new URL(url).origin } catch { return '' } }
  session.setPermissionRequestHandler((_contents, permission, done, details) => done(allow(permission, originOf(details.requestingUrl))))
  session.setPermissionCheckHandler((_contents, permission, origin) => allow(permission, originOf(origin)))
}

export async function startApp(host: AppHost) {
  const registry = new ViewRegistry()
  const terminals = new Map<number, Terminal>()
  const attention = new Attention()
  const sessions = new Sessions(spawnPty, (key, code) => {
    const terminal = terminals.get(key)
    if (terminal !== undefined) terminal.exited = code
    publish()
  })
  let selected: number | null = null
  let dashboardShown = true
  let address: Address | null = null
  let own: Dashboard | null = null
  let failures = 0
  let connecting: Promise<void> = Promise.resolve()
  let watched: Watched[] = []
  let counts = { waiting: 0, overloaded: 0 }
  let starting = false
  let closed = false

  protocol.handle(SCHEME, async request => {
    const url = new URL(request.url)
    const page = url.hostname === 'bar' ? 'bar' : /^term-\d+$/.test(url.hostname) ? 'terminal' : null
    const file: [string, string] | undefined = page === null ? undefined : url.pathname === '/' ? [`views/${page}.html`, 'text/html'] : FILES[url.pathname]
    if (file === undefined) return new Response('not found', { status: 404 })
    return new Response(await readFile(join(DIST, file[0])), { headers: { 'content-type': `${file[1]}; charset=utf-8`, 'content-security-policy': CSP } })
  })

  // The app's own pages load nothing from any network, and the dashboard view only the dashboard.
  // The request filter does not see WebRTC, so a proxy that leads nowhere catches what goes round it.
  await electronSession.defaultSession.setProxy({ mode: 'fixed_servers', proxyRules: NOWHERE, proxyBypassRules: '<-loopback>' })
  const webRequests = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }
  electronSession.defaultSession.webRequest.onBeforeRequest(webRequests, (_details, done) => done({ cancel: true }))
  // The app's own pages have nothing to save; the dashboard's export does.
  electronSession.defaultSession.on('will-download', event => event.preventDefault())
  denyPermissions(electronSession.defaultSession, () => false)
  const dashboardSession = electronSession.fromPartition(DASHBOARD_PARTITION)
  await dashboardSession.setProxy({ mode: 'fixed_servers', proxyRules: NOWHERE, proxyBypassRules: '<-loopback>' })
  dashboardSession.webRequest.onBeforeRequest(webRequests, (details, done) => done({ cancel: address === null || !details.url.startsWith(`${address.origin}/`) }))
  // The dashboard's own policy says nothing of WebRTC. A second policy only ever adds limits.
  dashboardSession.webRequest.onHeadersReceived(webRequests, (details, done) => {
    const headers = details.responseHeaders ?? {}
    const name = Object.keys(headers).find(one => one.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
    done({ responseHeaders: { ...headers, [name]: [...(headers[name] ?? []), "webrtc 'block'"] } })
  })
  // The page's copy buttons write the clipboard. Nothing else is granted.
  denyPermissions(dashboardSession, (permission, origin) => permission === 'clipboard-sanitized-write' && origin === address?.origin)

  Menu.setApplicationMenu(null)
  // The dashboard follows the system's colours; the rest of the app is dark.
  nativeTheme.themeSource = 'dark'
  const window = new BaseWindow({ width: 1400, height: 900, minWidth: 800, minHeight: 500, title: titleOf(app.getVersion(), host.version, !app.isPackaged && process.env.VAJRA_DESKTOP_DEV === '1'), show: false, backgroundColor: '#101214' })
  // Shows it too, at its full size from the start.
  if (host.show) window.maximize()

  const bar = new WebContentsView({ webPreferences: webPreferences({ preload: join(DIST, 'preload', 'bar.cjs') }) })
  const barUrl = `${SCHEME}://bar/`
  lockDown(bar.webContents, () => null)
  registry.set(bar.webContents.id, { kind: 'bar', url: barUrl })
  window.contentView.addChildView(bar)

  const dashboard = new WebContentsView({ webPreferences: webPreferences({ partition: DASHBOARD_PARTITION }) })
  lockDown(dashboard.webContents, () => address === null ? null : `${address.origin}/`)
  dashboard.webContents.on('did-finish-load', () => {
    // Stopping the dashboard from inside the app would only blank this panel.
    void dashboard.webContents.insertCSS('#dashboard-stop-box{display:none!important}')
  })
  dashboard.setVisible(false)
  window.contentView.addChildView(dashboard)

  function layout(): void {
    if (closed) return
    const [width = 0, height = 0] = window.getContentSize()
    const body = Math.max(0, height - BAR_HEIGHT)
    const showDashboard = address !== null && (dashboardShown || terminals.size === 0)
    // With nothing below it, the bar fills the window and says how to start.
    bar.setBounds({ x: 0, y: 0, width, height: terminals.size === 0 && !showDashboard ? height : BAR_HEIGHT })
    const side = !showDashboard ? 0 : terminals.size === 0 ? width : Math.min(Math.max(420, Math.round(width * 0.45)), Math.max(0, width - 360))
    dashboard.setVisible(showDashboard)
    dashboard.setBounds({ x: width - side, y: BAR_HEIGHT, width: side, height: body })
    for (const [key, terminal] of terminals) {
      terminal.view.setVisible(key === selected)
      terminal.view.setBounds({ x: 0, y: BAR_HEIGHT, width: width - side, height: body })
    }
  }

  function state(): BarState {
    return {
      problem: host.problem,
      sessions: [...terminals].map(([key, terminal]) => {
        // A restart keeps the process the app started, so its id names the same session throughout.
        const pid = sessions.pid(key)
        return { key, label: terminal.label, exited: terminal.exited, waiting: terminal.exited === null && watched.some(one => one.pid === pid && one.waiting), selected: key === selected }
      }),
      dashboard: dashboardShown,
      ...counts,
    }
  }

  function publish(): void {
    if (!closed) bar.webContents.send('bar:update', state())
  }

  function select(key: number | null): void {
    selected = key !== null && terminals.has(key) ? key : terminals.keys().next().value ?? null
    layout()
    publish()
    if (selected !== null) terminals.get(selected)!.view.webContents.focus()
  }

  async function paste(contents: WebContents): Promise<void> {
    const text = cleanPaste(await clipboard.readText())
    if (text === '') return
    const lines = lineCount(text)
    if (lines > 1 && !await host.confirm(window, `Paste ${lines} lines into the terminal? Each line may run as it arrives.`, 'Paste')) return
    if (!contents.isDestroyed()) contents.send('term:paste', text)
  }

  async function addTerminal(key: number, label: string): Promise<void> {
    const view = new WebContentsView({ webPreferences: webPreferences({ preload: join(DIST, 'preload', 'terminal.cjs') }) })
    const contents = view.webContents
    const url = `${SCHEME}://term-${key}/`
    lockDown(contents, () => null)
    registry.set(contents.id, { kind: 'terminal', url, session: key })
    terminals.set(key, { view, label, exited: null })
    window.contentView.addChildView(view)

    // Every terminal request goes through the registry, and acts on the session recorded for this view.
    const on = (channel: Channel, run: (session: number, ...args: unknown[]) => void): void => {
      contents.ipc.on(channel, (event, ...args) => {
        const entry = registry.authorize(channel, { id: event.sender.id, isMainFrame: event.senderFrame === event.sender.mainFrame, url: event.senderFrame?.url ?? '' })
        if (entry?.session !== undefined) run(entry.session, ...args)
      })
    }
    on('term:ready', session => sessions.attach(session, {
      data: data => { if (!contents.isDestroyed()) contents.send('term:data', data) },
      exit: code => { if (!contents.isDestroyed()) contents.send('term:exit', code) },
    }))
    on('term:input', (session, data) => sessions.input(session, data))
    on('term:resize', (session, cols, rows) => sessions.resize(session, cols, rows))
    on('term:ack', (session, length) => sessions.ack(session, length))

    // Copy and paste are decided here, on the person's own key press. A browser would hand the page the
    // clipboard on Ctrl+V and on a middle click, so neither reaches it: the program gets the key itself.
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const action = clipboardKey(input)
      if (action === null) return
      event.preventDefault()
      if (action === 'copy') contents.copy()
      else if (action === 'paste') void paste(contents)
      else sessions.input(key, '\x16')
    })
    contents.on('before-mouse-event', (event, mouse) => { if (mouse.button === 'middle') event.preventDefault() })
    try {
      await contents.loadURL(url)
    } catch (error) {
      dropView(key)
      throw error
    }
  }

  function dropView(key: number): void {
    const terminal = terminals.get(key)
    if (closed || terminal === undefined) return
    terminals.delete(key)
    registry.delete(terminal.view.webContents.id)
    window.contentView.removeChildView(terminal.view)
    terminal.view.webContents.close()
  }

  async function newSession(agent: Agent): Promise<number | null> {
    const programs = host.programs
    if (starting || closed || !isAgent(agent)) return null
    if (programs === null) {
      host.tell(window, host.problem ?? 'Vajra cannot be used.')
      return null
    }
    starting = true
    try {
      const folder = await host.chooseFolder(window)
      if (folder === null || closed) return null
      const project = checkProject(folder, programs, host.appRoot)
      const label = `${agent} · ${basename(project) || project}`
      const key = await sessions.startWith(programs.vajra, launchArgs(agent, programs), project, sessionEnv(host.env, programs, project, host.appRoot), made => addTerminal(made, label))
      select(key)
      return key
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
      return null
    } finally {
      starting = false
    }
  }

  async function closeSession(key: number, ask = true): Promise<void> {
    const terminal = terminals.get(key)
    if (terminal === undefined) return
    if (ask && terminal.exited === null && !await host.confirm(window, `Stop the session "${terminal.label}"?`, 'Stop')) return
    await sessions.close(key)
    if (closed || !terminals.has(key)) return
    dropView(key)
    select(selected === key ? null : selected)
  }

  function loseDashboard(): void {
    own?.stop()
    own = null
    address = null
    layout()
  }

  async function connectDashboard(): Promise<void> {
    if (host.programs === null || closed) return
    const started = await startDashboard(host.programs, sessionEnv(host.env, host.programs, null, host.appRoot), homedir())
    if (closed) {
      started.stop()
      return started.exited
    }
    own = started
    address = started.address
    failures = 0
    // Once it has gone, its port may be anyone's: stop sending there at once.
    void started.exited.then(() => { if (own === started && !closed) loseDashboard() })
    // The one place this view may connect to; see NOWHERE.
    await dashboardSession.setProxy({ mode: 'fixed_servers', proxyRules: NOWHERE, proxyBypassRules: `<-loopback>;${new URL(address.origin).host}` })
    // A change of fragment alone would not load the page again, and the page signs in only as it loads.
    await dashboard.webContents.loadURL('about:blank')
    // The reason is not passed on: it would repeat the address, token and all.
    await dashboard.webContents.loadURL(started.address.url).catch(() => { throw new Error('the dashboard page did not load') })
    layout()
  }

  let polling = false
  async function poll(): Promise<void> {
    if (polling || closed) return
    polling = true
    try {
      if (own === null || !own.alive()) await (connecting = connectDashboard())
      if (address === null || own === null || !own.alive()) return
      watched = await fetchSessions(address)
      const seen = attention.update(watched)
      counts = { waiting: seen.waiting, overloaded: seen.overloaded }
      for (const alert of seen.fresh) {
        host.notify(ALERTS[alert].title, ALERTS[alert].body, () => {
          dashboardShown = true
          window.show()
          layout()
          publish()
        })
      }
      failures = 0
      publish()
    } catch {
      // One slow answer is not a dead dashboard; several in a row are, so start another.
      failures += 1
      if (failures >= 5) loseDashboard()
    } finally {
      polling = false
    }
  }

  const handle = (channel: Channel, run: (...args: unknown[]) => unknown): void => {
    bar.webContents.ipc.handle(channel, (event, ...args) => {
      const entry = registry.authorize(channel, { id: event.sender.id, isMainFrame: event.senderFrame === event.sender.mainFrame, url: event.senderFrame?.url ?? '' })
      if (entry === null) throw new Error('not allowed')
      return run(...args)
    })
  }
  handle('bar:state', () => state())
  handle('bar:new', agent => { if (isAgent(agent)) void newSession(agent) })
  handle('bar:select', key => { if (typeof key === 'number') select(key) })
  handle('bar:close', key => { if (typeof key === 'number') void closeSession(key) })
  handle('bar:dashboard', () => { dashboardShown = !dashboardShown; layout(); publish() })

  async function shutdown(): Promise<void> {
    if (closed) return
    closed = true
    clearInterval(timer)
    await sessions.closeAll()
    // One still starting stops itself once it sees the app is closed.
    await connecting.catch(() => {})
    own?.stop()
    await own?.exited
    window.destroy()
  }

  /** For development: load the app's own pages again. Sessions keep running, but what was on their screens is gone. */
  function reloadPages(): void {
    if (closed) return
    bar.webContents.reloadIgnoringCache()
    for (const [key, terminal] of terminals) {
      // The page reports its real size once loaded, and that change makes full-screen programs draw again.
      sessions.resize(key, 80, 24)
      terminal.view.webContents.reloadIgnoringCache()
    }
  }

  /** For development: Vajra was built again, and the dashboard still runs the old one. */
  function restartDashboard(): void {
    if (closed) return
    loseDashboard()
    void poll()
  }

  let asking = false
  window.on('close', event => {
    if (closed) return
    event.preventDefault()
    if (asking) return
    asking = true
    const count = sessions.running().length
    void (count === 0 ? Promise.resolve(true) : host.confirm(window, `Quit and stop ${count} running session${count === 1 ? '' : 's'}?`, 'Quit'))
      .then(async yes => { if (yes) { await shutdown(); app.quit() } })
      .finally(() => { asking = false })
  })
  window.on('resize', layout)

  layout()
  await bar.webContents.loadURL(barUrl)
  publish()
  const timer = setInterval(() => void poll(), host.pollMs)
  void poll()

  return { window, bar, dashboard, terminals, sessions, newSession, closeSession, select, poll, state, shutdown, reloadPages, restartDashboard, paste, address: () => address }
}
