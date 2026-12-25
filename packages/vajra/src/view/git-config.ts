import { spawnSync } from 'node:child_process'
import { hostCommand, hostEnvironment } from '../guard/host-program.js'
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'

export class GitConfigProtectionError extends Error {}

export interface GitConfigRepo {
  cwd: string
  gitDir?: string
  worktree?: string
  /** In a folder the command cannot change: only what leads from it into a writable one matters. */
  readOnly?: boolean
}

export function discoverSubmoduleGitRepos(projectRoot: string, rootGitDir: string): GitConfigRepo[] {
  const found: GitConfigRepo[] = []
  const seen = new Set<string>()
  const visit = (gitDir: string, parentWorktree: string): void => {
    const modulesFile = join(parentWorktree, '.gitmodules')
    let info: ReturnType<typeof lstatSync>
    try { info = lstatSync(modulesFile) } catch { return }
    if (!info.isFile() || info.isSymbolicLink()) return
    const result = spawnSync(hostCommand('git'), ['config', '--file', modulesFile, '--null', '--get-regexp', '^submodule\\..*\\.path$'], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: hostEnvironment(),
      maxBuffer: 1024 * 1024,
    })
    if (result.status !== 0) return
    for (const item of (result.stdout ?? '').split('\0')) {
      const divider = item.indexOf('\n')
      if (divider < 0) continue
      const key = item.slice(0, divider)
      const path = item.slice(divider + 1)
      const name = key.slice('submodule.'.length, -'.path'.length)
      const moduleGitDir = resolve(join(gitDir, 'modules', name))
      const modulesRoot = resolve(join(gitDir, 'modules'))
      if (!inside(modulesRoot, moduleGitDir) || seen.has(moduleGitDir)) continue
      let gitInfo: ReturnType<typeof lstatSync>
      try { gitInfo = lstatSync(moduleGitDir) } catch { continue }
      try {
        if (!gitInfo.isDirectory() || gitInfo.isSymbolicLink() || !lstatSync(join(moduleGitDir, 'HEAD')).isFile() || !lstatSync(join(moduleGitDir, 'objects')).isDirectory()) continue
      } catch { continue }
      const worktree = resolve(parentWorktree, path)
      if (!inside(projectRoot, worktree)) continue
      seen.add(moduleGitDir)
      found.push({ cwd: projectRoot, gitDir: moduleGitDir, ...(moduleWorktreePointsAt(worktree, moduleGitDir) ? { worktree } : {}) })
      visit(moduleGitDir, worktree)
    }
  }
  visit(rootGitDir, projectRoot)
  const modulesRoot = join(rootGitDir, 'modules')
  const stack = [modulesRoot]
  let visitedDirectories = 0
  while (stack.length) {
    const dir = stack.pop() as string
    let info: ReturnType<typeof lstatSync>
    try { info = lstatSync(dir) } catch { continue }
    if (!info.isDirectory() || info.isSymbolicLink()) continue
    if (++visitedDirectories > 10_000) throw new GitConfigProtectionError('submodule gitdir scan reached its 10,000 directory limit; refusing to skip module configuration')
    for (const name of readdirNames(dir)) {
      const child = join(dir, name)
      let childInfo: ReturnType<typeof lstatSync>
      try { childInfo = lstatSync(child) } catch { continue }
      if (!childInfo.isDirectory() || childInfo.isSymbolicLink()) continue
      if (isGitDirectory(child)) {
        if (!found.some(repo => repo.gitDir === child)) found.push({ cwd: projectRoot, gitDir: child })
        stack.push(join(child, 'modules'))
      } else stack.push(child)
    }
  }
  return found
}

