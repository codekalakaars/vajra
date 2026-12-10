import { basename } from 'node:path'
import { AGENTS, type AgentName } from '../guard/agents.js'
import { listProcesses, resolveProcessLister, type ProcessInfo, type ProcessListSource } from '../platform/processes.js'

/**
 * When the rules change the shell is restarted, and an agent that was running in it is started
 * again with its own "continue the last session" option, so the person carries on where they were.
 * Each agent keeps its sessions in its own state directory, which the shell can reach, so the
 * restarted agent finds the conversation it had. The restart is rebuilt from the agent's running
 * argv (rebuildResumeCommand) so the options it was started with survive the restart too.
 */

export interface RunningAgent {
  name: AgentName
  /** The agent's process on this machine (not the number it has inside the shell). */
  pid: number
  /**
   * The running agent's real argv, as the platform process list reported it. It carries the
   * options the agent was started with, which a restart must preserve (see rebuildResumeCommand);
   * it is kept here because by restart time nobody else remembers what was typed in the shell.
   */
  argv: string[]
  /** False when argv was split from `ps` text on macOS, so a word may have held spaces. */
  argvExact: boolean
}

/** What to type to carry on the last session. The fallback restart when the running argv cannot be read exactly; rebuildResumeCommand below is the normal path. */
const RESUME: Record<AgentName, string[]> = {
  claude: ['claude', '--continue'],
  opencode: ['opencode', '--continue'],
  codex: ['codex', 'resume', '--last'],
  // `agy --continue` continues the most recent conversation (its --help says so), and
  // the process is the `agy` binary itself, so agentOf finds it by that basename.
  antigravity: ['agy', '--continue'],
}

export function resumeCommand(agent: AgentName): string[] {
  return [...RESUME[agent]]
}

/**
 * Program names that run a script, so the agent's name is the next word. Shell interpreters
 * are included because a wrapper installed as a script has the agent's name as argv[1], and
 * that is the process a restart has to stop and resume.
 */
const LAUNCHERS = new Set(['node', 'bun', 'deno', 'nodejs', 'sh', 'bash', 'dash', 'zsh', 'fish', 'ksh'])

/** Which agent a command line starts, or null. */
export function agentOf(argv: readonly string[]): AgentName | null {
  const first = argv[0] ? basename(argv[0]) : ''
  const named = LAUNCHERS.has(first) && argv[1] ? basename(argv[1]).replace(/\.(m?js|cjs|ts)$/, '') : first
  return AGENTS.find(agent => agent.commands.includes(named))?.name ?? null
}

interface Proc {
  pid: number
  parent: number
  /** Process group, when the platform's list gives one (Linux does; macOS `ps` here does not). */
  group: number | undefined
  /** The foreground process group of the terminal this process is on, when known. */
  foreground: number | undefined
  argv: string[]
  /** The executable name from the platform list, kept for the macOS fallback in findAgent. */
  name: string
  /** False when argv was split from `ps` output on whitespace, so a word may have held spaces. */
  argsExact: boolean
}

function toProc(proc: ProcessInfo): Proc {
  return {
    pid: proc.pid,
    parent: proc.ppid,
    group: proc.pgrp,
    foreground: proc.tpgid,
    argv: proc.args,
    name: proc.name,
    argsExact: proc.argsExact,
  }
}

/**
 * The process table to search: the platform's own list by default, a `/proc`
 * directory when a path is given (the Linux reader, as before), or a fixed
 * table or lister a test supplies. Reading the table goes through the portable
 * module so Linux keeps reading `/proc` and macOS reads `ps` instead.
 */
function processes(source?: ProcessListSource): Proc[] {
  const list = source === undefined ? listProcesses() : resolveProcessLister(source)()
  return list.map(toProc)
}

/** The processes at or below `rootPid`, including the root itself. */
function treeOf(all: Proc[], rootPid: number): Set<number> {
  const below = new Set<number>([rootPid])
  for (let grew = true; grew;) {
    grew = false
    for (const proc of all) {
      if (!below.has(proc.pid) && below.has(proc.parent)) {
        below.add(proc.pid)
        grew = true
      }
    }
  }
  return below
}

