import { spawnSync } from 'node:child_process'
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
    const result = spawnSync('git', ['config', '--file', modulesFile, '--null', '--get-regexp', '^submodule\\..*\\.path$'], {
      cwd: projectRoot,
      encoding: 'utf8',
      env: process.env,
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
): GitConfigProtection {
  const paths = new Set<string>()
  const warnings = new Set<string>()
  const configFiles = new Set<string>()
  const hookFolders = new Set<string>()
  const changeable = (path: string): boolean => {
    const to = followPath(path)
    return [...to.through, to.end].some(item => [...writable, ...creatable].some(root => overlaps(projectRoot, root, item)))
  }
  const hasUnresolvedSubmodule = repos.some(repo => repo.gitDir && !repo.worktree)
  for (const repo of uniqueRepos(repos)) {
    for (const gitDir of gitDirsOf(repo)) hookFolders.add(join(gitDir, 'hooks'))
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
      if (setting.key === 'core.hookspath') {
        const normalized = typePath(repo, setting.origin, setting.key)
        for (const value of normalized) {
          if (!isAbsolute(value) && (repo.gitDir && !repo.worktree || hasUnresolvedSubmodule && !repo.readOnly)) {
            throw new GitConfigProtectionError(`cannot resolve relative core.hooksPath from ${setting.origin}; a submodule worktree pointer does not safely identify every project path`)
          }
          const target = isAbsolute(value) ? value : `${repo.worktree ?? repo.cwd}${sep}${value}`
          if (repo.readOnly && !changeable(target)) { hookFolders.add(target); continue }
          addTarget(target, 'directory', `core.hooksPath from ${setting.origin}`, projectRoot, policy, writable, hidden, paths, warnings)
          hookFolders.add(target)
        }
      }
    }

    for (const origin of origins) configFiles.add(origin)
    for (const origin of origins) {
      const converted = includePaths(repo, origin)
      for (const raw of converted) {
        const target = isAbsolute(raw) ? raw : `${dirname(origin)}${sep}${raw}`
        if (repo.readOnly && !changeable(target)) continue
        addTarget(target, 'file', `Git include path from ${origin}`, projectRoot, policy, writable, hidden, paths, warnings)
      }
    }
  }
  const hookTargets = new Set<string>()
  // The .git of each of these is pinned, so the folder it is in stays in place, and so does every folder above.
  const kept = repos.filter(repo => !repo.readOnly).map(repo => repo.worktree ?? repo.cwd)
  addHookLinks(hookFolders, kept, projectRoot, policy, writable, creatable, hidden, hookTargets, warnings)
  // One that is an included config file as well stays that: it has its credentials removed, which a script must not.
  for (const path of hookTargets) if (paths.has(path)) hookTargets.delete(path); else paths.add(path)
  return { paths: [...paths].sort(), warnings: [...warnings].sort(), configFiles: [...configFiles].sort(), hookTargets: [...hookTargets].sort() }
}

/** The Git directories whose hooks run for this repository: its own, and the common one of a linked worktree. */
function gitDirsOf(repo: GitConfigRepo): string[] {
  let gitDir = repo.gitDir
  if (gitDir === undefined) {
    const dotGit = join(repo.worktree ?? repo.cwd, '.git')
    gitDir = dotGit
    try {
      const match = lstatSync(dotGit).isFile() ? /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, 'utf8')) : null
      if (match) gitDir = resolve(dirname(dotGit), match[1] as string)
    } catch {}
  }
  const found = [gitDir]
  try { found.push(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())) } catch {}
  return found
}

interface Followed {
  /** The links on the way, and the folders the path left again by `..`: whoever can replace one of them decides where it leads. */
  through: string[]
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
    if (info === null) return { through, end: join(next, ...pending), kind: 'missing' }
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
    throw new GitConfigProtectionError(`cannot inspect ${path} for Git hooks (${code ?? String(error)}); refusing to start without knowing where they lead`)
  }
}