function readdirNames(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

function isGitDirectory(path: string): boolean {
  try {
    const head = lstatSync(join(path, 'HEAD'))
    const objects = lstatSync(join(path, 'objects'))
    return head.isFile() && objects.isDirectory() && !head.isSymbolicLink() && !objects.isSymbolicLink()
  } catch { return false }
}

export interface GitConfigProtection {
  paths: string[]
  warnings: string[]
  configFiles: string[]
  /** The ones of `paths` that a Git hook links to. */
  hookTargets: string[]
  /** Every file that Git runs or reads its settings from, inside the project or not. A second name of one must not be writable. */
  sources: string[]
}

interface Setting {
  origin: string
  key: string
  value: string
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function discoverGitConfigProtection(
  projectRoot: string,
  repos: readonly GitConfigRepo[],
  policy: PermissionsConfig,
  writable: readonly string[],
  hidden: ReadonlySet<string>,
  strict: boolean,
  creatable: readonly string[] = [],
  pinned: readonly string[] = [],
): GitConfigProtection {
  const paths = new Set<string>()
  const warnings = new Set<string>()
  const configFiles = new Set<string>()
  const hookFolders = new Set<string>()
  const routes = new Set<string>()
  const files = new Set(globalConfigFiles())
  const sources = new Set<string>()
  const changeable = (path: string): boolean => {
    const to = followPath(path)
    return [...to.through, to.end].some(item => [...writable, ...creatable].some(root => overlaps(projectRoot, root, item)))
  }
  const hasUnresolvedSubmodule = repos.some(repo => repo.gitDir && !repo.worktree)
  for (const repo of uniqueRepos(repos)) {
    const pointer = join(repo.worktree ?? repo.cwd, '.git')
    const pointsAt = pointerTarget(pointer)
    if (pointsAt !== null) routes.add(pointsAt)
    sources.add(pointer)
    for (const gitDir of gitDirsOf(repo)) {
      hookFolders.add(join(gitDir, 'hooks'))
      for (const name of ['config', 'config.worktree', 'commondir', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates']) sources.add(join(gitDir, name))
    }
    const baseArgs = repo.worktree
      ? ['-C', repo.worktree, 'config']
      : repo.gitDir
        ? ['config', '--file', `${repo.gitDir}/config`]
        : ['-C', repo.cwd, 'config']
    const listed = runGit([...baseArgs, '--list', '--show-origin', '--includes', '-z'], repo.cwd)
    if (!listed.ok) {
      if (strict && !repo.readOnly) throw new GitConfigProtectionError(`cannot read the effective Git configuration for ${repo.cwd}: ${listed.error}`)
      continue
    }
    const settings = parseConfigList(listed.stdout)
    const origins = new Set<string>()
    for (const setting of settings) {
      const origin = originFile(setting.origin, repo.cwd)
      if (origin) origins.add(origin)
      if (setting.key === 'core.hookspath') protectHooksPath(typePath(repo, setting.origin, setting.key), setting.origin)
    }

    const queue: { file: string; soft: boolean }[] = []
    const protectIncludes = (file: string, active: boolean, soft: boolean): void => {
      const includes = includePaths(repo, file, active)
      const loaded = includes.some(include => include.condition === 'gitdir') ? loadedFrom(repo, file) : null
      for (const include of includes) {
        const target = isAbsolute(include.path) ? include.path : `${dirname(file)}${sep}${include.path}`
        if (!repo.readOnly || changeable(target)) {
          routes.add(target)
          attempt(soft, () => addTarget(target, 'file', `Git include path from ${file}`, projectRoot, policy, writable, hidden, paths, warnings))
        }
        files.add(target)
        // Whether a gitdir condition holds is settled by where the repository is, so Git's answer now is the answer. The others can come true later.
        if (include.condition !== 'gitdir' || loaded === null || loaded.has(followPath(target).end)) queue.push({ file: target, soft: soft || include.condition === 'hasconfig' })
      }
    }
    for (const origin of origins) {
      configFiles.add(origin)
      files.add(origin)
      protectIncludes(origin, true, false)
    }
    const inUse = new Set([...origins].map(origin => followPath(origin).end))
    const read = new Set<string>()
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const { file, soft } = next
      const { end } = followPath(file)
      if (inUse.has(end) || read.has(`${soft}${end}`)) continue
      read.add(`${soft}${end}`)
      protectHooksPath(hooksPathsIn(repo, file), `file:${file}`, soft)
      protectIncludes(file, false, soft)
    }

    // Only the developer can add the remote that a hasconfig condition asks for, so what does not fit there is said and does not stop the session.
    function attempt(soft: boolean, protect: () => void): void {
      try { protect() } catch (error) {
        if (!soft || !(error instanceof GitConfigProtectionError)) throw error
        warnings.add(`vajra: warning: not protected, because a Git include that waits for a remote is not in use: ${error.message}\n`)
      }
    }

    function protectHooksPath(values: readonly string[], origin: string, soft = false): void {
      for (const value of values) attempt(soft, () => {
        if (!isAbsolute(value) && (repo.gitDir && !repo.worktree || hasUnresolvedSubmodule && !repo.readOnly)) {
          throw new GitConfigProtectionError(`cannot resolve relative core.hooksPath from ${origin}; a submodule worktree pointer does not safely identify every project path`)
        }
        const target = isAbsolute(value) ? value : `${repo.worktree ?? repo.cwd}${sep}${value}`
        if (!repo.readOnly || changeable(target)) addTarget(target, 'directory', `core.hooksPath from ${origin}`, projectRoot, policy, writable, hidden, paths, warnings)
        hookFolders.add(target)
      })
    }
  }
  const hookTargets = new Set<string>()
  // The .git of each of these is pinned, so the folder it is in stays in place, and so does every folder above.
  const kept = repos.filter(repo => !repo.readOnly).map(repo => repo.worktree ?? repo.cwd)
  addLinked({ hookFolders, files, routes, pinned, kept, projectRoot, policy, writable, creatable, hidden, paths, hookTargets, sources, warnings })
  // One that is an included config file as well stays that: it has its credentials removed, which a script must not.
  for (const path of hookTargets) if (paths.has(path)) hookTargets.delete(path); else paths.add(path)
  return { paths: [...paths].sort(), warnings: [...warnings].sort(), configFiles: [...configFiles].sort(), hookTargets: [...hookTargets].sort(), sources: [...sources].sort() }
}

/** The Git directories whose hooks run for this repository: its own, and the common one of a linked worktree. */
function gitDirsOf(repo: GitConfigRepo): string[] {
  const dotGit = join(repo.worktree ?? repo.cwd, '.git')
  const gitDir = repo.gitDir ?? resolve(pointerTarget(dotGit) ?? dotGit)
  const found = [gitDir]
  try { found.push(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())) } catch {}
  return found
}

/** Where a `.git` file says the Git folder is, with any `..` left in. */
function pointerTarget(dotGit: string): string | null {
  try {
    const match = lstatSync(dotGit).isFile() ? /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, 'utf8')) : null
    if (!match) return null
    const target = match[1] as string
    return isAbsolute(target) ? target : `${dirname(dotGit)}${sep}${target}`
  } catch { return null }
}

