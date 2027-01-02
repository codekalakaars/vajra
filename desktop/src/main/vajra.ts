// Finding the installed vajra and saying exactly how it is started. The app holds no copy of Vajra.

import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const AGENTS = ['shell', 'claude', 'opencode', 'codex'] as const
export type Agent = (typeof AGENTS)[number]

export function isAgent(value: unknown): value is Agent {
  return typeof value === 'string' && (AGENTS as readonly string[]).includes(value)
}

export interface Programs {
  vajra: string
  node: string
}

/** The only command lines the app starts in a terminal. `rights` are the flags of setup.ts: what the person chose for this project. */
export function launchArgs(agent: Agent, rights: readonly string[] = []): string[] {
  if (!isAgent(agent)) throw new Error('unknown kind of session')
  return ['--stop-with-parent', ...rights, ...(agent === 'shell' ? [] : [agent])]
}

function real(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** Every place passed on the way to `path`: a link counts where it sits, since whoever can write there can point it elsewhere. */
export function placesOf(path: string): string[] {
  const places: string[] = []
  // Not resolve(): it drops "link/.." as if a link led nowhere else.
  const parts = (isAbsolute(path) ? path : join(process.cwd(), path)).split(sep).filter(part => part !== '')
  let at: string = sep
  let links = 0
  while (parts.length > 0) {
    const part = parts.shift()!
    if (part === '.') continue
    if (part === '..') { at = dirname(at); continue }
    const next = join(at, part)
    places.push(next)
    let target: string | null = null
    try { target = readlinkSync(next) } catch {}
    if (target === null) { at = next; continue }
    links += 1
    if (links > 40) break
    parts.unshift(...target.split(sep).filter(piece => piece !== ''))
    if (isAbsolute(target)) at = sep
  }
  return places
}

/** Whether reaching `child` passes through `parent`, or ends in it. */
export function isInside(child: string, parent: string): boolean {
  const outer = real(parent)
  const prefix = outer.endsWith(sep) ? outer : outer + sep
  return placesOf(child).some(place => place === outer || place.startsWith(prefix))
}

/** PATH without empty or relative entries, and without any folder an agent working in `keepOut` could write. */
export function safePath(path: string, keepOut: readonly string[]): string {
  return path
    .split(delimiter)
    .filter(entry => isAbsolute(entry) && !keepOut.some(folder => isInside(entry, folder)))
    .join(delimiter)
}

/** What an AppImage's own start leaves in the environment. */
const APPIMAGE_NAMES = new Set(['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD'])

/** `project` is null for the dashboard, which works in no project: its PATH keeps the person's own tools. */
export function sessionEnv(env: NodeJS.ProcessEnv, programs: Pick<Programs, 'node'> | null, project: string | null, appRoot: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    // What the app's own runtime and `npm start` added is no part of the person's session.
    if (value === undefined || /^(ELECTRON_|npm_|VAJRA_DESKTOP_)/.test(name) || APPIMAGE_NAMES.has(name)) continue
    out[name] = value
  }
  const path = safePath(env.PATH ?? '', project === null ? [appRoot] : [project, appRoot])
  // vajra starts with `#!/usr/bin/env node`, and a desktop launcher's PATH often lacks it.
  out.PATH = [programs === null ? '' : dirname(programs.node), path].filter(part => part !== '').join(delimiter)
  out.TERM = 'xterm-256color'
  out.COLORTERM = 'truecolor'
  // The app shows the dashboard itself, so a session must not open a browser tab.
  out.VAJRA_DASHBOARD = '0'
  return out
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** `keepOut`: folders agents work in. A program there, or reached through one, is passed over. */
export function findExecutable(name: string, path: string, keepOut: readonly string[] = []): string | null {
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutableFile(candidate) && !keepOut.some(folder => isInside(candidate, folder))) return candidate
  }
  return null
}

