import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { AGENTS, type AgentName } from '../guard/agents.js'
import { listProcesses, resolveProcessLister, type ProcessInfo, type ProcessListSource } from '../platform/processes.js'

export interface RunningAgent {
  name: AgentName
  pid: number
  argv: string[]
  argvExact: boolean
}

const RESUME: Record<AgentName, string[]> = {
  claude: ['claude', '--continue'],
  // OpenCode has no safe "most recent" form for a restart: --continue would reopen whichever conversation was newest in the project, possibly another terminal's. Plain OpenCode opens its home screen instead.
  opencode: ['opencode'],
  codex: ['codex', 'resume', '--last'],
}

// The id reaches this code from text the sandboxed program printed, so it is accepted only in the exact shape OpenCode itself prints (ses_ followed by 26 letters and digits today; 8 to 64 are allowed so a longer form still works) and is then passed as one argv word, never through shell text.
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/

export function validOpencodeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const id = raw.trim()
  return OPENCODE_SESSION_ID.test(id) ? id : null
}

export const OPENCODE_UNKNOWN_SESSION_NOTE = 'the conversation could not be identified, so it opens without continuing one; pick the conversation from its session list'

// The launcher relay writes only the id it read from OpenCode's closing lines, and only as that OpenCode process closes. Anything else in the file (a look-alike, a second word, a shell fragment) is refused here.
export function readCapturedOpencodeSessionId(path: string | null | undefined): string | null {
  if (path === null || path === undefined) return null
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return null
  }
  if (text.length > 512) return null
  return validOpencodeSessionId(text)
}

export function resumeCommand(agent: AgentName, capturedSessionId?: string | null): string[] {
  if (agent === 'opencode') {
    const id = validOpencodeSessionId(capturedSessionId)
    // Always its own private server, never the background service outside the sandbox.
    return id === null ? [...RESUME.opencode, '--standalone'] : ['opencode', '--standalone', '-s', id]
  }
  return [...RESUME[agent]]
}

// Python is listed for the same reason as the shells and runtimes: Vajra's own OpenCode launcher is a Python program relaying a terminal, and its argv names the agent exactly as a shell launcher would.
const LAUNCHERS = new Set(['node', 'bun', 'deno', 'nodejs', 'sh', 'bash', 'dash', 'zsh', 'fish', 'ksh', 'python', 'python3'])

export function agentOf(argv: readonly string[]): AgentName | null {
  const first = argv[0] ? basename(argv[0]) : ''
  const named = LAUNCHERS.has(first) && argv[1] ? basename(argv[1]).replace(/\.(m?js|cjs|ts|py)$/, '') : first
  return AGENTS.find(agent => agent.commands.includes(named))?.name ?? null
}

interface Proc {
  pid: number
  parent: number
  group: number | undefined
  foreground: number | undefined
  argv: string[]
  name: string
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

function processes(source?: ProcessListSource): Proc[] {
  const list = source === undefined ? listProcesses() : resolveProcessLister(source)()
  return list.map(toProc)
}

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

export function findAgent(rootPid: number, source?: ProcessListSource): RunningAgent | null {
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const found = all
    .filter(proc => below.has(proc.pid))
    .flatMap(proc => {
      const name = agentOf(proc.argv) ?? (!proc.argsExact && proc.name !== '' ? agentOf([proc.name]) : null)
      const inForeground = proc.group !== undefined && proc.foreground !== undefined && proc.group === proc.foreground
      return name ? [{ name, pid: proc.pid, inForeground }] : []
    })
  const initiallyChosen = found.filter(agent => agent.inForeground).at(-1) ?? found.at(-1)
  if (!initiallyChosen) return null
  // A launcher that relays the agent it started (OpenCode's terminal relay) matches as the same agent and is the chosen agent's ancestor: the session's agent is that outermost process, and a restart signal must reach it so it can turn the stop into the agent's own quit. A same-named descendant the agent itself started is not the session's agent, so the highest matching ancestor wins over the newest match.
  let chosen = initiallyChosen
  const parentOf = new Map(all.map(proc => [proc.pid, proc.parent]))
  const byPid = new Map(found.map(agent => [agent.pid, agent]))
  let cursor = parentOf.get(chosen.pid)
  const seen = new Set<number>([chosen.pid])
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    const ancestor = byPid.get(cursor)
    if (ancestor !== undefined && ancestor.name === chosen.name) chosen = ancestor
    cursor = parentOf.get(cursor)
  }
  const proc = all.find(candidate => candidate.pid === chosen.pid)
  return { name: chosen.name, pid: chosen.pid, argv: proc ? [...proc.argv] : [], argvExact: proc?.argsExact ?? false }
}

