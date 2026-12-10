import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { timingMeasure } from '../timing.js'
import { discoverGitConfigProtection, discoverSubmoduleGitRepos, GitConfigProtectionError, type GitConfigRepo } from './git-config.js'
import { detectLinkedWorktree, LinkedWorktreeError, type LinkedWorktree } from './linked-worktree.js'
import { ScrubbedConfigError, ScrubbedConfigStore, type ScrubbedConfigMount } from './scrubbed-git-config.js'

export { LinkedWorktreeError, type LinkedWorktree }

/**
 * The project as the confined shell sees it, as bubblewrap mounts.
 *
 * Bubblewrap starts from the whole machine bound read-only, so the project is
 * already read-only in the view. This plan changes two things inside it:
 *
 *  - A path with `read: false` is made not to exist. Landlock can close a file but
 *    not remove its name from a listing; a mount can. The parent folder is rebuilt
 *    as an empty read-only filesystem with every sibling bound back in, minus the
 *    hidden name.
 *  - A path with `write` or `delete` is bound read-write. Whether it may create,
 *    change or remove is still decided by Landlock, which runs inside the view;
 *    the bind only stops the read-only mount from refusing first.
 *
 *  - A folder with `create` is bound read-write and every name already in it is bound
 *    back read-only. Landlock cannot say "new names in this one folder, nothing else":
 *    its grant covers everything beneath, so for these folders the mounts are what keep
 *    the existing files, `.git` and the policy file from being changed. The shell checks
 *    that the policy file really is read-only before it applies Landlock.
 *
 * What a mount cannot do is hide a name inside a folder that is shared with the
 * host and writable: the folder would have to be rebuilt, and a rebuilt folder
 * keeps nothing the command writes to it. Such a policy is refused.
 */

export class ViewPolicyError extends Error {}

export interface ViewPlan {
  /** Arguments for bubblewrap, to follow the base mounts and precede the command. */
  args: string[]
  /** Project-relative paths that do not exist in the view. */
  hidden: string[]
  /** Project-relative paths bound read-write. */
  writable: string[]
  /** Project-relative folders where new names can be made and the existing ones are read-only; `.` is the project root. */
  creatable: string[]
  /** Git paths pinned read-only after writable folder mounts. */
  protectedGit: string[]
  /** Number of directories examined while looking for nested repositories. */
  gitScanDirectories: number
  /** Config include files and hooksPath directories pinned read-only. */
  gitConfigProtected: string[]
  /** Missing Git config references that were safely pinned at their nearest existing parent. */
  gitWarnings: string[]
  /** The linked worktree at the project root, when `.git` is a pointer file: the read-only git metadata outside the project. */
  linkedWorktree: LinkedWorktree | null
  /** Scrubbed git config copies bound over the real files, source in a private directory. */
  gitConfigScrubbed: ScrubbedConfigMount[]
  /** Removes the scrubbed copies when this plan created their directory itself. */
  cleanup?: () => void
}

export interface PlanViewOptions {
  /** Bind the real git config files instead of scrubbed copies (the explicit opt-out). */
  allowUnscrubbedGitConfig?: boolean
  /** A store shared with the caller (the session launch also scrubs the global config with it). */
  scrubStore?: ScrubbedConfigStore
  /** The developer's home, so config files git reads from there are recognised as visible. */
  home?: string
  /** Extra config files inside the project to scrub (for example a `GIT_CONFIG_GLOBAL` in it). */
  extraConfigFiles?: readonly string[]
}

interface Entry {
  name: string
  symlinkTo?: string
}

/** What the plan needs from the filesystem, so a test can say what is there. */
export interface ViewFs {
  exists(path: string): boolean
  isSymlink(path: string): boolean
  /** The directory's real path, to see whether a rule's parent folder is reached through a link. */
  real(path: string): string
  list(path: string): Entry[]
}