/** Git reads these whatever the repository is. An empty one is not in the list Git prints, and could be filled. */
function globalConfigFiles(): string[] {
  const { HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL } = process.env
  if (GIT_CONFIG_GLOBAL) return isAbsolute(GIT_CONFIG_GLOBAL) ? [GIT_CONFIG_GLOBAL] : []
  const xdg = XDG_CONFIG_HOME || (HOME ? join(HOME, '.config') : '')
  return [...(HOME ? [join(HOME, '.gitconfig')] : []), ...(xdg ? [join(xdg, 'git', 'config')] : [])].filter(isAbsolute)
}

interface Followed {
  /** The links on the way, and the folders the path left again by `..`: whoever can replace one of them decides where it leads. */
  through: string[]
  /** Where it leads, or the first name on the way that is missing: whoever can create that one decides the rest. */
  end: string
  kind: 'file' | 'directory' | 'other' | 'missing'
}

/** Resolves a path one name at a time, as the kernel does. */
function followPath(path: string): Followed {
  let links = 0
  const through: string[] = []
  const pending = path.split(sep).filter(Boolean)
  let current: string = sep
  while (pending.length > 0) {
    const part = pending.shift() as string
    if (part === '.') continue
    if (part === '..') { through.push(current); current = dirname(current); continue }
    const next = join(current, part)
    const info = inspect(() => lstatSync(next), next)
    if (info === null) return { through, end: next, kind: 'missing' }
    if (!info.isSymbolicLink()) { current = next; continue }
    through.push(next)
    if (++links > 40) return { through, end: next, kind: 'missing' }
    const target = readlinkSync(next)
    if (isAbsolute(target)) current = sep
    pending.unshift(...target.split(sep).filter(Boolean))
  }
  const info = statSync(current)
  return { through, end: current, kind: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }
}

