import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { resolveAgents, type AgentProfile, type HelperSettings } from './agents.js'
import { findExecutable } from './launch.js'
import { buildGuardPolicy, type GuardPolicy, type PathProbe } from './policy.js'
import { realPathAnywhere } from '../session/opencode-state.js'

function probe(path: string): PathProbe | null {
  try {
    const real = realpathSync(path)
    return { real, isDir: statSync(real).isDirectory() }
  } catch {
    return null
  }
}

export interface ShellGuardPolicy extends GuardPolicy {
  viewAliases: { path: string; target: string }[]
  agentState: { name: string; paths: string[] }[]
  // Folders the view rebuilds without the named files (see AgentProfile.concealed): `entries` are the names
  // that stay, as they stood when the policy was built.
  concealedDirs: { dir: string; writable: boolean; entries: string[] }[]
  // Writable folders the view binds a Vajra-owned persistent folder at instead (see ConcealedFiles
  // .redirectSource): `dir` is the folder's path in the shell, `source` the owned folder on this machine.
  // The host folder at `dir` is not bound; Landlock grants `dir`, which resolves to the owned folder there.
  redirectedDirs: { dir: string; source: string }[]
  privateServiceDirs: string[]
  helperSettings?: HelperSettings[]
}

function concealedNames(dir: string, hide: (name: string) => boolean): string[] {
  try {
    return readdirSync(dir).filter(name => !hide(name))
  } catch {
    return []
  }
}