const nodeFs: ViewFs = {
  exists(path) {
    try {
      lstatSync(path)
      return true
    } catch {
      return false
    }
  },
  isSymlink: path => lstatSync(path).isSymbolicLink(),
  real: path => realpathSync(path),
  list: path => readdirSync(path, { withFileTypes: true }).map(entry => {
    const full = join(path, entry.name)
    // The listing's own types say whether the entry is a link; where a
    // filesystem does not report them, the entry is asked directly, as before.
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile() && lstatSync(full).isSymbolicLink())) return { name: entry.name, symlinkTo: readlinkSync(full) }
    return { name: entry.name }
  }),
}

const withoutSlash = (key: string): string => key.replace(/\/$/, '')

/** The folders above a project-relative path, nearest last: `a/b/c` gives `a`, `a/b`. */
function ancestors(rel: string): string[] {
  const parts = rel.split('/')
  const found: string[] = []
  for (let index = 1; index < parts.length; index++) found.push(parts.slice(0, index).join('/'))
  return found
}

/** `create` is as `ProjectPolicy.create` has it: a key ending in `/`, and `''` for the project root. */
export function planView(projectReal: string, config: PermissionsConfig, create: readonly string[] = [], fs: ViewFs = nodeFs, gitMode: 'read-only' | 'commit' = 'read-only', linkedWorktree?: LinkedWorktree | null, options: PlanViewOptions = {}): ViewPlan {
  // A linked worktree's git metadata lives outside the project, so it is detected and validated
  // here, in the outer process, before any mount is planned. Commit mode widens only the named
  // writable pieces (see `view/linked-worktree.ts`); every other piece keeps the read-only shape.
  let linked: LinkedWorktree | null
  try {
    linked = linkedWorktree === undefined ? detectLinkedWorktree(projectReal) : linkedWorktree
  } catch (error) {
    if (error instanceof LinkedWorktreeError) throw new ViewPolicyError(error.message)
    throw error
  }
  const files = config.files ?? {}
  const hidden = new Set<string>()
  const writable: string[] = []

  for (const [key, rights] of Object.entries(files)) {
    const rel = withoutSlash(key)
    const absolute = join(projectReal, rel)
    if (!fs.exists(absolute)) continue
    if (rights.read === false) hidden.add(rel)
    else if (rights.write || rights.delete) writable.push(rel)
  }
  // In a linked worktree the project's `.git` is the pointer file, which stays read-only: the
  // writable metadata is outside the project and is bound by the linked block below instead.
  if (gitMode === 'commit' && !linked) writable.push('.git')

  const folderRights = (rel: string) => files[`${rel}/`]
  const creatable = create.map(key => (key === '' ? '.' : withoutSlash(key)))
  for (const rel of creatable) {
    const absolute = rel === '.' ? projectReal : join(projectReal, rel)
    if (!fs.exists(absolute)) continue
    const covering = ancestors(rel).find(above => hidden.has(above))
    if (covering) throw new ViewPolicyError(`"${rel}" is inside "${covering}/", which is hidden. A name cannot be created where the folder does not exist`)
  }

  for (const rel of hidden) {
    if (creatable.includes(dirname(rel))) {
      throw new ViewPolicyError(`"${rel}" cannot be hidden inside "${dirname(rel) === '.' ? 'the project root' : `${dirname(rel)}/`}", which allows create. A folder where names can be created is shared with the real project, so every name in it shows. Hide the folder itself, or make it read-only`)
    }
    for (const above of ancestors(rel)) {
      if (hidden.has(above)) throw new ViewPolicyError(`"${rel}" is inside "${above}/", which is hidden, so its own rule has no effect. Remove the rule for "${rel}"`)
      const rights = folderRights(above)
      if (rights && (rights.write || rights.delete)) {
        throw new ViewPolicyError(`"${rel}" cannot be hidden inside "${above}/", which allows ${rights.write ? 'write' : 'delete'}. A writable folder is shared with the real project, so every name in it shows. Hide "${above}/" itself, or make it read-only`)
      }
    }
  }
  for (const rel of writable) {
    const covering = ancestors(rel).find(above => hidden.has(above))
    if (covering) throw new ViewPolicyError(`"${rel}" is inside "${covering}/", which is hidden. A path cannot be writable where it does not exist`)
  }

  const args: string[] = []

  // Shallow folders first, rebuilds and create folders together: a deeper mount must land on top of the one above
  // it, and a rebuilt folder has to come before a create folder inside it, or the bind would put the real folder back.
  const rebuilt = [...new Set([...hidden].map(rel => dirname(rel)))]
  const steps = [
    ...rebuilt.map(folder => ({ folder, create: false })),
    ...creatable.filter(folder => fs.exists(folder === '.' ? projectReal : join(projectReal, folder))).map(folder => ({ folder, create: true })),
  ].sort((a, b) => depth(a.folder) - depth(b.folder))

  for (const { folder, create: creates } of steps) {
    const absolute = folder === '.' ? projectReal : join(projectReal, folder)
    if (fs.real(absolute) !== absolute) throw new ViewPolicyError(`"${folder}" is reached through a symbolic link; a rule must name a path inside the project`)
    if (creates) {
      args.push('--bind', absolute, absolute)
      // Every name already there goes back read-only. A link is left as it is: replacing or removing one needs delete, which create does not give.
      for (const entry of fs.list(absolute)) {
        if (entry.symlinkTo === undefined) args.push('--ro-bind', join(absolute, entry.name), join(absolute, entry.name))
      }
      continue
    }
    args.push('--tmpfs', absolute)
    for (const entry of fs.list(absolute)) {
      const rel = folder === '.' ? entry.name : `${folder}/${entry.name}`
      if (hidden.has(rel)) continue
      const path = join(absolute, entry.name)
      // A link stays a link, so it points where it always did and cannot be used to reach a hidden name.
      if (entry.symlinkTo !== undefined) args.push('--symlink', entry.symlinkTo, path)
      else args.push('--ro-bind', path, path)
    }
    // The rebuilt folder is an empty filesystem and would otherwise accept files that vanish.
    args.push('--remount-ro', absolute)
  }

  for (const rel of writable) {
    const path = join(projectReal, rel)
    if (fs.isSymlink(path)) throw new ViewPolicyError(`"${rel}" is a symbolic link; a rule must name a path inside the project`)
    args.push('--bind', path, path)
  }

  // A writable folder can contain a repository whose hooks or configuration will run later,
  // outside this shell. Find those repositories without following links and pin their control
  // files after the writable bind mounts. Commit mode does the same for the project's own gitdir.
  const scanned = timingMeasure('git-path-scan', () => protectGitPaths(projectReal, writable, hidden, gitMode, linked))
  const gitScanDirectories = scanned.directories
  const repos = scanned.repos
  // Commit mode in a linked worktree: the protected list also names the read-only pins the
  // linked block lays over its writable binds (so the audit snapshots them like every other
  // protected path), but those pins are mounted there, after the writable binds — mounting
  // them here would be covered again by the writable bind laid on top.
  const linkedCommit = linked !== null && gitMode === 'commit'
  const protectedGit = linkedCommit
    ? [...new Set([...scanned.paths, ...(linked as LinkedWorktree).protectedBinds])].sort()
    : scanned.paths
  if (linkedCommit) ensureLinkedCommitPieces(linked as LinkedWorktree)
  for (const path of protectedGit) {
    if (linkedCommit && (linked as LinkedWorktree).protectedBinds.includes(path)) continue
    args.push('--ro-bind', path, path)
  }
  let configProtection = { paths: [] as string[], warnings: [] as string[], configFiles: [] as string[] }
  try {
    configProtection = timingMeasure('git-config-protection', () => discoverGitConfigProtection(projectReal, repos, config, writable, hidden, gitMode === 'commit'))
  } catch (error) {
    if (error instanceof GitConfigProtectionError) throw new ViewPolicyError(error.message)
    throw error
  }
  for (const path of configProtection.paths) if (!protectedGit.includes(path)) args.push('--ro-bind', path, path)

  // A linked worktree's metadata at its real host paths, read-only: empty skeleton directories for
  // the common dir and its `worktrees/` folder (so no other worktree's admin directory is in the
  // view), then the pieces git reads and this worktree's own admin directory. Landlock grants the
  // same list (see `linked.grants` in the guard policy), so view and kernel agree exactly.
  // In commit mode the writable pieces are bound read-write first and the protected pins laid
  // over them read-only after, so a pin inside the writable admin directory (config.worktree,
  // commondir, gitdir, hooks) or inside the writable objects directory (the alternates files)
  // still cannot be written. The common `logs` skeleton exists only so `logs/refs` (writable)
  // and `logs/HEAD` (the main worktree's reflog, read-only) have somewhere to land; `hooks/`
  // and `modules/` get no skeleton at all, so neither can be created in the view.
  if (linked && gitMode === 'commit') {
    for (const dir of [...linked.skeletonDirs, join(linked.commonDir, 'logs')]) args.push('--dir', dir)
    for (const path of linked.writableBinds) args.push('--bind', path, path)
    for (const path of linked.binds) {
      if (!linked.writableBinds.includes(path)) args.push('--ro-bind', path, path)
    }
    // The pins not already bound read-only above (config/HEAD/info/packed-refs are in `binds`).
    for (const path of linked.protectedBinds) {
      if (!linked.binds.includes(path)) args.push('--ro-bind', path, path)
    }
  } else if (linked) {
    for (const dir of linked.skeletonDirs) args.push('--dir', dir)
    for (const path of linked.binds) args.push('--ro-bind', path, path)
  }

  // Every git config file the view shows is bound from a scrubbed copy, laid over the real file
  // last, so git reads the configuration it needs without the credentials in it. The real files
  // are never modified, and the git audit below still snapshots the real paths. A file the
  // scrubber cannot parse refuses startup here, in the outer process.
  const scrubStore = options.scrubStore ?? new ScrubbedConfigStore({ allowUnscrubbed: options.allowUnscrubbedGitConfig })
  const ownsScrubStore = options.scrubStore === undefined
  const scrubMountsBefore = scrubStore.mounts.length
  const scrubDests = collectScrubbableConfigFiles(projectReal, protectedGit, repos, configProtection, linked, hidden, options, scanned.roots)
  try {
    for (const dest of scrubDests) scrubStore.register(dest)
  } catch (error) {
    if (ownsScrubStore) scrubStore.cleanup()
    if (error instanceof ScrubbedConfigError) throw new ViewPolicyError(error.message)
    throw error
  }
  const scrubbedMounts = scrubStore.mounts.slice(scrubMountsBefore)
  for (const mount of scrubbedMounts) args.push('--ro-bind', mount.source, mount.dest)

  return { args, hidden: [...hidden].sort(), writable: [...writable].sort(), creatable: creatable.filter(folder => fs.exists(folder === '.' ? projectReal : join(projectReal, folder))).sort(), protectedGit, gitScanDirectories, gitConfigProtected: configProtection.paths, gitWarnings: configProtection.warnings, linkedWorktree: linked, gitConfigScrubbed: scrubbedMounts, ...(ownsScrubStore && scrubStore.directory ? { cleanup: () => scrubStore.cleanup() } : {}) }
}