/** Null when the path is not there. Any other failure could hide a hook, so it stops the start. */
function inspect<T>(read: () => T, path: string): T | null {
  try { return read() } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new GitConfigProtectionError(`cannot inspect ${path} for Git hooks and settings (${code ?? String(error)}); refusing to start without knowing where they lead`)
  }
}

interface LinkedOptions {
  hookFolders: ReadonlySet<string>
  /** Files Git reads settings from, now or once a condition holds. */
  files: ReadonlySet<string>
  /** Paths written in a config or `.git` file that must keep leading where they lead now. */
  routes: ReadonlySet<string>
  pinned: readonly string[]
  kept: readonly string[]
  projectRoot: string
  policy: PermissionsConfig
  writable: readonly string[]
  creatable: readonly string[]
  hidden: ReadonlySet<string>
  paths: Set<string>
  hookTargets: Set<string>
  sources: Set<string>
  warnings: Set<string>
}

// A read-only hooks folder keeps the link, not the script it leads to, and the same goes for a config file. Where the target is in a folder the command can change, it is kept read-only too; where that cannot be done, the session does not start.
function addLinked({ hookFolders, files, routes, pinned, kept, projectRoot, policy, writable, creatable, hidden, paths, hookTargets, sources, warnings }: LinkedOptions): void {
  const fixed = [...pinned, ...paths]
  // A writable folder is a mount itself, and so is each folder above a hooks folder, a repository or a pin: none can be replaced, nor can what is beneath a pin.
  const replaceable = (path: string): boolean => writable.some(root => resolve(projectRoot, root) !== path && inside(resolve(projectRoot, root), path)) && ![...isHookFolder].some(folder => inside(path, folder) || folder === dirname(path)) && !kept.some(folder => inside(path, folder)) && !fixed.some(pin => inside(path, pin) || inside(pin, path))
  const within = (roots: readonly string[], path: string): boolean => roots.some(root => inside(resolve(projectRoot, root), path))
  const followed = [...hookFolders].map(folder => ({ folder, to: followPath(folder) }))
  const isHookFolder = new Set(followed.map(({ to }) => to.end))
  const checkRoute = (shown: string, to: Followed, own: string | null): void => {
    const changeable = to.through.find(path => path !== own && replaceable(path))
    if (changeable !== undefined) throw new GitConfigProtectionError(`${shown} passes through ${changeable}, which is in a writable folder and cannot be kept read-only; name the file by its direct path, or make that folder read-only`)
  }
  const add = (shown: string, to: Followed, own: string | null, kind: 'file' | 'directory', targets: Set<string>): void => {
    checkRoute(shown, to, own)
    if (to.kind === 'file') sources.add(to.end)
    if (!inside(projectRoot, to.end) || isHookFolder.has(dirname(to.end))) return
    if (to.kind === 'missing') {
      if (within([...writable, ...creatable], to.end)) throw new GitConfigProtectionError(`${shown} links to ${to.end}, which is missing and could be created during the session; create it first, or remove the link`)
      return
    }
    if (!writable.some(item => overlaps(projectRoot, item, to.end))) return
    if (to.kind !== kind) {
      throw new GitConfigProtectionError(`${shown} links to ${to.end}, which is not a ${kind} and could be replaced during the session; remove the link, or make that folder read-only`)
    }
    addTarget(to.end, kind, shown, projectRoot, policy, writable, hidden, targets, warnings)
  }
  for (const path of routes) checkRoute(`the Git setting that names ${path}`, followPath(path), null)
  for (const file of files) {
    const to = followPath(file)
    checkRoute(`the Git config file ${file}`, to, null)
    if (to.kind === 'file') sources.add(to.end)
    // One that is missing and not a link has been dealt with where it is named.
    if (fixed.includes(to.end) || (to.kind === 'missing' && to.through.length === 0)) continue
    add(`the Git config file ${file}`, to, null, 'file', paths)
  }
  for (const { folder, to } of followed) {
    if (to.through.length > 0) add(`the Git hook ${folder}`, to, null, 'directory', hookTargets)
    if (to.kind !== 'directory') continue
    for (const file of filesBeneath(to.end)) sources.add(file)
    for (const name of inspect(() => readdirSync(to.end), to.end) ?? []) {
      const hook = join(to.end, name)
      // Every name Git runs has a hyphen or is `update`, and none has a dot.
      if (!/^[^.]*-[^.]*$|^update$/.test(name) || !inspect(() => lstatSync(hook), hook)?.isSymbolicLink()) continue
      add(`the Git hook ${hook}`, followPath(hook), hook, 'file', hookTargets)
    }
  }
}

