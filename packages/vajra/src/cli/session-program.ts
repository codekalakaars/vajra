import { Command, InvalidArgumentError, Option } from 'commander'
import { parseCommandsPolicy, type CommandsPolicy } from '../guard/command-policy.js'
import { parseCount, parseSize } from '../session/guardrails.js'
import { parseLoopbackEndpoint, parsePort, type LoopbackEndpoint } from '../network/forward.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeSync, readFileSync, statSync } from 'node:fs'
import type { SessionGrants } from '../session/permissions-db.js'
import { parseSessionName } from '../activity/name.js'
import { AGENTS, resolveAgents, type AgentName } from '../guard/agents.js'
import { COMPLETION_USAGE } from './completion.js'
import { briefSafe } from './display.js'
import { printWrapped } from './format.js'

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
export const WHY_USAGE = 'Usage: vajra why [--session <session>] [--project <dir>] [--op <operation>] [--agent <list>] [--network open|restricted] [--json] <path|host:port>'
export const ROOT_USAGE = 'Usage: vajra [options] [command]'

export function strict(command: Command): Command {
  return command.exitOverride().configureOutput({ writeErr: () => {} })
}

export function usageError(message: string, usage: string): void {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
  printWrapped(usage, process.stderr, { indent: '' })
  process.exitCode = 125
}

// --policy replaces the in-memory preset, so naming both is a contradiction to refuse, not a precedence to guess.
function sessionChoicesOk(options: CliSessionOptions, usage: string): boolean {
  if (options.policy !== undefined && options.preset !== undefined) {
    usageError('--policy and --preset cannot be used together: --policy replaces the in-memory preset', usage)
    return false
  }
  if (options.policy !== undefined && options.policy.trim() === '') {
    usageError('--policy needs a file path, not an empty string', usage)
    return false
  }
  return agentChoiceOk(options.agent, usage)
}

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
  allowWrite?: string[]
  allowEdit?: string[]
  blockCommand?: string[]
  allowCommand?: string[]
  allowDelete?: string[]
  denyRead?: string[]
  permissionsFrom?: string
  policy?: string
  browser: boolean
  open?: boolean
  verbose?: boolean
  headless?: boolean
  summary?: boolean
  project?: string
  name?: string
  preset?: 'balanced' | 'review'
  agent?: string
  notice?: boolean
  allowHomeProject?: boolean
  allowUnscrubbedGitConfig?: boolean
  git?: string
  learnNetwork?: boolean
  learn?: boolean
  learnWrite?: boolean
  network?: 'open' | 'restricted'
  allowLoopback?: LoopbackEndpoint[]
  allowParentLoopback?: boolean
  stopWithParent?: boolean
  configGrants?: boolean
  lockAgentSettings?: boolean
  agentApart?: boolean
  codexForHelpers?: boolean
  agentLoginFd?: string
  keepOut?: string[]
  keepUnchanged?: string[]
  publish?: number[]
  maxProcesses?: number
  maxMemory?: number
  maxCpu?: number
  overloadGrace?: number
  overloadGuard?: boolean
  maxDisk?: number
  cgroupDir?: string
  cgroup?: boolean
  trace?: boolean
  traceExec?: boolean
  traceReads?: boolean
  clipboardImages?: boolean
  delegate?: string
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

// Read and closed at once, so that nothing the session starts inherits it.
function readInheritedText(value: string): string {
  const fd = /^\d{1,4}$/.test(value) ? Number(value) : 0
  if (fd < 3) throw new InvalidArgumentError('expected the number of an open file, 3 or higher')
  try {
    return readFileSync(fd, 'utf-8')
  } catch {
    throw new InvalidArgumentError('that open file cannot be read')
  } finally {
    try { closeSync(fd) } catch { /* it was not open */ }
  }
}

