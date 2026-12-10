import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { findExecutable } from '../guard/launch.js'
import type { ViewPlan } from './plan.js'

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

/**
 * The bubblewrap command line for a shell on a project.
 *
 * There is no base mount of the whole machine. Only the allowlisted paths are bound in, so every
 * other host path, including the rest of the home directory and host sockets, simply does not exist.
 * The private /dev, /proc and /tmp and the project's own view are laid over the allowlist. The
 * network is shared on purpose; Vajra does not restrict it.
 */
export function bubblewrapArgs(options: { projectRoot: string; view: ViewPlan; command: string[]; binds?: readonly string[]; readOnlyMounts?: readonly { source: string; dest: string }[]; readOnlyGrants?: readonly string[]; readWriteGrants?: readonly { source: string; dest: string }[]; viewAliases?: readonly { path: string; target: string }[]; home?: { source: string; dest: string } }): string[] {
  const { projectRoot, view, command, binds = [], readOnlyMounts = [], readOnlyGrants = [], readWriteGrants = [], viewAliases = [], home } = options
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
    ...systemArgs,
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    // The private /tmp would cover a project that lives in /tmp, so it is bound back before the view is laid on it.
    ...(underTmp ? ['--ro-bind', projectRoot, projectRoot] : []),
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
    '--chdir', projectRoot,
    '--',
    ...command,
  ]
}
