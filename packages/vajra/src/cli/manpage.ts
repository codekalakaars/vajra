import { Command } from 'commander'
import { AGENTS } from '../guard/agents.js'

function esc(text: string): string {
  return text.replace(/\\/g, '\\e').replace(/-/g, '\\-')
}

function escLine(line: string): string {
  const escaped = esc(line)
  return escaped.startsWith('.') || escaped.startsWith("'") ? `\\&${escaped}` : escaped
}

function para(lines: string[], text: string): void {
  for (const line of text.split('\n')) {
    if (line.length > 0) lines.push(escLine(line))
  }
}

function argumentSignature(command: Command): string {
  return command.registeredArguments
    .map(argument => {
      const name = `${argument.name()}${argument.variadic ? '...' : ''}`
      return argument.required ? `<${name}>` : `[${name}]`
    })
    .join(' ')
}

function synopsis(path: string, command: Command): string {
  const parts = [path]
  if (command.options.some(option => !option.hidden)) parts.push('[options]')
  if (command.name() === 'run') parts.push('--')
  const args = argumentSignature(command)
  if (args) parts.push(args)
  return parts.join(' ')
}

function optionDefault(option: Command['options'][number]): string | undefined {
  const described = option.defaultValueDescription
  if (described !== undefined && described !== '') return described
  const value: unknown = option.defaultValue
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return undefined
}

interface FlatCommand {
  command: Command
  path: string
}

function flatten(program: Command): FlatCommand[] {
  const flat: FlatCommand[] = []
  const walk = (command: Command, path: string): void => {
    flat.push({ command, path })
    for (const sub of command.commands) walk(sub, `${path} ${sub.name()}`)
  }
  walk(program, program.name())
  return flat
}

function commandsSection(lines: string[], program: Command): void {
  lines.push('.SH COMMANDS')
  for (const { command, path } of flatten(program)) {
    lines.push(`.SS ${esc(path)}`)
    lines.push('.TP')
    lines.push(`.B ${esc(synopsis(path, command))}`)
    const description = command.description()
    if (description) para(lines, description)
    if (command.commands.length > 0) {
      para(lines, `Subcommands: ${command.commands.map(sub => sub.name()).join(', ')}.`)
    }
    if (command.registeredArguments.length > 0) {
      lines.push('.PP')
      lines.push(esc('Arguments:'))
      for (const argument of command.registeredArguments) {
        lines.push('.TP')
        lines.push(`.I ${esc(argumentSignatureFor(argument))}`)
        para(lines, argument.description ?? '')
        const fallback = typeof argument.defaultValue === 'string' ? argument.defaultValue : undefined
        if (fallback !== undefined && fallback !== '') para(lines, `Default: ${fallback}.`)
      }
    }
    const options = command.options.filter(option => !option.hidden)
    const hasHelp = options.some(option => option.long === '--help')
    if (options.length > 0 || !hasHelp) {
      lines.push('.PP')
      lines.push(esc('Options:'))
      for (const option of options) {
        lines.push('.TP')
        lines.push(`.B ${esc(option.flags)}`)
        para(lines, option.description ?? '')
        const extra: string[] = []
        if (option.argChoices !== undefined && option.argChoices.length > 0) {
          extra.push(`Choices: ${option.argChoices.join(', ')}.`)
        }
        const fallback = optionDefault(option)
        if (fallback !== undefined) extra.push(`Default: ${fallback}.`)
        for (const note of extra) para(lines, note)
      }
      if (!hasHelp) {
        lines.push('.TP')
        lines.push('.B \\-h, \\-\\-help')
        para(lines, 'Print help for this command and exit.')
      }
    }
  }
}

function argumentSignatureFor(argument: Command['registeredArguments'][number]): string {
  const name = `${argument.name()}${argument.variadic ? '...' : ''}`
  return argument.required ? `<${name}>` : `[${name}]`
}

