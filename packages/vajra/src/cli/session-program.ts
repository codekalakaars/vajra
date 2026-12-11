import { Command, InvalidArgumentError, Option } from 'commander'
import { parseCount, parseSize } from '../session/guardrails.js'
import { parseLoopbackEndpoint, parsePort, type LoopbackEndpoint } from '../network/forward.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { parseSessionName } from '../activity/name.js'
import { AGENTS, resolveAgents, type AgentName } from '../guard/agents.js'
import { COMPLETION_USAGE } from './completion.js'
import { briefSafe } from './display.js'

/**
 * The session half of the `vajra` command tree: the root command's own options,
 * `vajra run`, the `<agent>` shorthands and the plain shell.
 *
 * This module is kept deliberately light — no command modules, no shell — because
 * `cli/index.ts` builds the session tree for every `run` invocation (one per T3
 * Code turn) and loads the rest only for a command that needs it. The full tree
 * in `program.ts` is this same root plus the other subcommands, built from the
 * pieces here, so the two cannot drift: there is one definition of the session
 * options, the run command and the agent shorthands.
 *
 * The shell module itself is imported by the actions, when a session actually
 * starts, not when the tree is built.
 */

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const known = AGENTS.map(agent => agent.name).join(', ')

export const RUN_USAGE = 'Usage: vajra run [options] -- <command> [args...]'
export const WHY_USAGE = 'Usage: vajra why [--agent <list>] [--network open|restricted] [--json] <path|host:port>'
export const ROOT_USAGE = 'Usage: vajra [options] [command]'

/**
 * Make one command reject what Vajra does not understand instead of printing Commander's own
 * error and exiting 1. `main` prints the message and the usage line, then exits 125 like the
 * other setup refusals. `writeErr` is silenced because Commander would otherwise duplicate the
 * message under its own `error:` label; help and version still go to stdout.
 */
export function strict(command: Command): Command {
  return command.exitOverride().configureOutput({ writeErr: () => {} })
}

/** Print a usage error the way every Vajra setup refusal is printed, and set its exit code. The
 * message may echo the caller's own argument, so it is made terminal-safe and bounded here, in
 * the one place every usage error passes through: a control character or a 100 KiB argument in
 * a refusal must not be handed back whole. */
export function usageError(message: string, usage: string): void {
  process.stderr.write(`vajra: ${briefSafe(message)}\n${usage}\n`)
  process.exitCode = 125
}

/**
 * Validate a `--agent` choice before a session starts anything. `resolveAgents` is the same
 * check a launch runs, but a launch runs it after the control page and the no-policy record
 * already exist, so a bad name used to create state on its way to refusing. Checking here, in
 * the parser that read the flag, refuses before either exists.
 */
function agentChoiceOk(choice: string | undefined, usage: string): boolean {
  if (choice === undefined) return true
  try {
    resolveAgents([], choice, false)
    return true
  } catch (error) {
    usageError(error instanceof Error ? error.message : String(error), usage)
    return false
  }
}

export interface CliSessionOptions {
  browser: boolean
  open?: boolean
  verbose?: boolean
  headless?: boolean
  summary?: boolean
  project?: string
  name?: string
  preset?: 'balanced' | 'review'
  /** `--agent <list>`: the agents whose state this session is granted (a name or comma-separated list, `all`, or `none`). */
  agent?: string
  notice?: boolean
  allowHomeProject?: boolean
  allowUnscrubbedGitConfig?: boolean
  learnNetwork?: boolean
  learn?: boolean
  learnWrite?: boolean
  network?: 'open' | 'restricted'
  allowLoopback?: LoopbackEndpoint[]
  allowParentLoopback?: boolean
  stopWithParent?: boolean
  publish?: number[]
  maxProcesses?: number
  maxMemory?: number
  maxCpu?: number
  overloadGrace?: number
  /** Commander sets this to false for `--no-overload-guard`. */
  overloadGuard?: boolean
  maxDisk?: number
  /** `--cgroup-dir <path>`: delegated cgroup2 parent under which this session's kernel limits are enforced. */
  cgroupDir?: string
  /** Commander sets this to false for `--no-cgroup`: kernel limits are off for this run. */
  cgroup?: boolean
  trace?: boolean
  traceExec?: boolean
  traceReads?: boolean
}

/**
 * The session options every entry point shares. They go before the agent name
 * on `vajra <agent>` and before `--` on `vajra run`, exactly like `--no-browser`.
 * `--preset` is validated to its two values here, so anything else is a usage
 * error (125) before anything starts; it is never read from the project or
 * the environment. `--headless` also comes from `VAJRA_HEADLESS=1` (shell.ts).
 */
