import { spawn } from 'node:child_process'
import { constants as signalConstants } from 'node:os'
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  applySandbox,
  applySeccomp,
  closeFd,
  markFdsCloexec,
  createSandboxConfig,
  installTraceFilter,
} from '@codekalakaars/vajra-sandbox'
import { currentCapabilities, judgeEnforcement } from './enforcement.js'
import { AGENTS, relativeOverrideNotes, resolveAgents, UnknownAgentError } from './agents.js'
import { buildGuardPolicy, type PathProbe } from './policy.js'
import { loadProjectPolicy, POLICY_FILE, PolicyFileError, type PolicyChanges, type ProjectPolicy } from './project-policy.js'

/** Exit codes of the guard itself. Anything else is the command's own. */
export const GUARD_EXIT_SETUP = 125

export const KNOWN_AGENTS = AGENTS.map(agent => agent.name)
export const GUARD_EXIT_NOT_EXECUTABLE = 126
export const GUARD_EXIT_NOT_FOUND = 127

export interface GuardOptions {
  projectDir: string
  /** The command and its arguments. Empty means the person's own shell. */
  command: string[]
  allowRead: string[]
  allowWrite: string[]
  /** `--agent`: a profile name or comma-separated list, `all`, `none`, or undefined: the interactive shell gets the installed agents, another command its own name or none. */
  agent?: string
  /** Rules given on the command line: `--write`, `--delete` and `--deny-read`, added to the project's policy for this run. */
  policy?: PolicyChanges
  /** Project paths the bubblewrap view hid on purpose, so a rule for one of them is not an error. */
  hiddenByView?: readonly string[]
  /** Directories on PATH that hold launchers which start the real program, such as the notice launchers. The real program's install directory is looked for past them. */
  launcherDirs?: readonly string[]
  /** Print how to save the rules when there is no `.vajra.json`. The shell says this itself, once, before it starts. */
  explainPolicyFile?: boolean
  /** Print the policy and stop, without confining anything. */
  dryRun: boolean
  quiet: boolean
  write: (line: string) => void
  env?: NodeJS.ProcessEnv
  /** A policy computed by Vajra before bubblewrap built the view. */
  grantPolicy?: import('./policy.js').GuardPolicy
  /**
   * An in-memory project policy (a `--preset`), handed down from the outer
   * process instead of read from `.vajra.json` inside the view. Validated by
   * the same loader as a real file; never written anywhere.
   */
  policyOverride?: unknown
  /**
   * Whether `.vajra.json` existed when the outer process loaded the policy (`false` for an
   * in-memory preset/balanced policy). The create-rules refusal judges the file as it was at
   * that load: a file another session planted afterwards is judged at the next start, and
   * must not refuse this one. Undefined (a direct guard run) keeps the live-disk probe.
   */
  policyFilePresentAtLoad?: boolean
  /** Where the command starts: inside the project. Defaults to the project root. */
  cwd?: string
  /**
   * Headless runs have no terminal to deliver Ctrl-C to the foreground group,
   * so SIGINT is forwarded to the command like SIGTERM and SIGHUP instead of
   * being ignored. The outer process already printed any override notes.
   */
  headless?: boolean
  /** The private temporary directory mounted by the outer view. */
  tmpDir?: string
  /**
   * Called after Landlock and seccomp are applied and before the command is spawned.
   * Restricted networking uses it to print the banner only when every layer is real.
   */
  onSandboxApplied?: () => void
  /**
   * `--trace`: the inherited trace-socket fd (3, passed down through bubblewrap).
   * The observation filter is installed after the deny filter and ships its
   * listener to the outer supervisor; a failure here is one stderr line and an
   * untraced run, never a weaker sandbox.
   */
  trace?: { socketFd: number; traceReads?: boolean; execOnly?: boolean }
}

function probe(path: string): PathProbe | null {
  try {
    const real = realpathSync(path)
    return { real, isDir: statSync(real).isDirectory() }
  } catch {
    return null
  }
}

/** Where a command name leads, looked up the way a shell would. `null` when nothing runnable is found. */
export function findExecutable(name: string, pathValue: string): string | null {
  const candidates = name.includes('/') ? [resolve(name)] : pathValue.split(delimiter).filter(isAbsolute).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // not here
    }
  }
  return null
}

