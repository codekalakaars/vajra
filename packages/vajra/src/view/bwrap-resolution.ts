import { accessSync, closeSync, constants, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * Where bubblewrap (`bwrap`) is resolved, once, safely.
 *
 * `bwrap` builds the whole view, so trusting whatever a repository puts
 * first on `PATH` (`node_modules/.bin`, a direnv `PATH_add bin`, a `.envrc`)
 * would let that repository replace the sandbox with a program that does
 * nothing while Vajra reports the session as confined. Resolution therefore
 * never trusts `PATH` order alone:
 *
 *  1. `VAJRA_BWRAP`, when set in the outer process's environment — an
 *     explicit pin by the person starting Vajra. It is read only from that
 *     environment, never from `.vajra.json`, the user configuration or any
 *     project file, and it must pass exactly the same checks below. A pin
 *     that fails them refuses the launch instead of silently becoming a
 *     different program.
 *  2. The system locations (`SYSTEM_BWRAP_PATHS`), in order.
 *  3. `PATH` entries, in order.
 *
 * A candidate is judged by its real path (links resolved) and is refused
 * when any of these holds:
 *
 *  - its real path is inside the project directory, so a repository cannot
 *    supply its own `bwrap` — including a link from outside the project
 *    that points into it;
 *  - it is not a regular, executable file, or it cannot be opened and
 *    `fstat`-ed;
 *  - it is not owned by root (uid 0) or by the current user — with one
 *    exception: a caller that is root inside a user namespace (a rootless
 *    container, or the fake-root the enforcement tests use) sees host-root
 *    files as owned by the overflow uid (65534), because host root is not
 *    mapped there; those files are accepted for such a caller, still under
 *    every other rule below (project, writability, ancestors);
 *  - it is group-writable or world-writable;
 *  - an ancestor directory of its real path is writable by other users:
 *    world-writable, or group-writable by a group that is neither the
 *    directory owner's nor one of the current user's groups. A sticky
 *    directory such as `/tmp` (1777) is exempt from both, because the
 *    sticky bit stops other users replacing names they do not own inside
 *    it, whatever its group/world write bits say.
 *
 * A refused candidate is skipped when a later candidate passes, and is
 * named in the refusal when none does. A user-owned install outside the
 * project (for example `~/.local/bin/bwrap`, a nix-profile `bin`, or a
 * Homebrew-on-Linux prefix owned by root or by the current user) passes:
 * the person running Vajra put it there, outside the repository being
 * confined.
 *
 * The resolved absolute real path and its identity (device and inode from
 * `fstat`) are what every caller keeps and execs; nothing re-resolves
 * `bwrap` through `PATH` afterwards. `verifyBwrapExecutable` re-opens and
 * re-`fstat`s that file before a launch and compares the identity, so a
 * file swapped between resolution and exec is refused. What that cannot
 * stop is a process running as the same user replacing a user-owned
 * `bwrap` in the instant between the check and the exec — the same user is
 * inside Vajra's trust boundary in any case (see the residual risk in
 * docs/threat-model.md).
 */

export const BWRAP_ENV = 'VAJRA_BWRAP'

/** The system locations tried before `PATH`, in order. `/bin` and `/usr/bin` are the same directory on merged-usr systems; both spellings stay so a non-merged system is found either way. */
export const SYSTEM_BWRAP_PATHS: readonly string[] = [
  '/usr/bin/bwrap',
  '/bin/bwrap',
  '/usr/local/bin/bwrap',
  '/run/current-system/sw/bin/bwrap',
  '/usr/sbin/bwrap',
  '/home/linuxbrew/.linuxbrew/bin/bwrap',
]

/** What to do when every candidate found was refused (or none was found), shared by the launch refusal and the doctor rows. */
export const BWRAP_REFUSAL_FIX = 'Install bubblewrap with your distribution\'s package manager (for example `sudo apt-get install bubblewrap`, `dnf install bubblewrap`, `pacman -S bubblewrap` or `zypper install bubblewrap`), remove the refused PATH entry (or unset VAJRA_BWRAP if it names the refused file), then run `vajra doctor` again'

export type BwrapCandidateSource = 'system' | 'path' | 'env' | 'caller'

