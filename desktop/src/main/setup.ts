// What the person allows agents in one project, and the flags that say so to Vajra. Vajra keeps rights on
// the project's files for one session only, so the app remembers the choice and types the flags each time.
// Git commit mode is left out on purpose: Vajra never lets it be a default, so it is asked at each start.

import { lstatSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'

export type Access = 'read' | 'edit' | 'hidden'

export interface Setup {
  /** Relative to the project; a folder ends in "/". */
  edit: string[]
  hide: string[]
  /** Ports of servers in a session that this machine may open. */
  publish: number[]
  /** Ports of this machine that a session may reach. */
  reach: number[]
}

export interface Entry {
  path: string
  folder: boolean
  access: Access
  /** What may be chosen; one means Vajra decides it. */
  choices: Access[]
  /** Chosen earlier, and not there any more: left out when a session starts. */
  missing: boolean
  /** What Vajra hides inside this folder. Opened for editing, it is opened part by part around these. */
  secrets: string[]
}

const MAX_PATHS = 200
const MAX_PORTS = 20
const MAX_ENTRIES = 300
const MAX_PARTS = 500

export const nothing = (): Setup => ({ edit: [], hide: [], publish: [], reach: [] })

/** A plain path inside the project, that cannot be taken for an option or lead out of it. */
export function isEntryPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024 || path.startsWith('/') || path.startsWith('-') || /[\u0000-\u001f\u007f-\u009f\\]/.test(path)) return false
  const parts = (path.endsWith('/') ? path.slice(0, -1) : path).split('/')
  return parts.every(part => part !== '' && part !== '.' && part !== '..') && parts[0]!.toLowerCase() !== '.git' && path !== '.vajra.json' && path !== '__proto__'
}

const isPort = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535

/** From the app's own file, which may be damaged or from another version. */
export function readSetup(value: unknown): Setup {
  const from = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  const paths = (list: unknown): string[] => Array.isArray(list) ? [...new Set(list.filter(isEntryPath))].slice(0, MAX_PATHS) : []
  const ports = (list: unknown): number[] => Array.isArray(list) ? [...new Set(list.filter(isPort))].slice(0, MAX_PORTS) : []
  return { edit: paths(from.edit), hide: paths(from.hide), publish: ports(from.publish), reach: ports(from.reach) }
}

/** Ports as a person types them, or null when something in it is not one. */
export function readPorts(text: string): number[] | null {
  const words = text.split(/[\s,]+/).filter(word => word !== '')
  const ports = [...new Set(words.map(word => /^\d{1,5}$/.test(word) ? Number(word) : NaN))]
  return ports.length <= MAX_PORTS && ports.every(isPort) ? ports : null
}

const inside = (path: string, folder: string): boolean => folder.endsWith('/') && path !== folder && path.startsWith(folder)

/** Vajra refuses a rule inside a folder that is hidden or may be edited as a whole, so a choice for a folder replaces those below it. */
export function withAccess(setup: Setup, path: string, access: Access): Setup {
  const apart = (list: string[]): string[] => list.filter(one => one !== path && !(access !== 'read' && inside(one, path)))
  const next = { ...setup, edit: apart(setup.edit), hide: apart(setup.hide) }
  if ([...next.edit, ...next.hide].some(folder => inside(path, folder))) return next
  if (access === 'edit') next.edit = [...next.edit, path].slice(0, MAX_PATHS)
  if (access === 'hidden') next.hide = [...next.hide, path].slice(0, MAX_PATHS)
  return next
}

/** Null when there is no such thing, or it is a link, which Vajra refuses. */
function kindOf(project: string, path: string): 'folder' | 'file' | null {
  try {
    let at = project
    for (const part of path.split('/').filter(one => one !== '')) {
      at = join(at, part)
      if (lstatSync(at).isSymbolicLink()) return null
    }
    const info = lstatSync(at)
    return info.isDirectory() ? 'folder' : info.isFile() ? 'file' : null
  } catch {
    return null
  }
}

/** The names Vajra hides by itself, from what `vajra init --json` proposes; null when it said nothing usable. */
export function readHidden(output: string): string[] | null {
  try {
    const { paths } = JSON.parse(output) as { paths?: unknown }
    if (typeof paths !== 'object' || paths === null) return []
    return Object.entries(paths).filter(([, rights]) => (rights as { read?: unknown } | null)?.read === false).map(([path]) => path)
  } catch {
    return null
  }
}

