import { hostEnvironment } from '../guard/host-program.js'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { bwrapRefusalMessage, resolveBubblewrap, verifyBwrapExecutable, type BwrapCandidateSource, type BwrapIdentity, type RejectedBwrap } from './bwrap-resolution.js'
import type { ViewPlan } from './plan.js'

export { BWRAP_ENV, BWRAP_REFUSAL_FIX, SYSTEM_BWRAP_PATHS, bwrapRefusalMessage, resolveBubblewrap, verifyBwrapExecutable, resolveBwrapForLaunch } from './bwrap-resolution.js'
export type { BwrapCandidateSource, BwrapIdentity, BwrapResolution, RejectedBwrap } from './bwrap-resolution.js'

export const SANDBOX_EGRESS_DIR = '/tmp/.vajra-egress'
export const SANDBOX_EGRESS_SOCKET = `${SANDBOX_EGRESS_DIR}/egress.sock`
// Listeners are made there before Landlock, and Landlock grants the shell nothing in it, so the confined program can neither add nor replace one.
export const SANDBOX_INBOUND_DIR = '/tmp/.vajra-inbound'

export interface BubblewrapStatus {
  path: string | null
  works: boolean
  detail: string
  reason: string | null
  rejected?: RejectedBwrap[]
  identity?: BwrapIdentity | null
  source?: BwrapCandidateSource | null
}

export interface ProbeBubblewrapOptions {
  env?: Readonly<Record<string, string | undefined>>
  projectRoot?: string | null
  systemPaths?: readonly string[]
  currentUid?: number
  groups?: readonly number[]
}

// A --version plausibility hint only, never a trust decision: a program can print anything.
function bwrapVersionHint(path: string): string {
  try {
    const tried = spawnSync(path, ['--version'], { encoding: 'utf-8', timeout: 5_000, input: '' })
    const first = ((typeof tried.stdout === 'string' ? tried.stdout : '').split('\n')[0] ?? '').trim()
    if (/^bubblewrap\s+\d/i.test(first)) return ''
    return '; note: its --version did not look like a bubblewrap version (a hint only, not a refusal)'
  } catch {
    return '; note: its --version could not be run (a hint only, not a refusal)'
  }
}