export function buildShellGuardPolicy(projectDir: string, cacheDir: string, tmpDir: string, env: NodeJS.ProcessEnv, launcherDirs: readonly string[] = [], runtimeDirs: readonly string[] = [], command: readonly string[] | null = null, agent?: string, linkedGitPaths: readonly string[] = [], extraGrants: { read?: readonly string[]; write?: readonly string[] } = {}, linkedWritableGitPaths: readonly string[] = [], lockAgentSettings = false, agentApart = false): ShellGuardPolicy {
  const home = env.HOME ?? homedir()
  const pathValue = env.PATH ?? ''
  const launchers = new Set(launcherDirs)
  const realPathValue = pathValue.split(delimiter).filter(dir => !launchers.has(dir)).join(delimiter)
  const shell = env.SHELL || '/bin/sh'
  // Detection reads PATH without this session's launcher directory: the launchers are named claude/codex/opencode, and finding one must not count as the agent installed.
  const profiles = resolveAgents(command ?? [], agent, command === null, { env: { ...env, PATH: realPathValue }, home, projectRoot: projectDir })
  const run = command ?? [shell]
  const executable = findExecutable(run[0] as string, realPathValue) ?? findExecutable(run[0] as string, pathValue)
  const commandDirs = profiles.flatMap(profile => profile.commands)
    .map(name => findExecutable(name, realPathValue))
    .filter((found): found is string => found !== null)
    .map(found => dirname(realpathSync(found)))
  // A helper with a home of its own gets that folder, and nothing else its agent keeps on this machine.
  const helperOf = (profile: AgentProfile) => lockAgentSettings ? profile.helperSettings?.({ home, env }, agentApart) : undefined
  const readsOf = (profile: AgentProfile): string[] => { const own = helperOf(profile); return own === undefined || own.keepsReads === true ? profile.read({ home, env }) : [] }
  const writesOf = (profile: AgentProfile): string[] => { const own = helperOf(profile); return own === undefined ? profile.write({ home, env }) : [own.home, ...own.extraHomes ?? []] }
  // A folder of its own is empty, so nothing stands in for the one on this machine.
  const concealedSpecs = (profile: AgentProfile) => (profile.concealed?.({ home, env }) ?? []).filter(spec => helperOf(profile) === undefined || spec.redirectSource === undefined)
  const concealedDirs = profiles.flatMap(profile => concealedSpecs(profile)
    .filter(spec => spec.redirectSource === undefined)
    .map(spec => ({
      dir: spec.dir,
      writable: spec.writable,
      hide: spec.hide,
      entries: concealedNames(spec.dir, spec.hide),
    })))
  // A redirected folder gets no entry grants: it is bound whole, so the folder grant reaches everything
  // under it (the rule belongs to the owned folder the bind resolves to), and the host folder contributes
  // no entries at all.
  const redirectedDirs = profiles.flatMap(profile => concealedSpecs(profile).flatMap(spec =>
    spec.redirectSource === undefined ? [] : [{ dir: spec.dir, source: spec.redirectSource({ home, env }) }],
  ))
  // Each entry that stays gets its own grant beside its folder: inside the rebuilt folder it stands on its own
  // bind mount, and a Landlock rule on the folder alone would not reach it (the rule belongs to the tmpfs the
  // view puts there). The folder grant stays for creating new names in a writable folder.
  const policy = buildGuardPolicy({
    projectDir,
    home,
    agents: profiles.map(profile => {
      const own = concealedSpecs(profile).filter(spec => spec.redirectSource === undefined).map(spec => ({ writable: spec.writable, entries: concealedNames(spec.dir, spec.hide).map(name => join(spec.dir, name)) }))
      return {
        name: profile.name,
        read: [...readsOf(profile), ...own.filter(spec => !spec.writable).flatMap(spec => spec.entries)],
        write: [...writesOf(profile), ...own.filter(spec => spec.writable).flatMap(spec => spec.entries)],
        ...(profile.note ? { note: profile.note } : {}),
      }
    }),
    path: pathValue,
    tmpDir,
    commandDir: executable && existsSync(executable) ? dirname(realpathSync(executable)) : null,
    agentCommandDirs: commandDirs,
    allowRead: [...runtimeDirs, ...(extraGrants.read ?? [])],
    allowWrite: [cacheDir, ...(extraGrants.write ?? [])],
    probe: path => {
      if (launchers.has(path) && !existsSync(path)) return { real: path, isDir: true }
      return probe(path)
    },
  })
  // A redirected folder's grant names its path in the shell even when the folder on this machine does not
  // exist yet (the owned copy is made and mounted regardless, and inside the shell that path does exist).
  // The owned folder itself is never granted at its own path: it is reachable only through the redirect.
  for (const redirected of redirectedDirs) {
    const dest = realPathAnywhere(redirected.dir)
    // Like every grant above, never one inside the project: the policy file decides there, and
    // session-launch refuses a redirected folder in the project outright rather than mount over it.
    const project = realPathAnywhere(projectDir)
    if (dest !== project && !dest.startsWith(`${project}/`) && !policy.readWrite.includes(dest)) policy.readWrite.push(dest)
    const source = realPathAnywhere(redirected.source)
    policy.readWrite = policy.readWrite.filter(path => path !== source)
    policy.readExecute = policy.readExecute.filter(path => path !== source)
  }
  // Grant traversal/listing of the private HOME tree only; the host HOME is never mounted and no host-home contents are granted.
  if (!policy.readExecute.includes(home)) policy.readExecute.push(home)
  // The view binds exactly these resolved paths read-only and Landlock grants exactly these, named by resolution, never by a home prefix.
  for (const path of linkedGitPaths) {
    const found = probe(path)
    if (found && found.real !== '/' && !policy.readExecute.includes(found.real)) policy.readExecute.push(found.real)
  }
  if (linkedGitPaths.length > 0) policy.summary.push(`linked git ${linkedGitPaths.join(', ')} (read-only)`)
  // Named separately from the read-only list above, so the kernel grants write to exactly the paths the view binds writable, no more.
  for (const path of linkedWritableGitPaths) {
    const found = probe(path)
    if (found && found.real !== '/' && !policy.readWrite.includes(found.real)) policy.readWrite.push(found.real)
  }
  if (linkedWritableGitPaths.length > 0) policy.summary.push(`linked git writable ${linkedWritableGitPaths.join(', ')} (commit mode)`)
  const candidates = [
    ...pathValue.split(delimiter).filter(entry => entry.startsWith('/')),
    ...profiles.flatMap(profile => [...readsOf(profile), ...writesOf(profile)]),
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
  const agentState = profiles.map(profile => {
    const paths = [...writesOf(profile), ...readsOf(profile)]
      .map(path => probe(path))
      .filter((found): found is PathProbe => found !== null && found.real !== '/')
      .map(found => found.real)
    // A redirected folder exists in the shell from the first moment, even before the host folder does.
    for (const spec of concealedSpecs(profile)) {
      if (spec.redirectSource === undefined) continue
      const dest = realPathAnywhere(spec.dir)
      if (!paths.includes(dest)) paths.push(dest)
    }
    return { name: profile.name, paths: [...new Set(paths)] }
  })
  const privateServiceDirs = profiles.flatMap(profile =>
    helperOf(profile) !== undefined ? [] : profile.privateServiceDirs?.({ home, env }) ?? [],
  )
  return {
    ...policy, viewAliases, agentState, concealedDirs: concealedDirs.map(({ dir, writable, entries }) => ({ dir, writable, entries })), redirectedDirs, privateServiceDirs,
    ...(lockAgentSettings ? { helperSettings: profiles.flatMap(profile => helperOf(profile) ?? []) } : {}),
  }
}

// A grant that is or contains the private HOME/tmp must not become a bind over the private mount; Landlock keeps the rule, the view simply omits the path.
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
