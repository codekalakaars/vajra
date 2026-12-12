import { lstatSync, opendirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

export interface FileStamp {
  size: number
  mtimeMs: number
}

export type Snapshot = Record<string, FileStamp>

const SUMMARISED = new Set(['node_modules', 'target', '.venv', 'venv', '__pycache__', '.gradle', 'vendor', '.next', '.nuxt', '.turbo', '.cache', 'dist', 'build', 'out', 'coverage', '.mypy_cache', '.pytest_cache', '.tox', 'bin', 'obj'])

const GIT_MARKERS = ['HEAD', 'index', 'packed-refs', 'ORIG_HEAD', 'MERGE_HEAD']

export interface SnapshotLimits {
  maxEntries: number
  maxMs: number
}

export const DEFAULT_LIMITS: SnapshotLimits = { maxEntries: 300_000, maxMs: 5_000 }

export const ACTIVITY_WALK_MS_ENV = 'VAJRA_ACTIVITY_WALK_MS'

export function activityWalkLimits(env: NodeJS.ProcessEnv = process.env): SnapshotLimits {
  const raw = env[ACTIVITY_WALK_MS_ENV]
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const ms = Number(raw.trim())
    if (ms >= 100 && ms <= 60_000) return { maxEntries: DEFAULT_LIMITS.maxEntries, maxMs: ms }
  }
  return DEFAULT_LIMITS
}

export interface SnapshotScope {
  roots: readonly string[]
  createFolders: readonly string[]
  createDirs?: readonly string[]
}

export interface SnapshotResult {
  version?: 1
  files: Snapshot
  truncated: boolean
  scope?: SnapshotScope
}

function stamp(path: string): FileStamp | null {
  try {
    const info = lstatSync(path)
    return { size: info.size, mtimeMs: Math.round(info.mtimeMs) }
  } catch {
    return null
  }
}

function summariseDir(path: string): FileStamp | null {
  const own = stamp(path)
  if (own === null) return null
  // Streamed, not read whole: a million-entry folder must not become a million-entry array in memory; the fold only has to agree between snapshots.
  let dir
  try { dir = opendirSync(path) } catch { return own }
  let fold = 0
  let count = 0
  let newest = own.mtimeMs
  try {
    for (;;) {
      const entry = dir.readSync()
      if (entry === null) break
      count++
      const child = stamp(join(path, entry.name))
      if (child !== null && child.mtimeMs > newest) newest = child.mtimeMs
      for (let i = 0; i < entry.name.length; i++) fold = (fold * 31 + entry.name.charCodeAt(i)) % 2_147_483_647
    }
  } catch {   } finally {
    try { dir.closeSync() } catch {   }
  }
  return { size: (fold + count * 31) % 2_147_483_647, mtimeMs: newest }
}

function scopeName(path: string): string {
  let name = path
  while (name.startsWith('./')) name = name.slice(2)
  return name.replace(/\/+$/, '')
}