const GIT_SCAN_LIMIT = 10_000

function protectedGitPaths(
  gitDir: string,
  repos: GitConfigRepo[] = [],
  cwd = gitDir,
  projectRoot = cwd,
  hidden: ReadonlySet<string> = new Set(),
  visited: Set<string> = new Set(),
): string[] {
  if (visited.has(gitDir)) return []
  visited.add(gitDir)
  const paths: string[] = []
  const add = (path: string, directory: boolean): void => {
    ensurePlaceholder(path, directory)
    paths.push(path)
  }
  for (const name of ['config', 'config.worktree', 'hooks', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates', 'worktrees']) {
    add(join(gitDir, name), name === 'hooks' || name === 'worktrees')
  }
  const commonFile = join(gitDir, 'commondir')
  const commonInfo = tryLstat(commonFile)
  if (commonInfo) {
    if (commonInfo.isSymbolicLink() || !commonInfo.isFile()) throw new ViewPolicyError(`git protection path "${commonFile}" is not a real file; refusing to follow it`)
    paths.push(commonFile)
    const commonPath = resolve(gitDir, readFileSync(commonFile, 'utf-8').trim())
    let commonReal: string
    try { commonReal = realpathSync(commonPath) } catch { throw new ViewPolicyError(`git common directory in "${commonFile}" does not exist; refusing to start`) }
    const rel = relative(projectRoot, commonReal)
    const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))
    const isHidden = [...hidden].some(path => rel === path || rel.startsWith(`${path}${sep}`))
    if (inside && commonReal !== commonPath) throw new ViewPolicyError(`git common directory from "${commonFile}" passes through a symlink; refusing because it cannot be pinned safely`)
    if (inside && !isHidden && isGitDirectory(commonReal)) {
      paths.push(...protectedGitPaths(commonReal, repos, cwd, projectRoot, hidden, visited))
    }
  }
  const modules = join(gitDir, 'modules')
  if (isRealDirectory(modules)) {
    const stack = [modules]
    while (stack.length) {
      const dir = stack.pop() as string
      for (const name of readdirSync(dir)) {
        const child = join(dir, name)
        if (!isRealDirectory(child)) continue
        if (isGitDirectory(child)) {
          if (!repos.some(repo => repo.gitDir === child)) repos.push({ cwd, gitDir: child, worktree: cwd })
          paths.push(...protectedGitPaths(child, repos, cwd, projectRoot, hidden, visited))
          // Submodule gitdirs may themselves contain submodules.
          const nestedModules = join(child, 'modules')
          if (isRealDirectory(nestedModules)) stack.push(nestedModules)
        } else stack.push(child)
      }
    }
  }
  return paths
}