export function findCommand(rootPid: number, command: readonly string[], source?: ProcessListSource): number | null {
  if (command.length === 0) return null
  const wanted = basename(command[0] as string)
  const rest = command.slice(1)
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const matches = (argv: string[]): boolean => {
    if (argv.length === 0) return false
    const candidates = [
      { name: basename(argv[0] as string), args: argv.slice(1) },
      ...(argv[1] === undefined ? [] : [{ name: basename(argv[1]).replace(/\.(m?js|cjs|ts|py)$/, ''), args: argv.slice(2) }]),
    ]
    return candidates.some(candidate => candidate.name === wanted && candidate.args.length >= rest.length && candidate.args.slice(0, rest.length).every((word, index) => word === rest[index]))
  }
  const found = all
    .filter(proc => below.has(proc.pid) && matches(proc.argv))
    .sort((a, b) => b.pid - a.pid)
  return found[0]?.pid ?? null
}

// Bubblewrap's monitor dies on the signal itself without forwarding it (and its pid-1 reaper takes no signal it has no handler for), so a headless parent must signal shell-inner, which forwards it to the command.
export function findShellInnerPid(rootPid: number, source?: ProcessListSource): number | null {
  const all = processes(source)
  const below = treeOf(all, rootPid)
  const found = all
    .filter(proc => below.has(proc.pid) && proc.pid !== rootPid && proc.argv[1]?.endsWith('shell-inner.js'))
    .sort((a, b) => a.pid - b.pid)
  return found[0]?.pid ?? null
}

// The confined command and what it started and has not given a group of its own: what a terminal's Ctrl-C reaches. Each comes before what it started: a shell that learns of the Ctrl-C only after its program ended by it goes on with its next command. A command that took a group of its own is told by shell-inner, which then comes first.
export function reachedByInterrupt(shellInnerPid: number, source?: ProcessListSource): number[] {
  const all = processes(source)
  const group = all.find(proc => proc.pid === shellInnerPid)?.group
  if (group === undefined) return []
  const found: number[] = []
  const seen = new Set([shellInnerPid])
  for (let level = [shellInnerPid]; level.length > 0;) {
    const next = all.filter(proc => level.includes(proc.parent) && !seen.has(proc.pid))
    for (const proc of next) {
      seen.add(proc.pid)
      if (proc.group === group) found.push(proc.pid)
    }
    level = next.map(proc => proc.pid)
  }
  return all.some(proc => proc.parent === shellInnerPid && proc.group === group) ? found : [shellInnerPid, ...found]
}