export interface BwrapIdentity {
  /** The real path (links resolved) that is exec'd. */
  path: string
  dev: number
  ino: number
  uid: number
  gid: number
  /** Full `st_mode` from `fstat`, permission and file-type bits included. */
  mode: number
}

export interface RejectedBwrap {
  /** The candidate as it was found (before links were resolved). */
  candidate: string
  /** Its real path, or null when it did not resolve to a file. */
  realPath: string | null
  source: BwrapCandidateSource
  reason: string
}

export interface BwrapResolution {
  /** The resolved absolute real path to exec, or null when no candidate passed. */
  path: string | null
  /** The candidate that produced `path`, as found. */
  candidate: string | null
  source: BwrapCandidateSource | null
  identity: BwrapIdentity | null
  /** Every candidate that was found and refused, in the order tried. */
  rejected: RejectedBwrap[]
}

export interface BwrapResolutionOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** The project a launch would confine; a candidate whose real path is inside it is refused. Null (or omitted) when no project is known, as for `vajra doctor` outside one. */
  projectRoot?: string | null
  /** Test seam: the system candidate paths to try before `PATH`. Defaults to `SYSTEM_BWRAP_PATHS`. */
  systemPaths?: readonly string[]
  /** Test seam: the current user's uid. Defaults to `process.getuid()`. */
  currentUid?: number
  /** Test seam: the current user's group ids. Defaults to `process.getgroups()`. */
  groups?: readonly number[]
}

interface JudgeContext {
  projectRoot: string | null
  currentUid: number
  groups: readonly number[]
}

type Judged =
  | { state: 'ok'; realPath: string; identity: BwrapIdentity }
  | { state: 'rejected'; realPath: string | null; reason: string }
  | { state: 'absent' }

function currentUidOf(options: BwrapResolutionOptions): number {
  if (options.currentUid !== undefined) return options.currentUid
  return typeof process.getuid === 'function' ? process.getuid() : -1
}

function groupsOf(options: BwrapResolutionOptions): readonly number[] {
  if (options.groups !== undefined) return options.groups
  return typeof process.getgroups === 'function' ? process.getgroups() : []
}

function insideDir(path: string, dir: string): boolean {
  if (path === dir) return true
  return path.startsWith(dir === '/' ? '/' : `${dir}/`)
}

function realProjectRoot(projectRoot: string | null): string | null {
  if (projectRoot === null || projectRoot === '') return null
  try {
    return realpathSync(projectRoot)
  } catch {
    return resolve(projectRoot)
  }
}

function modeText(mode: number): string {
  return `0${(mode & 0o7777).toString(8).padStart(3, '0')}`
}