export function addSessionOptions<T extends Command>(command: T): T {
  return command
    .option('--verbose', 'Print the detailed startup lines instead of the quiet status lines')
    .option('--headless', 'No dashboard or browser, no restart loop; a short status summary on stderr, and the command runs once')
    .option('--summary', 'Print the short session-end summary (files changed, hosts refused) even when headless; interactive runs print it by default')
    .option('--project <path>', 'Project root instead of the current directory. Without it the project is the current directory exactly: no folder above it is searched')
    .addOption(new Option('--name <label>', 'Name this session (1 to 40 printable characters): shown in status, the activity record and the shell prompt, and accepted by stop and activity show in place of the id; without it the name is derived as <agent-or-shell>@<project folder>').argParser((value: string) => {
      try { return parseSessionName(value) } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--preset <name>', 'The in-memory policy: balanced (the vajra init proposal; the default) or review (read-only). Nothing is read from or written to the project; cannot be combined with --policy').choices(['balanced', 'review']))
    .option('--policy <file>', 'This run only: use the rights in this saved policy file (for example .vajra.json) instead of the in-memory preset. The file is read once when the session starts, as a regular file (not a link), checked, and applied as given: naming it is your consent, so review it first. A .vajra.json in the project is never read unless you name it here')
    .option('--allow-edit <path>', 'This session only: let the command edit in this project folder with any tool: change, create, replace and delete files there. A single file can be changed, not deleted (repeatable). Short for --allow-write and, for a folder, --allow-delete', collect)
    .option('--allow-write <path>', 'This session only: also let the command write this project path (relative to the project root; repeatable). Recorded with the session\'s permissions', collect)
    .option('--allow-delete <path>', 'This session only: also let the command delete inside this project folder (repeatable)', collect)
    .option('--deny-read <path>', 'This session only: leave this project path out of the shell (repeatable)', collect)
    .option('--block-command <rule>', 'This session only: refuse this command, named as a program ("terraform") or a program and its first words ("npm publish"); repeatable. A program is also refused by its full path; a rule with words is checked by name and stops mistakes, not a determined agent', collect)
    .option('--allow-command <rule>', 'This session only: allow a command a rule blocks, written as the rule is (repeatable). Vajra blocks publishing packages and changing infrastructure unless you allow it', collect)
    .option('--permissions-from <session>', 'Also give the --allow-write, --allow-delete and --deny-read grants an earlier session of this project had (a session id, a session name or "last")')
    .option('--no-notice', 'Do not install the per-agent launcher shims; the agent argv is exactly what was passed')
    .addOption(new Option('--network <mode>', 'This run only: open (no network restriction) or restricted (the default: only the agent\'s model API and the registries of what the project uses)').choices(['open', 'restricted']))
    .addOption(new Option('--git <mode>', 'This run only (the only accepted value is commit): let the command write under .git (add, commit, branch and similar); git configuration, hooks and other protected pieces stay read-only').choices(['commit']))
    .addOption(new Option('--allow-loopback <port>', 'Restricted network: let the shell reach this port on the host\'s 127.0.0.1, or [::1]:<port> for the host\'s ::1 (repeatable)').argParser((value: string, previous: LoopbackEndpoint[] = []) => {
      try { return [...previous, parseLoopbackEndpoint(value, '--allow-loopback')] } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .option('--allow-parent-loopback', 'Restricted network: also let the shell reach the loopback ports (127.0.0.1 and ::1, in the family each was found on) the program that started Vajra listens on (for example an editor or another host program\'s own endpoint)')
    .option('--stop-with-parent', 'End the session when the program that started Vajra exits, however it exits (implied by --allow-parent-loopback; for a host that owns the session\'s lifetime)')
    .addOption(new Option('--publish <port>', 'Restricted network: let the host reach a server the shell runs on this 127.0.0.1 port, at the same port (repeatable)').argParser((value: string, previous: number[] = []) => {
      try { return [...previous, parsePort(value, '--publish')] } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .option('--learn-network', 'Record which hosts the program uses: every host on port 443 is allowed through the proxy and listed at the end, so you can build a restricted allowlist')
    .option('--learn', 'File learning run: run confined exactly as usual (nothing is loosened), record the file paths the command tried to use outside the current rights, and print proposed .vajra.json rights with their evidence at the end. Secret-looking paths are reported touched, never proposed. Nothing is written unless --learn-write or a yes answer at a terminal')
    .option('--learn-write', 'With --learn, write the proposed rights to .vajra.json at the end (the previous file is kept in policy history, so vajra undo can revert) instead of only printing them')
    .addOption(new Option('--max-processes <n>', 'Stop the session when its process tree grows past n processes (0 turns the process limit, polling and kernel alike, off)').argParser((value: string) => {
      if (/^0\s*$/.test(value.trim())) return 0
      try { return parseCount(value, '--max-processes') } catch (error) { throw new InvalidArgumentError(error instanceof Error ? error.message : String(error)) }
    }))
    .addOption(new Option('--max-disk <size>', 'Stop the session when it has written more than this much (for example 2G) under the project and its tool cache; 0 turns the default-on disk cap off').argParser((value: string) => {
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
    .option('--delegate <file>', 'Let Claude, OpenCode or Codex hand tasks to confined helpers, within the limits in this file (`vajra --delegate <file> claude`), whatever is saved in the dashboard. The file is read once, and must be outside the project')
    .addOption(new Option('--no-config-grants', 'Leave out the folders granted in the user configuration (Vajra starts a helper this way)').hideHelp())
    .addOption(new Option('--agent-apart', 'Give the locked agent nothing of its own folders (Vajra starts a helper this way)').hideHelp())
    .addOption(new Option('--codex-for-helpers', 'Let this session have the sign-in kept for Codex helpers as its Codex home (Vajra starts the Codex they share this way)').hideHelp())
    .addOption(new Option('--lock-agent-settings', 'Lock the agent settings (Vajra starts a helper this way)').hideHelp())
    .addOption(new Option('--agent-login-fd <number>', 'Read the login for the locked agent from this open file (Vajra starts a helper this way)').hideHelp().argParser(readInheritedText))
    .addOption(new Option('--keep-unchanged <path>', 'Refuse to start if the session could change this file or folder; repeatable (Vajra starts a helper this way)').hideHelp().argParser((value: string, before: string[] | undefined) => [...(before ?? []), value]))
    .addOption(new Option('--keep-out <path>', 'Refuse to start if the session could reach this folder; repeatable (Vajra starts a helper this way)').hideHelp().argParser((value: string, before: string[] | undefined) => [...(before ?? []), value]))
    .option('--clipboard-images', 'Let this session receive an image you copy (off by default): Ctrl+V in Claude Code, and vajra-paste for other agents. The agent can then read any image you copy while the session runs, even while you are away')
    .option('--no-clipboard-images', 'Do not let this session receive an image you copy, whatever the defaults say')
    .option('--trace-reads', 'With --trace, also record files read (much more output; implies --trace)')
    .option('--allow-home-project', 'Allow the project to be the home directory itself (prints a warning)') as T
}

function withRootOptions(root: Command, command: Command): CliSessionOptions {
  const merged: Record<string, unknown> = { ...root.opts() }
  for (const [key, value] of Object.entries(command.opts())) {
    const typed = command.getOptionValueSource(key) === 'cli'
    const before = merged[key]
    // A repeatable option typed both before and after the subcommand is one list: keeping only the later part would silently drop a --deny-read or --block-command.
    if (typed && root.getOptionValueSource(key) === 'cli' && Array.isArray(before) && Array.isArray(value)) merged[key] = [...before, ...value]
    else if (typed || root.getOptionValueSource(key) !== 'cli') merged[key] = value
  }
  return merged as unknown as CliSessionOptions
}

// --allow-edit is only a shorter way to type the two grants, so what is recorded, reused and checked stays the same. A file takes write alone: delete is a right on its folder.
function pathGrants(options: CliSessionOptions): SessionGrants {
  const edit = options.allowEdit ?? []
  const project = resolve(options.project ?? process.cwd())
  const isFolder = (path: string): boolean => {
    if (path.endsWith('/')) return true
    try { return statSync(resolve(project, path)).isDirectory() } catch { return false }
  }
  const merge = (first: readonly string[], second: readonly string[]): string[] => [...new Set([...first, ...second])]
  return {
    allowWrite: merge(options.allowWrite ?? [], edit),
    allowDelete: merge(options.allowDelete ?? [], edit.filter(isFolder)),
    denyRead: options.denyRead ?? [],
  }
}

// Checked here, before anything starts, so a refused rule names the flag it was typed with.
function commandFlags(block: string[], allow: string[]): CommandsPolicy {
  parseCommandsPolicy({ block }, 'vajra', '--block-command')
  parseCommandsPolicy({ allow }, 'vajra', '--allow-command')
  return parseCommandsPolicy({ block, allow }, 'vajra', '--block-command and --allow-command')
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
    ...(options.allowEdit !== undefined || options.allowWrite !== undefined || options.allowDelete !== undefined || options.denyRead !== undefined
      ? { grants: pathGrants(options) }
      : {}),
    ...(options.blockCommand !== undefined || options.allowCommand !== undefined
      ? { commands: commandFlags(options.blockCommand ?? [], options.allowCommand ?? []) }
      : {}),
    ...(options.permissionsFrom !== undefined ? { permissionsFrom: options.permissionsFrom } : {}),
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.notice === false ? { noNotice: true } : {}),
    ...(options.allowHomeProject ? { allowHomeProject: true } : {}),
    ...(options.learnNetwork ? { learnNetwork: true } : {}),
    ...(options.learn ? { learn: true } : {}),
    ...(options.learnWrite ? { learnWrite: true } : {}),
    ...(options.network !== undefined ? { networkMode: options.network } : {}),
    ...(options.allowLoopback !== undefined && options.allowLoopback.length > 0 ? { loopbackPorts: options.allowLoopback } : {}),
    ...(options.allowParentLoopback ? { parentLoopback: true } : {}),
    ...(options.stopWithParent ? { stopWithParent: true } : {}),
    ...(options.configGrants === false ? { noConfigGrants: true } : {}),
    ...(options.lockAgentSettings === true ? { lockAgentSettings: true } : {}),
    ...(options.agentApart === true ? { agentApart: true } : {}),
    ...(options.codexForHelpers === true ? { codexForHelpers: true } : {}),
    ...(options.agentLoginFd !== undefined ? { agentLogin: options.agentLoginFd } : {}),
    ...(options.keepOut !== undefined ? { keepOut: options.keepOut } : {}),
    ...(options.keepUnchanged !== undefined ? { keepUnchanged: options.keepUnchanged } : {}),
    ...(options.publish !== undefined && options.publish.length > 0 ? { publishPorts: options.publish } : {}),
    ...(options.maxProcesses !== undefined || options.maxDisk !== undefined ? { limits: { ...(options.maxProcesses !== undefined ? { maxProcesses: options.maxProcesses } : {}), ...(options.maxDisk !== undefined ? { maxDiskBytes: options.maxDisk } : {}) } } : {}),
    ...(options.overloadGuard === false || options.maxMemory !== undefined || options.maxCpu !== undefined || options.overloadGrace !== undefined
      ? { overload: { ...(options.overloadGuard === false ? { enabled: false } : {}), limits: { ...(options.maxMemory !== undefined ? { maxMemoryBytes: options.maxMemory } : {}), ...(options.maxCpu !== undefined ? { maxCpuCores: options.maxCpu } : {}), ...(options.overloadGrace !== undefined ? { graceMs: options.overloadGrace * 1000 } : {}) } } }
      : {}),
    ...(options.trace !== undefined ? { trace: options.trace } : {}),
    ...(options.traceExec ? { traceExecOnly: true } : {}),
    ...(options.traceReads ? { traceReads: true } : {}),
    ...(options.clipboardImages !== undefined ? { clipboardImages: options.clipboardImages } : {}),
    ...(options.delegate !== undefined ? { delegate: options.delegate } : {}),
    ...(options.allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {}),
    ...(options.git !== undefined ? { gitMode: 'commit' as const } : {}),
    ...(options.cgroupDir !== undefined ? { cgroupDir: options.cgroupDir } : {}),
    ...(options.cgroup === false ? { cgroupMode: 'off' as const } : {}),
  }
}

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
  settings: 'Usage: vajra settings [list [--project <dir>] [--agent <name>] [--json] | set <setting> <value> [--project <dir> | --global] | clear <setting> [--project <dir> | --global] | history [--project <dir>]]',
  'settings list': 'Usage: vajra settings list [--project <dir>] [--agent <name>] [--json]',
  'settings set': 'Usage: vajra settings set <setting> <value> [--project <dir> | --global]',
  'settings clear': 'Usage: vajra settings clear <setting> [--project <dir> | --global]',
  'settings history': 'Usage: vajra settings history [--project <dir>]',
  activity: 'Usage: vajra activity [list | show [id|last] | suggest [id|last] | tail [id|last] | export <id|last> [--format md|json] [--output <file>] [--force] | prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]]',
  'activity list': 'Usage: vajra activity list',
  'activity show': 'Usage: vajra activity show [session] [--json]',
  'activity suggest': 'Usage: vajra activity suggest [session]',
  'activity tail': 'Usage: vajra activity tail [session]',
  'activity export': 'Usage: vajra activity export <session> [--format md|json] [--output <file>] [--force]',
  'activity prune': 'Usage: vajra activity prune [--keep <n>] [--older-than <days>d] [--max-size <size>] [--dry-run]',
  bugreport: 'Usage: vajra bugreport [--session <session>] [--output <file>] [--json]',
  session: 'Usage: vajra session permissions [id|name|last] [--json]',
  'session permissions': 'Usage: vajra session permissions [id|name|last] [--json]',
  status: 'Usage: vajra status [--json]',
  stop: 'Usage: vajra stop <session|all> [--force]',
  restart: 'Usage: vajra restart [session]',
  undo: 'Usage: vajra undo [--list] [--steps <n>] [--yes]',
  ui: 'Usage: vajra ui [--port <n>] [--open] [--new] [--stop]',
  manpage: 'Usage: vajra manpage',
}

const ANY_VALUE_OPTIONS = new Set(['--project', '--allow-edit', '--allow-write', '--allow-delete', '--deny-read', '--block-command', '--allow-command', '--permissions-from', '--policy', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent', '--format', '--output', '--keep', '--older-than', '--max-size', '--steps', '--port', '--git', '--session', '--op', '--operation'])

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

export function baseProgram(): Command {
  const program = strict(new Command())

  program
    .name('vajra')
    .description('Confine a shell so an AI coding agent running inside it cannot go haywire')
    .version(readPackageVersion())
    .enablePositionalOptions()
    .option('--open', 'Open the dashboard in a browser (start it if needed, even if a tab is already watching; --no-browser still wins, --headless turns it off)')
    .option('--no-browser', 'Open no browser tab: the dashboard still starts, nothing is opened')
    .option('--allow-unscrubbed-git-config', 'Show git config unscrubbed (credentials readable inside)')
    .option('--agent <list>', `Plain shell only: which agents' state to grant, as one name or a comma-separated list such as claude,codex, plus all or none (default: the agents installed on this machine, or all when none is detected: ${known}, all, none)`)

  return addSessionOptions(program)
}

export function addSessionCommands(program: Command): void {
  program.addCommand(
    strict(addSessionOptions(new Command('run')
      .description('Run one command confined to this project, with only its own agent state')
      .argument('<command...>', 'The command and its arguments. Put them after -- so Vajra options stay Vajra\'s')
      .passThroughOptions()
      .option('--open', 'Open the dashboard in a browser (start it if needed, even if a tab is already watching; --no-browser still wins, --headless turns it off)')
      .option('--no-browser', 'Open no browser tab: the dashboard still starts, nothing is opened')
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
    vajra run --git commit -- sh -c 'git add -A && git commit -m x'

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
        if (!sessionChoicesOk(options, RUN_USAGE)) return
        const { runCommand } = await import('./shell.js')
        process.exitCode = await runCommand({ ...sessionOptions(options), command, ...(options.agent !== undefined ? { agent: options.agent } : {}) })
      }),
    )),
  )

  function agentCommand(name: AgentName, commandName: string = name): Command {
    const binary = name
    return strict(new Command(commandName)
      .description(`Run ${binary} confined to this project, with only ${name}'s own state`)
      .argument('[args...]', name === 'opencode' ? 'Arguments for opencode, passed through except that it always runs with its own private server (--standalone is added where accepted) and --server, which would run it on a server outside the sandbox, is refused' : `Arguments for ${binary}, passed through unchanged`)
      .allowUnknownOption(true)
      .passThroughOptions()
      .action(async (args: string[]) => {
        if (!sessionChoicesOk(program.opts() as CliSessionOptions, ROOT_USAGE)) return
        const { runCommand } = await import('./shell.js')
        process.exitCode = await runCommand({ ...sessionOptions(program.opts() as CliSessionOptions), command: [binary, ...args], agent: name, namedAgent: true })
      }),
    )
  }

  for (const agent of AGENTS) {
    program.addCommand(agentCommand(agent.name))
  }

  program.action(async (options: CliSessionOptions, command: Command) => {
    if (command.args.length > 0) {
      usageError(`unknown command '${command.args[0]}'`, ROOT_USAGE)
      return
    }
    if (!sessionChoicesOk(options, ROOT_USAGE)) return
    const { runProtectedShell } = await import('./shell.js')
    await runProtectedShell(sessionOptions(options))
  })
}

export function buildSessionProgram(): Command {
  const program = baseProgram()
  addSessionCommands(program)
  return program
}

const VALUE_OPTIONS = new Set(['--project', '--allow-edit', '--allow-write', '--allow-delete', '--deny-read', '--block-command', '--allow-command', '--permissions-from', '--policy', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent', '--op', '--operation', '--session', '--git'])

const SESSION_WORDS = new Set(['run', ...AGENTS.map(agent => agent.name)])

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

// A value option's argument is never the command (`--project x status` names `status`), so the first bare word is found the same way isSessionInvocation skips options and their values.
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