function agentsSection(lines: string[]): void {
  lines.push('.SH AGENTS')
  para(lines, 'Vajra knows these coding agents. Each profile names only that agent\'s own state directories, never a shared parent such as ~/.local, ~/.config or ~/.cache, which hold other programs\' secrets. A direct run (vajra <agent>) or --agent <list> grants only the named agents\' state (one name or a comma-separated list such as claude,codex); --agent all grants every agent\'s existing state and creates nothing; --agent none grants no agent state. The plain vajra shell takes the same --agent list; with no choice it grants the agents installed on this machine (a binary on PATH or an existing state directory), or every agent when none is detected.')
  for (const agent of AGENTS) {
    lines.push('.TP')
    lines.push(`.B ${esc(agent.name)}`)
    const facts = [
      `Binary: ${agent.commands.join(', ')}.`,
      `Network presets: ${agent.networkPresets.join(', ')}.`,
      `Environment variable patterns kept in filtered mode: ${agent.env.join(', ')}.`,
    ]
    para(lines, facts.join(' '))
    if (agent.note) para(lines, agent.note)
  }
}

function exitStatusSection(lines: string[]): void {
  lines.push('.SH EXIT STATUS')
  para(lines, 'For vajra run and the direct agent commands, the exit code is the confined command\'s own, except as listed here. Other subcommands report their own outcome through 0, 1 and 125.')
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['0', 'Success. Help and version output also exit 0.'],
    ['1', 'A general failure: vajra doctor found a problem, vajra init had no terminal and no --yes or the proposal was refused, vajra activity could not complete, vajra why answered refused or hidden, or an unexpected error stopped the command.'],
    ['124', 'A session limit was reached: --max-processes or --max-disk stopped the session (SIGTERM, then SIGKILL after 3 seconds).'],
    ['125', 'A usage error or a setup refusal: an unknown option or command, a missing command or argument, an invalid option value, no such project, a refused project (the home directory itself, a parent of home, /, or a system directory), a policy or user configuration Vajra cannot enforce or parse, or any other reason Vajra would not start. Nothing is started.'],
    ['126', 'The command was found but could not be executed.'],
    ['127', 'The command was not found.'],
    ['128+n', 'The confined command was killed by signal n (for example 130 for SIGINT and 143 for SIGTERM).'],
  ]
  for (const [code, meaning] of entries) {
    lines.push('.TP')
    lines.push(`.B ${esc(code)}`)
    para(lines, meaning)
  }
}

function environmentSection(lines: string[]): void {
  lines.push('.SH ENVIRONMENT')
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['VAJRA_DASHBOARD', 'A session started at a terminal starts the dashboard in the background and opens it in a browser. Set to 0 to turn that off.'],
    ['VAJRA_DASHBOARD_PORT', 'The port the dashboard tries first, 7717 by default. When it is taken, a following free port is used and a warning says which.'],
    ['VAJRA_HEADLESS', 'When set to 1 in the environment of the vajra command, the same as --headless: no dashboard or browser, no restart loop, a short status summary on stderr, and the command runs once. The --headless flag itself also counts; any other value is ignored.'],
    ['VAJRA_ALLOW_DEGRADED', 'When set to 1, run anyway on a kernel whose Landlock ABI is older than ABI 3 (Linux 6.2), with a DEGRADED SANDBOX warning naming what is not enforced. A kernel with no Landlock at all is refused even with this set. Never read from the policy file.'],
    ['VAJRA_BWRAP', 'An absolute path pinning the one bubblewrap program to use, validated exactly like every resolved candidate (never inside the project, owned by root or by you, not group/world-writable, no ancestor directory writable by others) and read only from the environment of the outer vajra process, never from .vajra.json or any project file and never passed into the confined shell. When unset, bubblewrap is resolved from the system locations (/usr/bin, /bin, /usr/local/bin, /run/current-system/sw/bin, /usr/sbin, /home/linuxbrew/.linuxbrew/bin) and then PATH, with those same refusals; a refused pin refuses the launch (125) instead of falling back.'],
    ['VAJRA_PRESET', 'Not read. A preset never comes from the environment: use --preset on the command line, or the preset key in your user configuration. A checkout .vajra.json is not read at launch at all; a policy file applies for one run only when passed with --policy <path>.'],
    ['XDG_CONFIG_HOME', 'When set to an absolute path, the user configuration is $XDG_CONFIG_HOME/vajra/config.json; otherwise ~/.config/vajra/config.json. A relative value is ignored.'],
    ['XDG_STATE_HOME', 'When set to an absolute path, session activity records are kept under $XDG_STATE_HOME/vajra/activity; otherwise ~/.local/state/vajra/activity. A relative value is ignored.'],
  ]
  for (const [name, meaning] of entries) {
    lines.push('.TP')
    lines.push(`.B ${esc(name)}`)
    para(lines, meaning)
  }
}