/** Every real file at or beneath a path, without following links or entering what `skip` names. */
function* filesBeneath(path: string, skip: (path: string) => boolean = () => false): Generator<string> {
  const stack = [path]
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const current = next
    if (skip(current)) continue
    const info = inspect(() => lstatSync(current), current)
    if (info?.isFile()) yield current
    else if (info?.isDirectory()) for (const name of inspect(() => readdirSync(current), current) ?? []) stack.push(join(current, name))
  }
}

// A read-only mount protects a name, not the file behind it: a second name (a hard link) in a writable folder still changes it. Looking for one means reading every writable folder, so that is done only when some file has one.
export function refuseWritableSecondNames(sources: readonly string[], writable: readonly string[], readOnly: readonly string[]): void {
  const identity = (path: string): { id: string; names: bigint } | null => {
    const info = inspect(() => lstatSync(path, { bigint: true }), path)
    return info?.isFile() ? { id: `${info.dev}:${info.ino}`, names: info.nlink } : null
  }
  const shared = new Map<string, string>()
  for (const path of sources) {
    const file = identity(path)
    if (file !== null && file.names > 1n) shared.set(file.id, path)
  }
  if (shared.size === 0) return
  const pins = new Set(readOnly)
  for (const root of writable) {
    for (const path of filesBeneath(root, item => pins.has(item))) {
      const source = shared.get(identity(path)?.id ?? '')
      if (source !== undefined) throw new GitConfigProtectionError(`${source}, which Git runs or reads its settings from, has a second name (a hard link) that would stay writable: ${path}; replace that one with a copy of itself, or make its folder read-only`)
    }
  }
}

function moduleWorktreePointsAt(worktree: string, gitDir: string): boolean {
  try {
    if (realpathSync(worktree) !== worktree) return false
    const pointer = join(worktree, '.git')
    const info = lstatSync(pointer)
    if (!info.isFile() || info.isSymbolicLink()) return false
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(pointer, 'utf8'))
    if (!match) return false
    const target = resolve(dirname(pointer), match[1] as string)
    return realpathSync(target) === gitDir
  } catch {
    return false
  }
}