/** Judge one candidate by its real path. `absent` means there is nothing there to refuse; the caller decides whether that matters (a named pin) or is skipped silently (an untried system location). */
function judgeCandidate(candidate: string, source: BwrapCandidateSource, ctx: JudgeContext): Judged {
  if (!isAbsolute(candidate)) {
    return { state: 'rejected', realPath: null, reason: 'is not an absolute path' }
  }
  let realPath: string
  try {
    realPath = realpathSync(candidate)
  } catch {
    return { state: 'absent' }
  }
  if (ctx.projectRoot !== null && insideDir(realPath, ctx.projectRoot)) {
    return {
      state: 'rejected',
      realPath,
      reason: `its real path is inside the project directory (${ctx.projectRoot}), so it comes with the repository being confined`,
    }
  }
  // Open and fstat the file that would be exec'd, and judge that descriptor:
  // a path-based stat after this point could name a different file.
  let fd: number
  try {
    fd = openSync(realPath, constants.O_RDONLY)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : 'error'
    return { state: 'rejected', realPath, reason: `it cannot be opened (${code})` }
  }
  let info
  try {
    info = fstatSync(fd)
  } catch {
    try { closeSync(fd) } catch { /* already gone */ }
    return { state: 'rejected', realPath, reason: 'it cannot be examined (fstat failed)' }
  }
  try { closeSync(fd) } catch { /* the identity above is what matters */ }
  if (!info.isFile()) {
    return { state: 'rejected', realPath, reason: 'it is not a regular file' }
  }
  try {
    accessSync(realPath, constants.X_OK)
  } catch {
    return { state: 'rejected', realPath, reason: 'it is not executable' }
  }
  // The overflow uid (65534, "nobody") is how a file owned by an unmapped
  // uid — host root, in a caller that is root only inside a user namespace
  // (see the file comment) — appears there. Accept it only for that caller;
  // the writability and ancestor rules below still decide who could have
  // replaced the file, and the project rule still decides where it may sit.
  const overflowOwned = ctx.currentUid === 0 && info.uid === 65534
  if (info.uid !== 0 && info.uid !== ctx.currentUid && !overflowOwned) {
    return {
      state: 'rejected',
      realPath,
      reason: `it is owned by uid ${info.uid}, not by root or by you (uid ${ctx.currentUid})`,
    }
  }
  if ((info.mode & 0o022) !== 0) {
    return {
      state: 'rejected',
      realPath,
      reason: `it is group/world-writable (mode ${modeText(info.mode)}), so someone else could replace it`,
    }
  }
  // Every ancestor directory of the real path: another user who can write
  // one (without the sticky bit stopping them) can replace the file inside
  // it, whatever the file's own mode says.
  let dir = dirname(realPath)
  for (;;) {
    let dirInfo
    try {
      dirInfo = statSync(dir)
    } catch {
      dirInfo = null
    }
    if (dirInfo !== null && dirInfo.isDirectory()) {
      // A sticky directory (`/tmp` is 1777) stops other users replacing names
      // they do not own inside it, so its group/world write bits do not let
      // anyone swap this file; only a non-sticky writable ancestor does.
      const sticky = (dirInfo.mode & 0o1000) !== 0
      if (!sticky && (dirInfo.mode & 0o002) !== 0) {
        return {
          state: 'rejected',
          realPath,
          reason: `its ancestor directory ${dir} is writable by other users`,
        }
      }
      if (!sticky && (dirInfo.mode & 0o020) !== 0 && dirInfo.uid !== ctx.currentUid && !ctx.groups.includes(dirInfo.gid)) {
        return {
          state: 'rejected',
          realPath,
          reason: `its ancestor directory ${dir} is writable by its group (gid ${dirInfo.gid}), which is not yours`,
        }
      }
    }
    if (dir === '/') break
    dir = dirname(dir)
  }
  return {
    state: 'ok',
    realPath,
    identity: { path: realPath, dev: info.dev, ino: info.ino, uid: info.uid, gid: info.gid, mode: info.mode },
  }
}

/**
 * Resolve `bwrap` once, safely (see the file comment for the exact rules).
 * The returned `path` is an absolute real path whose identity came from
 * `fstat`; callers keep and exec that path, never a bare name.
 */
export function resolveBubblewrap(options: BwrapResolutionOptions = {}): BwrapResolution {
  const env = options.env ?? process.env
  const ctx: JudgeContext = {
    projectRoot: realProjectRoot(options.projectRoot ?? null),
    currentUid: currentUidOf(options),
    groups: groupsOf(options),
  }
  const rejected: RejectedBwrap[] = []
  const tried = new Set<string>()
  const judge = (candidate: string, source: BwrapCandidateSource): Judged | null => {
    if (tried.has(candidate)) return null
    tried.add(candidate)
    return judgeCandidate(candidate, source, ctx)
  }
  const record = (candidate: string, source: BwrapCandidateSource, judged: Judged): void => {
    if (judged.state === 'rejected') {
      rejected.push({ candidate, realPath: judged.realPath, source, reason: judged.reason })
    }
  }

  const pinned = env[BWRAP_ENV]
  if (pinned !== undefined && pinned !== '') {
    const judged = judge(pinned, 'env')
    if (judged?.state === 'ok') {
      return { path: judged.realPath, candidate: pinned, source: 'env', identity: judged.identity, rejected }
    }
    if (judged === null || judged.state === 'absent') {
      rejected.push({
        candidate: pinned,
        realPath: null,
        source: 'env',
        reason: `${BWRAP_ENV} names a file that does not exist (or a link that resolves nowhere)`,
      })
    } else {
      record(pinned, 'env', judged)
    }
    // An explicit pin that fails its checks refuses the launch: falling
    // back to a different program than the one named would hide the mistake.
    return { path: null, candidate: pinned, source: 'env', identity: null, rejected }
  }

  for (const candidate of options.systemPaths ?? SYSTEM_BWRAP_PATHS) {
    const judged = judge(candidate, 'system')
    if (judged === null || judged.state === 'absent') continue
    if (judged.state === 'ok') {
      return { path: judged.realPath, candidate, source: 'system', identity: judged.identity, rejected }
    }
    record(candidate, 'system', judged)
  }

  for (const dir of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const candidate = join(dir, 'bwrap')
    const judged = judge(candidate, 'path')
    if (judged === null || judged.state === 'absent') continue
    if (judged.state === 'ok') {
      return { path: judged.realPath, candidate, source: 'path', identity: judged.identity, rejected }
    }
    record(candidate, 'path', judged)
  }

  return { path: null, candidate: null, source: null, identity: null, rejected }
}