function filesSection(lines: string[]): void {
  lines.push('.SH FILES')
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['<project>/.vajra.json', 'A checkout policy file. It is NOT read at launch and confers no rights: a session\'s policy comes from the preset and your configuration, per-run grants (--allow-write, --allow-delete, --deny-read, --permissions-from), a policy file passed explicitly with --policy <path> for that one run, and dashboard drafts for a running session. The file may be written only by explicit compatibility tools (vajra init --yes, vajra undo); sessions and the dashboard never write it. It stays read-only and undeletable inside the shell.'],
    ['$XDG_CONFIG_HOME/vajra/config.json (else ~/.config/vajra/config.json)', 'Your user-level configuration: per-agent preset, network, environment and grants, applied under the preset and any --policy file for the run. See vajra config.'],
    ['$XDG_STATE_HOME/vajra/activity (else ~/.local/state/vajra/activity)', 'The session activity record, private to you (directories mode 0700, files mode 0600) and unreachable from the confined shell. Its sibling vajra.db keeps each session\'s recorded permission revisions. See vajra activity and vajra session permissions.'],
  ]
  for (const [path, meaning] of entries) {
    lines.push('.TP')
    lines.push(`.I ${esc(path)}`)
    para(lines, meaning)
  }
}

function seeAlsoSection(lines: string[]): void {
  lines.push('.SH SEE ALSO')
  para(lines, 'Documentation in this repository, by path relative to the repository root: docs/cli.md, docs/project-policy.md, docs/user-config.md, docs/activity.md, docs/agents.md, docs/quickstart.md, docs/support.md, docs/threat-model.md.')
}

export function renderManpage(program: Command): string {
  const version = program.version() ?? ''
  const lines: string[] = []
  lines.push(`.TH VAJRA 1 "" "vajra${version ? ` ${esc(version)}` : ''}" "User Commands"`)

  lines.push('.SH NAME')
  const description = program.description()
  lines.push(`\\fBvajra\\fR \\-${description ? ` ${esc(description)}` : ''}`)

  lines.push('.SH SYNOPSIS')
  lines.push('.nf')
  lines.push('\\fBvajra\\fR [options] [command]')
  lines.push('\\fBvajra\\fR \\fBrun\\fR [options] \\-\\- \\fIcommand\\fR [args...]')
  lines.push('\\fBvajra\\fR \\fIagent\\fR [args...]')
  lines.push('.fi')

  lines.push('.SH DESCRIPTION')
  para(lines, 'Vajra confines a shell so an AI coding agent running inside it cannot act outside a policy. With no command, vajra opens an interactive shell confined to the current project. vajra run runs one command confined, with only its own agent state, and inherits its stdin, stdout and stderr unchanged, so stdout carries exactly the command\'s output and Vajra\'s own messages go to stderr only. vajra <agent> is shorthand for vajra run --agent <agent> -- <binary>, and everything after the agent name is passed to the agent unchanged; Vajra\'s own flags go before the agent name, or before -- on vajra run.')
  para(lines, 'Vajra confines the current directory by default. The balanced preset leaves existing project files and folders read-only, hides detected secrets, and allows new names at the root unless a hidden name blocks it. Use --allow-edit <path> to let an agent work in a folder for one session, or --allow-write, --allow-delete and --deny-read for one right each. Use --permissions-from to reuse explicit grants from a session in the same project. Review an existing policy before selecting it with --policy <path> for a run. Dashboard changes stay within the selected session and apply on restart, except eligible network additions that apply live. See the permissions history with vajra session permissions. Vajra refuses policies the kernel cannot express exactly.')

  commandsSection(lines, program)
  agentsSection(lines)
  exitStatusSection(lines)
  environmentSection(lines)
  filesSection(lines)
  seeAlsoSection(lines)

  return `${lines.join('\n')}\n`
}

export function manpageCommand(buildProgramSource: () => Command): Command {
  return new Command('manpage')
    .description('Print this manual page (roff) on stdout')
    .allowExcessArguments(false)
    .action(() => {
      process.stdout.write(renderManpage(buildProgramSource()))
    })
}