/**
 * Prepare the commit-mode pieces of a linked worktree that read-only mode never touches: the
 * writable reflog tree (`logs/refs`, created when the repository has written no reflog yet),
 * and the read-only placeholders bubblewrap needs a source object for — the admin directory's
 * `config.worktree` (protected even when absent, as in a main gitdir) and `hooks`, and the
 * alternates files inside the writable objects directory. Every existing piece must be a real
 * file or directory: a symlinked `logs` or `shallow` would bind the writable grant at a
 * spelling git follows somewhere else, so it refuses startup instead.
 */
function ensureLinkedCommitPieces(linked: LinkedWorktree): void {
  const requireRealIfPresent = (path: string, directory: boolean, what: string): void => {
    const info = tryLstat(path)
    if (!info) return
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new ViewPolicyError(`linked worktree ${what} "${path}" is not a real ${directory ? 'directory' : 'file'}; refusing to follow it in commit mode`)
    }
  }
  requireRealIfPresent(join(linked.commonDir, 'logs'), true, 'logs directory')
  requireRealIfPresent(join(linked.commonDir, 'logs', 'refs'), true, 'logs/refs directory')
  requireRealIfPresent(join(linked.commonDir, 'logs', 'HEAD'), false, 'logs/HEAD file')
  requireRealIfPresent(join(linked.commonDir, 'shallow'), false, 'shallow file')
  mkdirSync(join(linked.commonDir, 'logs', 'refs'), { recursive: true })
  ensurePlaceholder(join(linked.gitdir, 'config.worktree'), false)
  ensurePlaceholder(join(linked.gitdir, 'hooks'), true)
  ensurePlaceholder(join(linked.commonDir, 'objects', 'info', 'alternates'), false)
  ensurePlaceholder(join(linked.commonDir, 'objects', 'info', 'http-alternates'), false)
}

