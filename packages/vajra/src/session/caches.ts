import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { allCacheFolders, allCacheVariables } from '../ecosystems/index.js'
import { assertDirCreatable } from '../activity/log.js'

/**
 * Where the package managers a project uses keep their caches.
 *
 * The home directory is denied inside the shell, so `npm`, `pnpm`, `yarn`, `pip`, `uv`, `go`, `bun` and `cargo`
 * cannot write their usual cache under `~`. Each project gets its own directory under
 * `<home>/.cache/vajra/projects/`, and the tools are pointed at it with environment variables.
 *
 * It is deliberately not a cache shared between projects. A shared cache holds packages and compiled
 * objects keyed by name and version, so one project could plant a package or a build result that
 * another project then trusts. A per-project directory keeps that boundary.
 */

/** What the name may contain, so a folder name cannot add a path separator or a surprising character. */
const UNSAFE = /[^A-Za-z0-9._-]/g

/** Long enough for a readable project name, short enough to leave room for the hash in one path component. */
const MAX_NAME = 100

/**
 * One entry per tool: the environment variable it reads, and the folder under the
 * project's cache. The table lives in `ecosystems/index.ts`, so the cache
 * variables, detection, outputs, toolchain homes and network presets for an
 * ecosystem are edited in one place.
 *
 * pnpm 11 and later read `pnpm_config_*` and ignore `npm_config_*`, so the old
 * name left pnpm writing its store under home, which the shell cannot write. A
 * pnpm version that does not read `pnpm_config_store_dir` ignores this name and
 * cannot write its store either, so it fails closed instead of reaching home.
 * npm also warned `Unknown env config "store-dir"` on every run while the old
 * name was set.
 */
const CACHE_VARIABLES = allCacheVariables()

export class ProjectCacheError extends Error {}

/**
 * The directory for one project's tool caches.
 *
 * The name keeps the project's basename so a person can see which folder is which, then a short hash of
 * its real path. The hash is what makes two projects with the same basename distinct, and what ties the
 * directory to the project even if the name alone would collide.
 */
export function projectCacheDir(projectRoot: string, home: string): string {
  const real = realpathSync(projectRoot)
  const raw = basename(projectRoot).replace(UNSAFE, '-').slice(0, MAX_NAME)
  // `.` and `..` survive the character filter, and either one as a path component would leave the cache tree.
  const name = raw === '' || raw === '.' || raw === '..' ? 'project' : raw
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 12)
  return join(home, '.cache', 'vajra', 'projects', `${name}-${hash}`)
}

/**
 * The variables that point each tool at the project's cache. `HOME` and `XDG_CACHE_HOME` are left alone:
 * moving those would also move the agent's own state, which is granted separately and on purpose.
 *
 * npm keeps its logs under its cache directory, so `npm_config_cache` is what stops the
 * "Log files were not written ... ~/.npm/_logs" failure.
 */
export function cacheEnvironment(dir: string): Record<string, string> {
  return Object.fromEntries(CACHE_VARIABLES.map(cache => [cache.variable, cache.value ? cache.value(dir) : join(dir, cache.folder)]))
}

/**
 * Make the cache directory and each tool's folder, before the shell starts and before Landlock is applied.
 *
 * The shell runs as the same user, but everything under home is denied to it, so a symlink here would be
 * followed only by Vajra itself on the host. Refuse one, and refuse a directory someone else owns, rather
 * than write the shell's caches through it.
 */
export function ensureProjectCache(dir: string): void {
  ensurePrivateDirectory(dir)
  // Nested folders (nuget/packages, composer/cache) have every segment made
  // private by allCacheFolders, so an intermediate directory cannot be wider
  // than 0700 or a symlink planted at one segment.
  for (const folder of allCacheFolders()) ensurePrivateDirectory(join(dir, folder))
}

function ensurePrivateDirectory(path: string): void {
  let existing = null
  try {
    existing = lstatSync(path)
  } catch {
    // not there yet, which is the normal first run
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
    // The refusal already names the path, the ancestor and the fix; wrapping it again would repeat all three.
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
  // mkdir's mode is cut down by the umask, and an older directory may be wider than 0700.
  chmodSync(path, 0o700)
}
