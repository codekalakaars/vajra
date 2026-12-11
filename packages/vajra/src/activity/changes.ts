import { lstatSync, opendirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

/**
 * Which files in the project changed during a session, found by comparing the tree before and after.
 * It needs no kernel help and cannot be fooled by an agent that writes through an odd syscall: a file
 * either differs afterwards or it does not. What it cannot see: a file written and then restored, a
 * temporary file created and deleted inside the session, and anything the agent only read.
 */

export interface FileStamp {
  size: number
  mtimeMs: number
}

export type Snapshot = Record<string, FileStamp>

/**
 * Dependency and build-output folders. Walking them costs a lot and listing every file in them tells the
 * developer nothing, so each is stamped as ONE entry: its own mtime and the names and mtimes of its direct
 * children, so a package added or removed shows up as a change to the folder.
 */
const SUMMARISED = new Set(['node_modules', 'target', '.venv', 'venv', '__pycache__', '.gradle', 'vendor', '.next', '.nuxt', '.turbo', '.cache', 'dist', 'build', 'out', 'coverage', '.mypy_cache', '.pytest_cache', '.tox', 'bin', 'obj'])

/** Git's own files: only the few that say a commit, checkout or stage happened are stamped. */
const GIT_MARKERS = ['HEAD', 'index', 'packed-refs', 'ORIG_HEAD', 'MERGE_HEAD']

export interface SnapshotLimits {
  maxEntries: number
  maxMs: number
}

export const DEFAULT_LIMITS: SnapshotLimits = { maxEntries: 300_000, maxMs: 5_000 }

export interface SnapshotResult {
  /** Format version of `baseline.json`; absent in baselines written before it was carried, read as this version. A different version is not diffed against. */
  version?: 1
  files: Snapshot
  /** True when a limit stopped the walk, so a later diff is partial and says so. */
  truncated: boolean
}

function stamp(path: string): FileStamp | null {
  try {
    const info = lstatSync(path)
    return { size: info.size, mtimeMs: Math.round(info.mtimeMs) }
  } catch {
    return null
  }
}

/** A folder stamped as one entry: its mtime, and its children by name and mtime folded into the size field. */
function summariseDir(path: string): FileStamp | null {
  const own = stamp(path)
  if (own === null) return null
  // Streamed, not read whole: a dependency folder an agent filled with a
  // million entries must not become a million-entry array in memory. The
  // fold only has to agree between the before and after snapshots.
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
  } catch { /* a folder changing mid-read folds what was seen */ } finally {
    try { dir.closeSync() } catch { /* already closed */ }
  }
  return { size: (fold + count * 31) % 2_147_483_647, mtimeMs: newest }
}

/**
 * Walk the project and stamp every file. Symbolic links are stamped, never
 * followed: a directory is only descended when it still resolves inside the
 * project root at the moment it is opened, so a tree changing during the
 * walk (a folder replaced by a symlink to elsewhere) stops that branch
 * instead of stamping files outside the project. Entries are streamed one
 * at a time so an enormous directory cannot exhaust memory either.
 */
export function snapshotTree(root: string, limits: SnapshotLimits = DEFAULT_LIMITS): SnapshotResult {
  // Null prototype: a project file literally named `__proto__` must be an
  // ordinary entry, not an assignment to the snapshot's prototype.
  const files: Snapshot = Object.create(null) as Snapshot
  let rootReal = root
  try { rootReal = realpathSync(root) } catch { /* the lstat checks below skip everything */ }
  const insideRoot = (path: string): boolean => path === rootReal || path.startsWith(`${rootReal}${sep}`)
  const started = Date.now()
  let truncated = false
  let count = 0
  const overLimit = (): boolean => count >= limits.maxEntries || Date.now() - started > limits.maxMs
  const stack: string[] = ['']
  while (stack.length > 0) {
    if (overLimit()) { truncated = true; break }
    const rel = stack.pop() as string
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
      // Checked again after opening: if the path was swapped for a symlink
      // to outside the root before the open, the handle names the outside
      // directory while the path again resolves inside -- but if it still
      // resolves outside now, nothing from the handle is stamped.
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
            const summary = summariseDir(join(root, childRel))
            if (summary !== null) files[`${childRel}/`] = summary
            count++
          } else {
            stack.push(childRel)
          }
          continue
        }
        const stamped = stamp(join(root, childRel))
        if (stamped !== null) { files[childRel] = stamped; count++ }
      }
    } catch { /* a directory removed mid-walk ends only this branch */ } finally {
      try { dir.closeSync() } catch { /* already closed */ }
    }
    if (truncated) break
  }
  return { files, truncated }
}

export interface TreeChange {
  op: 'created' | 'modified' | 'deleted'
  path: string
}

/** What differs between two snapshots, sorted by path. */
export function diffSnapshots(before: Snapshot, after: Snapshot): TreeChange[] {
  const changes: TreeChange[] = []
  for (const [path, now] of Object.entries(after)) {
    // Own entries only: a plain-object baseline inherits `constructor` and
    // friends from Object.prototype, which must not read as a prior stamp.
    const was = Object.hasOwn(before, path) ? before[path] : undefined
    if (was === undefined) changes.push({ op: 'created', path })
    else if (was.size !== now.size || was.mtimeMs !== now.mtimeMs) changes.push({ op: 'modified', path })
  }
  for (const path of Object.keys(before)) if (after[path] === undefined) changes.push({ op: 'deleted', path })
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function saveBaseline(file: string, result: SnapshotResult): void {
  writeFileSync(file, JSON.stringify({ version: 1, files: result.files, truncated: result.truncated }), { mode: 0o600 })
}

export function loadBaseline(file: string): SnapshotResult | null {
  try {
    // A baseline is at most a few tens of MiB for the largest walked tree;
    // anything bigger (or a symlink planted at the path) is not read whole.
    const info = lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > 64 * 1024 * 1024) return null
    const value: unknown = JSON.parse(readFileSync(file, 'utf-8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { version, files, truncated } = value as Record<string, unknown>
    if (version !== undefined && version !== 1) return null
    if (typeof files !== 'object' || files === null || Array.isArray(files)) return null
    if (typeof truncated !== 'boolean') return null
    // Shape-checked rather than cast: a baseline from a newer format (or a
    // hand-edited one) must not reach the diff as whatever JSON.parse made
    // of it — a missing `files` would crash the diff, and wrong field types
    // would report phantom changes.
    for (const stamp of Object.values(files as Record<string, unknown>)) {
      if (typeof stamp !== 'object' || stamp === null) return null
      const { size, mtimeMs } = stamp as Record<string, unknown>
      if (typeof size !== 'number' || !Number.isFinite(size) || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return null
    }
    return { files: files as Snapshot, truncated }
  } catch { return null }
}