function ensurePlaceholder(path: string, directory: boolean): void {
  const info = tryLstat(path)
  if (info) {
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new ViewPolicyError(`git protection path "${path}" is not a real ${directory ? 'directory' : 'file'}; refusing to follow it`)
    }
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  if (directory) mkdirSync(path)
  else writeFileSync(path, '')
}

function tryLstat(path: string) {
  try { return lstatSync(path) } catch { return null }
}

function isRealDirectory(path: string): boolean {
  const info = tryLstat(path)
  return !!info && info.isDirectory() && !info.isSymbolicLink()
}

function isGitDirectory(path: string): boolean {
  return isRealDirectory(join(path, 'objects')) && !!tryLstat(join(path, 'HEAD'))
}

function protectGitPaths(projectReal: string, writable: readonly string[], hidden: ReadonlySet<string>, gitMode: 'read-only' | 'commit', linked: LinkedWorktree | null = null): { paths: string[]; directories: number; repos: GitConfigRepo[]; roots: string[] } {
  const paths = new Set<string>()
  const repos: GitConfigRepo[] = []
  const rootGit = join(projectReal, '.git')
  const rootInfo = tryLstat(rootGit)
  if (rootInfo && !rootInfo.isSymbolicLink() && (rootInfo.isDirectory() || rootInfo.isFile())) {
    repos.push({ cwd: projectReal, worktree: projectReal })
    // A pointer file naming a git directory elsewhere stays read-only, like a nested repo's: the
    // writable binds above must not let the shell retarget git at other metadata.
    if (rootInfo.isFile()) paths.add(rootGit)
    if (rootInfo.isDirectory() && isGitDirectory(rootGit)) repos.push(...discoverSubmoduleGitRepos(projectReal, rootGit))
  }
  if (gitMode === 'commit') {
    if (linked) {
      // A validated linked worktree: the pointer file was pinned above, and the commit-mode
      // pins for its admin/common pieces are added by the caller from `linked.protectedBinds`.
      // protectedGitPaths must not run on the admin directory as if it were a main gitdir: it
      // would invent placeholders (an admin `config`, an admin `info/attributes`) git never
      // reads there, and pin the whole `worktrees/` tree this shape keeps hidden.
    } else if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || realpathSync(rootGit) !== rootGit) {
      throw new ViewPolicyError('git commit mode does not support .git as a symlink or pointer file (linked worktree); a pointer file is accepted only when it is a validated linked worktree of this project, and the git directory for commit mode must otherwise be a real directory inside the project')
    } else {
      for (const path of protectedGitPaths(rootGit, repos, projectReal, projectReal, hidden)) paths.add(path)
    }
  }

  let directories = 0
  const stack: string[] = []
  for (const rel of writable) {
    if (rel === '.git' || rel.startsWith('.git/')) continue
    const abs = join(projectReal, rel)
    if (isRealDirectory(abs)) stack.push(abs)
  }
  // The writable roots this scan covers in full: the caller must not walk them
  // again looking for the same repositories (see collectNestedRepoConfigFiles).
  const roots = [...stack]
  const seen = new Set<string>()
  while (stack.length) {
    const dir = stack.pop() as string
    if (seen.has(dir)) continue
    seen.add(dir)
    const relDir = dir.slice(projectReal.length + 1)
    if ([...hidden].some(path => relDir === path || relDir.startsWith(`${path}/`))) continue
    directories++
    if (directories > GIT_SCAN_LIMIT) throw new ViewPolicyError(`nested git scan reached its ${GIT_SCAN_LIMIT} directory limit; refusing to start without scanning every writable folder`)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name
      const child = join(dir, name)
      // The listing's types replace a stat per entry; where the filesystem does
      // not report them the entry is asked directly, as before. A link is never
      // followed into, as before.
      let isDirectory: boolean
      let isFile: boolean
      if (entry.isSymbolicLink()) continue
      else if (entry.isDirectory()) { isDirectory = true; isFile = false }
      else if (entry.isFile()) { isDirectory = false; isFile = true }
      else {
        const info = tryLstat(child)
        if (!info || info.isSymbolicLink()) continue
        isDirectory = info.isDirectory(); isFile = info.isFile()
      }
      if (name === '.git') {
        if (isDirectory) {
          repos.push({ cwd: dir, worktree: dir })
          if (isGitDirectory(child)) repos.push(...discoverSubmoduleGitRepos(projectReal, child))
          for (const path of protectedGitPaths(child, repos, dir, projectReal, hidden)) paths.add(path)
        } else if (isFile) {
          paths.add(child)
          const gitDir = pointerGitDir(child)
          const module = gitDir ? repos.find(repo => repo.gitDir === gitDir) : undefined
          if (module) { module.cwd = dir; module.worktree = dir }
          else repos.push({ cwd: dir, worktree: dir, ...(gitDir ? { gitDir } : {}) })
          if (gitDir && isGitDirectory(gitDir)) {
            repos.push(...discoverSubmoduleGitRepos(projectReal, gitDir))
            const relGitDir = relative(projectReal, gitDir)
            const isInsideProject = relGitDir === '' || (relGitDir !== '..' && !relGitDir.startsWith(`..${sep}`))
            const isHiddenGitDir = [...hidden].some(path => relGitDir === path || relGitDir.startsWith(`${path}${sep}`))
            if (isInsideProject && !isHiddenGitDir) {
              for (const path of protectedGitPaths(gitDir, repos, dir, projectReal, hidden)) paths.add(path)
            }
          }
        }
        continue
      }
      if (isDirectory) stack.push(child)
    }
  }
  return { paths: [...paths].sort(), directories, repos, roots }
}

