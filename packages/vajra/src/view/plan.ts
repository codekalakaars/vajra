import { hiddenTracked } from './hidden-tracked.js'
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { timingMeasure } from '../timing.js'
import { discoverGitConfigProtection, discoverSubmoduleGitRepos, GitConfigProtectionError, refuseWritableSecondNames, type GitConfigRepo } from './git-config.js'
import { detectLinkedWorktree, LinkedWorktreeError, type LinkedWorktree } from './linked-worktree.js'
import { ScrubbedConfigError, ScrubbedConfigStore, type ScrubbedConfigMount } from './scrubbed-git-config.js'

export { LinkedWorktreeError, type LinkedWorktree }

// read:false names are made not to exist (Landlock can close a file but cannot remove its name from a listing; a mount can), by rebuilding the parent folder empty and binding siblings back in.
// write/delete binds only stop the read-only base mount refusing first; Landlock inside the view still decides create/change/remove.
// create folders: Landlock's grant covers everything beneath, so existing names (and .git, the policy file) are bound back read-only — the mounts keep them; neither layer alone suffices.

export class ViewPolicyError extends Error {}

export interface ViewPlan {
  args: string[]
  hidden: string[]
  writable: string[]
  creatable: string[]
  protectedGit: string[]
  gitScanDirectories: number
  gitConfigProtected: string[]
  /** The ones of `gitConfigProtected` that a Git hook links to, when there are any. */
  gitHookTargets?: string[]
  gitWarnings: string[]
  linkedWorktree: LinkedWorktree | null
  gitConfigScrubbed: ScrubbedConfigMount[]
  cleanup?: () => void
}

export interface PlanViewOptions {
  allowUnscrubbedGitConfig?: boolean
  scrubStore?: ScrubbedConfigStore
  home?: string
  extraConfigFiles?: readonly string[]
}

interface Entry {
  name: string
  symlinkTo?: string
}

export interface ViewFs {
  exists(path: string): boolean
  isSymlink(path: string): boolean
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
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile() && lstatSync(full).isSymbolicLink())) return { name: entry.name, symlinkTo: readlinkSync(full) }
    return { name: entry.name }
  }),
}

// bubblewrap takes 9000 arguments, and a mount is three. The rest is for everything beside the project's own files.
export const MAX_PROTECTED_NAMES = 2400
const MAX_PROJECT_ARGS = 8000

const withoutSlash = (key: string): string => key.replace(/\/$/, '')

function ancestors(rel: string): string[] {
  const parts = rel.split('/')
  const found: string[] = []
  for (let index = 1; index < parts.length; index++) found.push(parts.slice(0, index).join('/'))
  return found
}

