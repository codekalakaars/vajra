import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { resolveAgents } from './agents.js'
import { findExecutable } from './launch.js'
import { buildGuardPolicy, type GuardPolicy, type PathProbe } from './policy.js'

function probe(path: string): PathProbe | null {
  try {
    const real = realpathSync(path)
    return { real, isDir: statSync(real).isDirectory() }
  } catch {
    return null
  }
}

/** Build the shell's grants once, before bubblewrap, so the view and Landlock get the same paths. */
export interface ShellGuardPolicy extends GuardPolicy {
  viewAliases: { path: string; target: string }[]
  /** The agent state actually granted, after profiles were resolved and missing paths skipped. */
  agentState: { name: string; paths: string[] }[]
}

/**
 * Build the grants for one confined session. `command` is the argv started inside the view:
 * `null` means the person's interactive shell, which gets the profiles `--agent` chose for it
 * (a list, `all`, `none`), or with no choice the agents installed on this machine. A direct
 * command resolves its own profile (or the `--agent` choice), so only that agent's state is
 * granted and the other agents' directories are not in the view at all. A command that is not
 * a known agent gets none; `--agent all` is the explicit way to ask for every existing profile.
 */
export function buildShellGuardPolicy(projectDir: string, cacheDir: string, tmpDir: string, env: NodeJS.ProcessEnv, launcherDirs: readonly string[] = [], runtimeDirs: readonly string[] = [], command: readonly string[] | null = null, agent?: string, linkedGitPaths: readonly string[] = [], extraGrants: { read?: readonly string[]; write?: readonly string[] } = {}, linkedWritableGitPaths: readonly string[] = []): ShellGuardPolicy {
  const home = env.HOME ?? homedir()
  const pathValue = env.PATH ?? ''
  const launchers = new Set(launcherDirs)
  const realPathValue = pathValue.split(delimiter).filter(dir => !launchers.has(dir)).join(delimiter)
  const shell = env.SHELL || '/bin/sh'
  // Detection reads the PATH without this session's own launcher directory: the launchers
  // are named claude/codex/opencode, and finding one must not count as the agent installed.
  const profiles = resolveAgents(command ?? [], agent, command === null, { env: { ...env, PATH: realPathValue }, home, projectRoot: projectDir })
  const run = command ?? [shell]
  const executable = findExecutable(run[0] as string, realPathValue) ?? findExecutable(run[0] as string, pathValue)
  const commandDirs = profiles.flatMap(profile => profile.commands)
    .map(name => findExecutable(name, realPathValue))
    .filter((found): found is string => found !== null)
    .map(found => dirname(realpathSync(found)))
  const policy = buildGuardPolicy({
    projectDir,
    home,
    agents: profiles.map(profile => ({ name: profile.name, read: profile.read({ home, env }), write: profile.write({ home, env }), ...(profile.note ? { note: profile.note } : {}) })),
    path: pathValue,
    tmpDir,
    commandDir: executable && existsSync(executable) ? dirname(realpathSync(executable)) : null,
    agentCommandDirs: commandDirs,
    // User-config grants travel the same allowRead/allowWrite path as every
    // other extra grant, so the view, Landlock and the inside-project drop
    // in buildGuardPolicy all treat them exactly alike.
    allowRead: [...runtimeDirs, ...(extraGrants.read ?? [])],
    allowWrite: [cacheDir, ...(extraGrants.write ?? [])],
    probe: path => {
      // The launcher path is a private mount prepared immediately after this policy is calculated.
      if (launchers.has(path) && !existsSync(path)) return { real: path, isDir: true }
      return probe(path)
    },
  })
  // HOME is a private, read-only tree in bubblewrap. Grant traversal and listing for that directory,
  // without mounting the host's HOME or granting any host-home contents. The view stages a
  // placeholder for each granted entry and binds the real entry over it.
  if (!policy.readExecute.includes(home)) policy.readExecute.push(home)
  // A linked worktree's git metadata outside the project, validated in `view/linked-worktree.ts`:
  // the view binds exactly these paths read-only, so Landlock grants exactly these, no more. They
  // are named by resolution (the pointer file's target and its commondir), never by a home prefix.
  for (const path of linkedGitPaths) {
    const found = probe(path)
    if (found && found.real !== '/' && !policy.readExecute.includes(found.real)) policy.readExecute.push(found.real)
  }
  if (linkedGitPaths.length > 0) policy.summary.push(`linked git ${linkedGitPaths.join(', ')} (read-only)`)
  // Commit mode in a linked worktree: the same validated pieces, writable — this worktree's
  // admin directory and the common objects/refs/logs pieces the view binds read-write. They are
  // named separately from the read-only list above (and the caller drops them from it), so the
  // kernel grants write to exactly the paths the view binds writable, no more.
  for (const path of linkedWritableGitPaths) {
    const found = probe(path)
    if (found && found.real !== '/' && !policy.readWrite.includes(found.real)) policy.readWrite.push(found.real)
  }
  if (linkedWritableGitPaths.length > 0) policy.summary.push(`linked git writable ${linkedWritableGitPaths.join(', ')} (commit mode)`)
  const candidates = [
    ...pathValue.split(delimiter).filter(entry => entry.startsWith('/')),
    ...profiles.flatMap(profile => [...profile.read({ home, env }), ...profile.write({ home, env })]),
    join(home, '.rustup'), join(home, '.gitconfig'), join(home, '.config/git'),
    '/opt', ...runtimeDirs, cacheDir,
  ]
  const systemAliasPaths = new Set(['/bin', '/sbin', '/lib', '/lib64'])
  const viewAliases = [...new Set(candidates)].flatMap(path => {
    if (systemAliasPaths.has(path) || !existsSync(path)) return []
    try {
      const target = realpathSync(path)
      return target === path ? [] : [{ path, target }]
    } catch { return [] }
  })
  // What the summary said it granted, but structured: the startup line names the agent state a
  // person can expect, and a profile whose directories do not exist yet is named as such.
  const agentState = profiles.map(profile => {
    const paths = [...profile.write({ home, env }), ...profile.read({ home, env })]
      .map(path => probe(path))
      .filter((found): found is PathProbe => found !== null && found.real !== '/')
      .map(found => found.real)
    return { name: profile.name, paths: [...new Set(paths)] }
  })
  // Launcher paths live at a fixed in-view destination but are backed by a per-session source directory.
  return { ...policy, viewAliases, agentState }
}