/**
 * The agent running at or below `rootPid`, if there is one. When several are running, the one in
 * the terminal's foreground is the one the person is using; otherwise the newest.
 *
 * The root itself counts: `vajra run` starts the agent as the confined main process, not below an
 * interactive shell, and that process is the one to resume.
 */
export function findAgent(rootPid: number, source?: ProcessListSource): RunningAgent | null {
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const found = all
    .filter(proc => below.has(proc.pid))
    .flatMap(proc => {
      // On macOS the words were split from `ps` output, so a path holding a
      // space can break argv[0]; the executable name from `comm` still names
      // the agent then. Linux argv is exact, so this fallback never fires there.
      const name = agentOf(proc.argv) ?? (!proc.argsExact && proc.name !== '' ? agentOf([proc.name]) : null)
      // Foreground needs both numbers; where the platform list has neither,
      // nobody is marked foreground and the newest agent wins, as before.
      const inForeground = proc.group !== undefined && proc.foreground !== undefined && proc.group === proc.foreground
      return name ? [{ name, pid: proc.pid, inForeground }] : []
    })
  const chosen = found.filter(agent => agent.inForeground).at(-1) ?? found.at(-1)
  if (!chosen) return null
  // The chosen process's own argv (not a same-named descendant's, such as a tool the agent spawned):
  // it is the only record of the flags the person started the agent with.
  const proc = all.find(candidate => candidate.pid === chosen.pid)
  return { name: chosen.name, pid: chosen.pid, argv: proc ? [...proc.argv] : [], argvExact: proc?.argsExact ?? false }
}

/**
 * A process at or below `rootPid` that runs `command`, for stopping a directly started command
 * politely when it is not a known agent. argv[0] is compared by basename because the guard starts
 * an absolute path while the person typed a name.
 */
export function findCommand(rootPid: number, command: readonly string[], source?: ProcessListSource): number | null {
  if (command.length === 0) return null
  const wanted = basename(command[0] as string)
  const rest = command.slice(1)
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const matches = (argv: string[]): boolean => {
    if (argv.length === 0) return false
    // The command itself, or a script run by an interpreter whose next word is the command name.
    const candidates = [
      { name: basename(argv[0] as string), args: argv.slice(1) },
      ...(argv[1] === undefined ? [] : [{ name: basename(argv[1]).replace(/\.(m?js|cjs|ts)$/, ''), args: argv.slice(2) }]),
    ]
    return candidates.some(candidate => candidate.name === wanted && candidate.args.length >= rest.length && candidate.args.slice(0, rest.length).every((word, index) => word === rest[index]))
  }
  const found = all
    .filter(proc => below.has(proc.pid) && matches(proc.argv))
    .sort((a, b) => b.pid - a.pid)
  return found[0]?.pid ?? null
}

/**
 * The host pid of the inner guard process (`shell-inner`) below a bubblewrap
 * monitor, or null. Bubblewrap's monitor dies on the signal itself without
 * forwarding it (and its pid-1 reaper takes no signal it has no handler for),
 * so a headless parent that wants its signal to reach the confined command
 * must send it to this process, which forwards it to the command. Its
 * command line is the one descendant whose argv names `shell-inner.js`.
 */
export function findShellInnerPid(rootPid: number, source?: ProcessListSource): number | null {
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const found = all
    // argv[1], not any word: bubblewrap's own argv (and its clone's) also
    // names shell-inner.js, as the command it runs inside the view.
    .filter(proc => below.has(proc.pid) && proc.pid !== rootPid && proc.argv[1]?.endsWith('shell-inner.js'))
    .sort((a, b) => a.pid - b.pid)
  return found[0]?.pid ?? null
}

/** One word of a command, quoted for a POSIX shell. */
export function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/** The shell's own arguments to run `command` first and then stay in a shell, or null for a shell that cannot be told this way. */
export function startWith(shell: string, flags: readonly string[], command: readonly string[]): string[] | null {
  if (!['bash', 'zsh', 'sh', 'dash'].includes(basename(shell))) return null
  const again = [shell, ...flags, '-i'].map(quote).join(' ')
  return [...flags, '-i', '-c', `${command.map(quote).join(' ')}; exec ${again}`]
}

