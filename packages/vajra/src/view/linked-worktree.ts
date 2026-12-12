import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export class LinkedWorktreeError extends Error {}

/**
 * A linked worktree (`git worktree add`, as a host program makes per thread): the project's `.git` is a
 * one-line file pointing at the per-worktree admin directory in ANOTHER repository's git dir,
 * `<common>/worktrees/<id>`, whose `commondir` file points back at that common git directory.
 *
 * The view binds, read-only at their real host paths, exactly the pieces git reads: the common
 * directory's `objects`, `refs`, `info`, `HEAD`, `config` and `packed-refs` when present, and this
 * worktree's own admin directory. The common directory and its `worktrees` folder appear only as
 * empty skeleton directories, so another worktree's admin directory (its index included) is not in
 * the view at all. `grants` is that same list, handed to Landlock by the guard, so the view never
 * contains a path Landlock did not grant and Landlock never grants a path the view does not contain.
 *
 * Exposure, plainly: the common `config` is read by git, so it is bound read-only, and with it any
 * credential embedded in a remote URL (`https://user:token@host/...`). The main repository's working
 * tree is never bound, only its git directory pieces above.
 *
 * Commit mode (`"git": "commit"`, opt-in) widens exactly the pieces a commit in this worktree
 * writes, measured with strace on a normal linked-worktree commit/add/branch/checkout/tag/stash/
 * merge/rebase: this worktree's whole admin directory (index, HEAD, ORIG_HEAD, logs/HEAD and the
 * merge/rebase state), the common `objects` (new objects), the common `refs` (branch, tag and
 * stash refs, with their locks beside them) and the common `logs/refs` reflogs. Nothing else of
 * the common directory becomes writable: `config`, `HEAD`, `packed-refs`, `info/` and `shallow`
 * stay read-only or absent, `hooks/` and `modules/` stay out of the view entirely, and the
 * admin directory's `config.worktree`, `commondir`, `gitdir` and `hooks` are pinned read-only
 * over the writable admin bind. `writableBinds`/`writableGrants`/`protectedBinds` name that
 * commit-mode shape; read-only mode never uses them, so its mounts and grants are unchanged.
 *
 * Why the whole common `refs`, not only this worktree's branch: git creates NEW ref files whose
 * names the agent chooses (`checkout -b`, `tag`, stash's `refs/stash`), beside lock files, at any
 * slash depth, and a commit to a branch whose ref is packed creates a loose file in that same
 * directory. Pinning one branch's file would break those ordinary commands, and once `refs/heads`
 * is writable for new branches every branch in it is movable anyway. So the honest exposure of
 * this opt-in is: the agent can move ANY branch (and tag) of the main repository, not only its
 * worktree's, and can add objects; it cannot run hooks, change config, or reach another
 * worktree's index. Read-only `packed-refs` then fails only the operations that must rewrite it:
 * deleting a branch or tag that git must also remove from `packed-refs`, `pack-refs` and `gc`.
 */
export interface LinkedWorktree {
  /** The real path of the per-worktree admin directory, `<common>/worktrees/<id>`. */
  gitdir: string
  /** The real path of the common git directory the admin directory's `commondir` names. */
  commonDir: string
  /** Empty directories created in the view so the bound pieces have somewhere to land. */
  skeletonDirs: string[]
  /** Host paths bound read-only in the view. */
  binds: string[]
  /** Every path Landlock grants read-only: the skeleton directories and the binds, nothing else. */
  grants: string[]
  /**
   * Commit mode only: the host paths bound read-write — this worktree's admin directory, the
   * common `objects`, `refs` and `logs/refs`. Read-only mode ignores this list entirely.
   */
  writableBinds: string[]
  /** Commit mode only: the writableBinds handed to Landlock as write grants, nothing else. */
  writableGrants: string[]
  /**
   * Commit mode only: paths pinned read-only over (or instead of) the writable binds — the
   * admin directory's `config.worktree`, `commondir`, `gitdir` and `hooks`, the common
   * `config`, `HEAD`, `info`, `packed-refs` and `shallow` when present, the common `logs/HEAD`,
   * and `objects/info/alternates` (plus its http variant). Some already appear in `binds`;
   * the plan layers them after the writable binds so the read-only pin wins.
   */
  protectedBinds: string[]
}

/** Hidden home directories a git directory must never be found in, named one by one. */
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

/** A required piece of a git directory: a real file or directory, never a link we cannot pin. */
function requireReal(path: string, directory: boolean, what: string): void {
  let info
  try { info = lstatSync(path) } catch { refuse(`${what} "${path}" does not exist; refusing to start`) }
  if (info?.isSymbolicLink() || (directory ? !info?.isDirectory() : !info?.isFile())) {
    refuse(`${what} "${path}" is not a real ${directory ? 'directory' : 'file'}; refusing to follow it`)
  }
}

/** The one line of a git pointer file (`gitdir: <path>` or `commondir`'s path), or a refusal. */
function singleLine(path: string, what: string): string {
  let content: string
  try { content = readFileSync(path, 'utf-8') } catch { refuse(`${what} "${path}" cannot be read; refusing to start`) }
  const lines = (content as string).replace(/\r\n$/, '\n').replace(/\n$/, '').split('\n')
  if (lines.length !== 1 || lines[0]?.trim() === '') {
    refuse(`${what} "${path}" must contain exactly one line; refusing to start`)
  }
  return (lines[0] as string).trim()
}

/**
 * Resolve the path a pointer names, refusing anything that is not the directory it spells: a path
 * reached through a symlink cannot be pinned at the spelling git will look up inside the view.
 */
function resolvePinned(base: string, target: string, what: string): string {
  const lexical = resolve(isAbsolute(target) ? target : join(base, target))
  const real = realOrNull(lexical)
  if (real === null) refuse(`${what} points at "${lexical}", which does not exist; refusing to start`)
  if (real !== lexical) {
    refuse(`${what} at "${lexical}" resolves through a symbolic link to "${real}"; refusing because the git directory cannot be pinned safely`)
  }
  return lexical
}

/** Detect and validate a linked worktree at the project root. `null` when `.git` is not a pointer file. */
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

  // The back-pointer is the proof this admin directory belongs to THIS worktree: git writes the
  // path of the worktree's `.git` file into it. Without the match an attacker could point `.git`
  // at some other repository's metadata and have Vajra expose it.
  const backLine = singleLine(join(gitdir, 'gitdir'), 'the per-worktree git directory\'s gitdir file')
  const back = resolvePinned(gitdir, backLine, 'the per-worktree git directory\'s gitdir file')
  if (back !== pointer) {
    refuse(`the git directory at "${gitdir}" does not belong to this worktree: its gitdir file points at "${back}", not at "${pointer}"; refusing to start`)
  }

  const commonLine = singleLine(join(gitdir, 'commondir'), 'the per-worktree git directory\'s commondir file')
  const commonDir = resolvePinned(gitdir, commonLine, 'the commondir file')

  // A real linked worktree's admin directory is a direct child of `<common>/worktrees/`. Anything
  // else is a hand-made pointer at somebody else's metadata, however convincing its files look.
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

  // The commit-mode shape, computed here so the view, Landlock and the audit all read one list.
  // `logs/refs` is the reflog tree git appends to for refs/stash and every branch and tag update
  // (the common `logs/HEAD` belongs to the main worktree and stays read-only); `logs/refs` may
  // not exist yet in a repository whose reflogs were never written, and the plan creates it.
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