/**
 * Run by a helper process: poll until the guard's process is gone, then delete the
 * private temporary directory. Polling, not an event, because it must also fire
 * when the guard is killed and cannot say goodbye.
 */
const REMOVE_WHEN_GONE = `
const [pid, dir] = process.argv.slice(1)
const gone = () => { try { process.kill(Number(pid), 0); return false } catch (e) { return e.code === 'ESRCH' } }
const timer = setInterval(() => {
  if (!gone()) return
  clearInterval(timer)
  require('node:fs').rmSync(dir, { recursive: true, force: true })
}, 200)
`

/**
 * Run a command confined to a project, and return its exit code.
 *
 * The confinement is applied to this process before the command starts, and a
 * child inherits it and cannot lift it. This process is confined too, so it loads
 * everything it needs before applying and does nothing afterwards but wait,
 * forward signals and delete the temporary directory.
 *
 * It refuses to run where confinement cannot be enforced: a guard that only looks
 * like a guard is worse than none.
 */
export async function runGuarded(options: GuardOptions): Promise<number> {
  const { write } = options
  const env = options.env ?? process.env
  const project = probe(resolve(options.projectDir))
  if (!project?.isDir) {
    write(`vajra: project directory does not exist: ${options.projectDir}`)
    return GUARD_EXIT_SETUP
  }

  let projectPolicy: ProjectPolicy
  try {
    projectPolicy = loadProjectPolicy(project.real, options.policy, new Set(options.hiddenByView ?? []), options.policyOverride)
  } catch (err) {
    if (!(err instanceof PolicyFileError)) throw err
    write(`vajra: ${err.message}`)
    return GUARD_EXIT_SETUP
  }

  // Landlock gives a create folder write over everything beneath it; what keeps the names that already exist
  // unchanged is the view, which mounts them read-only. Without it the grant would be real, so refuse. The policy
  // file is the one name that must never be changeable, so it is the check. The outer process reports whether
  // the file was there when it loaded the policy: absent then, a file a sibling session planted since is
  // judged at the next start (it was never loaded here), and must not refuse this start; the live probe below
  // would otherwise see that new file — writable here under the root create grant — and refuse a session that
  // is running in the view exactly as it should.
  if (projectPolicy.create.length > 0 && !options.dryRun && options.policyFilePresentAtLoad !== false && policyFileWritable(project.real)) {
    write(`vajra: ${POLICY_FILE} has "create" rules, which need the shell's read-only view of the existing files, and this command is not running in it. Start it with \`vajra\``)
    return GUARD_EXIT_SETUP
  }

  if (projectPolicy.git === 'commit' && !options.dryRun) {
    const writable = writableGitExecutionPaths(project.real)
    if (writable) {
      write(`vajra: the read-only view of the git metadata is missing at ${writable}; commit mode refuses to run outside it. Start the shell with \`vajra\`.`)
      return GUARD_EXIT_SETUP
    }
  }

  // The outer process already refused a kernel that enforces only part of Landlock; this is the same
  // check again where the rules are applied, because the guard is also run on its own by the tests and
  // must never apply a weaker sandbox without saying so.
  const verdict = judgeEnforcement(currentCapabilities(env), env)
  if (!verdict.allowed) {
    write(`vajra: ${verdict.message}`)
    return GUARD_EXIT_SETUP
  }
  // A Vajra session (VAJRA=1, set by the outer process) was already told, before anything started.
  if (verdict.degraded && env.VAJRA !== '1') write(`vajra: warning: ${verdict.message}`)

  const command = options.command.length > 0 ? options.command : [env.SHELL || '/bin/sh']
  const pathValue = env.PATH ?? ''
  // A launcher in front of an agent would otherwise be taken for the agent, and its install directory, where
  // the real program and the files it loads live, would never be granted.
  const launchers = new Set(options.launcherDirs ?? [])
  const realPathValue = pathValue.split(delimiter).filter(dir => !launchers.has(dir)).join(delimiter)
  const executable = findExecutable(command[0] as string, pathValue)
  if (!executable) {
    write(`vajra: command not found: ${command[0]}`)
    return GUARD_EXIT_NOT_FOUND
  }

  let profiles: ReturnType<typeof resolveAgents>
  try {
    // As in shell-policy.ts: installed-agent detection looks past this session's launchers.
    profiles = resolveAgents(command, options.agent, options.command.length === 0, { env: { ...env, PATH: realPathValue }, home: env.HOME ?? homedir(), projectRoot: project.real })
  } catch (err) {
    if (!(err instanceof UnknownAgentError)) throw err
    write(`vajra: ${err.message}`)
    return GUARD_EXIT_SETUP
  }
  const home = env.HOME ?? homedir()
  // Name an override that was ignored before the command starts, but only for a profile this
  // run resolved: a relative path quietly becoming a different directory is a surprise.
  const resolvedAgents = new Set(profiles.map(profile => profile.name))
  // In headless mode the outer process already printed these as the warnings
  // it keeps; printing them again here would double every line.
  for (const note of options.headless ? [] : relativeOverrideNotes(env)) {
    if (resolvedAgents.has(note.agent)) write(note.message)
  }

  const tmpDir = options.tmpDir ?? (options.dryRun ? join(tmpdir(), 'vajra-guard-XXXXXX') : realpathSync(mkdtempSync(join(tmpdir(), 'vajra-guard-'))))
  // Removing a directory needs write access to its parent, which is the shared /tmp
  // and is denied once confined. Until then this process can do it itself.
  let confined = false
  const cleanup = (): void => {
    if (!options.dryRun && !confined) rmSync(tmpDir, { recursive: true, force: true })
  }

  try {
    const policy = options.grantPolicy ?? buildGuardPolicy({
      projectDir: project.real,
      home,
      agents: profiles.map(profile => ({ name: profile.name, read: profile.read({ home, env }), write: profile.write({ home, env }), ...(profile.note ? { note: profile.note } : {}) })),
      path: pathValue,
      tmpDir,
      commandDir: dirname(realpathSync(findExecutable(command[0] as string, realPathValue) ?? executable)),
      agentCommandDirs: profiles.flatMap(profile => profile.commands)
        .map(name => findExecutable(name, realPathValue))
        .filter((found): found is string => found !== null)
        .map(found => dirname(realpathSync(found))),
      allowRead: options.allowRead,
      allowWrite: options.allowWrite,
      probe,
    })
    if (!options.quiet || options.dryRun) {
      write(`vajra: ${command.join(' ')}`)
      for (const line of policy.summary) write(`  ${line}`)
      for (const line of projectPolicy.lines) write(`  rights    ${line}`)
    }
    // Printed even when quiet: a project without the file, or with rules that exist only on this command line,
    // needs the person to save them, or the next run will not have them.
    if (options.explainPolicyFile !== false && (!projectPolicy.fromFile || projectPolicy.changed)) {
      write(projectPolicy.changed
        ? `vajra: these rules are only for this run. To keep them, save this as ${POLICY_FILE} in the project:`
        : `vajra: no ${POLICY_FILE} in the project, so it is read-only. To allow writes, pass --write, --delete or --deny-read; to keep the rules, save this as ${POLICY_FILE}:`)
      for (const line of projectPolicy.json.trimEnd().split('\n')) write(`  ${line}`)
    }
    if (options.dryRun) return 0

    // Started before confining, so it is not confined: it waits for this process to
    // end, however it ends, and removes the temporary directory.
    spawn(process.execPath, ['-e', REMOVE_WHEN_GONE, String(process.pid), tmpDir], { detached: true, stdio: 'ignore' }).unref()
    confined = true

    const config = createSandboxConfig({
      projectDir: project.real,
      readExecutePaths: policy.readExecute,
      readWritePaths: policy.readWrite,
    })
    const applied = applySandbox({
      projectDir: config.projectDir,
      readExecutePaths: [...config.readExecutePaths],
      readWritePaths: [...config.readWritePaths],
      permissions: projectPolicy.kernel,
    })
    if (!applied.enforced) {
      write('vajra: the sandbox was not enforced; refusing to run the command')
      return GUARD_EXIT_SETUP
    }
    for (const warning of applied.warnings) write(`vajra: warning: ${warning}`)
    // After Landlock, so the filter closes what Landlock leaves open: ptrace, io_uring, new namespaces.
    applySeccomp()
    if (options.trace !== undefined) {
      try {
        installTraceFilter(options.trace.socketFd, options.trace.traceReads ?? false, options.trace.execOnly ?? false)
      } catch (error) {
        // Observation only: a trace that cannot start costs one line, and the
        // deny filter above is untouched either way (ERRNO outranks USER_NOTIF).
        write(`vajra: tracing could not start (${error instanceof Error ? error.message : String(error)}); continuing without tracing`)
      }
      // Ours either way: the confined command must never inherit this socket.
      closeFd(options.trace.socketFd)
    }
    // The command gets stdin, stdout and stderr and nothing else the launcher happened to leave open: an open
    // descriptor keeps its access whatever the layers above say, so it must not be inherited.
    const unmarked = markFdsCloexec()
    if (unmarked > 0) write(`vajra: warning: ${unmarked} inherited file descriptor${unmarked === 1 ? '' : 's'} could not be closed for the command`)
    options.onSandboxApplied?.()

    return await new Promise<number>(done => {
      // The test-only trace-failure simulation is for this guard process, not evidence for the command.
      const { VAJRA_TEST_TRACE_FAIL: _traceFailSimulated, ...spawnEnv } = env
      const child = spawn(executable, command.slice(1), {
        cwd: options.cwd ?? project.real,
        stdio: 'inherit',
        env: { ...spawnEnv, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, VAJRA_GUARD: project.real },
      })
      // The terminal sends Ctrl-C to the whole foreground group, so the command gets
      // it itself; the guard must outlive it to report how it ended and clean up.
      // Headless has no terminal group, so SIGINT is forwarded instead of ignored.
      const ignored: readonly NodeJS.Signals[] = options.headless ? ['SIGQUIT'] : ['SIGINT', 'SIGQUIT']
      for (const signal of ignored) process.on(signal, () => {})
      const forwarded: readonly NodeJS.Signals[] = options.headless ? ['SIGTERM', 'SIGHUP', 'SIGINT'] : ['SIGTERM', 'SIGHUP']
      for (const signal of forwarded) process.on(signal, () => child.kill(signal))
      child.on('error', err => {
        write(`vajra: could not start ${command[0]}: ${err.message}`)
        done(GUARD_EXIT_NOT_EXECUTABLE)
      })
      child.on('exit', (code, signal) => {
        const number = signal ? (signalConstants.signals[signal] ?? 0) : 0
        done(code ?? 128 + number)
      })
    })
  } catch (err) {
    write(`vajra: ${err instanceof Error ? err.message : String(err)}`)
    return GUARD_EXIT_SETUP
  } finally {
    cleanup()
  }
}