/**
 * Rebuilding the restart command from the running agent's real argv.
 *
 * Only the agent's name and its resume option used to carry over, so starting
 * `claude --model x --permission-mode plan` and then changing a rule brought the agent back
 * bare, in the wrong model and permission mode. The argv is the record of how it was started,
 * so the restart is rebuilt from it: the options below are kept, the resume option is appended
 * (for Codex, after its `resume` subcommand), and everything else is dropped.
 *
 * The keep lists are allowlists, per agent, from what each agent's own `--help` says (checked
 * on the development machine against claude, codex `--help` and `codex resume --help`, opencode
 * `--help` and `opencode run --help`, and `agy --help`). An allowlist rather than a denylist,
 * because a flag this build has not read about may be one-shot, mode-changing, or carry a
 * value that must not be repeated; such a flag is dropped and named on the restart line. The
 * one exception is agy's `--gemini-dir`: it is not in `agy --help`, but T3 Code's launcher
 * passes it (see guard/agents.ts), and it is a plain directory choice like `--add-dir`.
 *
 * Never repeated, whatever the allowlist says:
 *  - a prompt: a positional prompt, a `-p`/`--print` prompt, an opencode `--prompt` value, or
 *    an image attached to the first prompt. Re-sending it would run the prompt again.
 *  - a one-shot resume selector (`--resume <id>`, `--session <id>`, Codex's `resume <id>`):
 *    replaced by the agent's own continue/last option, which carries on the same conversation.
 *  - a secret-looking flag or value: dropped, and named without its value, so a credential on
 *    a command line is neither passed on nor printed where it could be logged or shoulder-surfed.
 *  - Vajra's own sandbox notice, which the per-session launchers inject (Claude's
 *    `--append-system-prompt`, Codex's `-c developer_instructions=…`): the new session's launcher
 *    injects the notice for the new rules, so carrying the old one would keep the old rules'
 *    text and stop the new one being added. It is recognised by the notice's own heading.
 *
 * Positionals are all dropped: for these agents a positional is a prompt, a session id, a
 * directory (the shell is already in it), or a subcommand word such as Codex's `exec` or
 * OpenCode's `run`. Keeping any of them would restart a different, one-shot operation instead
 * of continuing the conversation. Their values are never reported, because a prompt is the
 * person's words and the restart line goes to a terminal and possibly a log.
 */

type FlagKind =
  /** Keep the flag and its one value. */
  | 'keep-value'
  /** Keep the flag alone. */
  | 'keep-bool'
  /** Keep the flag and every following non-flag word (claude's `--add-dir <directories...>`). */
  | 'keep-variadic'
  /** Consume the value but say nothing: it is replaced by the resume option or was the prompt. */
  | 'replace-value'
  /** Say nothing: replaced by the resume option, or a mode (`-p`) the prompt-drop already undoes. */
  | 'replace-bool'
  /** Drop the flag and its value, and name the flag on the restart line. */
  | 'drop-value'
  /** Drop the flag, and name it on the restart line. */
  | 'drop-bool'
  /** Drop the flag and its following non-flag words, and name it. */
  | 'drop-variadic'

interface RestartSpec {
  /** Words before the kept options; for Codex the `resume` subcommand, whose own `--help` lists the kept flags after it. */
  head: string[]
  /** Words after the kept options: the agent's own way to continue the last session. */
  tail: string[]
  flags: Record<string, FlagKind>
}

