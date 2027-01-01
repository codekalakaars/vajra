// The window: a bar with the projects beside it, one view for each terminal and one for the dashboard. Each is a separate,
// sandboxed web page with its own origin, so what an agent prints in a terminal cannot reach the
// buttons that change what agents may do.

import { app, BaseWindow, clipboard, Menu, nativeTheme, protocol, session as electronSession, WebContentsView, type Session, type WebContents } from 'electron'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ViewRegistry, type Channel } from './access.js'
import { ALERTS, Attention, fetchSessions, showSessionScript, startDashboard, type Address, type Dashboard, type Watched } from './dashboard.js'
import { addMenuEntry, menuState, removeMenuEntry, type MenuPlace } from './menu-entry.js'
import { cleanPaste, clipboardKey, lineCount } from './paste.js'
import { agentTitle, groupProjects, OpenedProjects, type OpenTerminal, type ProjectRow } from './projects.js'
import { spawnPty } from './pty.js'
import { SelfUpdater, type SelfUpdateState, type Trust } from './self-update.js'
import { Sessions } from './sessions.js'
import { agentRules, commandFor, decideUpdate, defaults, helperSignIn, installed, isAction, isDefault, isTool, latestVersion, projectDefaults, proposal, riskOf, riskOfChange, setDefault, setProjectDefault, shownProgram, toolName, TOOLS, withAgents, withLatest, type Command, type DefaultRow, type ProjectSetting, type ToolAction, type ToolId, type ToolState, type UpdateState } from './tools.js'
import { busyPorts, gitAbove, hasGit, listEntries, readHidden as readHiddenNames, readPorts, setupFlags, withAccess, type Access, type Entry, type Setup } from './setup.js'
import { startUpdate, UpdateQueue, type StartedUpdate } from './updates.js'
import { AGENTS, changeable, checkProject, checkSavedProject, grantedPlaces, holdProject, inTheWay, isAgent, isInside, launchArgs, safePath, sessionEnv, type Agent, type Programs, type Usable } from './vajra.js'

const DIST = fileURLToPath(new URL('..', import.meta.url))
const SCHEME = 'vajra-app'
const BAR_HEIGHT = 44
/** As wide as #projects in style.css. */
const SIDEBAR_WIDTH = 248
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

/** The dashboard's helpers dialog as a page of the settings: the same column, sizes and buttons as `views/style.css`. The page's own rules win a tie, so these name the dialog too. */
const HELPERS_PAGE = `
html:has(#helpers-dialog[open]) { overflow: hidden; }
#helpers-dialog[open] { --accent: #2b6cb0; --accent-text: #e6e8eb; --line: #23262b; --panel: #16181b; box-sizing: border-box; inset: 0; width: 100%; max-width: none; height: 100%; max-height: none; margin: 0; padding: 0 max(24px, calc(50% - 380px)); border: 0; border-radius: 0; background: #101214; color: #e6e8eb; }
#helpers-dialog .sys-dialog-head { position: static; padding: 28px 0 0; border: 0; background: none; }
#helpers-dialog .sys-dialog-head h2 { font-size: 22px; }
#helpers-dialog #helpers-body { padding: 8px 0 0; }
#helpers-dialog #helpers-body fieldset { margin-top: 32px; }
#helpers-dialog #helpers-body legend { font-size: 16px; }
#helpers-dialog #helpers-body .helper-foot { background: #101214; }
#helpers-dialog button { font-size: 14px; padding: 3px 9px; }
#helpers-dialog button.secondary { color: inherit; background: #1b1d20; border-color: #444a52; }
#helpers-dialog button.secondary[aria-pressed="true"] { background: #2b6cb0; border-color: #2b6cb0; }
#helpers-dialog button.helper-unfold { padding: 0; background: none; border-color: transparent; }
#helpers-dialog :focus-visible:not(h2) { outline-color: #63b3ed; }
#helpers-dialog input { accent-color: #2b6cb0; }`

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

/** Only for a running AppImage: the one kind that updates itself and puts itself in the applications menu. */
export interface SelfHost {
  version: string
  file: string
  feed: string
  /** What an update needs to be believed. With an empty list of keys, the app does not update itself. */
  trust: Trust
  get?: typeof fetch
  menu: MenuPlace
  icon: string
  /** Starts the app's file again. Called once everything here has ended. */
  restart(): void
}

export interface AppHost extends Usable {
  self?: SelfHost | null
  env: NodeJS.ProcessEnv
  appRoot: string
  /** Where the app keeps its own few choices. */
  dataDir: string
  /** Looks for vajra again, after it was installed or updated. */
  find(): Promise<Usable>
  /** The newest release of a tool; asked of npm unless given. */
  latest?(id: ToolId, installed?: { version?: string | null; path?: string | null } | null): Promise<string | null>
  /** `inside` is where to start looking. */
  chooseFolder(window: BaseWindow, inside?: string): Promise<string | null>
  confirm(window: BaseWindow, message: string, action: string): Promise<boolean>
  tell(window: BaseWindow, message: string): void
  notify(title: string, body: string, clicked: () => void): void
  show: boolean
  pollMs: number
}

interface Terminal {
  view: WebContentsView
  label: string
  /** The folder it works in; null for a tool's tab, which belongs to no project. */
  project: string | null
  startedAt: number
  /** Vajra's record of it, once the dashboard lists it. */
  id: string | null
  exited: number | null
  /** Set for a tab that installs, updates or signs in, which is no Vajra session. */
  tool: ToolId | null
}

const PANELS = { helpers: 'helpers-toggle', machine: 'system-toggle' } as const
const HELPERS_DIALOG = 'helpers-dialog'
const LATEST_FOR_MS = 60 * 60 * 1000
/** The app is often left open for days. */
const SELF_CHECK_MS = 6 * 60 * 60 * 1000

type RunnableCommand = Extract<Command, { file: string }>

interface UpdateJob {
  id: ToolId
  action: 'install' | 'update'
  command: RunnableCommand
  env: Record<string, string>
  before: string | null
}