export function addSessionOptions<T extends Command>(command: T): T {
  return command
    .option('--verbose', 'Print the detailed startup lines instead of one quiet status line')
    .option('--headless', 'No control page or browser, no restart loop; one status line on stderr, and the command runs once')
    .option('--summary', 'Print the short session-end summary (files changed, hosts refused) even when headless; interactive runs print it by default')
    .option('--project <path>', 'Project root instead of the current directory')
    .addOption(new Option('--name <label>', 'Name this session (1 to 40 printable characters): shown in status, the activity record and the shell prompt, and accepted by stop and activity show in place of the id; without it the name is derived as <agent-or-shell>@<project folder>').argParser((value: string) => {
      try { return parseSessionName(value) } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--preset <name>', 'In-memory policy when the project has no .vajra.json: balanced (the vajra init proposal; the default with no .vajra.json) or review (read-only)').choices(['balanced', 'review']))
    .option('--no-notice', 'Do not install the per-agent launcher shims; the agent argv is exactly what was passed')
    .addOption(new Option('--network <mode>', 'This run only: open (no network restriction) or restricted (the default: only the agent\'s model API and the registries of what the project uses)').choices(['open', 'restricted']))
    .addOption(new Option('--allow-loopback <port>', 'Restricted network: let the shell reach this port on the host\'s 127.0.0.1, or [::1]:<port> for the host\'s ::1 (repeatable)').argParser((value: string, previous: LoopbackEndpoint[] = []) => {
      try { return [...previous, parseLoopbackEndpoint(value, '--allow-loopback')] } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .option('--allow-parent-loopback', 'Restricted network: also let the shell reach the loopback ports (127.0.0.1 and ::1, in the family each was found on) the program that started Vajra listens on (for example T3 Code\'s MCP endpoint)')
    .option('--stop-with-parent', 'End the session when the program that started Vajra exits, however it exits (implied by --allow-parent-loopback; for a host that owns the session\'s lifetime)')
    .addOption(new Option('--publish <port>', 'Restricted network: let the host reach a server the shell runs on this 127.0.0.1 port, at the same port (repeatable)').argParser((value: string, previous: number[] = []) => {
      try { return [...previous, parsePort(value, '--publish')] } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .option('--learn-network', 'Record which hosts the program uses: every host on port 443 is allowed through the proxy and listed at the end, so you can build a restricted allowlist')
    .option('--learn', 'File learning run: run confined exactly as usual (nothing is loosened), record the file paths the command tried to use outside the current rights, and print proposed .vajra.json rights with their evidence at the end. Secret-looking paths are reported touched, never proposed. Nothing is written unless --learn-write or a yes answer at a terminal')
    .option('--learn-write', 'With --learn, write the proposed rights to .vajra.json at the end (the previous file is kept in policy history, so vajra undo can revert) instead of only printing them')
    .addOption(new Option('--max-processes <n>', 'Stop the session when its process tree grows past n processes (0 turns the process limit, polling and kernel alike, off)').argParser((value: string) => {
      // `0` is the explicit off switch, as for `--max-disk 0`: `parseCount` refuses it everywhere else.
      if (/^0\s*$/.test(value.trim())) return 0
      try { return parseCount(value, '--max-processes') } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--max-disk <size>', 'Stop the session when it has written more than this much (for example 2G) under the project and its tool cache; 0 turns the default-on disk cap off').argParser((value: string) => {
      // `0` is the explicit off switch: `parseSize` refuses it as a size everywhere else, so it is
      // read here, the one flag whose zero means "no cap" rather than "a cap of nothing".
      if (/^0\s*b?$/i.test(value.trim())) return 0
      try { return parseSize(value) } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--max-memory <size>', 'Warn, then stop the heaviest branch (and finally the session) when the session\'s memory stays past this size (for example 4G) for the overload grace period').argParser((value: string) => {
      try { return parseSize(value) } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--max-cpu <cores>', 'Warn, then stop the heaviest branch (and finally the session) when the session uses more than this many cores for the overload grace period').argParser((value: string) => {
      const cores = Number(value)
      if (!Number.isFinite(cores) || cores <= 0) throw new InvalidArgumentError('--max-cpu must be a positive number of cores, such as 2 or 1.5')
      return cores
    }))
    .addOption(new Option('--overload-grace <seconds>', 'How long an overload must last before Vajra stops what causes it (default 60)').argParser((value: string) => {
      const seconds = Number(value)
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new InvalidArgumentError('--overload-grace must be a whole number of seconds from 1 to 3600')
      return seconds
    }))
    .option('--no-overload-guard', 'Turn off overload protection (on by default: it warns when the machine is overloaded and stops what causes it if it lasts)')
    .option('--cgroup-dir <path>', 'Enforce this session\'s --max-processes, --max-memory and --max-cpu limits with cgroup2 under this delegated parent directory (a writable slice whose subtree_control enables the controllers those limits need; `vajra doctor` reports what this machine offers); refuses to start (125) if they cannot be applied. The polling guards still apply, and disk growth has no cgroup equivalent')
    .option('--no-cgroup', 'Turn off automatic kernel (cgroup2) limits for this run: no session cgroup is created and the polling guards are the only bound (cannot be combined with --cgroup-dir)')
    .option('--trace', 'Record which commands the session runs and which files it writes, so settings can be tuned from what the agent really did (off by default: each file write costs about 0.2 ms; denied attempts are marked with the deciding rule)')
    .option('--no-trace', 'Do not record commands or file operations: turn off the recording an interactive session does by default')
    .option('--trace-exec', 'Record only which commands the session runs (no file operations and no denied-file verdicts); off for headless runs unless asked')
    .option('--trace-reads', 'With --trace, also record files read (much more output; implies --trace)')
    .option('--allow-home-project', 'Allow the project to be the home directory itself (prints a warning)') as T
}

/**
 * `vajra --project X run -- cmd`: session options given on the root before `run` apply to it as well. They used to be
 * parsed and then dropped, so a project path named there was ignored and the command ran in the wrong project. When an
 * option is given both before and after `run`, the one nearer the command wins; an option nobody gave keeps its default.
 */
function withRootOptions(root: Command, command: Command): CliSessionOptions {
  const merged: Record<string, unknown> = { ...root.opts() }
  for (const [key, value] of Object.entries(command.opts())) {
    if (command.getOptionValueSource(key) === 'cli' || root.getOptionValueSource(key) !== 'cli') merged[key] = value
  }
  return merged as unknown as CliSessionOptions
}

export function sessionOptions(options: CliSessionOptions) {
  return {
    browser: options.browser,
    ...(options.open ? { open: true } : {}),
    ...(options.verbose ? { verbose: true } : {}),
    ...(options.headless ? { headless: true } : {}),
    ...(options.summary ? { summary: true } : {}),
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.preset !== undefined ? { preset: options.preset } : {}),
    ...(options.agent !== undefined ? { agent: options.agent } : {}),
    ...(options.notice === false ? { noNotice: true } : {}),
    ...(options.allowHomeProject ? { allowHomeProject: true } : {}),
    ...(options.learnNetwork ? { learnNetwork: true } : {}),
    ...(options.learn ? { learn: true } : {}),
    ...(options.learnWrite ? { learnWrite: true } : {}),
    ...(options.network !== undefined ? { networkMode: options.network } : {}),
    ...(options.allowLoopback !== undefined && options.allowLoopback.length > 0 ? { loopbackPorts: options.allowLoopback } : {}),
    ...(options.allowParentLoopback ? { parentLoopback: true } : {}),
    ...(options.stopWithParent ? { stopWithParent: true } : {}),
    ...(options.publish !== undefined && options.publish.length > 0 ? { publishPorts: options.publish } : {}),
    ...(options.maxProcesses !== undefined || options.maxDisk !== undefined ? { limits: { ...(options.maxProcesses !== undefined ? { maxProcesses: options.maxProcesses } : {}), ...(options.maxDisk !== undefined ? { maxDiskBytes: options.maxDisk } : {}) } } : {}),
    ...(options.overloadGuard === false || options.maxMemory !== undefined || options.maxCpu !== undefined || options.overloadGrace !== undefined
      // Only `--no-overload-guard` names `enabled` (there is no positive flag): a limit flag must not
      // silently override an `enabled: false` from the configuration, so `enabled` is present only when set.
      ? { overload: { ...(options.overloadGuard === false ? { enabled: false } : {}), limits: { ...(options.maxMemory !== undefined ? { maxMemoryBytes: options.maxMemory } : {}), ...(options.maxCpu !== undefined ? { maxCpuCores: options.maxCpu } : {}), ...(options.overloadGrace !== undefined ? { graceMs: options.overloadGrace * 1000 } : {}) } } }
      : {}),
    ...(options.trace !== undefined ? { trace: options.trace } : {}),
    ...(options.traceExec ? { traceExecOnly: true } : {}),
    ...(options.traceReads ? { traceReads: true } : {}),
    ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}),
    ...(options.cgroupDir !== undefined ? { cgroupDir: options.cgroupDir } : {}),
    // Only `--no-cgroup` names the mode (there is no positive flag): without it the automatic
    // discovery runs, and a `--cgroup-dir` makes it explicit and strict. Both together are
    // refused in shell.ts (125).
    ...(options.cgroup === false ? { cgroupMode: 'off' as const } : {}),
  }
}

/** Every command's usage line, keyed by its command words. One table, so a failure under
 * `vajra config set` says so instead of always blaming the root command. The lines mirror
 * each command's own `Usage:` text (and `manpage` renders the same tree). */
const USAGES: Readonly<Record<string, string>> = {
  run: RUN_USAGE,
  why: WHY_USAGE,
  completion: COMPLETION_USAGE,
  init: 'Usage: vajra init [--yes] [--print] [--force] [--git <mode>] [--create-output-dirs]',
  doctor: 'Usage: vajra doctor [--fix] [--json]',
  config: 'Usage: vajra config <path|show|validate|set|unset> [options]',
  'config path': 'Usage: vajra config path',
  'config show': 'Usage: vajra config show [--agent <name>]',
  'config validate': 'Usage: vajra config validate',
  'config set': 'Usage: vajra config set <section> <key> <value>',
  'config unset': 'Usage: vajra config unset <section> <key> [value]',
  wrappers: 'Usage: vajra wrappers <install|check|remove|print> [options]',
  'wrappers install': 'Usage: vajra wrappers install [--dir <path>] [--agent <name>] [--force]',
  'wrappers check': 'Usage: vajra wrappers check [--dir <path>]',
  'wrappers remove': 'Usage: vajra wrappers remove [--dir <path>]',
  'wrappers print': 'Usage: vajra wrappers print [--dir <path>]',
  activity: 'Usage: vajra activity [list | show [id|last] | suggest [id|last] | tail [id|last] | export <id|last> [--format md|json] [--output <file>] [--force] | prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]]',
  'activity list': 'Usage: vajra activity list',
  'activity show': 'Usage: vajra activity show [session] [--json]',
  'activity suggest': 'Usage: vajra activity suggest [session]',
  'activity tail': 'Usage: vajra activity tail [session]',
  'activity export': 'Usage: vajra activity export <session> [--format md|json] [--output <file>] [--force]',
  'activity prune': 'Usage: vajra activity prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]',
  bugreport: 'Usage: vajra bugreport [--session <session>] [--output <file>] [--json]',
  status: 'Usage: vajra status [--json]',
  stop: 'Usage: vajra stop <session|all> [--force]',
  restart: 'Usage: vajra restart [session]',
  undo: 'Usage: vajra undo [--list] [--steps <n>] [--yes]',
  ui: 'Usage: vajra ui [--port <n>] [--open] [--new] [--stop]',
  'opencode-broker': 'Usage: vajra opencode-broker [--listen <host:port>] [--root <dir>] [--idle-timeout <seconds>] [--allow-loopback <port>] [--password-env <name>]',
  manpage: 'Usage: vajra manpage',
}

/** Options anywhere in the tree that take the following token as their value, so a value
 * is never mistaken for the command word that follows it (`--project x status`). */
const ANY_VALUE_OPTIONS = new Set(['--project', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent', '--dir', '--format', '--output', '--keep', '--older-than', '--max-size', '--steps', '--port', '--listen', '--root', '--idle-timeout', '--password-env', '--git', '--session'])

/** The usage line that belongs to a Commander failure: the named command's own, else the root's. */
export function usageFor(argv: string[]): string {
  const words: string[] = []
  for (let i = 0; i < argv.length && words.length < 2; i += 1) {
    const token = argv[i] as string
    if (token === '--') break
    if (token.startsWith('--')) {
      if (!token.includes('=') && ANY_VALUE_OPTIONS.has(token)) i += 1
      continue
    }
    if (token.startsWith('-')) continue
    words.push(token)
  }
  const [first, second] = words
  if (first !== undefined && second !== undefined && USAGES[`${first} ${second}`] !== undefined) return USAGES[`${first} ${second}`] as string
  if (first !== undefined && USAGES[first] !== undefined) return USAGES[first] as string
  return ROOT_USAGE
}

/** The root command both trees start from: name, version, positionals enabled, root and session options. */
export function baseProgram(): Command {
  const program = strict(new Command())

  program
    .name('vajra')
    .description('Confine a shell so an AI coding agent running inside it cannot go haywire')
    .version(readPackageVersion())
    // The run and agent subcommands pass the command's own flags through untouched.
    .enablePositionalOptions()
    .option('--open', 'Open the control page in a browser (it is not opened automatically)')
    .option('--no-browser', 'Do not open the control page in a browser; the default now, kept for existing scripts')
    .option('--allow-unscrubbed-git-config', 'Show git config unscrubbed (credentials readable inside)')
    .option('--agent <list>', `Plain shell only: which agents' state to grant, as one name or a comma-separated list such as claude,codex, plus all or none (default: the agents installed on this machine, or all when none is detected: ${known}, all, none)`)

  return addSessionOptions(program)
}

/**
 * Add `run`, the agent shorthands and the plain-shell action to a root program.
 * The shell module is imported inside the actions: building the tree (which
 * completion and the tests also do) must not load it.
 */
export function addSessionCommands(program: Command): void {
  program.addCommand(
    strict(addSessionOptions(new Command('run')
      .description('Run one command confined to this project, with only its own agent state')
      .argument('<command...>', 'The command and its arguments. Put them after -- so Vajra options stay Vajra\'s')
      .passThroughOptions()
      .option('--open', 'Open the control page in a browser (it is not opened automatically)')
      .option('--no-browser', 'Do not open the control page in a browser; the default now, kept for existing scripts')
      .option('--allow-unscrubbed-git-config', 'Show git config files to the shell unscrubbed; credentials in them become readable in the shell')
      .option('--agent <list>', `Which agents' state to grant, one name or a comma-separated list such as claude,codex, plus all or none: ${known}, all, none (default: the command's own name, or none)`)
      .addHelpText(
        'after',
        `
  The command inherits stdin, stdout and stderr unchanged, so pipes work and a command with no
  terminal still runs. Vajra writes its own messages to stderr only, so stdout carries exactly
  the command's output. The exit code is the command's own, or:

    125  Vajra could not start (bad option, missing command, no such project, cannot confine here)
    126  the command could not be executed
    127  the command was not found

  An unknown option before -- is a usage error: Vajra does not pass it on.

  Examples:
    vajra run -- make test
    vajra run --agent claude -- claude --model opus
    vajra run --agent claude,codex -- sh -c 'claude --version && codex --version'
    vajra run --agent all -- sh -c 'claude --version && opencode --version'
    vajra run --no-browser --agent none -- sh -c 'ls'

  A named --agent grants only those agents' own directories (a comma-separated list grants
  several). The other agents' state directories do not exist in the view at all. Without
  --agent, a command named claude, opencode or codex is recognised by name; anything
  else, including a shell, gets no agent state. --agent all grants every agent's existing
  state to the command, prints the same cross-agent warning as the plain shell, and creates
  nothing. The plain \`vajra\` shell takes the same --agent list; with none it grants the
  agents installed on this machine (all of them when none is detected).
  `,
      )
      .action(async (command: string[], _own: CliSessionOptions & { agent?: string }, self: Command) => {
        const options = withRootOptions(program, self) as CliSessionOptions & { agent?: string }
        if (!agentChoiceOk(options.agent, RUN_USAGE)) return
        const { runCommand } = await import('./shell.js')
        process.exitCode = await runCommand({ ...sessionOptions(options), command, ...(options.agent !== undefined ? { agent: options.agent } : {}) })
      }),
    )),
  )

  /**
   * `vajra claude` and the other known agents: the same as `vajra run --agent <name> -- <binary> ...`.
   * The agent's own flags pass through unchanged; Vajra's flags, such as `--no-browser`, go before
   * the agent name (`vajra --no-browser claude`).
   */
  function agentCommand(name: AgentName, commandName: string = name): Command {
    const binary = name
    return strict(new Command(commandName)
      .description(`Run ${binary} confined to this project, with only ${name}'s own state`)
      .argument('[args...]', `Arguments for ${binary}, passed through unchanged`)
      .allowUnknownOption(true)
      .passThroughOptions()
      .action(async (args: string[]) => {
        // A root `--agent` before the agent name is validated here too: the shorthand's own
        // agent overrides it, but a bad spelling must not pass silently.
        if (!agentChoiceOk((program.opts() as CliSessionOptions).agent, ROOT_USAGE)) return
        const { runCommand } = await import('./shell.js')
        process.exitCode = await runCommand({ ...sessionOptions(program.opts() as CliSessionOptions), command: [binary, ...args], agent: name })
      }),
    )
  }

  for (const agent of AGENTS) {
    program.addCommand(agentCommand(agent.name))
  }

  program.action(async (options: CliSessionOptions, command: Command) => {
    // A word that is not a subcommand or a known agent is not a command to run: the plain shell
    // takes no operands, so silently opening one would hide a typo.
    if (command.args.length > 0) {
      usageError(`unknown command '${command.args[0]}'`, ROOT_USAGE)
      return
    }
    if (!agentChoiceOk(options.agent, ROOT_USAGE)) return
    const { runProtectedShell } = await import('./shell.js')
    await runProtectedShell(sessionOptions(options))
  })
}

/** The tree for a session invocation: the root, `run`, the agents and the shell — nothing else. */
export function buildSessionProgram(): Command {
  const program = baseProgram()
  addSessionCommands(program)
  return program
}

/** Root options that take the following token as their value (see `addSessionOptions`). */
const VALUE_OPTIONS = new Set(['--project', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent'])

/** Words that start a session rather than name another subcommand. */
const SESSION_WORDS = new Set(['run', ...AGENTS.map(agent => agent.name)])

/**
 * Whether an invocation opens a session (the shell, `run`, or an agent shorthand)
 * rather than naming another subcommand. `cli/index.ts` uses this to build only
 * the session tree for a session — every T3 Code turn is one — and the full tree
 * for anything else. It reads the same root options the parser defines: a value
 * option's value is never mistaken for the command, `--` ends the search (what
 * follows is the root action's operand, which both trees handle identically),
 * and anything it is unsure about (`--help`, an unknown short flag, a word that
 * is no session) goes to the full tree, which answers it exactly as before.
 */
export function isSessionInvocation(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return true
    if (token === '--help' || token === '-h' || token === '--version' || token === '-V') return false
    if (token.startsWith('--')) {
      if (VALUE_OPTIONS.has(token.split('=')[0] as string)) i += 1
      continue
    }
    if (token.startsWith('-')) return false
    return SESSION_WORDS.has(token)
  }
  return true
}

/**
 * The first bare word of an invocation, skipping the root options and their
 * values the way {@link isSessionInvocation} does, or `undefined` when
 * there is none before `--`. `cli/index.ts` uses it to load only the named
 * subcommand's module: a value option's argument is never the command
 * (`--project x status` names `status`), and anything unsure (`--help`
 * first, an unknown flag) is the caller's to route to the full tree.
 */
export function firstCommandWord(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return undefined
    if (token === '--help' || token === '--version') return undefined
    if (token.startsWith('--')) {
      if (!token.includes('=') && ANY_VALUE_OPTIONS.has(token)) i += 1
      continue
    }
    if (token.startsWith('-')) {
      if (token === '--help' || token === '-h' || token === '--version' || token === '-V') return undefined
      continue
    }
    return token
  }
  return undefined
}

/**
 * Whether a root print flag (`--version`, `-V`) appears before the command
 * word: the root answers it from the session tree alone, which carries the
 * same version, so the whole command tree need not load to print it.
 * `--version` after a subcommand word is that subcommand's own affair and
 * is not answered here.
 */
export function hasRootVersionFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return false
    if (token === '--version' || token === '-V') return true
    if (token.startsWith('--')) {
      if (!token.includes('=') && ANY_VALUE_OPTIONS.has(token)) i += 1
      continue
    }
    if (token.startsWith('-')) continue
    return false
  }
  return false
}

/**
 * Whether the invocation asks a session command (`run`, an agent shorthand)
 * for its help: `--help` or `-h` after the session word and before `--`.
 * The session tree defines those commands identically to the full tree, so
 * it can answer without loading every other subcommand; a `--help` before
 * the word is the root's help, which lists every command and stays with
 * the full tree.
 */
export function isSessionHelpInvocation(args: readonly string[]): boolean {
  let wordIndex = -1
  let word = ''
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return false
    if (token.startsWith('--')) {
      if (!token.includes('=') && ANY_VALUE_OPTIONS.has(token)) i += 1
      continue
    }
    if (token.startsWith('-')) continue
    wordIndex = i
    word = token
    break
  }
  if (wordIndex < 0 || !SESSION_WORDS.has(word)) return false
  for (let i = wordIndex + 1; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
  }
  return false
}