// A read-only hooks folder keeps the link, not the script it leads to. Where that script is in a folder the command can change, it is kept read-only too; where that cannot be done, the session does not start.
function addHookLinks(
  folders: ReadonlySet<string>,
  kept: readonly string[],
  projectRoot: string,
  policy: PermissionsConfig,
  writable: readonly string[],
  creatable: readonly string[],
  hidden: ReadonlySet<string>,
  targets: Set<string>,
  warnings: Set<string>,
): void {
  // A writable folder is a mount itself, and so is each folder above a hooks folder or a repository: none can be replaced.
  const replaceable = (path: string): boolean => writable.some(root => resolve(projectRoot, root) !== path && inside(resolve(projectRoot, root), path)) && ![...isHookFolder].some(folder => inside(path, folder) || folder === dirname(path)) && !kept.some(folder => inside(path, folder))
  const within = (roots: readonly string[], path: string): boolean => roots.some(root => inside(resolve(projectRoot, root), path))
  const followed = [...folders].map(folder => ({ folder, to: followPath(folder) }))
  const isHookFolder = new Set(followed.map(({ to }) => to.end))
  const add = (shown: string, to: Followed, own: string | null, kind: 'file' | 'directory'): void => {
    const changeable = to.through.find(path => path !== own && replaceable(path))
    if (changeable !== undefined) throw new GitConfigProtectionError(`the Git hook ${shown} passes through ${changeable}, which is in a writable folder and cannot be kept read-only; point the hook straight at its script, or make that folder read-only`)
    if (!inside(projectRoot, to.end) || isHookFolder.has(dirname(to.end))) return
    if (to.kind === 'missing') {
      if (within([...writable, ...creatable], to.end)) throw new GitConfigProtectionError(`the Git hook ${shown} links to ${to.end}, which is missing and could be created during the session; create it first, or remove the link`)
      return
    }
    if (!writable.some(item => overlaps(projectRoot, item, to.end))) return
    if (to.kind !== kind) {
      throw new GitConfigProtectionError(`the Git hook ${shown} links to ${to.end}, which is not a ${kind} and could be replaced during the session; remove the link, or make that folder read-only`)
    }
    if (kind === 'file' && statSync(to.end).nlink > 1) throw new GitConfigProtectionError(`the Git hook ${shown} links to ${to.end}, which has a second name (a hard link) that would stay writable; replace it with a copy of itself`)
    addTarget(to.end, kind, `the Git hook ${shown}`, projectRoot, policy, writable, hidden, targets, warnings)
  }
  for (const { folder, to } of followed) {
    if (to.through.length > 0) add(folder, to, null, 'directory')
    if (to.kind !== 'directory') continue
    for (const name of inspect(() => readdirSync(to.end), to.end) ?? []) {
      const hook = join(to.end, name)
      // Every name Git runs has a hyphen or is `update`, and none has a dot.
      if (!/^[^.]*-[^.]*$|^update$/.test(name) || !inspect(() => lstatSync(hook), hook)?.isSymbolicLink()) continue
      add(hook, followPath(hook), hook, 'file')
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
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: process.env, maxBuffer: 8 * 1024 * 1024 })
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
  const result = spawnSync('git', args, { cwd: repo.cwd, encoding: 'utf8', env: process.env, maxBuffer: 1024 * 1024 })
  if (result.status !== 0) {
    throw new GitConfigProtectionError(`Git could not resolve path setting ${key} from ${origin}: ${(result.stderr || result.error?.message || `exit status ${result.status}`).trim()}`)
  }
  return (result.stdout ?? '').split('\0').filter(Boolean)
}

function includePaths(repo: GitConfigRepo, origin: string): string[] {
  const result = spawnSync('git', ['config', '--type=path', '--file', origin, '--null', '--get-regexp', '^(include\\.path|includeif\\..*\\.path)$'], {
    cwd: repo.cwd,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 1024 * 1024,
  })
  if (result.status === 1) return []
  if (result.status !== 0) {
    throw new GitConfigProtectionError(`Git could not resolve include paths from ${origin}: ${(result.stderr || result.error?.message || `exit status ${result.status}`).trim()}`)
  }
  const values: string[] = []
  for (const item of (result.stdout ?? '').split('\0')) {
    const divider = item.indexOf('\n')
    if (divider >= 0) values.push(item.slice(divider + 1))
  }
  return values.filter(Boolean)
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