const RESTART_SPECS: Record<AgentName, RestartSpec> = {
  claude: {
    head: ['claude'],
    tail: ['--continue'],
    flags: {
      // Session-shaping options claude --help documents: model, permissions, effort,
      // settings and the prompt the session was set up with, tool and plugin choices.
      '--model': 'keep-value',
      '--fallback-model': 'keep-value',
      '--permission-mode': 'keep-value',
      '--effort': 'keep-value',
      '--settings': 'keep-value',
      '--setting-sources': 'keep-value',
      '--system-prompt': 'keep-value',
      '--append-system-prompt': 'keep-value',
      '--agents': 'keep-value',
      '--plugin-dir': 'keep-value',
      '--name': 'keep-value', '-n': 'keep-value',
      '--debug-file': 'keep-value',
      '--add-dir': 'keep-variadic',
      '--mcp-config': 'keep-variadic',
      '--allowedTools': 'keep-variadic', '--allowed-tools': 'keep-variadic',
      '--disallowedTools': 'keep-variadic', '--disallowed-tools': 'keep-variadic',
      '--tools': 'keep-variadic',
      '--verbose': 'keep-bool',
      '--strict-mcp-config': 'keep-bool',
      '--safe-mode': 'keep-bool',
      '--bare': 'keep-bool',
      '--chrome': 'keep-bool', '--no-chrome': 'keep-bool',
      '--ide': 'keep-bool',
      '--ax-screen-reader': 'keep-bool',
      '--disable-slash-commands': 'keep-bool',
      '--exclude-dynamic-system-prompt-sections': 'keep-bool',
      // It only makes bypass available as an option; it does not enable it (claude --help).
      '--allow-dangerously-skip-permissions': 'keep-bool',
      // Replaced by --continue, or undone by dropping the prompt: said nowhere.
      '--continue': 'replace-bool', '-c': 'replace-bool',
      '--print': 'replace-bool', '-p': 'replace-bool',
      '--resume': 'replace-bool', '-r': 'replace-bool',
      '--from-pr': 'replace-bool',
      '--teleport': 'replace-bool',
      '--fork-session': 'replace-bool',
      '--session-id': 'replace-value',
      // Print-mode and one-shot placement options: meaningless without -p, or they would
      // start something other than the foreground conversation being continued.
      '--output-format': 'drop-value',
      '--input-format': 'drop-value',
      '--json-schema': 'drop-value',
      '--max-budget-usd': 'drop-value',
      '--plugin-url': 'drop-value',
      '--remote-control-session-name-prefix': 'drop-value',
      '--betas': 'drop-variadic',
      '--bg': 'drop-bool', '--background': 'drop-bool',
      '--cloud': 'drop-bool',
      '--desktop': 'drop-bool',
      '--worktree': 'drop-bool', '-w': 'drop-bool',
      '--tmux': 'drop-bool',
      '--no-session-persistence': 'drop-bool',
      '--include-hook-events': 'drop-bool',
      '--include-partial-messages': 'drop-bool',
      '--forward-subagent-text': 'drop-bool',
      '--replay-user-messages': 'drop-bool',
      '--allow-account-switch': 'drop-bool',
      '--prompt-suggestions': 'drop-bool',
      '--restricted': 'drop-bool',
      '--dangerously-skip-permissions': 'drop-bool',
    },
  },
  opencode: {
    head: ['opencode'],
    tail: ['--continue'],
    flags: {
      // --model and --agent are documented by `opencode run --help`; --auto and --log-level
      // by the top-level --help. A running argv proves the flag was accepted at start.
      '--model': 'keep-value', '-m': 'keep-value',
      '--agent': 'keep-value',
      '--log-level': 'keep-value',
      '--auto': 'keep-bool',
      '--standalone': 'keep-bool',
      '--print-logs': 'keep-bool',
      '--thinking': 'keep-bool',
      '--continue': 'replace-bool', '-c': 'replace-bool',
      '--fork': 'replace-bool',
      '--session': 'replace-value', '-s': 'replace-value',
      '--prompt': 'replace-value', '-p': 'replace-value',
      // A server URL is a different machine's session, not a choice to repeat blindly.
      '--server': 'drop-value',
      '--file': 'drop-value', '-f': 'drop-value',
      '--title': 'drop-value',
      '--format': 'drop-value',
      '--archived': 'drop-bool',
      '--wizard': 'drop-bool',
    },
  },
  codex: {
    head: ['codex', 'resume'],
    tail: ['--last'],
    flags: {
      // The options `codex --help` and `codex resume --help` both list, so they are valid
      // after the resume subcommand as well as before it.
      '--model': 'keep-value', '-m': 'keep-value',
      '--profile': 'keep-value', '-p': 'keep-value',
      '--sandbox': 'keep-value', '-s': 'keep-value',
      '--ask-for-approval': 'keep-value', '-a': 'keep-value',
      '--cd': 'keep-value', '-C': 'keep-value',
      '--add-dir': 'keep-value',
      '--config': 'keep-value', '-c': 'keep-value',
      '--enable': 'keep-value',
      '--disable': 'keep-value',
      '--local-provider': 'keep-value',
      '--oss': 'keep-bool',
      '--search': 'keep-bool',
      '--no-alt-screen': 'keep-bool',
      '--strict-config': 'keep-bool',
      '--approve-for-me': 'keep-bool',
      '--no-daemon': 'keep-bool',
      // Resume selectors: replaced by resume --last.
      '--last': 'replace-bool',
      '--all': 'replace-bool',
      '--include-non-interactive': 'replace-bool',
      // An image is attached to the initial prompt; re-attaching would send it again.
      '--image': 'drop-variadic', '-i': 'drop-variadic',
      '--env': 'drop-value',
      '--remote': 'drop-value',
      '--cloud': 'drop-bool',
      '--worktree': 'drop-bool',
      '--dangerously-bypass-approvals-and-sandbox': 'drop-bool',
      '--dangerously-bypass-hook-trust': 'drop-bool',
    },
  },
  antigravity: {
    head: ['agy'],
    tail: ['--continue'],
    flags: {
      // From `agy --help`, plus --gemini-dir (above). --mode is its permission mode.
      '--model': 'keep-value',
      '--mode': 'keep-value',
      '--effort': 'keep-value',
      '--agent': 'keep-value',
      '--add-dir': 'keep-value',
      '--settings': 'keep-value',
      '--log-file': 'keep-value',
      '--project': 'keep-value',
      '--gemini-dir': 'keep-value',
      '--sandbox': 'keep-bool',
      '--continue': 'replace-bool', '-c': 'replace-bool',
      '--print': 'replace-bool', '-p': 'replace-bool',
      '--prompt': 'replace-bool',
      '--prompt-interactive': 'replace-bool', '-i': 'replace-bool',
      '--conversation': 'replace-value', '-r': 'replace-value',
      '--resume': 'replace-value',
      '--print-timeout': 'drop-value',
      '--input-format': 'drop-value',
      '--output-format': 'drop-value',
      '--json-schema': 'drop-value',
      '--dangerously-skip-permissions': 'drop-bool',
      '--disable-slash-commands': 'drop-bool',
      '--new-project': 'drop-bool',
      '--remote-agent': 'drop-bool',
      '--remote-control': 'drop-bool',
    },
  },
}