/** A shell script such as `vajra-local` runs node itself; anything else is run by the node found beside it. */
function needsNode(path: string): boolean {
  try { return /^#!.*\bnode\b/.test(readFileSync(path, 'utf-8').slice(0, 200)) } catch { return false }
}

export function programsFrom(vajra: string, node: string | null): Programs | null {
  if (!isAbsolute(vajra) || !isExecutableFile(vajra)) return null
  if (node !== null && isAbsolute(node) && isExecutableFile(node)) return { vajra, node }
  if (needsNode(vajra)) return null
  // A wrapper script brings its own node; its folder is only a harmless placeholder.
  return { vajra, node: vajra }
}

export function loginShellPath(env: NodeJS.ProcessEnv): Promise<string> {
  const shell = env.SHELL !== undefined && isAbsolute(env.SHELL) ? env.SHELL : '/bin/bash'
  return new Promise(done => {
    execFile(shell, ['-ilc', 'printf "\\nVAJRA_PATH=%s\\n" "$PATH"'], { env, timeout: 8000 }, (_error, stdout) => {
      done(/^VAJRA_PATH=(.*)$/m.exec(String(stdout))?.[1] ?? '')
    })
  })
}

/** `VAJRA_DESKTOP_VAJRA` names one explicitly; otherwise PATH, then the login shell's PATH (nvm lives there), but never from `keepOut`. */
export async function findPrograms(env: NodeJS.ProcessEnv, keepOut: readonly string[] = []): Promise<Programs | null> {
  const look = (path: string): Programs | null => {
    const vajra = env.VAJRA_DESKTOP_VAJRA ?? findExecutable('vajra', path, keepOut)
    return vajra === null ? null : programsFrom(vajra, findExecutable('node', path, keepOut))
  }
  return look(env.PATH ?? '') ?? look(await loginShellPath(env))
}

/** The oldest release the app works with: older ones do not keep every session away from the folder with the app's own choices. */
export const OLDEST = [0, 0, 3] as const

/** Why this version cannot be used, in words for the person, or null. */
export function versionProblem(output: string): string | null {
  const found = /^(\d+)\.(\d+)\.(\d+)/.exec(output.trim())
  if (found === null) return 'The installed vajra did not give its version. Install it again with "npm install -g @codekalakaars/vajra".'
  const have = found.slice(1, 4).map(Number)
  const at = have.findIndex((part, index) => part !== OLDEST[index])
  if (at === -1 || have[at]! > OLDEST[at]!) return null
  return `The installed vajra is ${found[0]}; the app needs ${OLDEST.join('.')} or later. Update it with "npm install -g @codekalakaars/vajra".`
}

export interface Usable {
  programs: Programs | null
  /** Set exactly when `programs` is null. */
  problem: string | null
}

export async function findUsable(env: NodeJS.ProcessEnv, keepOut: readonly string[] = []): Promise<Usable> {
  const programs = await findPrograms(env, keepOut)
  if (programs === null) return { programs, problem: 'Vajra was not found on this machine. Install it with "npm install -g @codekalakaars/vajra", then start the app again.' }
  const path = [dirname(programs.node), env.PATH ?? ''].join(delimiter)
  const output = await new Promise<string>(done => {
    execFile(programs.vajra, ['--version'], { env: { ...env, PATH: path }, timeout: 15_000 }, (_error, stdout) => done(String(stdout)))
  })
  const problem = versionProblem(output)
  return problem === null ? { programs, problem } : { programs: null, problem }
}

/** The folders holding the code `vajra` runs unconfined: its package and what that depends on. */
export function codeFolders(vajra: string): string[] {
  const entries = [real(vajra)]
  try {
    // A launcher script such as vajra-local names the file it runs.
    const text = readFileSync(vajra, 'utf-8').slice(0, 4096)
    if (!needsNode(vajra)) for (const [found] of text.matchAll(/\/[^"'\n]+\.[cm]?js/g)) entries.push(real(found))
  } catch {}
  const folders = new Set<string>()
  const add = (path: string): void => {
    // Everything npm installed together sits under the first node_modules.
    const at = path.split(sep).indexOf('node_modules')
    folders.add(at === -1 ? path : path.split(sep).slice(0, at + 1).join(sep))
  }
  for (const entry of entries) {
    let folder = dirname(entry)
    while (folder !== dirname(folder) && !existsSync(join(folder, 'package.json'))) folder = dirname(folder)
    if (folder === dirname(folder)) continue
    add(folder)
    const modules = join(folder, 'node_modules')
    const names = (at: string): string[] => { try { return readdirSync(at).filter(name => !name.startsWith('.')) } catch { return [] } }
    for (const name of names(modules).flatMap(one => one.startsWith('@') ? names(join(modules, one)).map(inner => join(one, inner)) : [one])) add(real(join(modules, name)))
  }
  return [...folders]
}

/** The folder a session works in, resolved, or an error in words for the person. */
export function checkProject(folder: string, programs: Programs, appRoot?: string, dataDir?: string, appFiles: readonly string[] = []): string {
  if (!isAbsolute(folder)) throw new Error('The folder must be a full path.')
  let project: string
  try {
    project = realpathSync(folder)
    if (!statSync(project).isDirectory()) throw new Error('not a folder')
  } catch {
    throw new Error(`That folder cannot be opened: ${folder}`)
  }
  for (const program of [programs.vajra, programs.node]) {
    if (isInside(program, project)) throw new Error(`Vajra or Node is installed inside this project (${program}), where an agent could change it. Install it outside the project.`)
  }
  for (const code of codeFolders(programs.vajra)) {
    if (isInside(code, project) || isInside(project, code)) throw new Error(`That folder overlaps the Vajra this app runs (${code}), so an agent there could change it. Pick another folder, or use a Vajra installed elsewhere.`)
  }
  if (dataDir !== undefined && (isInside(dataDir, project) || isInside(project, dataDir))) {
    throw new Error(`That folder holds what this app remembers of your projects (${dataDir}), so an agent there could give itself more. Pick another folder.`)
  }
  for (const file of appFiles) if (isInside(file, project)) throw new Error(inTheWay(file))
  // An agent that could write here could change what the app itself runs.
  if (appRoot !== undefined && (isInside(appRoot, project) || isInside(project, appRoot))) {
    throw new Error(`That folder overlaps this app (${appRoot}), so an agent there could change it. Pick another folder, or start that session from a terminal.`)
  }
  return project
}

/** For the one file an AppImage is, and its entry in the applications menu, which names the file to start. */
export function inTheWay(file: string): string {
  return file.endsWith('.desktop')
    ? `Agents could change this app's entry in the applications menu there (${file}). Work in another folder, or take away what lets agents write there.`
    : `Agents could change this app there (${file}). Move it to a folder no agent works in, such as ~/Applications, and start it again.`
}

function saysNo(answer: string, operation: string): boolean {
  try {
    const said = JSON.parse(answer) as { operation?: unknown; allowed?: unknown; uncertain?: unknown } | null
    return said?.allowed === false && said.operation === operation && said.uncertain !== true
  } catch {
    return false
  }
}

/**
 * The first of the app's own `files` that a session of any agent could change, by Vajra's own answer: what an
 * agent may write comes from its profile too, not only from the person's configuration. Every agent counts,
 * since one may start another as its helper, and each is asked about alone, since what the person allowed one
 * of them is left out of the answer for several. `at` is the project, which its sessions may write more for than
 * others. Without a clear no, it is yes.
 */
export async function changeable(vajra: string, env: Record<string, string>, at: string, files: readonly string[]): Promise<string | null> {
  const refused = (agent: string, operation: string, path: string): Promise<boolean> => new Promise(done => {
    const child = execFile(vajra, ['why', '--json', path, '--op', operation, '--agent', agent], { env, cwd: at, timeout: 15_000 }, (error, stdout) => {
      done(error?.code === 1 && saysNo(String(stdout), operation))
    })
    child.stdin?.end()
  })
  const sessions = AGENTS.map(agent => agent === 'shell' ? 'none' : agent)
  const answers = await Promise.all(files.map(async file => (await Promise.all(sessions.flatMap(agent => [refused(agent, 'write', file), refused(agent, 'create', dirname(file))]))).every(Boolean)))
  return files.find((_file, index) => !answers[index]) ?? null
}

/** Where the app keeps its own choices: beside Vajra's records, which no session may reach whatever it is granted. */
export function choicesFolder(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.XDG_STATE_HOME !== undefined && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, '.local', 'state')
  return join(base, 'vajra', 'desktop')
}

/** What the person's own configuration lets agents write outside their project. A file Vajra cannot read starts no session, so it grants nothing. */
export function grantedPlaces(env: NodeJS.ProcessEnv, home: string): string[] {
  const base = env.XDG_CONFIG_HOME !== undefined && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
  try {
    const config = JSON.parse(readFileSync(join(base, 'vajra', 'config.json'), 'utf-8')) as { default?: unknown; agents?: Record<string, unknown> }
    return [config.default, ...Object.values(config.agents ?? {})]
      .flatMap(section => (section as { grants?: { write?: unknown } } | undefined)?.grants?.write ?? [])
      .filter((place): place is string => typeof place === 'string')
      .map(place => place === '~' || place.startsWith('~/') ? join(home, place.slice(1)) : place)
      .filter(place => isAbsolute(place) && !isInside(home, place))
  } catch {
    return []
  }
}

/** A project's folder itself, whatever its path leads to later. */
export interface HeldProject {
  /** Leads to that folder until it is released, also for a program the app starts. */
  at: string
  release(): void
}

/** Taken before the folder is checked, and used from then on: an agent working in a folder above could put a link in its place in between. */
export function holdProject(project: string): HeldProject {
  let fd: number
  try { fd = openSync(project, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) } catch { throw new Error(`That folder cannot be opened: ${project}`) }
  let open = true
  const at = `/proc/${process.pid}/fd/${fd}`
  const release = (): void => { if (open) { open = false; closeSync(fd) } }
  let place = ''
  try { place = readlinkSync(at) } catch {}
  if (place !== project) {
    release()
    throw new Error(`${project} now leads somewhere else. If you want to work there, use "Open project" and pick it.`)
  }
  return { at, release }
}

/**
 * A folder chosen earlier, checked again. It was saved with every link resolved, so one that now leads
 * elsewhere was changed since, maybe by an agent working in a folder above it.
 */
export function checkSavedProject(folder: string, programs: Programs, appRoot?: string, dataDir?: string, appFiles: readonly string[] = []): string {
  const project = checkProject(folder, programs, appRoot, dataDir, appFiles)
  if (project !== folder) throw new Error(`${folder} is now a link to ${project}. If you want to work there, use "Open project" and pick it.`)
  return project
}