/**
 * Existing absolute grant paths, used by the view while preserving Landlock's path policy.
 *
 * A grant that is the private HOME, an ancestor of it, or an ancestor of the private
 * temporary directory must not become a bind: it would put the host's home or /tmp back
 * over the private mount. Landlock keeps the rule; the view simply does not contain the
 * path, and a Landlock grant cannot make an unmounted path appear.
 */
export function existingShellGrantPaths(policy: ReturnType<typeof buildGuardPolicy>, home?: string, tmpDir?: string): { readOnly: string[]; readWrite: string[] } {
  const devicePaths = new Set(['/dev/tty', '/dev/zero', '/dev/full', '/dev/ptmx', '/dev/pts'])
  const canonical = (path: string) => {
    try { return realpathSync(path) } catch { return null }
  }
  const homeReal = home ? canonical(home) : null
  const tmpReal = tmpDir ? canonical(tmpDir) : null
  const covered = (path: string, root: string | null | undefined) => !!root && (root === path || root.startsWith(`${path}/`))
  const privateRoots = new Set(['/', '/proc', '/dev', '/sys', '/run', '/tmp', '/var', '/mnt', '/media'])
  const blocked = (path: string) => privateRoots.has(path) || covered(path, home) || covered(path, homeReal) || covered(path, tmpReal)
  const readWrite = policy.readWrite.map(canonical).filter((path): path is string => !!path && !devicePaths.has(path) && !blocked(path))
  const write = new Set(readWrite)
  return {
    readWrite: [...write],
    readOnly: [...new Set(policy.readExecute.map(canonical).filter((path): path is string => !!path && !blocked(path) && !write.has(path)))],
  }
}