export function snapshotTree(root: string, limits: SnapshotLimits = DEFAULT_LIMITS, scope?: SnapshotScope): SnapshotResult {
  // Null prototype: a project file literally named `__proto__` must be an ordinary entry, not an assignment to the snapshot's prototype.
  const files: Snapshot = Object.create(null) as Snapshot
  let rootReal = root
  try { rootReal = realpathSync(root) } catch {   }
  const insideRoot = (path: string): boolean => path === rootReal || path.startsWith(`${rootReal}${sep}`)
  const started = Date.now()
  let truncated = false
  let count = 0
  const overLimit = (): boolean => count >= limits.maxEntries || Date.now() - started > limits.maxMs
  const dirRoots = scope === undefined ? new Set<string>() : new Set(scope.roots.filter(path => path.endsWith('/')).map(scopeName))
  const fileRoots = scope === undefined ? new Set<string>() : new Set(scope.roots.filter(path => !path.endsWith('/')).map(scopeName))
  const createFolders = scope === undefined ? new Set<string>() : new Set(scope.createFolders.map(scopeName))
  const knownCreateDirs = scope?.createDirs === undefined ? null : new Set(scope.createDirs.map(scopeName))
  const recordedCreateDirs: string[] = []
  const descendInto = (childRel: string, parentRel: string, descendAll: boolean): { descend: boolean; all: boolean } => {
    if (scope === undefined || descendAll) return { descend: true, all: true }
    if (childRel === '' || dirRoots.has('') || fileRoots.has('')) return { descend: true, all: true }
    if (dirRoots.has(childRel) || fileRoots.has(childRel)) return { descend: true, all: true }
    for (const target of dirRoots) if (childRel.startsWith(`${target}/`)) return { descend: true, all: true }
    // This must come before the create-folder rule: a subfolder of a create folder led through by an ancestor of a writable target is descended either way.
    if (createFolders.has(childRel)) return { descend: true, all: false }
    for (const target of [...dirRoots, ...fileRoots, ...createFolders]) {
      if (target.startsWith(`${childRel}/`)) return { descend: true, all: false }
    }
    if (createFolders.has(parentRel)) {
      if (knownCreateDirs === null) recordedCreateDirs.push(childRel)
      else if (!knownCreateDirs.has(childRel)) return { descend: true, all: true }
      return { descend: false, all: false }
    }
    return { descend: false, all: false }
  }
  const stack: { rel: string; all: boolean }[] = [{ rel: '', all: false }]
  while (stack.length > 0) {
    if (overLimit()) { truncated = true; break }
    const { rel, all } = stack.pop() as { rel: string; all: boolean }
    const abs = rel === '' ? root : join(root, rel)
    if (rel !== '') {
      try {
        const info = lstatSync(abs)
        if (info.isSymbolicLink() || !info.isDirectory()) continue
      } catch { continue }
    }
    let dir
    try { dir = opendirSync(abs) } catch { continue }
    try {
      // Re-checked after opening: if the path was swapped for an outside symlink before the open, the handle names the outside directory, so stamp nothing unless it still resolves inside now.
      let openedReal: string
      try { openedReal = realpathSync(abs) } catch { continue }
      if (!insideRoot(openedReal)) continue
      for (;;) {
        if (overLimit()) { truncated = true; break }
        const entry = dir.readSync()
        if (entry === null) break
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
        if (entry.name === '.git' && rel === '') {
          for (const marker of GIT_MARKERS) {
            const stamped = stamp(join(root, '.git', marker))
            if (stamped !== null) files[`.git/${marker}`] = stamped
          }
          continue
        }
        if (entry.isDirectory()) {
          if (SUMMARISED.has(entry.name)) {
            const summary = summariseDir(join(abs, entry.name))
            if (summary !== null) files[`${childRel}/`] = summary
            count++
          } else {
            const decision = descendInto(childRel, rel, all)
            if (decision.descend) stack.push({ rel: childRel, all: decision.all })
          }
          continue
        }
        const stamped = stamp(join(abs, entry.name))
        if (stamped !== null) { files[childRel] = stamped; count++ }
      }
    } catch {   } finally {
      try { dir.closeSync() } catch {   }
    }
    if (truncated) break
  }
  if (scope === undefined) return { files, truncated }
  return {
    files,
    truncated,
    scope: {
      roots: [...scope.roots],
      createFolders: [...scope.createFolders],
      createDirs: scope.createDirs === undefined ? recordedCreateDirs : [...scope.createDirs],
    },
  }
}

export function scopeCoversPath(scope: SnapshotScope, path: string): boolean {
  const clean = path.endsWith('/') ? path.slice(0, -1) : path
  for (const root of scope.roots) {
    const name = scopeName(root)
    if (name === '' || clean === name || clean.startsWith(`${name}/`)) return true
  }
  const parent = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : ''
  return scope.createFolders.some(folder => scopeName(folder) === parent)
}