export function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`
}

export function startWith(shell: string, flags: readonly string[], command: readonly string[]): string[] | null {
  if (!['bash', 'zsh', 'sh', 'dash'].includes(basename(shell))) return null
  const again = [shell, ...flags, '-i'].map(quote).join(' ')
  return [...flags, '-i', '-c', `${command.map(quote).join(' ')}; exec ${again}`]
}

// Rebuild from the running agent's real argv with per-agent allowlists (from each agent's own --help): a denylist would pass a one-shot or mode-changing flag this build has not read about.
// Never repeated: any prompt (positional, -p/--print, --prompt, attached image), any one-shot resume/session selector (replaced by the exact conversation for OpenCode, or by continue/last for the other two), secret-looking flags/values (dropped, named without value), and the old launcher-injected sandbox notice.
// All positionals are dropped (prompt, session id, directory, subcommand word) and their values never reported — a prompt is the person's words.

type FlagKind =
  | 'keep-value'
  | 'keep-bool'
  | 'keep-variadic'
  | 'replace-value'
  | 'replace-bool'
  | 'drop-value'
  | 'drop-bool'
  | 'drop-variadic'

interface RestartSpec {
  head: string[]
  tail: string[]
  flags: Record<string, FlagKind>
}

const RESTART_SPECS: Record<AgentName, RestartSpec> = {
  claude: {
    head: ['claude'],
    tail: ['--continue'],
    flags: {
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
      '--allow-dangerously-skip-permissions': 'keep-bool',
      '--continue': 'replace-bool', '-c': 'replace-bool',
      '--print': 'replace-bool', '-p': 'replace-bool',
      '--resume': 'replace-bool', '-r': 'replace-bool',
      '--from-pr': 'replace-bool',
      '--teleport': 'replace-bool',
      '--fork-session': 'replace-bool',
      '--session-id': 'replace-value',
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
    // No fixed tail: the restart names the exact conversation (see the end of rebuildResumeCommand), or none.
    tail: [],
    flags: {
      '--model': 'keep-value', '-m': 'keep-value',
      '--agent': 'keep-value',
      '--log-level': 'keep-value',
      '--auto': 'keep-bool',
      // Replaced by the tail's own --standalone, so a restart never carries a duplicated or missing one.
      '--standalone': 'replace-bool',
      '--print-logs': 'keep-bool',
      '--thinking': 'keep-bool',
      '--continue': 'replace-bool', '-c': 'replace-bool',
      '--fork': 'replace-bool',
      '--session': 'replace-value', '-s': 'replace-value',
      '--prompt': 'replace-value', '-p': 'replace-value',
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
      '--last': 'replace-bool',
      '--all': 'replace-bool',
      '--include-non-interactive': 'replace-bool',
      '--image': 'drop-variadic', '-i': 'drop-variadic',
      '--env': 'drop-value',
      '--remote': 'drop-value',
      '--cloud': 'drop-bool',
      '--worktree': 'drop-bool',
      '--dangerously-bypass-approvals-and-sandbox': 'drop-bool',
      '--dangerously-bypass-hook-trust': 'drop-bool',
    },
  },
}

/** A flag whose name says its value is a credential. Checked before the allowlist, so not even a kept flag can smuggle one through. */
const SECRET_FLAG = /(api[-_]?key|apikey|access[-_]?key|private[-_]?key|client[-_]?secret|token|secret|password|passwd|credential|bearer)/i

const SECRET_KEY_WORDS = '(?:api[-_]?key|apikey|access[-_]?key|secret|token|passw(?:or)?d|passwd|credential|private[-_]?key|bearer|authorization|auth[-_]?key)'
const SECRET_VALUE = new RegExp(
  '(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|ghs_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\\s+\\S+|Basic\\s+[A-Za-z0-9+/=]{8,}' +
  `|${SECRET_KEY_WORDS}[A-Za-z0-9_.-]{0,64}["']?\\s{0,8}[:=]\\s{0,8}(?!(?:\\d+|true|false|null)(?:["'\\s,}\\]]|$))["']?[^\\s"',}\\]]{3,})`,
  'i',
)

// A kept value that switches off the agent's own permission checks or sandbox (bypassPermissions, danger-full-access, settings JSON holding either) must not be carried over on the running process's own say-so.
const UNSAFE_VALUE = /bypass[-_ ]?permissions|danger[-_ ]?full[-_ ]?access|dangerously|skipDangerousModePermissionPrompt|\byolo\b/i

const NOTICE_MARKER = 'VAJRA SANDBOX NOTICE'

function isVajraNotice(agent: AgentName, flag: string, value: string | undefined): boolean {
  if (value === undefined || !value.includes(NOTICE_MARKER)) return false
  if (agent === 'claude') return flag === '--append-system-prompt'
  if (agent === 'codex') return (flag === '-c' || flag === '--config') && value.startsWith('developer_instructions=')
  return false
}

function isSecretConfigKey(agent: AgentName, flag: string, value: string | undefined): boolean {
  if (agent !== 'codex' || (flag !== '-c' && flag !== '--config') || value === undefined) return false
  const key = value.split('=', 1)[0] ?? ''
  return SECRET_FLAG.test(key)
}

function reportName(flag: string): string {
  return flag.length > 80 ? `${flag.slice(0, 77)}...` : flag
}

function pushUnique(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item)
}

export interface RebuiltRestart {
  command: string[]
  dropped: string[]
  secretDropped: string[]
  // Set only for OpenCode when no conversation could be named, so the caller can say it opens plainly instead of resuming the newest conversation in the project.
  sessionNote?: string
}