/**
 * Every existing git config file the view will show, so each can be bound from a scrubbed copy:
 * the protected `config`/`config.worktree` of the root, nested and submodule repositories, the
 * included files pinned read-only, the files git reports reading that are inside the project or
 * in the home config grants, extra in-project files the caller named, and a linked worktree's
 * common and per-worktree configs. A file under a hidden project path is skipped: it does not
 * exist in the view, so there is nothing to overlay.
 */
function collectScrubbableConfigFiles(
  projectReal: string,
  protectedGit: readonly string[],
  repos: readonly GitConfigRepo[],
  configProtection: { paths: readonly string[]; configFiles: readonly string[] },
  linked: LinkedWorktree | null,
  hidden: ReadonlySet<string>,
  options: PlanViewOptions,
  scannedRoots: readonly string[] = [],
): string[] {
  const dests = new Set<string>()
  const relToProject = (path: string): string => relative(projectReal, path).split(sep).join('/')
  const insideProject = (path: string): boolean => {
    const rel = relative(projectReal, path)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep))
  }
  const isHiddenDest = (path: string): boolean => {
    if (!insideProject(path)) return false
    const rel = relToProject(path)
    return [...hidden].some(item => rel === item || rel.startsWith(`${item}/`))
  }
  const add = (path: string): void => {
    if (!isHiddenDest(path)) dests.add(path)
  }
  for (const path of protectedGit) {
    const name = path.split(sep).at(-1)
    if (name === 'config' || name === 'config.worktree') add(path)
  }
  for (const repo of repos) {
    const gitDir = repo.gitDir ?? repoGitDir(repo.cwd)
    if (!gitDir) continue
    add(join(gitDir, 'config'))
    add(join(gitDir, 'config.worktree'))
  }
  for (const path of configProtection.paths) {
    const info = tryLstat(path)
    if (info?.isFile()) add(path)
  }
  const homeGitConfig = options.home ? join(options.home, '.config/git') : null
  for (const path of configProtection.configFiles) {
    const visible = insideProject(path)
      || path === '/etc/gitconfig'
      || (!!options.home && path === join(options.home, '.gitconfig'))
      || (!!homeGitConfig && (path === homeGitConfig || path.startsWith(`${homeGitConfig}${sep}`)))
    if (visible) add(path)
  }
  for (const path of options.extraConfigFiles ?? []) {
    if (insideProject(path)) add(path)
  }
  if (linked) {
    add(join(linked.commonDir, 'config'))
    add(join(linked.gitdir, 'config.worktree'))
  }
  // Repositories in folders the tamper scan does not walk (read-only parts of the project) are
  // still readable through the project bind, so their configs are scrub candidates too.
  // The writable roots that scan covered in full are not walked again: every repository
  // found there is already in `repos` (and its config added above), so re-walking them
  // would only rediscover the same configs.
  for (const path of timingMeasure('nested-git-config-scan', () => collectNestedRepoConfigFiles(projectReal, hidden, scannedRoots))) add(path)
  return [...dests].sort()
}