export function snapshotForBaseline(root: string, baseline: SnapshotResult): SnapshotResult {
  return snapshotTree(root, activityWalkLimits(), baseline.scope)
}

export interface TreeChange {
  op: 'created' | 'modified' | 'deleted'
  path: string
}

export function diffSnapshots(before: Snapshot, after: Snapshot): TreeChange[] {
  const changes: TreeChange[] = []
  for (const [path, now] of Object.entries(after)) {
    // Own entries only: a plain-object baseline inherits `constructor` and friends from Object.prototype, which must not read as a prior stamp.
    const was = Object.hasOwn(before, path) ? before[path] : undefined
    if (was === undefined) changes.push({ op: 'created', path })
    else if (was.size !== now.size || was.mtimeMs !== now.mtimeMs) changes.push({ op: 'modified', path })
  }
  for (const path of Object.keys(before)) if (after[path] === undefined) changes.push({ op: 'deleted', path })
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function changesBetween(before: SnapshotResult, after: SnapshotResult): TreeChange[] {
  if (!before.truncated && !after.truncated) return diffSnapshots(before.files, after.files)
  const changes: TreeChange[] = []
  for (const [path, now] of Object.entries(after.files)) {
    const was = Object.hasOwn(before.files, path) ? before.files[path] : undefined
    if (was === undefined) {
      if (!before.truncated) changes.push({ op: 'created', path })
    } else if (was.size !== now.size || was.mtimeMs !== now.mtimeMs) changes.push({ op: 'modified', path })
  }
  if (!after.truncated) {
    for (const path of Object.keys(before.files)) if (after.files[path] === undefined) changes.push({ op: 'deleted', path })
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function saveBaseline(file: string, result: SnapshotResult): void {
  const stored: Record<string, unknown> = { version: 1, files: result.files, truncated: result.truncated }
  if (result.scope !== undefined) stored.scope = result.scope
  writeFileSync(file, JSON.stringify(stored), { mode: 0o600 })
}

function storedScopePaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 10_000) return null
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length > 1024) return null
    if (entry.length > 0 && (entry.startsWith('/') || entry.includes('\\'))) return null
    if (entry.split('/').includes('..')) return null
  }
  return value as string[]
}

export function loadBaseline(file: string): SnapshotResult | null {
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > 64 * 1024 * 1024) return null
    const value: unknown = JSON.parse(readFileSync(file, 'utf-8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { version, files, truncated, scope } = value as Record<string, unknown>
    if (version !== undefined && version !== 1) return null
    if (typeof files !== 'object' || files === null || Array.isArray(files)) return null
    if (typeof truncated !== 'boolean') return null
    let stored: SnapshotScope | undefined
    if (scope !== undefined) {
      if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return null
      const { roots, createFolders, createDirs } = scope as Record<string, unknown>
      const storedRoots = storedScopePaths(roots)
      const storedCreateFolders = storedScopePaths(createFolders)
      const storedCreateDirs = createDirs === undefined ? [] : storedScopePaths(createDirs)
      if (storedRoots === null || storedCreateFolders === null || storedCreateDirs === null) return null
      stored = { roots: storedRoots, createFolders: storedCreateFolders, createDirs: storedCreateDirs }
    }
    // Shape-checked rather than cast: a hand-edited baseline must not reach the diff as whatever JSON.parse made of it (wrong field types would report phantom changes).
    for (const stamp of Object.values(files as Record<string, unknown>)) {
      if (typeof stamp !== 'object' || stamp === null) return null
      const { size, mtimeMs } = stamp as Record<string, unknown>
      if (typeof size !== 'number' || !Number.isFinite(size) || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return null
    }
    return stored === undefined ? { files: files as Snapshot, truncated } : { files: files as Snapshot, truncated, scope: stored }
  } catch { return null }
}