function policyFileWritable(projectReal: string): boolean {
  try {
    accessSync(join(projectReal, POLICY_FILE), constants.W_OK)
    return true
  } catch {
    return false
  }
}

// Commit mode's .git grant is safe only when the view has pinned Git's config and hooks first.
function writableGitExecutionPaths(projectReal: string): string | null {
  const gitDirs = new Set<string>()
  const inspect = (path: string): void => {
    try {
      const info = statSync(path)
      if (info.isDirectory() && existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'))) gitDirs.add(path)
    } catch { /* absent */ }
  }
  inspect(join(projectReal, '.git'))
  const scan = (dir: string): void => {
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        let info
        try { info = lstatSync(path) } catch { continue }
        if (info.isSymbolicLink() || !info.isDirectory()) continue
        inspect(path)
        scan(path)
      }
    } catch { /* absent */ }
  }
  scan(join(projectReal, '.git', 'modules'))
  const walk = (dir: string, depth = 0): void => {
    if (depth > 16) return
    try {
      for (const name of readdirSync(dir)) {
        if (name === '.git') {
          const pointer = join(dir, name)
          try {
            if (lstatSync(pointer).isFile()) {
              const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(pointer, 'utf8'))
              if (match) inspect(resolve(dir, match[1] as string))
            }
          } catch { /* malformed pointer */ }
        } else if (name !== 'node_modules' && name !== 'target') {
          const path = join(dir, name)
          try { if (lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink()) walk(path, depth + 1) } catch { /* raced */ }
        }
      }
    } catch { /* unreadable */ }
  }
  walk(projectReal)
  for (const gitDir of [...gitDirs]) scan(join(gitDir, 'modules'))
  for (const gitDir of gitDirs) {
    for (const name of ['config', 'hooks']) {
      const path = join(gitDir, name)
      try { accessSync(path, constants.W_OK); return path } catch { /* view denies writes */ }
    }
  }
  return null
}