/** A flag whose name says its value is a credential. Checked before the allowlist, so not even a kept flag can smuggle one through. */
const SECRET_FLAG = /(api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret|token|secret|password|passwd|credential|bearer)/i

/**
 * A value that looks like a credential, for the rare kept flag given one inline (a settings
 * JSON, a Codex `-c key=value` override). Provider key shapes plus credential-shaped keys;
 * a false positive only drops that one flag, and says so.
 *
 * A key counts when its NAME holds a credential word (`MY_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `"apiKey"`, `password`), in JSON
 * (`"name": "value"`) or env style (`NAME=value`), unless the value is plainly not a secret (a number, true, false, null:
 * `max_tokens=4096` stays). The word list is wider than the flag list above because here the name is only a hint to the
 * value next to it, and a value nobody can read back is the cost of a wrong guess.
 */
const SECRET_KEY_WORDS = '(?:api[-_]?key|apikey|access[-_]?key|secret|token|passw(?:or)?d|passwd|credential|private[-_]?key|bearer|authorization|auth[-_]?key)'
const SECRET_VALUE = new RegExp(
  '(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|ghs_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\\s+\\S+|Basic\\s+[A-Za-z0-9+/=]{8,}' +
  // Bounded runs on both sides of the credential word: an argv word can be 128 KiB, and an unbounded prefix would make
  // the test quadratic on one long word. The text before the word is not needed to know that the word names a key.
  `|${SECRET_KEY_WORDS}[A-Za-z0-9_.-]{0,64}["']?\\s{0,8}[:=]\\s{0,8}(?!(?:\\d+|true|false|null)(?:["'\\s,}\\]]|$))["']?[^\\s"',}\\]]{3,})`,
  'i',
)