/**
 * Walk the project without following links, recording the `config` of every repository found:
 * a `.git` directory (plus the submodule gitdirs under its `modules/`), or a `.git` pointer file
 * whose target git directory is inside the project. Hidden and dot folders are not descended
 * into, and the walk refuses past the same directory limit as the nested-repository scan rather
 * than silently omitting the rest.
 */
function collectNestedRepoConfigFiles(projectReal: string, hidden: ReadonlySet<string>, scannedRoots: readonly string[] = []): string[] {
  // Folders the git-protection scan already walked in full (the writable roots):
  // their repositories are known there, so this walk does not descend into them.
  const alreadyScanned = (dir: string): boolean => scannedRoots.some(root => dir === root || dir.startsWith(`${root}${sep}`))
  const found: string[] = []
  const addGitDir = (gitDir: string): void => {
    found.push(join(gitDir, 'config'), join(gitDir, 'config.worktree'))
    const modules = join(gitDir, 'modules')
    if (!isRealDirectory(modules)) return
    const stack = [modules]
    let visited = 0
    while (stack.length) {
      const dir = stack.pop() as string
      if (++visited > GIT_SCAN_LIMIT) throw new ViewPolicyError(`git config scan reached its ${GIT_SCAN_LIMIT} directory limit; refusing to start without scrubbing every repository config`)
      for (const name of readdirSync(dir)) {
        const child = join(dir, name)
        if (!isRealDirectory(child)) continue
        if (isGitDirectory(child)) {
          found.push(join(child, 'config'), join(child, 'config.worktree'))
          const nested = join(child, 'modules')
          if (isRealDirectory(nested)) stack.push(nested)
        } else stack.push(child)
      }
    }
  }
  let rootInfo
  try {
    rootInfo = lstatSync(projectReal)
  } catch {
    return found
  }
  if (!rootInfo.isDirectory()) return found
  const stack = [projectReal]
  const seen = new Set<string>()
  let visited = 0
  while (stack.length) {
    const dir = stack.pop() as string
    if (seen.has(dir)) continue
    seen.add(dir)
    const relDir = relative(projectReal, dir).split(sep).join('/')
    if (relDir !== '' && [...hidden].some(path => relDir === path || relDir.startsWith(`${path}/`))) continue
    if (alreadyScanned(dir)) continue
    if (++visited > GIT_SCAN_LIMIT) throw new ViewPolicyError(`git config scan reached its ${GIT_SCAN_LIMIT} directory limit; refusing to start without scrubbing every repository config`)
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = entry.name
      const child = join(dir, name)
      // The listing's types replace a stat per entry; where the filesystem does
      // not report them the entry is asked directly, as before.
      let isDirectory: boolean
      let isFile: boolean
      if (entry.isSymbolicLink()) continue
      else if (entry.isDirectory()) { isDirectory = true; isFile = false }
      else if (entry.isFile()) { isDirectory = false; isFile = true }
      else {
        const info = tryLstat(child)
        if (!info || info.isSymbolicLink()) continue
        isDirectory = info.isDirectory(); isFile = info.isFile()
      }
      if (name === '.git') {
        if (isDirectory) addGitDir(child)
        else if (isFile) {
          const gitDir = pointerGitDir(child)
          if (gitDir) {
            const rel = relative(projectReal, gitDir)
            if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`))) addGitDir(gitDir)
          }
        }
        continue
      }
      if (!isDirectory) continue
      if (name.startsWith('.')) continue
      if (alreadyScanned(child)) continue
      stack.push(child)
    }
  }
  return found
}

function repoGitDir(cwd: string): string | undefined {
  const dotGit = join(cwd, '.git')
  const info = tryLstat(dotGit)
  if (!info) return undefined
  if (info.isDirectory()) return dotGit
  if (info.isFile()) return pointerGitDir(dotGit) ?? undefined
  return undefined
}

function pointerGitDir(pointer: string): string | null {
  try {
    const content = readFileSync(pointer, 'utf-8')
    const match = /^gitdir:\s*(.+)\s*$/m.exec(content)
    if (!match) return null
    const target = match[1] as string
    const full = target.startsWith('/') ? target : join(dirname(pointer), target)
    const lexical = resolvePath(full)
    const real = realpathSync(full)
    if (real !== lexical) throw new ViewPolicyError(`nested .git pointer ${pointer} resolves through a symlink at ${full}; refusing because the git directory cannot be pinned safely`)
    return real
  } catch (error) {
    if (error instanceof ViewPolicyError) throw error
    return null
  }
}

function resolvePath(path: string): string {
  return resolve(path)
}

function depth(rel: string): number {
  return rel === '.' ? 0 : rel.split('/').length
}