function uniqueRepos(repos: readonly GitConfigRepo[]): GitConfigRepo[] {
  const seen = new Set<string>()
  return repos.filter(repo => {
    const key = `${repo.cwd}\0${repo.gitDir ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function runGit(args: string[], cwd: string): { ok: true; stdout: string } | { ok: false; error: string } {
  const result = spawnSync(hostCommand('git'), args, { cwd, encoding: 'utf8', env: hostEnvironment(), maxBuffer: 8 * 1024 * 1024 })
  if (result.status === 0) return { ok: true, stdout: result.stdout ?? '' }
  return { ok: false, error: (result.stderr || result.error?.message || `exit status ${result.status}`).trim() }
}

function parseConfigList(stdout: string): Setting[] {
  const chunks = stdout.split('\0')
  const settings: Setting[] = []
  for (let index = 0; index + 1 < chunks.length; index += 2) {
    const origin = chunks[index] as string
    const item = chunks[index + 1] as string
    const divider = item.indexOf('\n')
    if (divider < 0) continue
    settings.push({ origin, key: item.slice(0, divider).toLowerCase(), value: item.slice(divider + 1) })
  }
  return settings
}

function originFile(origin: string, cwd: string): string | null {
  if (!origin.startsWith('file:')) return null
  const value = origin.slice(5)
  return isAbsolute(value) ? value : `${cwd}${sep}${value}`
}

function typePath(repo: GitConfigRepo, origin: string, key: string): string[] {
  const file = originFile(origin, repo.cwd)
  const args = ['config', '--type=path', '-z']
  if (file) args.push('--file', file)
  args.push('--get-all', key)
  const result = spawnSync(hostCommand('git'), args, { cwd: repo.cwd, encoding: 'utf8', env: hostEnvironment(), maxBuffer: 1024 * 1024 })
  if (result.status !== 0) {
    throw new GitConfigProtectionError(`Git could not resolve path setting ${key} from ${origin}: ${(result.stderr || result.error?.message || `exit status ${result.status}`).trim()}`)
  }
  return (result.stdout ?? '').split('\0').filter(Boolean)
}

/** The `core.hooksPath` values in a file that is not in use now. One that Git cannot read has none: Git would stop at it as well. */
function hooksPathsIn(repo: GitConfigRepo, file: string): string[] {
  const result = spawnSync(hostCommand('git'), ['config', '--type=path', '-z', '--file', file, '--get-all', 'core.hooksPath'], { cwd: repo.cwd, encoding: 'utf8', env: hostEnvironment(), maxBuffer: 1024 * 1024 })
  return result.status === 0 ? (result.stdout ?? '').split('\0').filter(Boolean) : []
}

/** Where the files lead that Git loads for this repository when it starts from this one. Null when Git cannot say. */
function loadedFrom(repo: GitConfigRepo, file: string): Set<string> | null {
  const from = repo.worktree ? ['-C', repo.worktree] : repo.gitDir ? ['--git-dir', repo.gitDir] : ['-C', repo.cwd]
  const listed = runGit([...from, 'config', '--file', resolve(file), '--includes', '--list', '--show-origin', '-z'], repo.cwd)
  if (!listed.ok) return null
  return new Set(parseConfigList(listed.stdout).flatMap(({ origin }) => originFile(origin, repo.worktree ?? repo.cwd) ?? []).map(origin => followPath(origin).end))
}

interface Include {
  path: string
  condition: 'gitdir' | 'hasconfig' | 'other' | null
}

function includePaths(repo: GitConfigRepo, origin: string, active: boolean): Include[] {
  const result = spawnSync(hostCommand('git'), ['config', '--type=path', '--file', origin, '--null', '--get-regexp', '^(include\\.path|includeif\\..*\\.path)$'], {
    cwd: repo.cwd,
    encoding: 'utf8',
    env: hostEnvironment(),
    maxBuffer: 1024 * 1024,
  })
  if (result.status === 1 || (result.status !== 0 && !active)) return []
  if (result.status !== 0) {
    throw new GitConfigProtectionError(`Git could not resolve include paths from ${origin}: ${(result.stderr || result.error?.message || `exit status ${result.status}`).trim()}`)
  }
  const values: Include[] = []
  for (const item of (result.stdout ?? '').split('\0')) {
    const divider = item.indexOf('\n')
    if (divider < 0 || divider === item.length - 1) continue
    const condition = /^includeif\.(gitdir|hasconfig)?/i.exec(item)
    values.push({ path: item.slice(divider + 1), condition: condition === null ? null : ((condition[1]?.toLowerCase() ?? 'other') as 'gitdir' | 'hasconfig' | 'other') })
  }
  return values
}

function addTarget(
  rawPath: string,
  kind: 'file' | 'directory',
  reason: string,
  projectRoot: string,
  policy: PermissionsConfig,
  writable: readonly string[],
  hidden: ReadonlySet<string>,
  paths: Set<string>,
  warnings: Set<string>,
): void {
  const lexical = resolve(rawPath)
  const lexicalInside = inside(projectRoot, lexical)
  let real: string | null = null
  try { real = realpathSync(rawPath) } catch {}
  if (lexicalInside && isHidden(projectRoot, lexical, hidden)) return
  if (real && inside(projectRoot, real) && isHidden(projectRoot, real, hidden)) return
  if (real) {
    if (!lexicalInside && !inside(projectRoot, real)) return
    if (hasSymlinkComponent(rawPath)) throw new GitConfigProtectionError(`${reason} passes through a symlink at ${rawPath}; refusing because the referenced path cannot be pinned safely`)
    if (!inside(projectRoot, real)) {
      if (lexicalInside) throw new GitConfigProtectionError(`${reason} resolves through a symlink outside the project at ${lexical}; refusing because it cannot be pinned safely`)
      return
    }
    if (real !== lexical) throw new GitConfigProtectionError(`${reason} uses a symlink at ${lexical}; refusing because the referenced path cannot be pinned safely`)
    if (isHidden(projectRoot, real, hidden)) return
    const stat = lstatSync(real)
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
      throw new GitConfigProtectionError(`${reason} points at ${real}, which is not a real ${kind}; refusing to follow it`)
    }
    refuseExplicitWrite(projectRoot, real, kind, policy)
    if (kind === 'directory') {
      const conflict = writable.find(item => resolve(projectRoot, item).startsWith(`${real}${sep}`))
      if (conflict) throw new GitConfigProtectionError(`Git config protection for ${real} conflicts with writable policy path ${conflict}; remove one of the conflicting settings`)
    }
    paths.add(real)
    return
  }

  // A missing include or hooksPath can become active if a writable agent creates it, so pin its nearest existing parent (unless the policy needs that parent writable).
  let parent = dirname(rawPath)
  while (!tryStat(parent)) {
    const next = dirname(parent)
    if (next === parent) return
    parent = next
  }
  const parentReal = realpathSync(parent)
  if (!lexicalInside && !inside(projectRoot, parentReal)) return
  if (hasSymlinkComponent(rawPath)) {
    throw new GitConfigProtectionError(`${reason} is missing below a symlinked path ${parent}; refusing because the nearest parent cannot be pinned safely`)
  }
  if (!inside(projectRoot, parentReal)) {
    if (lexicalInside) throw new GitConfigProtectionError(`${reason} is missing below a path that resolves outside the project at ${parentReal}; refusing because it cannot be pinned safely`)
    return
  }
  if (isHidden(projectRoot, parentReal, hidden)) return
  const conflict = writable.find(path => overlaps(projectRoot, path, parentReal))
  if (conflict) throw new GitConfigProtectionError(`${reason} is missing at ${lexical}; pinning nearest existing parent ${parentReal} conflicts with writable policy path ${conflict}`)
  paths.add(parentReal)
  warnings.add(`vajra: warning: Git config references missing ${kind} ${lexical}; ${parentReal} is kept read-only.\n`)
}

function refuseExplicitWrite(projectRoot: string, path: string, kind: 'file' | 'directory', policy: PermissionsConfig): void {
  const rel = relative(projectRoot, path).split(sep).join('/')
  const key = kind === 'directory' ? `${rel}/` : rel
  const rights = policy.files?.[key]
  if (rights?.write || rights?.delete) {
    throw new GitConfigProtectionError(`Git config protection for ${path} conflicts with writable policy rule ${key}; remove one of the conflicting settings`)
  }
}

function overlaps(projectRoot: string, writableRel: string, path: string): boolean {
  const writablePath = resolve(projectRoot, writableRel)
  return writablePath === path || writablePath.startsWith(`${path}${sep}`) || path.startsWith(`${writablePath}${sep}`)
}

function isHidden(projectRoot: string, path: string, hidden: ReadonlySet<string>): boolean {
  const rel = relative(projectRoot, path).split(sep).join('/')
  for (const item of hidden) if (rel === item || rel.startsWith(`${item}/`)) return true
  return false
}

function hasSymlinkComponent(path: string): boolean {
  const absolute = isAbsolute(path) ? path : resolve(path)
  const root = absolute.startsWith(sep) ? sep : ''
  const parts = absolute.slice(root.length).split(sep).filter(Boolean)
  let current = root || process.cwd()
  for (const part of parts) {
    if (part === '.') continue
    if (part === '..') { current = dirname(current); continue }
    current = resolve(current, part)
    try { if (lstatSync(current).isSymbolicLink()) return true } catch { return false }
  }
  return false
}

function tryStat(path: string) {
  try { return lstatSync(path) } catch { return null }
}