// An installed bwrap is not enough: Ubuntu 24.04+ lets an unprivileged program make a user namespace only if AppArmor says so, and bwrap fails at the first step otherwise — probe with the same namespaces as the real view.
export function probeBubblewrap(pathValue: string = process.env.PATH ?? '', options: ProbeBubblewrapOptions = {}): BubblewrapStatus {
  const env = options.env ?? process.env
  const resolution = resolveBubblewrap({
    env: { ...env, PATH: pathValue },
    projectRoot: options.projectRoot ?? null,
    ...(options.systemPaths !== undefined ? { systemPaths: options.systemPaths } : {}),
    ...(options.currentUid !== undefined ? { currentUid: options.currentUid } : {}),
    ...(options.groups !== undefined ? { groups: options.groups } : {}),
  })
  if (resolution.path === null) {
    return {
      path: null,
      works: false,
      detail: bwrapRefusalMessage(resolution),
      reason: resolution.rejected[0]?.reason ?? null,
      rejected: resolution.rejected,
      identity: null,
      source: null,
    }
  }
  let identity: BwrapIdentity
  try {
    identity = verifyBwrapExecutable(resolution.path, {
      projectRoot: options.projectRoot ?? null,
      expectedIdentity: resolution.identity,
      ...(options.currentUid !== undefined ? { currentUid: options.currentUid } : {}),
      ...(options.groups !== undefined ? { groups: options.groups } : {}),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      path: null,
      works: false,
      detail: reason,
      reason,
      rejected: [...resolution.rejected, { candidate: resolution.path, realPath: resolution.path, source: resolution.source ?? 'path', reason }],
      identity: null,
      source: null,
    }
  }
  const path = identity.path
  const tried = spawnSync(path, ['--ro-bind', '/', '/', '--unshare-pid', '--dev', '/dev', '--proc', '/proc', 'true'], { env: hostEnvironment(), encoding: 'utf-8', timeout: 10_000 })
  if (tried.status === 0) {
    return {
      path,
      works: true,
      detail: `bubblewrap at ${path} can build the view${bwrapVersionHint(path)}`,
      reason: null,
      rejected: resolution.rejected,
      identity,
      source: resolution.source,
    }
  }
  const reason = (tried.stderr || tried.error?.message || `exit status ${tried.status}`).trim()
  return { path, works: false, detail: `bubblewrap at ${path} cannot build the view: ${reason}`, reason, rejected: resolution.rejected, identity, source: resolution.source }
}

export interface NetworkNamespaceStatus {
  works: boolean
  detail: string
  reason: string | null
}

export function probeNetworkNamespace(bwrapPath: string): NetworkNamespaceStatus {
  let path = bwrapPath
  if (isAbsolute(bwrapPath)) {
    try {
      path = verifyBwrapExecutable(bwrapPath, {}).path
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
    }
  }
  const tried = spawnSync(path, ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true'], { env: hostEnvironment(), encoding: 'utf-8', timeout: 10_000 })
  if (tried.status === 0) return { works: true, detail: 'works: bubblewrap can create a private network namespace', reason: null }
  const reason = (tried.stderr || tried.error?.message || `exit status ${tried.status}`).trim()
  return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
}

export function requireNetworkNamespace(bwrapPath: string, probe: (path: string) => NetworkNamespaceStatus = probeNetworkNamespace): void {
  const status = probe(bwrapPath)
  if (!status.works) {
    throw new Error(`${status.detail}\nRestricted networking needs a private network namespace. Run \`vajra doctor\` to see what this machine is missing.`)
  }
}

export interface ConcealedDirMount {
  dir: string
  writable: boolean
  entries: readonly { source: string; dest: string }[]
}

export function bubblewrapArgs(options: { projectRoot: string; view: ViewPlan; command: string[]; binds?: readonly string[]; readOnlyMounts?: readonly { source: string; dest: string }[]; readOnlyGrants?: readonly string[]; readWriteGrants?: readonly { source: string; dest: string }[]; viewAliases?: readonly { path: string; target: string }[]; home?: { source: string; dest: string }; network?: { socketPath: string; sandboxSocketPath: string; inboundDir?: string }; cgroup?: { source: string; dest: string }; workingDir?: string; concealedDirs?: readonly ConcealedDirMount[]; redirectedMounts?: readonly { source: string; dest: string }[]; privateServiceMounts?: readonly string[]; lockedSettings?: readonly { path: string; fd: number }[] }): string[] {
  const { projectRoot, view, command, binds = [], readOnlyMounts = [], readOnlyGrants = [], readWriteGrants = [], viewAliases = [], home, network, cgroup, concealedDirs = [], redirectedMounts = [], privateServiceMounts = [], lockedSettings = [] } = options
  const workingDir = options.workingDir ?? projectRoot
  if (network && (network.socketPath.split('/').at(-1) !== network.sandboxSocketPath.split('/').at(-1))) {
    throw new Error('the egress proxy socket must keep its file name inside the view')
  }
  const socketSource = network ? dirname(network.socketPath) : ''
  const socketDestination = network ? dirname(network.sandboxSocketPath) : ''
  const underTmp = projectRoot === '/tmp' || projectRoot.startsWith('/tmp/')
  const systemArgs: string[] = []
  for (const path of ['/usr', '/etc']) {
    try {
      if (!existsSync(path)) continue
      const info = lstatSync(path)
      if (info.isSymbolicLink()) {
        const target = readlinkSync(path)
        systemArgs.push('--symlink', target, path)
        const real = realpathSync(path)
        if (!['/usr', '/etc'].includes(real)) systemArgs.push('--ro-bind', real, real)
      } else systemArgs.push('--ro-bind', path, path)
    } catch {}
  }
  for (const path of ['/bin', '/sbin', '/lib', '/lib64']) {
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink()) systemArgs.push('--symlink', readlinkSync(path), path)
      else systemArgs.push('--ro-bind', path, path)
    } catch {}
  }
  return [
    '--die-with-parent',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    ...(network ? ['--unshare-net'] : []),
    ...systemArgs,
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    // The private /tmp would cover a project that lives in /tmp, so it is bound back before the view is laid on it.
    ...(underTmp ? ['--ro-bind', projectRoot, projectRoot] : []),
    ...(network ? ['--dir', socketDestination, '--ro-bind', socketSource, socketDestination] : []),
    ...(network?.inboundDir !== undefined ? ['--dir', SANDBOX_INBOUND_DIR, '--bind', network.inboundDir, SANDBOX_INBOUND_DIR] : []),
    // Bound in the private /tmp so the inner process can join its cgroup before Landlock; Landlock grants nothing there, so it can neither leave nor make cgroups.
    ...(cgroup ? ['--dir', cgroup.dest, '--bind', cgroup.source, cgroup.dest] : []),
    // Landlock grants the same paths, but a read-only mount refuses first, so each writable place outside the project has to be mounted read-write here as well.
    ...binds.flatMap(path => ['--bind', path, path]),
    ...(home ? ['--ro-bind', home.source, home.dest] : []),
    ...viewAliases.flatMap(({ path, target }) => ['--symlink', target, path]),
    ...readOnlyGrants.flatMap(path => ['--ro-bind', path, path]),
    ...readWriteGrants.flatMap(({ source, dest }) => ['--bind', source, dest]),
    ...readOnlyMounts.flatMap(mount => ['--ro-bind', mount.source, mount.dest]),
    '--ro-bind', projectRoot, projectRoot,
    ...view.args,
    // Last, so a rebuild lands over the home stage and over a project bind that contains the folder: the real
    // folder stays underneath, so names the host adds during the session never appear, and the names bound
    // back are the only ones in it. A writable folder stays writable on its tmpfs (new names there are the
    // session's own and go with it); a read-only one is remounted read-only, as before.
    ...concealedDirs.flatMap(({ dir, writable, entries }) => [
      '--tmpfs', dir,
      ...entries.flatMap(entry => writable ? ['--bind', entry.source, entry.dest] : ['--ro-bind', entry.source, entry.dest]),
      ...(writable ? [] : ['--remount-ro', dir]),
    ]),
    // A redirected folder is bound whole from its owned source, last: it lands over the staged home
    // placeholder (or over a parent the view created for it), and because the source is a real folder,
    // safe-save renames over existing files work and new names persist in the source across sessions.
    ...redirectedMounts.flatMap(({ source, dest }) => ['--bind', source, dest]),
    // Lock the settings after the agent home and any project mounts are in place.
    ...lockedSettings.flatMap(({ path, fd }) => ['--ro-bind-fd', String(fd), path]),
    // The late binds can bury file masks inside an install directory. Keep those masks visible over it.
    ...readOnlyMounts.filter(({ dest }) => lockedSettings.some(({ path }) => dest.startsWith(`${path}/`)))
      .flatMap(({ source, dest }) => ['--ro-bind', source, dest]),
    // Cover the private directories after all host binds so their host contents stay hidden.
    ...privateServiceMounts.flatMap(path => ['--tmpfs', path]),
    '--chdir', workingDir,
    '--',
    ...command,
  ]
}
