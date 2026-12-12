import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export class LinkedWorktreeError extends Error {}

// The view binds exactly the git pieces of the common dir and this worktree's admin dir (empty skeletons for the rest, so another worktree's admin dir is not in the view at all); grants is that same list, so view and Landlock agree exactly.
// The common config is bound read-only as git reads it, credentials in remote URLs included; the main worktree tree is never bound.
// Commit mode widens the whole common refs, not one branch: git creates new ref files at any depth beside locks, and a packed-branch commit creates a loose file there — so any branch/tag of the main repo becomes movable, while hooks, config and other indexes stay out.
export interface LinkedWorktree {
  gitdir: string
  commonDir: string
  skeletonDirs: string[]
  binds: string[]
  grants: string[]
  writableBinds: string[]
  writableGrants: string[]
  protectedBinds: string[]
}

const HIDDEN_HOME_DIRS = ['.ssh', '.aws', '.gnupg', '.password-store']

function refuse(message: string): never {
  throw new LinkedWorktreeError(message)
}

function realOrNull(path: string): string | null {
  try { return realpathSync(path) } catch { return null }
}

function isInsideOrEqual(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function requireReal(path: string, directory: boolean, what: string): void {
  let info
  try { info = lstatSync(path) } catch { refuse(`${what} "${path}" does not exist; refusing to start`) }
  if (info?.isSymbolicLink() || (directory ? !info?.isDirectory() : !info?.isFile())) {
    refuse(`${what} "${path}" is not a real ${directory ? 'directory' : 'file'}; refusing to follow it`)
  }
}

function singleLine(path: string, what: string): string {
  let content: string
  try { content = readFileSync(path, 'utf-8') } catch { refuse(`${what} "${path}" cannot be read; refusing to start`) }
  const lines = (content as string).replace(/\r\n$/, '\n').replace(/\n$/, '').split('\n')
  if (lines.length !== 1 || lines[0]?.trim() === '') {
    refuse(`${what} "${path}" must contain exactly one line; refusing to start`)
  }
  return (lines[0] as string).trim()
}

// Refuse anything that is not the directory the pointer spells: a path reached through a symlink cannot be pinned at the spelling git will look up inside the view.
function resolvePinned(base: string, target: string, what: string): string {
  const lexical = resolve(isAbsolute(target) ? target : join(base, target))
  const real = realOrNull(lexical)
  if (real === null) refuse(`${what} points at "${lexical}", which does not exist; refusing to start`)
  if (real !== lexical) {
    refuse(`${what} at "${lexical}" resolves through a symbolic link to "${real}"; refusing because the git directory cannot be pinned safely`)
  }
  return lexical
}

export function detectLinkedWorktree(project: string, home?: string): LinkedWorktree | null {
  const projectReal = realOrNull(project) ?? project
  const pointer = join(projectReal, '.git')
  let info
  try { info = lstatSync(pointer) } catch { return null }
  if (info.isDirectory()) return null
  if (info.isSymbolicLink()) {
    refuse(`the project's .git is a symbolic link; refusing to follow it. Linked worktrees (a .git pointer file) are supported read-only; a symlinked .git is not`)
  }
  if (!info.isFile()) refuse(`the project's .git is neither a directory nor a pointer file; refusing to start`)

  const homeReal = (home ? realOrNull(home) : null) ?? realOrNull(homedir()) ?? home ?? homedir()
  const checkHidden = (path: string, what: string): void => {
    for (const name of HIDDEN_HOME_DIRS) {
      if (isInsideOrEqual(join(homeReal, name), path)) {
        refuse(`${what} "${path}" is inside ${name} under the home directory; refusing to expose it`)
      }
    }
  }

  const line = singleLine(pointer, 'the .git pointer file')
  const match = /^gitdir:\s*(.+)$/.exec(line)
  if (!match) refuse(`the .git pointer file "${pointer}" does not contain a single "gitdir: <path>" line; refusing to start`)
  const gitdir = resolvePinned(projectReal, (match[1] as string).trim(), 'the .git pointer file')
  requireReal(gitdir, true, 'the per-worktree git directory')
  if (isInsideOrEqual(projectReal, gitdir)) {
    refuse(`the per-worktree git directory "${gitdir}" is inside the project; refusing to start`)
  }
  checkHidden(gitdir, 'the per-worktree git directory')

  requireReal(join(gitdir, 'HEAD'), false, 'the per-worktree git directory\'s HEAD')
  requireReal(join(gitdir, 'commondir'), false, 'the per-worktree git directory\'s commondir file')
  requireReal(join(gitdir, 'gitdir'), false, 'the per-worktree git directory\'s gitdir file')

  const backLine = singleLine(join(gitdir, 'gitdir'), 'the per-worktree git directory\'s gitdir file')
  const back = resolvePinned(gitdir, backLine, 'the per-worktree git directory\'s gitdir file')
  if (back !== pointer) {
    refuse(`the git directory at "${gitdir}" does not belong to this worktree: its gitdir file points at "${back}", not at "${pointer}"; refusing to start`)
  }

  const commonLine = singleLine(join(gitdir, 'commondir'), 'the per-worktree git directory\'s commondir file')
  const commonDir = resolvePinned(gitdir, commonLine, 'the commondir file')

  const worktreesDir = join(commonDir, 'worktrees')
  if (dirname(gitdir) !== worktreesDir) {
    refuse(`the per-worktree git directory "${gitdir}" is not directly inside "${worktreesDir}"; refusing to treat it as a linked worktree`)
  }
  requireReal(commonDir, true, 'the common git directory')
  requireReal(join(commonDir, 'HEAD'), false, 'the common git directory\'s HEAD')
  requireReal(join(commonDir, 'config'), false, 'the common git directory\'s config')
  requireReal(join(commonDir, 'objects'), true, 'the common git directory\'s objects directory')
  requireReal(join(commonDir, 'refs'), true, 'the common git directory\'s refs directory')
  if (commonDir === projectReal || isInsideOrEqual(projectReal, commonDir)) {
    refuse(`the common git directory "${commonDir}" is the project or inside it; refusing to start`)
  }
  if (isInsideOrEqual(commonDir, projectReal) && commonDir !== projectReal) {
    refuse(`the project is inside the common git directory "${commonDir}"; refusing to start`)
  }
  checkHidden(commonDir, 'the common git directory')

  const skeletonDirs = [commonDir, worktreesDir]
  const binds: string[] = [
    join(commonDir, 'objects'),
    join(commonDir, 'refs'),
    join(commonDir, 'HEAD'),
    join(commonDir, 'config'),
  ]
  const infoDir = join(commonDir, 'info')
  if (existsSync(infoDir)) {
    requireReal(infoDir, true, 'the common git directory\'s info directory')
    binds.push(infoDir)
  }
  const packedRefs = join(commonDir, 'packed-refs')
  if (existsSync(packedRefs)) {
    requireReal(packedRefs, false, 'the common git directory\'s packed-refs file')
    binds.push(packedRefs)
  }
  binds.push(gitdir)

  const writableBinds = [
    gitdir,
    join(commonDir, 'objects'),
    join(commonDir, 'refs'),
    join(commonDir, 'logs', 'refs'),
  ]
  const protectedBinds = [
    join(gitdir, 'config.worktree'),
    join(gitdir, 'commondir'),
    join(gitdir, 'gitdir'),
    join(gitdir, 'hooks'),
    join(commonDir, 'config'),
    join(commonDir, 'HEAD'),
    join(commonDir, 'objects', 'info', 'alternates'),
    join(commonDir, 'objects', 'info', 'http-alternates'),
  ]
  if (binds.includes(infoDir)) protectedBinds.push(infoDir)
  if (binds.includes(packedRefs)) protectedBinds.push(packedRefs)
  const shallow = join(commonDir, 'shallow')
  if (existsSync(shallow)) protectedBinds.push(shallow)
  const commonLogsHead = join(commonDir, 'logs', 'HEAD')
  if (existsSync(commonLogsHead)) protectedBinds.push(commonLogsHead)

  return { gitdir, commonDir, skeletonDirs, binds, grants: [...skeletonDirs, ...binds], writableBinds, writableGrants: [...writableBinds], protectedBinds }
}