export interface BarState {
  problem: string | null
  /** The tabs: the current project's terminals, and any tool being signed in to. */
  sessions: { key: number; label: string; exited: number | null; waiting: boolean; selected: boolean }[]
  projects: ProjectRow[]
  /** Folders with records only, never opened here. */
  others: ProjectRow[]
  current: string | null
  /** What agents are allowed in the current project; null when it is not one the person opened. */
  setup: (Setup & { git: boolean; gitAbove: boolean }) | null
  /** Its setup page, while that is open. Files are listed only once Vajra has said what it hides; `failed` when it could not. */
  configuring: { entries: Entry[]; settings: ProjectSetting[] | null; loading: boolean; failed: boolean } | null
  /** The session the dashboard shows. */
  viewing: string | null
  sidebar: boolean
  dashboard: boolean
  waiting: number
  overloaded: number
  /** What the dashboard's own header would show; the bar shows it instead. */
  panels: { helpers: boolean; machine: { text: string; warn: boolean } | null }
  settings: boolean
  /** Agents the person took off the bar. */
  hidden: Agent[]
  tools: ToolState[]
  defaults: DefaultRow[] | null
  vajraInUse: string | null
  checking: boolean
  offline: boolean
  /** The app itself. `own` is null when it was not started from an AppImage. */
  self: { version: string; own: { updates: boolean; update: SelfUpdateState; automatic: boolean; menu: 'none' | 'ours' | 'other' } | null }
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
    held.get(key)?.()
    held.delete(key)
    publish()
    if (terminal !== undefined && terminal.tool !== null && !closed) void afterTool(terminal.tool)
  })
  // Replaced when vajra is installed or updated from the settings.
  let usable: Usable = { programs: host.programs, problem: host.problem }
  let settingsOpen = false
  /** The dashboard's helpers dialog, shown as a page of the settings. */
  let helpersOpen = false
  let panels: BarState['panels'] = { helpers: false, machine: null }
  let tools: ToolState[] = []
  let defaultRows: DefaultRow[] | null = null
  let checking = false
  let offline = false
  const latest = new Map<ToolId, { version: string; at: number }>()
  const updates = new Map<ToolId, UpdateState>()
  const runningUpdates = new Map<ToolId, StartedUpdate>()
  const updateQueue = new UpdateQueue()
  const prefsFile = join(host.dataDir, 'bar.json')
  const emptyFolder = join(host.dataDir, 'empty')
  mkdirSync(emptyFolder, { recursive: true })
  let hidden = readHidden()
  let automatic = readPrefs().automatic !== false
  const self = host.self ?? null
  const updater = self === null || self.trust.length === 0 ? null : new SelfUpdater({ version: self.version, file: self.file, feed: self.feed, trust: self.trust, ...(self.get === undefined ? {} : { get: self.get }), changed: () => publish() })
  let menu = self === null ? 'other' as const : menuState(self.menu, self.file)
  let selected: number | null = null
  /** Beside a terminal. */
  let dashboardShown = true
  /** With no terminal selected: the dashboard, or the project's own page. */
  let dashboardAlone = false
  const projects = new OpenedProjects(join(host.dataDir, 'projects.json'))
  /** What is being looked at. It may be a folder never opened here, which is then not saved. */
  let current = projects.current
  const lastSelected = new Map<string, number>()
  let viewing: string | null = null
  let sidebarShown = true
  let configuring: string | null = null
  /** What Vajra says of the project being set up. `hidden` is null when it could not be searched for secrets. */
  let asked: { path: string; hidden: string[] | null; settings: ProjectSetting[] | null } | null = null
  /** Kept while a session runs; see holdProject. */
  const held = new Map<number, () => void>()
  let address: Address | null = null
  let own: Dashboard | null = null
  let failures = 0
  let connecting: Promise<void> = Promise.resolve()
  let watched: Watched[] = []
  /** Whether the dashboard has listed the sessions, and with them every folder agents worked in. */
  let listed = false
  let counts = { waiting: 0, overloaded: 0 }
  let starting = false
  let closed = false
  let startupCheck: NodeJS.Timeout | null = null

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
  const window = new BaseWindow({ width: 1400, height: 900, minWidth: 800, minHeight: 500, title: `Vajra Desktop ${app.getVersion()}`, show: false, backgroundColor: '#101214' })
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
    // Its session list goes too: the projects beside the bar have it. And its header: the bar has the same buttons. The dialogs they open are inside it, so it is emptied, not removed.
    void dashboard.webContents.insertCSS('#dashboard-stop-box,body>header>h1,#helpers-toggle,#system-strip,#list-pane{display:none!important}body>header{padding:0!important;border:0!important}#status{position:fixed;top:8px;right:20px;z-index:5;background:Canvas}#status.running{display:none}#helpers-dialog::backdrop{background:#101214!important}' + HELPERS_PAGE)
  })
  dashboard.setVisible(false)
  window.contentView.addChildView(dashboard)

  function layout(): void {
    if (closed) return
    const [width = 0, height = 0] = window.getContentSize()
    const body = Math.max(0, height - BAR_HEIGHT)
    // The bar's page fills the window below the other views: they cover all but the bar and the projects.
    bar.setBounds({ x: 0, y: 0, width, height })
    const left = sidebarShown ? SIDEBAR_WIDTH : 0
    const room = Math.max(0, width - left)
    const showDashboard = address !== null && (selected === null ? dashboardAlone : dashboardShown)
    const side = !showDashboard ? 0 : selected === null ? room : Math.min(Math.max(420, Math.round(room * 0.45)), Math.max(0, room - 360))
    dashboard.setVisible(helpersOpen || (showDashboard && !settingsOpen))
    dashboard.setBounds(helpersOpen ? { x: 0, y: BAR_HEIGHT, width, height: body } : { x: width - side, y: BAR_HEIGHT, width: side, height: body })
    for (const [key, terminal] of terminals) {
      terminal.view.setVisible(key === selected && !settingsOpen)
      terminal.view.setBounds({ x: left, y: BAR_HEIGHT, width: room - side, height: body })
    }
  }

  function openTerminals(): OpenTerminal[] {
    return [...terminals].flatMap(([key, one]) => one.project === null ? [] : [{ key, project: one.project, title: one.label, startedAt: one.startedAt, id: one.id, exited: one.exited }])
  }

  function state(): BarState {
    const { listed, others } = groupProjects(projects.paths, watched, openTerminals())
    return {
      problem: usable.problem,
      sessions: [...terminals].filter(([, one]) => one.project === null || one.project === current).map(([key, terminal]) => (
        { key, label: terminal.label, exited: terminal.exited, waiting: terminal.exited === null && watched.some(one => one.id === terminal.id && one.waiting), selected: key === selected }
      )),
      projects: listed,
      others,
      current,
      setup: current !== null && projects.paths.includes(current) ? { ...projects.setup(current), git: hasGit(current), gitAbove: !hasGit(current) && gitAbove(current) } : null,
      configuring: configuring === null || configuring !== current ? null : {
        entries: listedEntries(configuring, projects.setup(configuring)),
        settings: asked?.path === configuring ? asked.settings : null,
        loading: asked?.path !== configuring,
        failed: asked?.path === configuring && asked.hidden === null,
      },
      viewing: selected === null && !dashboardAlone ? null : viewing,
      sidebar: sidebarShown,
      dashboard: selected === null ? dashboardAlone : dashboardShown,
      ...counts,
      panels,
      settings: settingsOpen,
      hidden,
      tools: tools.map(tool => ({ ...tool, update: updates.get(tool.id) ?? { status: 'idle' } as const })),
      defaults: defaultRows,
      vajraInUse: usable.programs?.vajra ?? null,
      checking,
      offline,
      self: { version: self?.version ?? app.getVersion(), own: self === null ? null : { updates: updater !== null, update: updater?.state ?? { status: 'idle' }, automatic, menu: menu === 'moved' ? 'ours' : menu } },
    }
  }

  function publish(): void {
    if (!closed) bar.webContents.send('bar:update', state())
  }

  /** Shows a terminal and its project; with null, the current project's last one, or that project's page. */
  function select(key: number | null): void {
    settingsOpen = false
    configuring = null
    closeHelpers()
    if (key === null || !terminals.has(key)) {
      const last = current === null ? undefined : lastSelected.get(current)
      const inProject = [...terminals].filter(([, one]) => one.project === current && current !== null).map(([one]) => one)
      key = last !== undefined && inProject.includes(last) ? last : inProject[0] ?? null
    }
    selected = key
    dashboardAlone = false
    const terminal = key === null ? undefined : terminals.get(key)
    viewing = terminal?.id ?? null
    if (key !== null && terminal !== undefined && terminal.project !== null) {
      current = terminal.project
      lastSelected.set(current, key)
    }
    layout()
    publish()
    follow()
    terminal?.view.webContents.focus()
  }

  /** The dashboard shows the session being looked at. Asked again at every poll: a new one takes a moment to be listed. */
  function follow(): void {
    if (viewing !== null && address !== null) void askDashboard(showSessionScript(viewing)).catch(() => {})
  }

  /** A session by its record: its terminal when the app has one, else the dashboard's page on it. */
  function showSession(id: string): void {
    const record = watched.find(one => one.id === id)
    if (record === undefined) return
    const open = [...terminals].find(([, one]) => one.id === id)
    if (open !== undefined) {
      select(open[0])
      return
    }
    settingsOpen = false
    configuring = null
    closeHelpers()
    selected = null
    dashboardAlone = true
    viewing = id
    if (record.project !== null) current = record.project
    layout()
    publish()
    follow()
  }

  function saved(done: boolean): void {
    if (!done) host.tell(window, 'The list of projects could not be saved, so this change lasts until the app closes.')
  }

  /** Its last open terminal, or with `page` (and when none is open) the page with its history. */
  function showProject(path: string, page: boolean): void {
    const { listed, others } = groupProjects(projects.paths, watched, openTerminals())
    // Only a folder the app itself listed: the page cannot name one of its own.
    if (![...listed, ...others].some(one => one.path === path)) return
    current = path
    if (projects.paths.includes(path)) saved(projects.show(path))
    if (page) showPage()
    else select(null)
  }

  /** The current project's own page, or with `setup` the page that sets it up. */
  function showPage(setup: string | null = null): void {
    settingsOpen = false
    configuring = setup
    closeHelpers()
    selected = null
    dashboardAlone = false
    viewing = null
    layout()
    publish()
    bar.webContents.focus()
    if (setup !== null) void askAbout(setup)
  }

  /** Nothing before Vajra has said what is a secret there, so that none is offered as an ordinary file. */
  function listedEntries(project: string, setup: Setup): Entry[] {
    return asked?.path === project && asked.hidden !== null ? listEntries(project, setup, asked.hidden) : []
  }

  function projectEnv(project: string): Record<string, string> {
    return sessionEnv(host.env, usable.programs, project, host.appRoot)
  }

  /** What Vajra hides there by itself, and the project's own settings. */
  async function askAbout(project: string): Promise<void> {
    const { programs } = usable
    if (programs === null || changingVajra()) return
    try {
      const { at, release } = holdProject(project)
      try {
        checkSavedProject(project, programs, host.appRoot, host.dataDir, ownFiles())
        const env = projectEnv(project)
        // Those not offered here too: a setting of the project counts for them on the command line.
        const [proposed, settings, ...rules] = await Promise.all([proposal(programs.vajra, env, at), projectDefaults(programs.vajra, env, at), ...AGENTS.map(agent => agentRules(programs.vajra, env, at, agent))])
        if (closed || configuring !== project) return
        const known = AGENTS.flatMap((agent, index) => rules[index] == null ? [] : [{ name: agentTitle(agent), rules: rules[index] }])
        // With one unknown, what a change would loosen could not be said, so none is offered.
        asked = { path: project, hidden: readHiddenNames(proposed), settings: settings === null || known.length < AGENTS.length ? null : withAgents(settings, known) }
        publish()
      } finally {
        release()
      }
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
    }
  }

  /** Only for the project whose setup page is open. */
  function changeSetup(change: (setup: Setup, project: string) => Setup | null): void {
    if (configuring === null || configuring !== current) return
    const next = change(projects.setup(configuring), configuring)
    if (next !== null) saved(projects.configure(configuring, next))
    publish()
  }

  function setAccess(path: unknown, access: unknown): void {
    changeSetup((setup, project) => {
      // Only what the page was shown, so it cannot name a place of its own.
      const entry = listedEntries(project, setup).find(one => one.path === path)
      return entry === undefined || entry.choices.length < 2 || !entry.choices.includes(access as Access) ? null : withAccess(setup, entry.path, access as Access)
    })
  }

  async function addFolder(): Promise<void> {
    const project = configuring
    if (project === null) return
    const folder = await host.chooseFolder(window, project)
    if (folder === null || closed || configuring !== project) return
    let real: string
    try { real = realpathSync(folder) } catch { return }
    const path = `${relative(project, real)}/`
    if (path.startsWith('../') || path === '/' || isAbsolute(path)) {
      host.tell(window, 'Pick a folder inside this project.')
      return
    }
    changeSetup(setup => {
      const next = withAccess(setup, path, 'edit')
      if (!next.edit.includes(path)) host.tell(window, 'A folder above that one is already hidden or open for editing as a whole.')
      return next.edit.includes(path) ? next : null
    })
  }

  function setPorts(kind: unknown, text: unknown): void {
    if ((kind !== 'publish' && kind !== 'reach') || typeof text !== 'string') return
    const ports = readPorts(text)
    if (ports === null) host.tell(window, 'Ports are numbers from 1 to 65535, with a comma or a space between them.')
    changeSetup(setup => ports === null ? null : { ...setup, [kind]: ports })
  }

  async function changeProjectSetting(name: unknown, value: unknown): Promise<void> {
    const { programs } = usable
    const project = configuring
    if (programs === null || project === null || typeof name !== 'string' || !(value === null || isDefault(name, value))) return
    const row = asked?.path === project ? asked.settings?.find(one => one.name === name) : undefined
    if (row === undefined) return
    const risk = riskOfChange(row, value as string | null)
    if (risk !== null && !await host.confirm(window, `In ${basename(project)}: ${risk}`, 'Change it')) return
    try {
      const { at, release } = holdProject(project)
      try {
        if (!await setProjectDefault(programs.vajra, projectEnv(project), at, row.name, value as string | null)) host.tell(window, 'Vajra did not accept that change, so nothing was changed.')
      } finally {
        release()
      }
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
      return
    }
    await askAbout(project)
  }

  function forgetProject(path: string): void {
    if (!projects.paths.includes(path)) return
    if ([...terminals.values()].some(one => one.project === path)) {
      host.tell(window, 'Close its open sessions first.')
      return
    }
    saved(projects.forget(path))
    if (current === path) {
      current = null
      select(null)
    } else publish()
  }

  /** Asks for a folder and makes it the current project, or null. */
  async function pickProject(programs: Programs): Promise<string | null> {
    const folder = await host.chooseFolder(window)
    if (folder === null || closed) return null
    const project = checkProject(folder, programs, host.appRoot, host.dataDir, ownFiles())
    saved(projects.open(project))
    current = project
    return project
  }

  async function openProject(): Promise<void> {
    if (starting || closed) return
    if (usable.programs === null) {
      host.tell(window, usable.problem ?? 'Vajra cannot be used.')
      return
    }
    starting = true
    try {
      const known = new Set(projects.paths)
      const project = await pickProject(usable.programs)
      // A new one is set up first; one opened before goes on where it was.
      if (project !== null && !known.has(project)) showPage(project)
      else if (project !== null) select(null)
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
    } finally {
      starting = false
    }
  }

  async function paste(contents: WebContents): Promise<void> {
    const text = cleanPaste(await clipboard.readText())
    if (text === '') return
    const lines = lineCount(text)
    if (lines > 1 && !await host.confirm(window, `Paste ${lines} lines into the terminal? Each line may run as it arrives.`, 'Paste')) return
    if (!contents.isDestroyed()) contents.send('term:paste', text)
  }

  async function addTerminal(key: number, label: string, project: string | null, tool: ToolId | null = null): Promise<void> {
    const view = new WebContentsView({ webPreferences: webPreferences({ preload: join(DIST, 'preload', 'terminal.cjs') }) })
    const contents = view.webContents
    const url = `${SCHEME}://term-${key}/`
    lockDown(contents, () => null)
    registry.set(contents.id, { kind: 'terminal', url, session: key })
    terminals.set(key, { view, label, project, startedAt: Date.now(), id: null, exited: null, tool })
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

  async function newSession(agent: Agent, commit = false): Promise<number | null> {
    const { programs, problem } = usable
    if (starting || closed || !isAgent(agent)) return null
    if (programs === null) {
      host.tell(window, problem ?? 'Vajra cannot be used.')
      return null
    }
    if (changingVajra()) {
      host.tell(window, 'Vajra is being updated. Start the session when that has finished.')
      return null
    }
    starting = true
    let release: (() => void) | null = null
    try {
      const project = current ?? await pickProject(programs)
      if (project === null) return null
      const folder = holdProject(project)
      release = folder.release
      checkSavedProject(project, programs, host.appRoot, host.dataDir, ownFiles())
      if (!projects.paths.includes(project)) saved(projects.open(project))
      const chosen = projects.setup(project)
      // The first session here has them; another one runs beside it without.
      const busy = await busyPorts(chosen.publish)
      const beside = [...terminals.values()].some(one => one.project === project && one.exited === null)
      if (busy.length > 0 && !beside) host.tell(window, `Something else on this machine uses port ${busy.join(' and ')}, so this session starts without it.`)
      const setup = { ...chosen, publish: chosen.publish.filter(port => !busy.includes(port)) }
      const env = projectEnv(project)
      const exposed = await changeable(programs.vajra, env, folder.at, ownFiles())
      if (exposed !== null) throw new Error(inTheWay(exposed))
      const rules = await agentRules(programs.vajra, env, folder.at, agent)
      if (rules === null) throw new Error('Vajra could not read its configuration, so nothing was started. "vajra config validate" in a terminal says why.')
      // The setup page shows these as hidden, and only the balanced preset hides them by itself.
      const hideToo = rules.preset !== 'balanced'
      // Asked every time: 0.0.3 itself starts with nothing hidden when its search fails.
      const hidden = readHiddenNames(await proposal(programs.vajra, env, folder.at))
      if (hidden === null) throw new Error('This project could not be searched for secrets to hide, so nothing was started. "vajra init --json" in a terminal, in its folder, says why.')
      if (closed) return null
      const key = await sessions.startWith(programs.vajra, launchArgs(agent, setupFlags(folder.at, setup, commit, hidden, hideToo)), folder.at, env, made => addTerminal(made, agentTitle(agent), project))
      if (terminals.get(key)?.exited === null) {
        held.set(key, folder.release)
        release = null
      }
      select(key)
      return key
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
      return null
    } finally {
      release?.()
      starting = false
    }
  }

  async function closeSession(key: number, ask = true): Promise<void> {
    const terminal = terminals.get(key)
    if (terminal === undefined) return
    if (ask && terminal.exited === null && !await host.confirm(window, `Stop the session "${terminal.label}"${terminal.project === null ? '' : ` in ${basename(terminal.project) || terminal.project}`}?`, 'Stop')) return
    await sessions.close(key)
    if (closed || !terminals.has(key)) return
    dropView(key)
    if (selected === key) select(null)
    else publish()
  }

  function loseDashboard(): void {
    own?.stop()
    own = null
    address = null
    panels = { helpers: false, machine: null }
    helpersOpen = false
    layout()
    publish()
  }

  async function connectDashboard(): Promise<void> {
    const { programs } = usable
    if (programs === null || closed || changingVajra()) return
    const started = await startDashboard(programs, toolEnv(), homedir())
    if (closed || changingVajra()) {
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
    if (closed || own !== started || changingVajra()) {
      if (own === started) loseDashboard()
      else started.stop()
      return started.exited
    }
    // A change of fragment alone would not load the page again, and the page signs in only as it loads.
    await dashboard.webContents.loadURL('about:blank')
    if (closed || own !== started || changingVajra()) {
      if (own === started) loseDashboard()
      else started.stop()
      return started.exited
    }
    // The reason is not passed on: it would repeat the address, token and all.
    await dashboard.webContents.loadURL(started.address.url).catch(() => { throw new Error('the dashboard page did not load') })
    if (own !== started || changingVajra()) started.stop()
    layout()
  }

  /** The page is read from a world of its own, which the page's own code cannot reach. */
  function askDashboard(code: string): Promise<unknown> {
    return dashboard.webContents.executeJavaScriptInIsolatedWorld(999, [{ code }])
  }

  async function readPanels(): Promise<BarState['panels']> {
    const found = await askDashboard(`(() => {
      const machine = document.getElementById('${PANELS.machine}')
      return { helpers: document.getElementById('${PANELS.helpers}') !== null, text: machine === null || machine.hidden ? '' : machine.textContent, warn: machine !== null && machine.classList.contains('sys-warn') }
    })()`).catch(() => null) as { helpers?: unknown; text?: unknown; warn?: unknown } | null
    const text = typeof found?.text === 'string' ? found.text.trim().slice(0, 80) : ''
    return { helpers: found?.helpers === true, machine: text === '' ? null : { text, warn: found?.warn === true } }
  }

  async function openHelpers(): Promise<void> {
    if (address === null || !panels.helpers || helpersOpen) return
    helpersOpen = true
    settingsOpen = true
    layout()
    publish()
    dashboard.webContents.focus()
    // Answers when the dialog is closed, however that is done, or when its page goes away.
    await askDashboard(`new Promise(done => {
      const dialog = document.getElementById('${HELPERS_DIALOG}')
      const back = document.getElementById('helpers-close')
      if (back !== null) back.textContent = 'Back to Settings'
      document.getElementById('${PANELS.helpers}')?.click()
      if (dialog === null || !dialog.open) done()
      else dialog.addEventListener('close', () => done(), { once: true })
    })`).catch(() => {})
    if (closed || !helpersOpen) return
    helpersOpen = false
    layout()
    publish()
    if (settingsOpen) bar.webContents.focus()
  }

  function closeHelpers(): void {
    if (!helpersOpen) return
    helpersOpen = false
    void askDashboard(`document.getElementById('${HELPERS_DIALOG}')?.close()`).catch(() => {})
  }

  function revealDashboard(): void {
    if (selected === null) dashboardAlone = true
    else dashboardShown = true
    settingsOpen = false
    layout()
    publish()
  }

  async function openMachine(): Promise<void> {
    if (address === null) return
    closeHelpers()
    revealDashboard()
    dashboard.webContents.focus()
    await askDashboard(`document.getElementById('${PANELS.machine}')?.click()`).catch(() => {})
  }

  function readPrefs(): { hidden?: unknown; automatic?: unknown } {
    try {
      const saved: unknown = JSON.parse(readFileSync(prefsFile, 'utf-8'))
      return typeof saved === 'object' && saved !== null ? saved : {}
    } catch {
      return {}
    }
  }

  function savePrefs(): void {
    try { writeFileSync(prefsFile, `${JSON.stringify({ hidden, automatic })}\n`) } catch { host.tell(window, 'That choice could not be saved, so it lasts until the app closes.') }
    publish()
  }

  function readHidden(): Agent[] {
    const saved = readPrefs().hidden
    return AGENTS.filter(agent => agent !== 'shell' && Array.isArray(saved) && saved.includes(agent))
  }

  function showAgent(agent: Agent, shown: boolean): void {
    if (agent === 'shell') return
    hidden = AGENTS.filter(one => one === agent ? !shown : hidden.includes(one))
    savePrefs()
  }

  /** The new version is put in place while this one runs, and is what the next start opens. */
  async function restartToUpdate(): Promise<void> {
    if (self === null || updater?.state.status !== 'ready') return
    await leave('Restart', () => self.restart())
  }

  /** What no session may change: the AppImage, and the menu entry that starts it, also before there is one, since it can be added while sessions run. */
  function ownFiles(): string[] {
    return self === null ? [] : [self.file, self.menu.entry]
  }

  function changeMenu(add: boolean): void {
    if (self === null) return
    try {
      if (add) addMenuEntry(self.menu, self.file, self.icon)
      else removeMenuEntry(self.menu)
    } catch (error) {
      host.tell(window, `The applications menu was not changed: ${error instanceof Error ? error.message : String(error)}`)
    }
    menu = menuState(self.menu, self.file)
    publish()
  }

  /** Where agents work or worked, and what else they may write: a program from there may be the agent's own, so the app runs none of them outside the sandbox. The home folder is left out, since everything of the person's is in it. */
  const agentFolders = (): string[] => [...new Set([...projects.paths, ...watched.flatMap(one => one.project ?? []), ...[...terminals.values()].flatMap(one => one.project ?? []), ...grantedPlaces(host.env, homedir())])].filter(folder => !isInside(homedir(), folder))
  const toolEnv = (): Record<string, string> => {
    const env = sessionEnv(host.env, usable.programs, null, host.appRoot)
    return { ...env, PATH: safePath(env.PATH ?? '', agentFolders()) }
  }
  const newestOf = (id: ToolId, state: { version?: string | null; path?: string | null } | null): Promise<string | null> =>
    host.latest === undefined ? latestVersion(id, fetch, state) : host.latest(id, state)

  let checks: Promise<void> = Promise.resolve()
  /** Looks at what is installed, then asks npm for the latest versions, at most once an hour unless `again`. */
  function checkTools(again: boolean): Promise<void> {
    return checks = checks.then(async () => {
      if (closed) return
      checking = true
      publish()
      // Which folders agents work in is known once the sessions are listed; until then nothing is run.
      for (let tries = 0; tries < 20 && !listed && usable.programs !== null && !closed; tries++) {
        await poll()
        if (!listed) await new Promise(done => setTimeout(done, 500))
      }
      if (closed || (!listed && usable.programs !== null)) {
        checking = false
        publish()
        return
      }
      const env = toolEnv()
      const known = (state: ToolState): ToolState => withLatest(state, latest.get(state.id)?.version ?? null)
      try {
        const { programs } = usable
        const [found, rows, helpers] = await Promise.all([
          Promise.all(TOOLS.map(id => installed(id, env, homedir(), agentFolders()))),
          programs === null ? null : defaults(programs.vajra, env, emptyFolder),
          programs === null ? null : helperSignIn(programs.vajra, env, homedir()),
        ])
        for (const one of found) if (one.id === 'codex' && one.path !== null) one.helperSignIn = helpers
        tools = found.map(known)
        defaultRows = rows
        publish()
        const old = TOOLS.filter(id => again || Date.now() - (latest.get(id)?.at ?? 0) > LATEST_FOR_MS)
        const answers = await Promise.all(old.map(async id => ({ id, version: await newestOf(id, found.find(one => one.id === id) ?? null) })))
        for (const { id, version } of answers) if (version !== null) latest.set(id, { version, at: Date.now() })
        if (answers.length > 0) offline = answers.every(answer => answer.version === null)
        tools = found.map(known)
      } finally {
        checking = false
        publish()
      }
    }).catch(() => {})
  }

  function toggleSettings(): void {
    // From the helpers it goes back to the settings.
    settingsOpen = helpersOpen || !settingsOpen
    closeHelpers()
    layout()
    publish()
    if (settingsOpen) {
      bar.webContents.focus()
      void checkTools(false)
    } else if (selected !== null) terminals.get(selected)?.view.webContents.focus()
  }

  function sessionsRunning(): number {
    return Math.max(watched.filter(one => one.state === 'running').length, [...terminals.values()].filter(terminal => terminal.tool === null && terminal.exited === null).length)
  }

  function changingVajra(): boolean {
    const status = updates.get('vajra')?.status
    if (status === 'queued' || status === 'running') return true
    return [...terminals.values()].some(terminal => terminal.tool === 'vajra' && terminal.exited === null)
  }

  async function runTool(id: ToolId, action: ToolAction): Promise<number | null> {
    const forHelpers = action === 'helper-login'
    if (starting || closed || (action !== 'login' && !forHelpers)) return null
    starting = true
    try {
      const name = toolName(id)
      const env = toolEnv()
      const { programs } = usable
      const command: Command = forHelpers && id === 'codex' && programs !== null ? { file: programs.vajra, args: ['helper-login'], text: 'vajra helper-login', lock: id } : await commandFor(id, action, env, agentFolders())
      if (closed) return null
      if ('manual' in command) {
        host.tell(window, command.manual)
        return null
      }
      if ([...terminals.values()].some(terminal => terminal.tool === id && terminal.exited === null)) {
        host.tell(window, `${name} is already being changed in another tab. Let that finish first.`)
        return null
      }
      const program = shownProgram(command.file)
      const agreed = forHelpers
        ? await host.confirm(window, `Set up Codex helpers?\n\nYou sign in to ChatGPT once, in a new tab here. After that, agents you allow in Settings → Helpers, such as Claude Code, can hand tasks to Codex.\n\nYour own Codex sign-in stays as it is.\n\nThis runs "${command.text}" (${program}).`, 'Continue')
        : await host.confirm(window, `Run "${command.text}"?\n\nThe program is ${program}.\n\nIt works on ${name} itself, so it runs outside the sandbox.`, 'Run')
      if (!agreed || closed) return null
      const key = await sessions.startWith(command.file, command.args, homedir(), env, made => addTerminal(made, forHelpers ? 'Set up Codex helpers' : `Sign in to ${name} · not sandboxed`, null, id))
      select(key)
      return key
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
      return null
    } finally {
      starting = false
    }
  }

  function enqueueUpdates(jobs: UpdateJob[]): void {
    const runnable = jobs.filter(job => !updateQueue.isActive(job.id))
    if (runnable.length === 0) return
    for (const job of runnable) updates.set(job.id, { status: 'queued' })
    if (runnable.some(job => job.id === 'vajra')) loseDashboard()
    publish()
    for (const job of runnable) {
      void updateQueue.run(job.id, job.command.lock, () => {
        updates.set(job.id, { status: 'queued' })
        publish()
      }, () => performUpdate(job)).catch(() => {})
    }
  }

  async function performUpdate(job: UpdateJob): Promise<void> {
    if (closed) return
    const { id, command, env, before } = job
    updates.set(id, { status: 'running', line: null })
    publish()
    const started = startUpdate(command.file, command.args, {
      cwd: homedir(),
      env,
      onProgress: line => {
        if (closed) return
        updates.set(id, { status: 'running', line })
        publish()
      },
    })
    runningUpdates.set(id, started)
    try {
      const result = await started.result
      if (closed) return
      const after = await installed(id, env, homedir(), agentFolders())
      if (closed) return
      const newest = await newestOf(id, after)
      if (closed) return
      if (newest !== null) latest.set(id, { version: newest, at: Date.now() })
      const next = decideUpdate({ id, before: { version: before }, after, latest: newest, code: result.code, timedOut: result.timedOut, output: result.output })
      if (id === 'vajra') {
        // While the files are being replaced no session may start and the dashboard stays stopped.
        usable = await host.find()
        if (closed) return
        updates.set(id, next)
        publish()
        void poll()
      } else {
        updates.set(id, next)
        publish()
      }
    } catch (error) {
      if (!closed) {
        updates.set(id, { status: 'failed', reason: error instanceof Error ? error.message : String(error), output: '' })
        publish()
      }
    } finally {
      runningUpdates.delete(id)
    }
    if (!closed) await checkTools(false)
  }

  async function updateOne(id: ToolId, action: 'install' | 'update'): Promise<void> {
    if (closed) return
    if (updateQueue.isActive(id)) {
      host.tell(window, `${toolName(id)} is already being updated. Let that finish first.`)
      return
    }
    if (starting) return
    starting = true
    try {
      const name = toolName(id)
      const env = toolEnv()
      const command = await commandFor(id, action, env, agentFolders())
      if (closed) return
      if ('manual' in command) {
        host.tell(window, command.manual)
        return
      }
      // Its files are in use by every session on the machine, not only the app's.
      if (id === 'vajra') {
        const using = sessionsRunning()
        if (using > 0) {
          host.tell(window, `Stop the running session${using === 1 ? '' : 's'} first (${using}). Updating Vajra replaces files they are using.`)
          return
        }
      }
      if (!await host.confirm(window, `Run "${command.text}"?\n\nThe program is ${shownProgram(command.file)}.\n\nIt works on ${name} itself, so it runs outside the sandbox.`, 'Run') || closed) return
      if (updateQueue.isActive(id)) return
      const before = action === 'install' ? null : tools.find(tool => tool.id === id)?.version ?? null
      enqueueUpdates([{ id, action, command, env, before }])
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
    } finally {
      starting = false
    }
  }

  async function updateAll(): Promise<void> {
    if (closed || starting) return
    starting = true
    try {
      const env = toolEnv()
      const outdated = tools.filter(tool => tool.outdated === true)
      const jobs: UpdateJob[] = []
      const notes: string[] = []
      let vajraBlocked = false
      for (const tool of outdated) {
        if (updateQueue.isActive(tool.id)) {
          notes.push(`${tool.name} is already being updated.`)
          continue
        }
        if (tool.id === 'vajra' && sessionsRunning() > 0) {
          vajraBlocked = true
          continue
        }
        const command = await commandFor(tool.id, 'update', env, agentFolders())
        if (closed) return
        if ('manual' in command) {
          notes.push(command.manual)
          continue
        }
        jobs.push({ id: tool.id, action: 'update', command, env, before: tool.version })
      }
      if (jobs.length === 0) {
        const lines = [...(vajraBlocked ? ['Vajra is not updated while a session is running.'] : []), ...notes]
        host.tell(window, lines.length === 0 ? 'There is nothing to update.' : `Nothing was updated. ${lines.join(' ')}`)
        return
      }
      const lines = jobs.map(job => `- ${job.command.text}\n   with ${shownProgram(job.command.file)}`)
      if (vajraBlocked) lines.push('Vajra is not updated while a session is running.')
      for (const note of notes) lines.push(note)
      const message = `Run these commands?\n\n${lines.join('\n')}\n\nThey work on the programs themselves, so they run outside the sandbox.`
      if (!await host.confirm(window, message, 'Run all') || closed) return
      enqueueUpdates(jobs)
    } catch (error) {
      host.tell(window, error instanceof Error ? error.message : String(error))
    } finally {
      starting = false
    }
  }

  async function afterTool(id: ToolId): Promise<void> {
    if (id === 'vajra') {
      usable = await host.find()
      if (closed) return
      publish()
      void poll()
    }
    await checkTools(false)
  }

  async function changeDefault(name: unknown, value: unknown): Promise<void> {
    const { programs } = usable
    if (programs === null || typeof value !== 'string' || !isDefault(name, value)) return
    const risk = riskOf(name, value)
    if (risk !== null && !await host.confirm(window, risk, 'Change it')) return
    const env = toolEnv()
    if (!await setDefault(programs.vajra, env, emptyFolder, name, value)) host.tell(window, 'Vajra did not accept that change, so nothing was changed.')
    defaultRows = await defaults(programs.vajra, env, emptyFolder)
    publish()
  }

  let polling = false
  async function poll(): Promise<void> {
    if (polling || closed) return
    polling = true
    try {
      if (changingVajra()) return
      if (own === null || !own.alive()) await (connecting = connectDashboard())
      if (address === null || own === null || !own.alive()) return
      watched = await fetchSessions(address)
      listed = true
      for (const [key, terminal] of terminals) {
        if (terminal.project === null || terminal.id !== null || terminal.exited !== null) continue
        // A restart keeps the process the app started, so its id names the same session throughout.
        const pid = sessions.pid(key)
        terminal.id = watched.find(one => one.pid !== null && one.pid === pid && one.state === 'running')?.id ?? null
        if (key === selected) viewing = terminal.id
      }
      if (selected === null && viewing !== null && !watched.some(one => one.id === viewing)) {
        // Its record was removed.
        viewing = null
        dashboardAlone = false
        layout()
      }
      follow()
      panels = await readPanels()
      const seen = attention.update(watched)
      counts = { waiting: seen.waiting, overloaded: seen.overloaded }
      for (const alert of seen.fresh) {
        host.notify(ALERTS[alert].title, ALERTS[alert].body, () => {
          if (closed) return
          window.show()
          const cause = watched.find(one => alert === 'approval' ? one.waiting : one.overload)
          if (cause !== undefined) showSession(cause.id)
          revealDashboard()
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
  // The page names the project it showed: by the time the click arrives, another may be open.
  handle('bar:new', (project, agent, commit) => { if (isAgent(agent) && project === current) void newSession(agent, commit === true) })
  handle('bar:select', key => { if (typeof key === 'number') select(key) })
  handle('bar:close', key => { if (typeof key === 'number') void closeSession(key) })
  // From the settings, the button goes to the dashboard rather than hiding it unseen.
  handle('bar:dashboard', () => {
    if (selected === null) dashboardAlone = settingsOpen || !dashboardAlone
    else dashboardShown = settingsOpen || !dashboardShown
    // With nothing chosen, the project's newest session.
    if (selected === null && dashboardAlone && viewing === null) {
      const { listed, others } = groupProjects(projects.paths, watched, openTerminals())
      viewing = [...listed, ...others].find(one => one.path === current)?.sessions[0]?.id ?? null
    }
    settingsOpen = false
    closeHelpers()
    layout()
    publish()
    follow()
  })
  handle('bar:open-project', () => { void openProject() })
  handle('bar:project', (path, page) => { if (typeof path === 'string') showProject(path, page === true) })
  handle('bar:forget-project', path => { if (typeof path === 'string') forgetProject(path) })
  handle('bar:session', id => { if (typeof id === 'string') showSession(id) })
  handle('bar:setup', open => {
    if (current === null || !projects.paths.includes(current)) return
    showPage(open === true ? current : null)
  })
  handle('bar:setup-access', (path, access) => setAccess(path, access))
  handle('bar:setup-all', (access, shown) => {
    if (access !== 'read' && (access !== 'edit' || !Array.isArray(shown))) return
    changeSetup((setup, project) => access === 'read'
      ? { ...setup, edit: [] }
      // Only what the person saw: an agent may have made a folder since.
      : listedEntries(project, setup).filter(one => (shown as unknown[]).includes(one.path) && one.access === 'read' && one.choices.includes('edit') && !one.missing).reduce((next, one) => withAccess(next, one.path, 'edit'), setup))
  })
  handle('bar:setup-folder', () => { void addFolder() })
  handle('bar:setup-ports', (kind, text) => setPorts(kind, text))
  handle('bar:setup-setting', (name, value) => { void changeProjectSetting(name, value) })
  handle('bar:sidebar', () => { sidebarShown = !sidebarShown; layout(); publish() })
  handle('bar:panel', name => { if (name === 'helpers') void openHelpers(); else if (name === 'machine') void openMachine() })
  handle('bar:settings', () => toggleSettings())
  handle('bar:check', () => { void checkTools(true); void updater?.check(automatic) })
  handle('bar:self', what => {
    if (what === 'download') void updater?.check(true)
    else if (what === 'restart') void restartToUpdate()
    else if (what === 'add-menu' || what === 'remove-menu') changeMenu(what === 'add-menu')
    else if (what === 'automatic' || what === 'by-hand') {
      automatic = what === 'automatic'
      savePrefs()
      if (automatic) void updater?.check(true)
    }
  })
  handle('bar:update-all', () => { void updateAll() })
  handle('bar:tool', (id, action) => {
    if (!isTool(id) || !isAction(action)) return
    if (action === 'login' || action === 'helper-login') void runTool(id, action)
    else void updateOne(id, action)
  })
  handle('bar:show-agent', (agent, shown) => { if (isAgent(agent) && typeof shown === 'boolean') showAgent(agent, shown) })
  handle('bar:default', (name, value) => { void changeDefault(name, value) })

  async function shutdown(): Promise<void> {
    if (closed) return
    closed = true
    clearInterval(timer)
    clearInterval(selfTimer)
    if (startupCheck !== null) clearTimeout(startupCheck)
    const stopped = [...runningUpdates.values()]
    for (const one of stopped) one.stop()
    await Promise.all([
      updater?.stop(),
      sessions.closeAll(),
      Promise.all(stopped.map(one => one.result)),
    ])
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
  /** Asks first when something would be stopped. */
  async function leave(action: 'Quit' | 'Restart', after: () => void = () => {}): Promise<void> {
    if (closed || asking) return
    asking = true
    const count = sessions.running().length
    const activeUpdates = [...updates.values()].filter(one => one.status === 'queued' || one.status === 'running').length
    const parts: string[] = []
    if (count > 0) parts.push(`${count} running session${count === 1 ? '' : 's'}`)
    if (activeUpdates > 0) parts.push(`${activeUpdates} running update${activeUpdates === 1 ? '' : 's'}`)
    try {
      if (parts.length > 0 && !await host.confirm(window, `${action} and stop ${parts.join(' and ')}?`, action)) return
      await shutdown()
      after()
      app.quit()
    } finally {
      asking = false
    }
  }
  window.on('close', event => {
    if (closed) return
    event.preventDefault()
    void leave('Quit')
  })
  window.on('resize', layout)

  layout()
  await bar.webContents.loadURL(barUrl)
  publish()
  const timer = setInterval(() => void poll(), host.pollMs)
  const selfTimer = setInterval(() => void updater?.check(automatic), SELF_CHECK_MS)
  startupCheck = setTimeout(() => {
    if (closed) return
    void checkTools(false)
    void updater?.check(automatic)
  }, 1000)
  // The file was moved or renamed since it was added.
  if (menu === 'moved') changeMenu(true)
  void poll()

  return { window, bar, dashboard, terminals, sessions, newSession, openProject, closeSession, select, poll, state, shutdown, reloadPages, restartDashboard, paste, ownFiles, address: () => address }
}