export function rebuildResumeCommand(agent: AgentName, argv: readonly string[], options: { exact?: boolean; capturedSessionId?: string | null } = {}): RebuiltRestart {
  const capturedId = agent === 'opencode' ? validOpencodeSessionId(options.capturedSessionId) : null
  const fallback = (): RebuiltRestart => ({
    command: resumeCommand(agent, capturedId),
    dropped: [],
    secretDropped: [],
    ...(agent === 'opencode' && capturedId === null ? { sessionNote: OPENCODE_UNKNOWN_SESSION_NOTE } : {}),
  })
  if (options.exact === false || argv.length === 0) return fallback()

  const spec = RESTART_SPECS[agent]
  const first = basename(argv[0] as string)
  const words = LAUNCHERS.has(first) && argv[1] !== undefined ? argv.slice(2) : argv.slice(1)

  const kept: string[] = []
  const dropped: string[] = []
  const secretDropped: string[] = []
  // The -s/--session values the launch itself named, for the OpenCode tail below. A malformed or missing selector, or two different valid ones, poisons the reading: the launch then names no conversation we may reuse.
  const explicitIds = new Set<string>()
  let explicitPoisoned = false
  let forked = false
  const noteExplicit = (value: string | undefined): void => {
    const id = validOpencodeSessionId(value)
    if (id === null) explicitPoisoned = true
    else explicitIds.add(id)
  }

  const valueAt = (i: number): string | undefined => {
    const next = words[i + 1]
    return next !== undefined && next !== '--' && !next.startsWith('-') ? next : undefined
  }

  let i = 0
  while (i < words.length) {
    const word = words[i] as string

    // Everything after `--` is positional for these agents: a prompt or a message. Drop it all.
    if (word === '--') break
    if (!word.startsWith('-') || word === '-') { i++; continue }

    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      const flag = eq === -1 ? word : word.slice(0, eq)
      const inline = eq === -1 ? undefined : word.slice(eq + 1)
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
        if (agent === 'opencode' && flag === '--fork') forked = true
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
      const value = inline ?? words[i + 1]
      const consumed = inline === undefined && value !== undefined ? 2 : 1
      if (value !== undefined && isVajraNotice(agent, flag, value)) { i += consumed; continue }
      if (agent === 'opencode' && flag === '--session') noteExplicit(value)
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

    const letters = word.slice(1)
    let consumedNext = false
    for (let at = 0; at < letters.length; at++) {
      const flag = `-${letters[at]}`
      if (flag === '-h' || flag === '-v') continue
      const kind = spec.flags[flag]
      const rest = letters.slice(at + 1)
      if (kind === undefined || SECRET_FLAG.test(flag)) {
        pushUnique(SECRET_FLAG.test(flag) && kind !== undefined ? secretDropped : dropped, reportName(flag))
        at = letters.length
        continue
      }
      if (kind === 'keep-bool') kept.push(flag)
      else if (kind === 'drop-bool') pushUnique(dropped, reportName(flag))
      if (kind === 'keep-value' || kind === 'replace-value' || kind === 'drop-value' || kind === 'keep-variadic' || kind === 'drop-variadic') {
        const value = rest !== '' ? rest : words[i + 1]
        if (agent === 'opencode' && flag === '-s') noteExplicit(value)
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
        } else if (kind === 'keep-value' && value !== undefined && (SECRET_VALUE.test(value) || isSecretConfigKey(agent, flag, value))) {
          pushUnique(secretDropped, reportName(flag))
        } else if (kind === 'keep-value' && value !== undefined && UNSAFE_VALUE.test(value)) {
          pushUnique(dropped, reportName(flag))
        } else if (kind === 'keep-value' || kind === 'keep-variadic') {
          if (values.some(item => SECRET_VALUE.test(item))) pushUnique(secretDropped, reportName(flag))
          else if (values.some(item => UNSAFE_VALUE.test(item))) pushUnique(dropped, reportName(flag))
          else kept.push(rest !== '' ? `${flag}${rest}` : flag, ...(rest === '' ? values : []))
        } else if (kind === 'drop-value' || kind === 'drop-variadic') {
          pushUnique(dropped, reportName(flag))
        }
        if (kind.endsWith('variadic') && rest === '') {
          i += values.length
          consumedNext = false
        }
        at = letters.length
      }
    }
    i += consumedNext ? 2 : 1
  }

  // OpenCode resumes the exact conversation, never the newest in the project: the id it printed as it closed wins (the person may have switched conversations inside it), then the one its own launch named, unless it forked, in which case that launch id is the parent and the copy is unnamed. With neither, it opens plainly and the caller says so.
  let tail = spec.tail
  let sessionNote: string | undefined
  if (agent === 'opencode') {
    const explicitId = !forked && !explicitPoisoned && explicitIds.size === 1 ? [...explicitIds][0] as string : null
    const chosen = capturedId ?? explicitId
    tail = chosen === null ? ['--standalone'] : ['--standalone', '-s', chosen]
    if (chosen === null) sessionNote = OPENCODE_UNKNOWN_SESSION_NOTE
  }
  return {
    command: [...spec.head, ...kept, ...tail],
    dropped,
    secretDropped,
    ...(sessionNote === undefined ? {} : { sessionNote }),
  }
}

// A process's argv name is whatever it says it is (exec -a claude can lie), so the running process is trusted only where nothing else records what was started; a direct non-agent run never becomes an agent restart.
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
