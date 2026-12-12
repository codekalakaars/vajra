import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { allCacheFolders, allCacheVariables } from '../ecosystems/index.js'
import { assertDirCreatable } from '../activity/log.js'

const UNSAFE = /[^A-Za-z0-9._-]/g

const MAX_NAME = 100

const CACHE_VARIABLES = allCacheVariables()

export class ProjectCacheError extends Error {}

export function projectCacheDir(projectRoot: string, home: string): string {
  const real = realpathSync(projectRoot)
  const raw = basename(projectRoot).replace(UNSAFE, '-').slice(0, MAX_NAME)
  const name = raw === '' || raw === '.' || raw === '..' ? 'project' : raw
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 12)
  return join(home, '.cache', 'vajra', 'projects', `${name}-${hash}`)
}

export function cacheEnvironment(dir: string): Record<string, string> {
  return Object.fromEntries(CACHE_VARIABLES.map(cache => [cache.variable, cache.value ? cache.value(dir) : join(dir, cache.folder)]))
}

// Refuse a symlink or someone else's directory rather than write the shell's caches through it: the shell is denied under home, so only Vajra itself on the host would follow it.
export function ensureProjectCache(dir: string): void {
  ensurePrivateDirectory(dir)
  for (const folder of allCacheFolders()) ensurePrivateDirectory(join(dir, folder))
}

function ensurePrivateDirectory(path: string): void {
  let existing = null
  try {
    existing = lstatSync(path)
  } catch {
  }
  if (existing?.isSymbolicLink()) {
    throw new ProjectCacheError(`the tool cache at ${path} is a symbolic link; remove it so Vajra can make a private directory there`)
  }
  if (existing && !existing.isDirectory()) {
    throw new ProjectCacheError(`the tool cache at ${path} is not a directory; remove it so Vajra can make one`)
  }
  const fix = 'make the directory above it writable (Vajra keeps per-project tool caches under HOME/.cache/vajra), or set HOME to a writable directory, then run the command again'
  try {
    assertDirCreatable(path, 'the tool cache directory', fix)
  } catch (error) {
    throw new ProjectCacheError(error instanceof Error ? error.message : String(error))
  }
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new ProjectCacheError(`the tool cache at ${path} cannot be created (${error instanceof Error ? error.message : String(error)}); ${fix}`)
  }
  const info = lstatSync(path)
  if (!info.isDirectory()) {
    throw new ProjectCacheError(`the tool cache at ${path} is not a directory; remove it so Vajra can make one`)
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new ProjectCacheError(`the tool cache at ${path} belongs to another user; Vajra will not write there`)
  }
  chmodSync(path, 0o700)
}
