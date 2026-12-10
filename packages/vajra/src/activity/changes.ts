import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
  let names: string[]
  try { names = readdirSync(path) } catch { return own }
  let fold = names.length
  let newest = own.mtimeMs
  for (const name of names) {
    const child = stamp(join(path, name))
    if (child === null) continue
    if (child.mtimeMs > newest) newest = child.mtimeMs
    for (let i = 0; i < name.length; i++) fold = (fold * 31 + name.charCodeAt(i)) % 2_147_483_647
  }
  return { size: fold, mtimeMs: newest }
}

/** Walk the project and stamp every file. Symbolic links are stamped, never followed. */
export function snapshotTree(root: string, limits: SnapshotLimits = DEFAULT_LIMITS): SnapshotResult {
  const files: Snapshot = {}
  const started = Date.now()
  let truncated = false
  let count = 0
  const stack: string[] = ['']
  while (stack.length > 0) {
    if (count >= limits.maxEntries || Date.now() - started > limits.maxMs) { truncated = true; break }
    const rel = stack.pop() as string
    const abs = rel === '' ? root : join(root, rel)
    let entries
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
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
    const was = before[path]
    if (was === undefined) changes.push({ op: 'created', path })
    else if (was.size !== now.size || was.mtimeMs !== now.mtimeMs) changes.push({ op: 'modified', path })
  }
  for (const path of Object.keys(before)) if (after[path] === undefined) changes.push({ op: 'deleted', path })
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export function saveBaseline(file: string, result: SnapshotResult): void {
  writeFileSync(file, JSON.stringify(result), { mode: 0o600 })
}

export function loadBaseline(file: string): SnapshotResult | null {
  try { return JSON.parse(readFileSync(file, 'utf-8')) as SnapshotResult } catch { return null }
}
