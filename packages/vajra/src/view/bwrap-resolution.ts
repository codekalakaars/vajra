import { accessSync, closeSync, constants, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

// A repository must not supply its own bwrap via PATH (node_modules/.bin, direnv): it builds the whole view, so a fake would report confinement while doing nothing.
// Candidates are judged by real path (refused inside the project, not root/current-user owned, group/world-writable, or under a non-sticky other-writable ancestor); a failed VAJRA_BWRAP pin refuses instead of falling back.
// Callers exec the resolved absolute real path whose fstat identity was recorded, never a bare name re-resolved through PATH.

export const BWRAP_ENV = 'VAJRA_BWRAP'

export const SYSTEM_BWRAP_PATHS: readonly string[] = [
  '/usr/bin/bwrap',
  '/bin/bwrap',
  '/usr/local/bin/bwrap',
  '/run/current-system/sw/bin/bwrap',
  '/usr/sbin/bwrap',
  '/home/linuxbrew/.linuxbrew/bin/bwrap',
]

export const BWRAP_REFUSAL_FIX = 'Install bubblewrap with your distribution\'s package manager (for example `sudo apt-get install bubblewrap`, `dnf install bubblewrap`, `pacman -S bubblewrap` or `zypper install bubblewrap`), remove the refused PATH entry (or unset VAJRA_BWRAP if it names the refused file), then run `vajra doctor` again'

export type BwrapCandidateSource = 'system' | 'path' | 'env' | 'caller'

export interface BwrapIdentity {
  path: string
  dev: number
  ino: number
  uid: number
  gid: number
  mode: number
}

export interface RejectedBwrap {
  candidate: string
  realPath: string | null
  source: BwrapCandidateSource
  reason: string
}

export interface BwrapResolution {
  path: string | null
  candidate: string | null
  source: BwrapCandidateSource | null
  identity: BwrapIdentity | null
  rejected: RejectedBwrap[]
}

export interface BwrapResolutionOptions {
  env?: Readonly<Record<string, string | undefined>>
  projectRoot?: string | null
  systemPaths?: readonly string[]
  currentUid?: number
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
  // Open and fstat the descriptor that would be exec'd and judge it: a path-based stat after this could name a different file.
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
    try { closeSync(fd) } catch {   }
    return { state: 'rejected', realPath, reason: 'it cannot be examined (fstat failed)' }
  }
  try { closeSync(fd) } catch {   }
  if (!info.isFile()) {
    return { state: 'rejected', realPath, reason: 'it is not a regular file' }
  }
  try {
    accessSync(realPath, constants.X_OK)
  } catch {
    return { state: 'rejected', realPath, reason: 'it is not executable' }
  }
  // Host-root files appear as overflow uid 65534 to a caller root only inside a user namespace; accept that only for such a caller — the writability, ancestor and project rules still decide.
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
  // Another user who can write an ancestor (without the sticky bit stopping them) can replace the file inside it, whatever the file's own mode says.
  let dir = dirname(realPath)
  for (;;) {
    let dirInfo
    try {
      dirInfo = statSync(dir)
    } catch {
      dirInfo = null
    }
    if (dirInfo !== null && dirInfo.isDirectory()) {
      // A sticky directory (/tmp is 1777) stops other users replacing names they do not own inside it, so its write bits alone do not let anyone swap this file.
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

export function bwrapRefusalMessage(resolution: Pick<BwrapResolution, 'path' | 'rejected'>): string {
  if (resolution.rejected.length > 0) {
    const refused = resolution.rejected
      .map(entry => `${entry.candidate} was refused: ${entry.reason}`)
      .join('; ')
    return `no trusted bubblewrap (bwrap) can be used: ${refused}. ${BWRAP_REFUSAL_FIX}`
  }
  return `bubblewrap (bwrap) is not installed: no candidate was found in the system locations (${SYSTEM_BWRAP_PATHS.join(', ')}) or on PATH. ${BWRAP_REFUSAL_FIX}`
}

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
