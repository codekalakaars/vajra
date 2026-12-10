import { basename } from 'node:path'
import { AGENTS, type AgentName } from '../guard/agents.js'
import { listProcesses, resolveProcessLister, type ProcessInfo, type ProcessListSource } from '../platform/processes.js'

/**
 * When the rules change the shell is restarted, and an agent that was running in it is started
 * again with its own "continue the last session" option, so the person carries on where they were.
 * Each agent keeps its sessions in its own state directory, which the shell can reach, so the
 * restarted agent finds the conversation it had.
 */

export interface RunningAgent {
  name: AgentName
  /** The agent's process on this machine (not the number it has inside the shell). */
  pid: number
}

/** What to type to carry on the last session. Only the agent's name and this option: the other flags it was started with are not carried over. */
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
  return chosen ? { name: chosen.name, pid: chosen.pid } : null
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
