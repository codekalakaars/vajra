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

/**
 * The time budget for one snapshot walk, from `VAJRA_ACTIVITY_WALK_MS` when it
 * names a whole number of milliseconds from 100 to 60000, else the default.
 * This is a diagnostic knob for a very large tree, never a safety decision:
 * a walk that stops early is marked truncated and the diff says so (see
 * `changesBetween`), and an unparsable value is ignored rather than refusing
 * the session that wanted to record.
 */
export const ACTIVITY_WALK_MS_ENV = 'VAJRA_ACTIVITY_WALK_MS'

export function activityWalkLimits(env: NodeJS.ProcessEnv = process.env): SnapshotLimits {
  const raw = env[ACTIVITY_WALK_MS_ENV]
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const ms = Number(raw.trim())
    if (ms >= 100 && ms <= 60_000) return { maxEntries: DEFAULT_LIMITS.maxEntries, maxMs: ms }
  }
  return DEFAULT_LIMITS
}

/**
 * Which parts of the tree a snapshot covers, when the session that took the
 * baseline could only write some of them. `roots` are project-relative paths
 * the session could change (a folder key keeps its trailing `/`); their
 * ancestor folders are listed on the way to them, and `createFolders` are
 * the folders where the session could make new names: their direct files
 * are stamped and a direct subfolder that did not exist at the baseline
 * (listed in `createDirs`) is walked in full at the end, because everything
 * in it was made during the session. Anything the walk does not descend
 * into is outside what the confined session could change, and the record
 * says the comparison is scoped (see `activity/session.ts`).
 */
export interface SnapshotScope {
  roots: readonly string[]
  createFolders: readonly string[]
  /** Direct subfolders of the create folders that existed when the baseline was taken; absent on the baseline walk itself, which records them. */
  createDirs?: readonly string[]
}

