import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { findExecutable } from '../guard/launch.js'
import type { ViewPlan } from './plan.js'

/**
 * Where the egress proxy socket appears inside a restricted shell. The host runtime
 * directory contains only that one socket and is mounted read-only here; no other host
 * path is added by restricted mode.
 */
export const SANDBOX_EGRESS_DIR = '/tmp/.vajra-egress'
export const SANDBOX_EGRESS_SOCKET = `${SANDBOX_EGRESS_DIR}/egress.sock`
/**
 * Where a restricted shell listens for connections the host makes to a published port (`--publish`): a
 * private host directory mounted read-write. The listeners are made there before Landlock is applied, and
 * Landlock grants the shell nothing in it, so the confined program can neither add nor replace one.
 */
export const SANDBOX_INBOUND_DIR = '/tmp/.vajra-inbound'

export interface BubblewrapStatus {
  /** Where bubblewrap is, or null when it is not installed. */
  path: string | null
  /** Whether it can build a view here: installed, and allowed to make the namespaces it needs. */
  works: boolean
  /** What to tell the person: the reason it does not work, or a note that it does. */
  detail: string
  /** What bubblewrap itself said when it failed, or null. */
  reason: string | null
}

/**
 * Try bubblewrap with the smallest view that uses the same namespaces as the real one.
 * An installed bubblewrap is not enough: Ubuntu 24.04 and later let an unprivileged
 * program make a user namespace only if AppArmor says so, and bubblewrap fails at the
 * first step when it does not.
 */
export function probeBubblewrap(pathValue: string = process.env.PATH ?? ''): BubblewrapStatus {
  const path = findExecutable('bwrap', pathValue)
  if (!path) return { path: null, works: false, detail: 'bubblewrap (bwrap) is not installed', reason: null }
  const tried = spawnSync(path, ['--ro-bind', '/', '/', '--unshare-pid', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf-8', timeout: 10_000 })
  if (tried.status === 0) return { path, works: true, detail: `bubblewrap at ${path} can build the view`, reason: null }
  const reason = (tried.stderr || tried.error?.message || `exit status ${tried.status}`).trim()
  return { path, works: false, detail: `bubblewrap at ${path} cannot build the view: ${reason}`, reason }
}

export interface NetworkNamespaceStatus {
  works: boolean
  /** What to tell the person: a working note or the reason it cannot. */
  detail: string
  reason: string | null
}

/**
 * A restricted shell needs its own network namespace with only namespace-local loopback.
 * A bubblewrap that can build the file view can still be unable to unshare the network
 * here, so this is checked separately before restricted mode is offered.
 */
export function probeNetworkNamespace(bwrapPath: string): NetworkNamespaceStatus {
  const tried = spawnSync(bwrapPath, ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf-8', timeout: 10_000 })
  if (tried.status === 0) return { works: true, detail: 'works: bubblewrap can create a private network namespace', reason: null }
  const reason = (tried.stderr || tried.error?.message || `exit status ${tried.status}`).trim()
  return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
}

/** Stop restricted mode before a shell exists when the namespace cannot be made. */
export function requireNetworkNamespace(bwrapPath: string, probe: (path: string) => NetworkNamespaceStatus = probeNetworkNamespace): void {
  const status = probe(bwrapPath)
  if (!status.works) {
    throw new Error(`${status.detail}\nRestricted networking needs a private network namespace. Run \`vajra doctor\` to see what this machine is missing.`)
  }
}

/**
 * The bubblewrap command line for a shell on a project.
 *
 * There is no base mount of the whole machine. Only the allowlisted paths are bound in, so every
 * other host path, including the rest of the home directory and host sockets, simply does not exist.
 * The private /dev, /proc and /tmp and the project's own view are laid over the allowlist. The
 * network is shared unless `network` is given, in which case the shell gets a private namespace
 * whose only way out is the one bind-mounted egress proxy socket.
 */
export function bubblewrapArgs(options: { projectRoot: string; view: ViewPlan; command: string[]; binds?: readonly string[]; readOnlyMounts?: readonly { source: string; dest: string }[]; readOnlyGrants?: readonly string[]; readWriteGrants?: readonly { source: string; dest: string }[]; viewAliases?: readonly { path: string; target: string }[]; home?: { source: string; dest: string }; network?: { socketPath: string; sandboxSocketPath: string; inboundDir?: string }; cgroup?: { source: string; dest: string }; workingDir?: string }): string[] {
  const { projectRoot, view, command, binds = [], readOnlyMounts = [], readOnlyGrants = [], readWriteGrants = [], viewAliases = [], home, network, cgroup } = options
  // The command starts in the caller's directory when that is inside the
  // project (`--project` from elsewhere lands on the project root).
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
    } catch { /* a system path absent on this host is not part of its view */ }
  }
  // Merged-usr systems expose these names as links. Keep their spellings for programs and for Landlock's grants.
  for (const path of ['/bin', '/sbin', '/lib', '/lib64']) {
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink()) systemArgs.push('--symlink', readlinkSync(path), path)
      else systemArgs.push('--ro-bind', path, path)
    } catch { /* optional system directory */ }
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
    // Restricted mode's only host path beyond the ordinary allowlist: the directory holding the
    // egress proxy socket, mounted read-only at a fixed name. The relay inside the new network
    // namespace forwards loopback TCP here; nothing else is reachable from that namespace.
    ...(network ? ['--dir', socketDestination, '--ro-bind', socketSource, socketDestination] : []),
    ...(network?.inboundDir !== undefined ? ['--dir', SANDBOX_INBOUND_DIR, '--bind', network.inboundDir, SANDBOX_INBOUND_DIR] : []),
    // `--cgroup-dir`: the session's one cgroup2 directory, bound read-write at a fixed name on the
    // private /tmp so the inner process can join it before Landlock is applied (`session/cgroup.ts`).
    // Landlock grants the confined command nothing there, so it can neither leave the cgroup nor make
    // new ones; the bind alone gives it no rights the kernel layer above does not also grant.
    ...(cgroup ? ['--dir', cgroup.dest, '--bind', cgroup.source, cgroup.dest] : []),
    // Places outside the project that the shell may write, such as an agent's own state. Landlock grants the same
    // paths, but a read-only mount refuses first, so each has to be mounted read-write here as well.
    ...binds.flatMap(path => ['--bind', path, path]),
    // HOME is a private, read-only directory (a staged tree with placeholders for the granted
    // entries), never the host home. Its writable children are bound over the placeholders below.
    ...(home ? ['--ro-bind', home.source, home.dest] : []),
    ...viewAliases.flatMap(({ path, target }) => ['--symlink', target, path]),
    ...readOnlyGrants.flatMap(path => ['--ro-bind', path, path]),
    ...readWriteGrants.flatMap(({ source, dest }) => ['--bind', source, dest]),
    // Files Vajra puts in the shell, such as the notice for the agent. They are laid on the private /tmp.
    ...readOnlyMounts.flatMap(mount => ['--ro-bind', mount.source, mount.dest]),
    // The project is granted by Landlock and therefore needs to exist in the view before its more specific view plan.
    '--ro-bind', projectRoot, projectRoot,
    ...view.args,
    '--chdir', workingDir,
    '--',
    ...command,
  ]
}