/** The refusal text shared by a launch (exit 125) and the doctor rows: what was refused, why, and the fix. */
export function bwrapRefusalMessage(resolution: Pick<BwrapResolution, 'path' | 'rejected'>): string {
  if (resolution.rejected.length > 0) {
    const refused = resolution.rejected
      .map(entry => `${entry.candidate} was refused: ${entry.reason}`)
      .join('; ')
    return `no trusted bubblewrap (bwrap) can be used: ${refused}. ${BWRAP_REFUSAL_FIX}`
  }
  return `bubblewrap (bwrap) is not installed: no candidate was found in the system locations (${SYSTEM_BWRAP_PATHS.join(', ')}) or on PATH. ${BWRAP_REFUSAL_FIX}`
}

/**
 * Re-verify the exact file a launch is about to exec: open it, `fstat` it,
 * re-apply every rule (project, owner, modes, ancestors), and compare its
 * device+inode with the identity resolution recorded. Returns the identity
 * (whose `path` is the real path to exec); throws a refusal naming the
 * candidate when the file no longer passes.
 */
export function verifyBwrapExecutable(path: string, options: BwrapResolutionOptions & { expectedIdentity?: BwrapIdentity | null } = {}): BwrapIdentity {
  const ctx: JudgeContext = {
    projectRoot: realProjectRoot(options.projectRoot ?? null),
    currentUid: currentUidOf(options),
    groups: groupsOf(options),
  }
  const absolute = isAbsolute(path) ? path : resolve(path)
  const judged = judgeCandidate(absolute, 'caller', ctx)
  if (judged.state !== 'ok') {
    const resolution: BwrapResolution = {
      path: null,
      candidate: absolute,
      source: 'caller',
      identity: null,
      rejected: [{
        candidate: absolute,
        realPath: judged.state === 'rejected' ? judged.realPath : null,
        source: 'caller',
        reason: judged.state === 'rejected' ? judged.reason : 'it does not exist (or is a link that resolves nowhere)',
      }],
    }
    throw new Error(bwrapRefusalMessage(resolution))
  }
  const expected = options.expectedIdentity ?? null
  if (expected !== null && (expected.dev !== judged.identity.dev || expected.ino !== judged.identity.ino)) {
    throw new Error(
      `bubblewrap at ${absolute} changed since it was resolved (a different file now stands there), so Vajra will not exec it. ${BWRAP_REFUSAL_FIX}`,
    )
  }
  return judged.identity
}

/**
 * The `bwrap` a launch will exec, as an absolute real path: a caller that
 * already holds an absolute candidate (from `resolveBubblewrap`) has it
 * re-verified by `fstat`; a bare name is resolved here, once, against the
 * project being confined. Throws the shared refusal when nothing trusted
 * can be used.
 */
export function resolveBwrapForLaunch(candidate: string, options: Omit<BwrapResolutionOptions, 'env'> & { env?: Readonly<Record<string, string | undefined>> } = {}): string {
  if (candidate.includes('/')) {
    return verifyBwrapExecutable(candidate, { ...options, projectRoot: options.projectRoot ?? null }).path
  }
  const resolution = resolveBubblewrap({
    env: options.env ?? process.env,
    projectRoot: options.projectRoot ?? null,
    ...(options.systemPaths !== undefined ? { systemPaths: options.systemPaths } : {}),
    ...(options.currentUid !== undefined ? { currentUid: options.currentUid } : {}),
    ...(options.groups !== undefined ? { groups: options.groups } : {}),
  })
  if (resolution.path === null) throw new Error(bwrapRefusalMessage(resolution))
  return verifyBwrapExecutable(resolution.path, {
    projectRoot: options.projectRoot ?? null,
    expectedIdentity: resolution.identity,
  }).path
}
