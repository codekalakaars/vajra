import { readFileSync, readdirSync } from 'node:fs'
import { basename } from 'node:path'
import { AGENTS, type AgentName } from '../guard/agents.js'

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
  group: number
  /** The foreground process group of the terminal this process is on, or -1. */
  foreground: number
  argv: string[]
}

function readProc(root: string, pid: number): Proc | null {
  try {
    const stat = readFileSync(`${root}/${pid}/stat`, 'utf-8')
    // The name is in parentheses and can hold spaces and brackets, so fields are counted from the last ")".
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const argv = readFileSync(`${root}/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean)
    return { pid, parent: Number(rest[1]), group: Number(rest[2]), foreground: Number(rest[5]), argv }
  } catch {
    return null
  }
}

function processes(procRoot: string): Proc[] {
  const all: Proc[] = []
  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue
    const proc = readProc(procRoot, Number(entry))
    if (proc) all.push(proc)
  }
  return all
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
export function findAgent(rootPid: number, procRoot = '/proc'): RunningAgent | null {
  const all = processes(procRoot)
  const below = treeOf(all, rootPid)
  const found = all
    .filter(proc => below.has(proc.pid))
    .flatMap(proc => {
      const name = agentOf(proc.argv)
      return name ? [{ name, pid: proc.pid, inForeground: proc.group === proc.foreground }] : []
    })
  const chosen = found.filter(agent => agent.inForeground).at(-1) ?? found.at(-1)
  return chosen ? { name: chosen.name, pid: chosen.pid } : null
}

/**
 * A process at or below `rootPid` that runs `command`, for stopping a directly started command
 * politely when it is not a known agent. argv[0] is compared by basename because the guard starts
 * an absolute path while the person typed a name.
 */
export function findCommand(rootPid: number, command: readonly string[], procRoot = '/proc'): number | null {
  if (command.length === 0) return null
  const wanted = basename(command[0] as string)
  const rest = command.slice(1)
  const all = processes(procRoot)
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
export function findShellInnerPid(rootPid: number, procRoot = '/proc'): number | null {
  const all = processes(procRoot)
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