/**
 * A kept value that would switch off the agent's own permission checks or sandbox when it is given back at the restart.
 * `--dangerously-skip-permissions` and Codex's bypass flag are already refused by name; these are the same powers spelled as a
 * value (`--permission-mode bypassPermissions`, `--sandbox danger-full-access`, `-c sandbox_mode="danger-full-access"`, a settings
 * JSON holding either). A restart is rebuilt from a running process's argv, and in a shell that process is whatever the agent
 * named itself, so a mode must not be carried over on its say-so: the developer starts the agent again to choose it again.
 */
const UNSAFE_VALUE = /bypass[-_ ]?permissions|danger[-_ ]?full[-_ ]?access|dangerously|skipDangerousModePermissionPrompt|\byolo\b/i

/** The heading of the notice Vajra's launchers inject, used to tell it from a person's own prompt text. */
const NOTICE_MARKER = 'VAJRA SANDBOX NOTICE'

/** Is this flag token the notice launcher's injection? Only the two agents with such a launcher, and only their injection shapes. */
function isVajraNotice(agent: AgentName, flag: string, value: string | undefined): boolean {
  if (value === undefined || !value.includes(NOTICE_MARKER)) return false
  if (agent === 'claude') return flag === '--append-system-prompt'
  if (agent === 'codex') return (flag === '-c' || flag === '--config') && value.startsWith('developer_instructions=')
  return false
}

/** A Codex `-c key=value` override whose key names a credential (its value is not inspected beyond that). */
function isSecretConfigKey(agent: AgentName, flag: string, value: string | undefined): boolean {
  if (agent !== 'codex' || (flag !== '-c' && flag !== '--config') || value === undefined) return false
  const key = value.split('=', 1)[0] ?? ''
  return SECRET_FLAG.test(key)
}

/** A flag name safe to print: only its name ever is, and capped so a prompt-length word cannot flood the line. */
function reportName(flag: string): string {
  return flag.length > 80 ? `${flag.slice(0, 77)}...` : flag
}

function pushUnique(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item)
}

/**
 * What a restart starts for a known agent, rebuilt from its running argv, plus the flags that
 * were not carried over (names only: for a secret-looking flag, the word "secret" but never
 * its value, and never a positional's text). With `exact` false the argv came from split `ps`
 * text, where a value holding spaces has already been broken into words, so rebuilding could
 * mangle it; the plain resume command is returned instead, as before.
 */
export interface RebuiltRestart {
  command: string[]
  /** Flag names dropped as unknown or known-but-not-carried-over, in the order seen. */
  dropped: string[]
  /** Flag names dropped because they or their value look like a credential. Values are never here. */
  secretDropped: string[]
}