/** The project's own folders and files, and deeper ones chosen before. Links are left out: Vajra refuses them. */
export function listEntries(project: string, setup: Setup, hidden: readonly string[]): Entry[] {
  const bare = (path: string): string => path.replace(/\/$/, '')
  const byVajra = new Set(hidden.map(bare))
  const secrets = (path: string): string[] => hidden.filter(one => inside(one, path)).slice(0, 5)
  const chosen = (path: string): Access => setup.edit.includes(path) ? 'edit' : setup.hide.includes(path) ? 'hidden' : 'read'
  const found: Entry[] = []
  try {
    for (const one of readdirSync(project, { withFileTypes: true })) {
      if (!one.isDirectory() && !one.isFile()) continue
      const path = one.isDirectory() ? `${one.name}/` : one.name
      if (!isEntryPath(path)) continue
      const decided = byVajra.has(one.name)
      found.push({ path, folder: one.isDirectory(), access: decided ? 'hidden' : chosen(path), choices: decided ? ['hidden'] : ['read', 'edit', 'hidden'], missing: false, secrets: secrets(path) })
    }
  } catch {}
  found.sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path))
  const listed = found.slice(0, MAX_ENTRIES)
  const names = new Set(listed.map(one => one.path))
  for (const path of [...setup.edit, ...setup.hide]) {
    if (names.has(path)) continue
    listed.push({ path, folder: path.endsWith('/'), access: chosen(path), choices: ['read', chosen(path)], missing: kindOf(project, path) !== (path.endsWith('/') ? 'folder' : 'file'), secrets: secrets(path) })
  }
  return listed
}

/**
 * A folder as Vajra can open it for editing. Vajra refuses to start when it would have to hide a secret inside
 * a folder that is open as a whole, so such a folder is opened by its parts, all but the secret.
 */
function parts(project: string, folder: string, hidden: readonly string[]): string[] {
  if (!folder.endsWith('/') || !hidden.some(one => inside(one, folder))) return [folder]
  const bare = new Set(hidden.map(one => one.replace(/\/$/, '')))
  try {
    return readdirSync(join(project, folder), { withFileTypes: true }).flatMap(one => {
      const path = `${folder}${one.name}`
      if (bare.has(path) || one.name.toLowerCase() === '.git' || !isEntryPath(path)) return []
      return one.isDirectory() ? parts(project, `${path}/`, hidden) : one.isFile() ? [path] : []
    })
  } catch {
    return []
  }
}

/** What Vajra is told at each start. `hidden` is what it hides there by itself, asked anew, since a secret may have been added since. What is gone from the project is left out, since Vajra would refuse to start. With `hideToo`, `hidden` is asked for by name, for an agent whose preset hides nothing. */
export function setupFlags(project: string, setup: Setup, commit: boolean, hidden: readonly string[] = [], hideToo = false): string[] {
  const there = (path: string): boolean => kindOf(project, path) === (path.endsWith('/') ? 'folder' : 'file')
  const hide = setup.hide.filter(there)
  // Not left out when it is gone or odd: Vajra then refuses, and nothing starts with it in sight.
  const more = hideToo ? hidden.filter(one => !hide.includes(one) && !hide.some(folder => inside(one, folder))) : []
  return [
    ...setup.edit.filter(there).flatMap(path => parts(project, path, hidden)).slice(0, MAX_PARTS).flatMap(path => ['--allow-edit', path]),
    ...[...hide, ...more].flatMap(path => ['--deny-read', path]),
    ...setup.publish.flatMap(port => ['--publish', String(port)]),
    ...setup.reach.flatMap(port => ['--allow-loopback', String(port)]),
    ...(commit ? ['--git', 'commit'] : []),
  ]
}

/** Of these ports, the ones something already listens on. Vajra refuses to start a session that asks for one. */
export async function busyPorts(ports: readonly number[]): Promise<number[]> {
  const busy = await Promise.all(ports.map(port => new Promise<boolean>(done => {
    const probe = createServer()
    probe.once('error', () => done(true))
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(false)))
  })))
  return ports.filter((_port, index) => busy[index])
}

/** Part of a bigger repository: a session sees nothing above the project, so Git does not work in it. */
export function gitAbove(project: string): boolean {
  for (let at = project; dirname(at) !== at;) {
    at = dirname(at)
    if (hasGit(at)) return true
  }
  return false
}

/** Commit mode needs the project's own .git folder. A linked worktree has a file there, which Vajra also takes. */
export function hasGit(project: string): boolean {
  try {
    const info = lstatSync(join(project, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}