export function planView(projectReal: string, config: PermissionsConfig, create: readonly string[] = [], fs: ViewFs = nodeFs, gitMode: 'read-only' | 'commit' = 'read-only', linkedWorktree?: LinkedWorktree | null, options: PlanViewOptions = {}): ViewPlan {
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

  // Shallow first, rebuilds and create folders together: a deeper mount must land on the one above it, and a rebuilt folder before a create folder inside it, or the bind would put the real folder back.
  if (gitMode === 'commit' && hidden.size > 0) {
    let tracked: string[]
    try { tracked = hiddenTracked(projectReal, [...hidden]) } catch (error) {
      throw new ViewPolicyError(`git commit mode cannot be used with hidden names here, because Vajra could not find out whether Git tracks them: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (tracked.length > 0) {
      const names = tracked.slice(0, 3).map(rel => `"${rel}"`).join(', ')
      throw new ViewPolicyError(`git commit mode cannot be used while ${names}${tracked.length > 3 ? ` and ${tracked.length - 3} more are` : tracked.length > 1 ? ' are' : ' is'} hidden: Git tracks ${tracked.length > 1 ? 'them' : 'it'}, so in the shell ${tracked.length > 1 ? 'they look' : 'it looks'} deleted, and an ordinary commit would delete ${tracked.length > 1 ? 'them' : 'it'} from the repository. Do not hide ${tracked.length > 1 ? 'them' : 'it'}, or start without commit mode and commit outside Vajra`)
    }
  }
  const rebuilt = [...new Set([...hidden].map(rel => dirname(rel)))]
  const steps = [
    ...rebuilt.map(folder => ({ folder, create: false })),
    ...creatable.filter(folder => fs.exists(folder === '.' ? projectReal : join(projectReal, folder))).map(folder => ({ folder, create: true })),
  ].sort((a, b) => depth(a.folder) - depth(b.folder))

  for (const { folder, create: creates } of steps) {
    const absolute = folder === '.' ? projectReal : join(projectReal, folder)
    if (fs.real(absolute) !== absolute) throw new ViewPolicyError(`"${folder}" is reached through a symbolic link; a rule must name a path inside the project`)
    const names = fs.list(absolute)
    if (args.length + names.length * 3 > MAX_PROJECT_ARGS) {
      const where = folder === '.' ? 'the project root' : `"${folder}/"`
      throw new ViewPolicyError(creates
        ? `new files cannot be allowed in ${where}: it holds ${names.length} names, and each has to be protected by a mount of its own, of which there can be about ${MAX_PROTECTED_NAMES}. Take "create" away there, or give the folder write and delete`
        : `${where} holds ${names.length} names beside ${[...hidden].filter(rel => dirname(rel) === folder).slice(0, 3).map(rel => `"${rel}"`).join(', ')}, which is hidden: every other name there needs a mount of its own, and there can be about ${MAX_PROTECTED_NAMES}. Move the hidden name into a folder of its own`)
    }
    if (creates) {
      args.push('--bind', absolute, absolute)
      for (const entry of names) {
        if (entry.symlinkTo === undefined) args.push('--ro-bind', join(absolute, entry.name), join(absolute, entry.name))
      }
      continue
    }
    args.push('--tmpfs', absolute)
    for (const entry of names) {
      const rel = folder === '.' ? entry.name : `${folder}/${entry.name}`
      if (hidden.has(rel)) continue
      const path = join(absolute, entry.name)
      if (entry.symlinkTo !== undefined) args.push('--symlink', entry.symlinkTo, path)
      else args.push('--ro-bind', path, path)
    }
    args.push('--remount-ro', absolute)
  }

  for (const rel of writable) {
    const path = join(projectReal, rel)
    if (fs.isSymlink(path)) throw new ViewPolicyError(`"${rel}" is a symbolic link; a rule must name a path inside the project`)
    args.push('--bind', path, path)
  }

  const scanned = timingMeasure('git-path-scan', () => protectGitPaths(projectReal, writable, hidden, gitMode, linked))
  const gitScanDirectories = scanned.directories
  const repos = scanned.repos
  // These pins are mounted after the writable binds; mounting them before would let the writable bind cover them again.
  const linkedCommit = linked !== null && gitMode === 'commit'
  const nested = timingMeasure('nested-git-config-scan', () => collectNestedRepos(projectReal, hidden, scanned.roots))
  const known = new Set(repos.map(repo => repo.worktree ?? repo.cwd))
  const leading = writable.length + creatable.length > 0 ? nested.repos.filter(repo => !known.has(repo.cwd)) : []
  const scannedPaths = new Set(scanned.paths)
  for (const { gitDir, cwd } of leading) {
    // The folder of the repository is read-only, but its Git folder, kept apart, is in a writable one.
    if (gitDir === undefined || !writable.some(rel => gitDir.startsWith(`${join(projectReal, rel)}${sep}`)) || [...scannedPaths].some(path => gitDir.startsWith(`${path}${sep}`))) continue
    for (const path of protectedGitPaths(gitDir, repos, cwd, projectReal, hidden)) scannedPaths.add(path)
  }
  const gitPins = [...scannedPaths].sort()
  const protectedGit = linkedCommit
    ? [...new Set([...gitPins, ...(linked as LinkedWorktree).protectedBinds])].sort()
    : gitPins
  if (linkedCommit) ensureLinkedCommitPieces(linked as LinkedWorktree)
  let configProtection = { paths: [] as string[], warnings: [] as string[], configFiles: [] as string[], hookTargets: [] as string[], sources: [] as string[] }
  try {
    configProtection = timingMeasure('git-config-protection', () => discoverGitConfigProtection(projectReal, [...repos, ...leading], config, writable, hidden, gitMode === 'commit', creatable, protectedGit))
    const commitLinked = linkedCommit ? (linked as LinkedWorktree) : null
    refuseWritableSecondNames(
      configProtection.sources,
      [...writable.map(rel => join(projectReal, rel)), ...(commitLinked?.writableBinds ?? [])],
      [...protectedGit, ...configProtection.paths, ...(commitLinked?.binds.filter(path => !commitLinked.writableBinds.includes(path)) ?? [])],
    )
  } catch (error) {
    if (error instanceof GitConfigProtectionError) throw new ViewPolicyError(error.message)
    throw error
  }
  const linkedPins: readonly string[] = linkedCommit ? (linked as LinkedWorktree).protectedBinds : []
  const pins = [...protectedGit.filter(path => !linkedPins.includes(path)), ...configProtection.paths.filter(path => !protectedGit.includes(path))]
  for (const path of foldersAbovePins(writable.map(rel => join(projectReal, rel)), pins)) args.push('--bind', path, path)
  for (const path of pins) args.push('--ro-bind', path, path)

  if (linked && gitMode === 'commit') {
    for (const dir of [...linked.skeletonDirs, join(linked.commonDir, 'logs')]) args.push('--dir', dir)
    for (const path of linked.writableBinds) args.push('--bind', path, path)
    for (const path of linked.binds) {
      if (!linked.writableBinds.includes(path)) args.push('--ro-bind', path, path)
    }
    for (const path of foldersAbovePins(linked.writableBinds, linked.protectedBinds)) args.push('--bind', path, path)
    for (const path of linked.protectedBinds) {
      if (!linked.binds.includes(path)) args.push('--ro-bind', path, path)
    }
  } else if (linked) {
    for (const dir of linked.skeletonDirs) args.push('--dir', dir)
    for (const path of linked.binds) args.push('--ro-bind', path, path)
  }

  // Scrubbed copies are laid over the real git config files last; the real files are never modified, and a file the scrubber cannot parse refuses startup here, in the outer process.
  const scrubStore = options.scrubStore ?? new ScrubbedConfigStore({ allowUnscrubbed: options.allowUnscrubbedGitConfig })
  const ownsScrubStore = options.scrubStore === undefined
  const scrubMountsBefore = scrubStore.mounts.length
  const scrubDests = collectScrubbableConfigFiles(projectReal, protectedGit, repos, configProtection, linked, hidden, options, nested.configFiles)
  try {
    for (const dest of scrubDests) scrubStore.register(dest)
  } catch (error) {
    if (ownsScrubStore) scrubStore.cleanup()
    if (error instanceof ScrubbedConfigError) throw new ViewPolicyError(error.message)
    throw error
  }
  const scrubbedMounts = scrubStore.mounts.slice(scrubMountsBefore)
  for (const mount of scrubbedMounts) args.push('--ro-bind', mount.source, mount.dest)

  return { args, hidden: [...hidden].sort(), writable: [...writable].sort(), creatable: creatable.filter(folder => fs.exists(folder === '.' ? projectReal : join(projectReal, folder))).sort(), protectedGit, gitScanDirectories, gitConfigProtected: configProtection.paths, ...(configProtection.hookTargets.length > 0 ? { gitHookTargets: configProtection.hookTargets } : {}), gitWarnings: configProtection.warnings, linkedWorktree: linked, gitConfigScrubbed: scrubbedMounts, ...(ownsScrubStore && scrubStore.directory ? { cleanup: () => scrubStore.cleanup() } : {}) }
}

// A mounted path cannot be renamed or removed, but the folder it is in can, and a new one made in its place would hold whatever the command likes. So each folder between a writable one and a pin is mounted too, still writable. The shallow ones come first, so that none covers another.
function foldersAbovePins(writable: readonly string[], pins: readonly string[]): string[] {
  const under = (root: string, path: string): boolean => path.startsWith(`${root}${sep}`)
  const pinned = new Set(pins)
  const found = new Set<string>()
  for (const pin of pins) {
    const above: string[] = []
    for (let folder = dirname(pin); writable.some(root => under(root, folder)); folder = dirname(folder)) above.push(folder)
    // Beneath another pin, everything is read-only already.
    if (above.some(folder => pinned.has(folder)) || writable.some(root => pinned.has(root) && under(root, pin))) continue
    for (const folder of above) found.add(folder)
  }
  return [...found].sort()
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
          const nestedModules = join(child, 'modules')
          if (isRealDirectory(nestedModules)) stack.push(nestedModules)
        } else stack.push(child)
      }
    }
  }
  return paths
}

// Every existing piece must be a real file or directory: a symlinked logs or shallow would bind the writable grant at a spelling git follows somewhere else, so it refuses startup instead.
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
    if (rootInfo.isFile()) paths.add(rootGit)
    if (rootInfo.isDirectory() && isGitDirectory(rootGit)) repos.push(...discoverSubmoduleGitRepos(projectReal, rootGit))
  }
  if (gitMode === 'commit') {
    if (linked) {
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

function collectScrubbableConfigFiles(
  projectReal: string,
  protectedGit: readonly string[],
  repos: readonly GitConfigRepo[],
  configProtection: { paths: readonly string[]; configFiles: readonly string[]; hookTargets: readonly string[] },
  linked: LinkedWorktree | null,
  hidden: ReadonlySet<string>,
  options: PlanViewOptions,
  nestedConfigFiles: readonly string[],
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
    if (configProtection.hookTargets.includes(path)) continue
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
  for (const path of nestedConfigFiles) add(path)
  return [...dests].sort()
}

/** Repositories outside the writable folders, which protectGitPaths has scanned already. */
function collectNestedRepos(projectReal: string, hidden: ReadonlySet<string>, scannedRoots: readonly string[]): { configFiles: string[]; repos: GitConfigRepo[] } {
  const alreadyScanned = (dir: string): boolean => scannedRoots.some(root => dir === root || dir.startsWith(`${root}${sep}`))
  const found: string[] = []
  const repos: GitConfigRepo[] = []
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
    return { configFiles: found, repos }
  }
  if (!rootInfo.isDirectory()) return { configFiles: found, repos }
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
          addGitDir(child)
          repos.push({ cwd: dir, worktree: dir, readOnly: true })
        } else if (isFile) {
          const gitDir = pointerGitDir(child)
          if (gitDir) {
            repos.push({ cwd: dir, gitDir, worktree: dir, readOnly: true })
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
  return { configFiles: found, repos }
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