export function rebuildResumeCommand(agent: AgentName, argv: readonly string[], options: { exact?: boolean } = {}): RebuiltRestart {
  const fallback = (): RebuiltRestart => ({ command: resumeCommand(agent), dropped: [], secretDropped: [] })
  if (options.exact === false || argv.length === 0) return fallback()

  const spec = RESTART_SPECS[agent]
  // A launcher process (`node claude.js …`, `bash …/claude …`) has the agent's name as its
  // second word, as agentOf already treats it; the options follow that word.
  const first = basename(argv[0] as string)
  const words = LAUNCHERS.has(first) && argv[1] !== undefined ? argv.slice(2) : argv.slice(1)

  const kept: string[] = []
  const dropped: string[] = []
  const secretDropped: string[] = []

  // The word after index i, when it can be a value: anything present that is not another flag.
  // (An unknown flag's value is only guessed this way; if the guess is wrong the word was a
  // positional, which is dropped anyway, so the guess can never resurrect a prompt.)
  const valueAt = (i: number): string | undefined => {
    const next = words[i + 1]
    return next !== undefined && next !== '--' && !next.startsWith('-') ? next : undefined
  }

  let i = 0
  while (i < words.length) {
    const word = words[i] as string

    // Everything after `--` is positional for these agents: a prompt or a message. Drop it all.
    if (word === '--') break
    // A bare `-` is a positional too (often a prompt read from stdin), and any other
    // non-flag word is a prompt, a session id, a directory or a subcommand: all dropped.
    if (!word.startsWith('-') || word === '-') { i++; continue }

    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      const flag = eq === -1 ? word : word.slice(0, eq)
      const inline = eq === -1 ? undefined : word.slice(eq + 1)
      // Asking for help or the version ends a process; a running agent had neither. Silent.
      if (flag === '--help' || flag === '--version') { i++; continue }
      const kind = spec.flags[flag]

      if (SECRET_FLAG.test(flag)) {
        pushUnique(secretDropped, reportName(flag))
        i += inline === undefined && valueAt(i) !== undefined ? 2 : 1
        continue
      }
      if (kind === undefined) {
        pushUnique(dropped, reportName(flag))
        i += inline === undefined && valueAt(i) !== undefined ? 2 : 1
        continue
      }
      if (kind === 'keep-bool' || kind === 'replace-bool' || kind === 'drop-bool') {
        // `--bare=<value>`: the flag takes no value, so a value glued to it is not an option to repeat, and it may be anything.
        if (kind === 'keep-bool' && inline !== undefined && (SECRET_VALUE.test(inline) || UNSAFE_VALUE.test(inline))) {
          pushUnique(SECRET_VALUE.test(inline) ? secretDropped : dropped, reportName(flag))
        } else if (kind === 'keep-bool') kept.push(word)
        if (kind === 'drop-bool') pushUnique(dropped, reportName(flag))
        i++
        continue
      }
      if (kind === 'keep-variadic' || kind === 'drop-variadic') {
        const values: string[] = []
        let j = i + 1
        if (inline === undefined) {
          while (j < words.length) {
            const next = words[j] as string
            if (next === '--' || next.startsWith('-')) break
            values.push(next)
            j++
          }
        } else {
          values.push(inline)
        }
        if (kind === 'keep-variadic' && values.some(value => SECRET_VALUE.test(value))) pushUnique(secretDropped, reportName(flag))
        else if (kind === 'keep-variadic' && values.some(value => UNSAFE_VALUE.test(value))) pushUnique(dropped, reportName(flag))
        else if (kind === 'keep-variadic') kept.push(word, ...(inline === undefined ? values : []))
        else pushUnique(dropped, reportName(flag))
        i = j
        continue
      }
      // One-value kinds: take the inline value, else the next word (whatever it is; a running
      // agent's argv is well-formed, so a value-taking flag was given one).
      const value = inline ?? words[i + 1]
      const consumed = inline === undefined && value !== undefined ? 2 : 1
      if (value !== undefined && isVajraNotice(agent, flag, value)) { i += consumed; continue }
      if (kind === 'keep-value' && value !== undefined && (SECRET_VALUE.test(value) || isSecretConfigKey(agent, flag, value))) {
        pushUnique(secretDropped, reportName(flag))
      } else if (kind === 'keep-value' && value !== undefined && UNSAFE_VALUE.test(value)) {
        pushUnique(dropped, reportName(flag))
      } else if (kind === 'keep-value') {
        kept.push(word, ...(inline === undefined && value !== undefined ? [value] : []))
      } else if (kind === 'drop-value') {
        pushUnique(dropped, reportName(flag))
      }
      i += consumed
      continue
    }

    // Short flags, possibly bundled (`-cp`): walk the letters. A value-taking letter takes
    // the rest of the token as its value, else the next word; a bool letter stands alone.
    const letters = word.slice(1)
    let consumedNext = false
    for (let at = 0; at < letters.length; at++) {
      const flag = `-${letters[at]}`
      if (flag === '-h' || flag === '-v') continue
      const kind = spec.flags[flag]
      const rest = letters.slice(at + 1)
      if (kind === undefined || SECRET_FLAG.test(flag)) {
        pushUnique(SECRET_FLAG.test(flag) && kind !== undefined ? secretDropped : dropped, reportName(flag))
        // The rest of the token, if any, was this flag's value; it goes with the flag.
        at = letters.length
        continue
      }
      if (kind === 'keep-bool') kept.push(flag)
      else if (kind === 'drop-bool') pushUnique(dropped, reportName(flag))
      if (kind === 'keep-value' || kind === 'replace-value' || kind === 'drop-value' || kind === 'keep-variadic' || kind === 'drop-variadic') {
        const value = rest !== '' ? rest : words[i + 1]
        if (rest === '') consumedNext = value !== undefined
        let values: string[] = value === undefined ? [] : [value]
        if (kind.endsWith('variadic') && rest === '') {
          values = []
          for (let j = i + 1; j < words.length; j++) {
            const item = words[j] as string
            if (item === '--' || item.startsWith('-')) break
            values.push(item)
          }
        }
        if (value !== undefined && isVajraNotice(agent, flag, value)) {
          // Vajra's own injection: consume it and say nothing (see above).
        } else if (kind === 'keep-value' && value !== undefined && (SECRET_VALUE.test(value) || isSecretConfigKey(agent, flag, value))) {
          pushUnique(secretDropped, reportName(flag))
        } else if (kind === 'keep-value' && value !== undefined && UNSAFE_VALUE.test(value)) {
          pushUnique(dropped, reportName(flag))
        } else if (kind === 'keep-value' || kind === 'keep-variadic') {
          if (values.some(item => SECRET_VALUE.test(item))) pushUnique(secretDropped, reportName(flag))
          else if (values.some(item => UNSAFE_VALUE.test(item))) pushUnique(dropped, reportName(flag))
          // An attached value stays attached to its own letter, not to letters bundled before it.
          else kept.push(rest !== '' ? `${flag}${rest}` : flag, ...(rest === '' ? values : []))
        } else if (kind === 'drop-value' || kind === 'drop-variadic') {
          pushUnique(dropped, reportName(flag))
        }
        if (kind.endsWith('variadic') && rest === '') {
          // The variadic letters ate the following words; step past them (the outer loop's
          // own step then moves past this token, so consumedNext must not add another).
          i += values.length
          consumedNext = false
        }
        at = letters.length
      }
    }
    i += consumedNext ? 2 : 1
  }

  return { command: [...spec.head, ...kept, ...spec.tail], dropped, secretDropped }
}