export interface SnapshotResult {
  /** Format version of `baseline.json`; absent in baselines written before it was carried, read as this version. A different version is not diffed against. */
  version?: 1
  files: Snapshot
  /** True when a limit stopped the walk, so a later diff is partial and says so. */
  truncated: boolean
  /** The scope this snapshot was taken under, when it was scoped; a later snapshot taken for a diff must use the same scope (see `snapshotForBaseline`). */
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

/** One scope root or create folder, normalised: no trailing slash, `''` for the project root. */
function scopeName(path: string): string {
  let name = path
  while (name.startsWith('./')) name = name.slice(2)
  return name.replace(/\/+$/, '')
}

/**
 * Walk the project and stamp every file. Symbolic links are stamped, never
 * followed: a directory is only descended when it still resolves inside the
 * project root at the moment it is opened, so a tree changing during the
 * walk (a folder replaced by a symlink to elsewhere) stops that branch
 * instead of stamping files outside the project. Entries are streamed one
 * at a time so an enormous directory cannot exhaust memory either.
 *
 * With a `scope`, only the folders the session could write are descended
 * (plus the ancestors on the way to them, the project root itself, and a
 * subfolder of a create folder that the baseline did not see, whose whole
 * subtree the session made). The root is always listed, so root files and
 * the `.git` markers are stamped exactly as in a whole-tree walk.
 */
export function snapshotTree(root: string, limits: SnapshotLimits = DEFAULT_LIMITS, scope?: SnapshotScope): SnapshotResult {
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
  // Scope decisions, normalised once. A root target that is the project root
  // itself (`''` or `'/'`) makes the walk whole-tree again, exactly as no
  // scope did; the same goes for a create folder at the root's every child:
  // only a *new* subfolder of it is descended, never an existing one.
  const dirRoots = scope === undefined ? new Set<string>() : new Set(scope.roots.filter(path => path.endsWith('/')).map(scopeName))
  const fileRoots = scope === undefined ? new Set<string>() : new Set(scope.roots.filter(path => !path.endsWith('/')).map(scopeName))
  const createFolders = scope === undefined ? new Set<string>() : new Set(scope.createFolders.map(scopeName))
  const knownCreateDirs = scope?.createDirs === undefined ? null : new Set(scope.createDirs.map(scopeName))
  const recordedCreateDirs: string[] = []
  // Whether a directory at `childRel`, listed from `parentRel` (whose own
  // subtree is walked in full when `descendAll` holds), is descended, and
  // whether everything under it then is. A directory exactly named by a
  // root, or under a folder root, is walked in full; an ancestor of a root
  // or of a create folder is listed on the way down but its other
  // subfolders are still judged one by one.
  const descendInto = (childRel: string, parentRel: string, descendAll: boolean): { descend: boolean; all: boolean } => {
    if (scope === undefined || descendAll) return { descend: true, all: true }
    if (childRel === '' || dirRoots.has('') || fileRoots.has('')) return { descend: true, all: true }
    if (dirRoots.has(childRel) || fileRoots.has(childRel)) return { descend: true, all: true }
    for (const target of dirRoots) if (childRel.startsWith(`${target}/`)) return { descend: true, all: true }
    // On the way to a root or a create folder: list this folder, but judge
    // its other subfolders one by one below. This must come before the
    // create-folder rule: a subfolder of a create folder that an ancestor
    // of a writable target leads through is descended either way.
    if (createFolders.has(childRel)) return { descend: true, all: false }
    for (const target of [...dirRoots, ...fileRoots, ...createFolders]) {
      if (target.startsWith(`${childRel}/`)) return { descend: true, all: false }
    }
    // A new subfolder of a create folder was made during the session, so
    // everything in it is the session's work. On the baseline walk there is
    // no known set yet: every subfolder there is an existing one, recorded
    // for the end-of-session walk instead of descended.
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
    } catch { /* a directory removed mid-walk ends only this branch */ } finally {
      try { dir.closeSync() } catch { /* already closed */ }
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

/**
 * Whether a snapshot path (a file, or a summarised folder with its trailing
 * `/`) is inside what a scope covers: under a folder root, named by a file
 * root, or a direct child of a create folder. Used when a restart widens
 * the policy: paths the new scope covers that the old one did not are
 * stamped fresh at the restart, so changes there are compared from the
 * restart on (the session could not have changed them before it).
 */
export function scopeCoversPath(scope: SnapshotScope, path: string): boolean {
  const clean = path.endsWith('/') ? path.slice(0, -1) : path
  for (const root of scope.roots) {
    const name = scopeName(root)
    if (name === '' || clean === name || clean.startsWith(`${name}/`)) return true
  }
  const parent = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : ''
  return scope.createFolders.some(folder => scopeName(folder) === parent)
}

/**
 * The snapshot to diff a stored baseline against: the same scope the
 * baseline was taken under (so a scoped baseline is never diffed against a
 * whole-tree walk, which would report every unscanned file as created), with
 * the activity walk budget from the environment.
 */
export function snapshotForBaseline(root: string, baseline: SnapshotResult): SnapshotResult {
  return snapshotTree(root, activityWalkLimits(), baseline.scope)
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

/**
 * What differs between two snapshots, honestly when either walk stopped
 * early. A truncated walk did not see the rest of the tree, so an absence
 * on its side proves nothing: with a truncated baseline, a path that is
 * only in the later snapshot may merely not have been walked to, and with
 * a truncated later snapshot, a path that is only in the baseline may
 * still be there. Those two kinds are then not reported at all; a path
 * stamped on both sides is compared exactly as in `diffSnapshots`, and
 * the caller says the comparison covered only part of the tree.
 */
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
  // The scope (when the walk was scoped) is stored with the baseline so a
  // later process diffs against the same part of the tree; it is shape-
  // checked on load exactly like the stamps.
  const stored: Record<string, unknown> = { version: 1, files: result.files, truncated: result.truncated }
  if (result.scope !== undefined) stored.scope = result.scope
  writeFileSync(file, JSON.stringify(stored), { mode: 0o600 })
}

/** A stored scope's paths, or null when any of them is not a bounded project-relative path. */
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
    // A baseline is at most a few tens of MiB for the largest walked tree;
    // anything bigger (or a symlink planted at the path) is not read whole.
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
    // Shape-checked rather than cast: a baseline from a newer format (or a
    // hand-edited one) must not reach the diff as whatever JSON.parse made
    // of it — a missing `files` would crash the diff, and wrong field types
    // would report phantom changes.
    for (const stamp of Object.values(files as Record<string, unknown>)) {
      if (typeof stamp !== 'object' || stamp === null) return null
      const { size, mtimeMs } = stamp as Record<string, unknown>
      if (typeof size !== 'number' || !Number.isFinite(size) || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return null
    }
    return stored === undefined ? { files: files as Snapshot, truncated } : { files: files as Snapshot, truncated, scope: stored }
  } catch { return null }
}
