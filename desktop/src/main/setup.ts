// What the person allows agents in one project, and the flags that say so to Vajra. Vajra keeps rights on
// the project's files for one session only, so the app remembers the choice and types the flags each time.
// Git commit mode is left out on purpose: Vajra never lets it be a default, so it is asked at each start.

import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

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
}

const MAX_PATHS = 200
const MAX_PORTS = 20
const MAX_ENTRIES = 300

export const nothing = (): Setup => ({ edit: [], hide: [], publish: [], reach: [] })

/** A plain path inside the project, that cannot be taken for an option or lead out of it. */
export function isEntryPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 1024 || path.startsWith('/') || path.startsWith('-') || /[\u0000-\u001f\u007f-\u009f\\]/.test(path)) return false
  const parts = (path.endsWith('/') ? path.slice(0, -1) : path).split('/')
  return parts.every(part => part !== '' && part !== '.' && part !== '..') && parts[0]!.toLowerCase() !== '.git' && path !== '.vajra.json'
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
  const chosen = (path: string): Access => setup.edit.includes(path) ? 'edit' : setup.hide.includes(path) ? 'hidden' : 'read'
  const found: Entry[] = []
  try {
    for (const one of readdirSync(project, { withFileTypes: true })) {
      if (!one.isDirectory() && !one.isFile()) continue
      const path = one.isDirectory() ? `${one.name}/` : one.name
      if (!isEntryPath(path)) continue
      const decided = byVajra.has(one.name)
      found.push({ path, folder: one.isDirectory(), access: decided ? 'hidden' : chosen(path), choices: decided ? ['hidden'] : ['read', 'edit', 'hidden'], missing: false })
    }
  } catch {}
  found.sort((a, b) => Number(b.folder) - Number(a.folder) || a.path.localeCompare(b.path))
  const listed = found.slice(0, MAX_ENTRIES)
  const names = new Set(listed.map(one => one.path))
  for (const path of [...setup.edit, ...setup.hide]) {
    if (names.has(path)) continue
    listed.push({ path, folder: path.endsWith('/'), access: chosen(path), choices: ['read', chosen(path)], missing: kindOf(project, path) !== (path.endsWith('/') ? 'folder' : 'file') })
  }
  return listed
}

/** What Vajra is told at each start. What is gone from the project is left out, since Vajra would refuse to start. */
export function setupFlags(project: string, setup: Setup, commit: boolean): string[] {
  const there = (path: string): boolean => kindOf(project, path) === (path.endsWith('/') ? 'folder' : 'file')
  return [
    ...setup.edit.filter(there).flatMap(path => ['--allow-edit', path]),
    ...setup.hide.filter(there).flatMap(path => ['--deny-read', path]),
    ...setup.publish.flatMap(port => ['--publish', String(port)]),
    ...setup.reach.flatMap(port => ['--allow-loopback', String(port)]),
    ...(commit ? ['--git', 'commit'] : []),
  ]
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