/**
 * Which running process a restart may be rebuilt from, and what it is rebuilt to.
 *
 * `found` is the agent-looking process the tree scan picked. Its name is whatever the process says it is (`exec -a claude`),
 * and a program the shell started can say it is one of the four agents, so it is only trusted where nothing else says what
 * was started:
 *  - a plain shell: the person typed the agent into it, and its running argv is the only record, so it is used (its values
 *    still go through the secret and unsafe-value filters above);
 *  - a direct run of an agent: the command line the person gave Vajra is the record, so the restart is rebuilt from it and
 *    the running process is only the one asked to stop politely, and only when it is the same agent;
 *  - a direct run of anything else (`vajra run -- make test`): the restart is that same command. A process in its tree that
 *    calls itself `claude` does not turn the restart into an agent.
 */
export function planRestart(
  request: { kind: 'shell' } | { kind: 'command'; command: readonly string[] },
  found: RunningAgent | null,
): { agent: RunningAgent | null; rebuilt: RebuiltRestart | null } {
  if (request.kind === 'shell') {
    return { agent: found, rebuilt: found === null ? null : rebuildResumeCommand(found.name, found.argv, { exact: found.argvExact }) }
  }
  const known = agentOf(request.command)
  if (known === null) return { agent: null, rebuilt: null }
  return { agent: found !== null && found.name === known ? found : null, rebuilt: rebuildResumeCommand(known, request.command) }
}
