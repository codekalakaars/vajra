import { Command } from 'commander'
import { AGENTS } from '../guard/agents.js'

/**
 * `vajra completion <bash|zsh|fish>`: print a shell completion script.
 *
 * The scripts are generated from the Command tree the parser itself runs
 * (`buildProgram()` in program.ts), never from a hand-copied list: this
 * module walks that tree — subcommands, long and short flags, which flags
 * take a value, and the choices Commander was given — so a flag added to
 * the parser appears in completions with no second edit, and the drift
 * test in test/completion.test.mjs fails if that ever stops being true.
 */

export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'] as const
export type CompletionShell = typeof COMPLETION_SHELLS[number]

export const COMPLETION_USAGE = 'Usage: vajra completion <bash|zsh|fish>'

export interface CompletionOptionSpec {
  long: string
  short?: string
  takesValue: boolean
  choices: readonly string[]
}

export interface CompletionCommandSpec {
  name: string
  options: CompletionOptionSpec[]
  subcommands: CompletionCommandSpec[]
}

/** Flags whose value is a path, so completion offers files instead of nothing. */
const FILE_VALUE_FLAGS = new Set(['--project', '--dir', '--root'])

/** Agent names, plus `agy` where it is accepted as the antigravity binary's alias. */
const agentNames = (): string[] => AGENTS.map(agent => agent.name)

interface Context {
  /** Space-joined command path: '' for the root, 'config show', 'run', ... */
  path: string
  node: CompletionCommandSpec
  /** A direct agent command (`vajra claude`): everything after the name belongs to the agent. */
  isAgent: boolean
}

function specFor(command: Command): CompletionCommandSpec {
  const options: CompletionOptionSpec[] = []
  for (const option of command.options) {
    if (option.hidden || option.long === undefined) continue
    options.push({
      long: option.long,
      ...(option.short !== undefined ? { short: option.short } : {}),
      takesValue: option.required || option.optional,
      choices: option.argChoices ?? [],
    })
  }
  // Commander adds --help/-h itself and does not list it among the options;
  // the printed help is part of what the parser accepts, so it belongs here.
  if (!options.some(option => option.long === '--help')) {
    options.push({ long: '--help', short: '-h', takesValue: false, choices: [] })
  }
  return {
    name: command.name(),
    options,
    subcommands: command.commands.map(sub => specFor(sub)),
  }
}

/**
 * The one table both sides read: the parser runs this Command tree, and the
 * completion scripts below are generated from walking it.
 */
export function completionSpec(program: Command): CompletionCommandSpec {
  return specFor(program)
}

function collectContexts(spec: CompletionCommandSpec): Context[] {
  const contexts: Context[] = []
  const walk = (node: CompletionCommandSpec, path: string, isAgent: boolean): void => {
    contexts.push({ path, node, isAgent })
    for (const sub of node.subcommands) {
      walk(sub, path === '' ? sub.name : `${path} ${sub.name}`, path === '' && (agentNames().includes(sub.name) || sub.name === 'agy'))
    }
  }
  walk(spec, '', false)
  return contexts
}

/** Flags offered in a context. After an agent name, Vajra's flags are the agent's, so none are offered. */
function contextOptions(context: Context): CompletionOptionSpec[] {
  return context.isAgent ? [] : context.node.options
}

function flagTokens(context: Context): string[] {
  return contextOptions(context).flatMap(option => [option.long, ...(option.short !== undefined ? [option.short] : [])])
}

/** Words offered where a subcommand (or the completion shell) belongs. */
function wordCandidates(context: Context): string[] {
  if (context.isAgent) return []
  if (context.path === 'completion') return [...COMPLETION_SHELLS]
  const names = context.node.subcommands.map(sub => sub.name)
  // Commander also accepts `help` wherever a command has subcommands.
  return names.length > 0 ? [...names, 'help'] : []
}

type ValueCompletion =
  | { kind: 'choices'; values: string[] }
  | { kind: 'files' }
  | { kind: 'none' }

/** What completes as the value of `long` in `path`. Choices come from the parser's own Option. */
function valueCompletion(path: string, option: CompletionOptionSpec): ValueCompletion {
  if (option.choices.length > 0) return { kind: 'choices', values: [...option.choices] }
  if (option.long === '--agent') {
    if (path === 'run') return { kind: 'choices', values: [...new Set([...agentNames(), 'agy', 'all', 'none'])] }
    if (path === 'config show') return { kind: 'choices', values: [...new Set([...agentNames(), 'agy', 'default'])] }
    if (path === 'wrappers install') return { kind: 'choices', values: [...new Set([...agentNames(), 'agy'])] }
  }
  if (FILE_VALUE_FLAGS.has(option.long)) return { kind: 'files' }
  return { kind: 'none' }
}

/** Every flag that takes a value, anywhere: used to skip over values while finding the context. */
function valueFlags(contexts: Context[]): string[] {
  const seen = new Set<string>()
  for (const context of contexts) {
    for (const option of contextOptions(context)) {
      if (option.takesValue) seen.add(option.long)
    }
  }
  return [...seen]
}

const words = (tokens: readonly string[]): string => tokens.join(' ')

/* ------------------------------------------------------------------ bash */

function bashScript(contexts: Context[]): string {
  const valueChoicesCases: string[] = []
  const transitions: string[] = []
  const flagCases: string[] = []
  const wordCases: string[] = []

  for (const context of contexts) {
    const key = context.path.replace(/'/g, '')
    for (const option of contextOptions(context)) {
      if (!option.takesValue) continue
      const completion = valueCompletion(context.path, option)
      if (completion.kind === 'choices') {
        valueChoicesCases.push(`      '${key}|${option.long}') candidates=(${words(completion.values)}) ;;`)
      } else if (completion.kind === 'files') {
        valueChoicesCases.push(`      '${key}|${option.long}') COMPREPLY=( \$(compgen -f -- "\$cur") ); return 0 ;;`)
      } else {
        valueChoicesCases.push(`      '${key}|${option.long}') candidates=() ;;`)
      }
    }

    const childNames = context.node.subcommands.map(sub => sub.name)
    if (childNames.length > 0) {
      transitions.push(`    '${key}') case "\$word" in ${childNames.join('|')}) context="\${context:+$context }\$word" ;; esac ;;`)
    }

    const flags = flagTokens(context)
    flagCases.push(`    '${key}') candidates=(${words(flags)}) ;;`)
    wordCases.push(`    '${key}') candidates=(${words(wordCandidates(context))}) ;;`)
  }

  return `# bash completion for vajra. Generated by \`vajra completion bash\`; do not edit by hand.
#
# Install with:  vajra completion bash >> ~/.bashrc
_vajra() {
  local cur prev context='' word flag vf skip=0 after_dashdash=0 i
  local -a candidates=()
  local -a value_flags=(${words(valueFlags(contexts))})
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  # Find the command path typed so far, skipping flag values (--network open ...).
  for ((i = 1; i < COMP_CWORD; i++)); do
    word="\${COMP_WORDS[i]}"
    if [[ \$word == '--' ]]; then after_dashdash=1; continue; fi
    if (( after_dashdash )); then continue; fi
    if (( skip )); then skip=0; continue; fi
    if [[ \$word == -* ]]; then
      flag="\${word%%=*}"
      for vf in "\${value_flags[@]}"; do
        if [[ \$flag == "\$vf" ]]; then skip=1; break; fi
      done
      [[ \$word == *=* ]] && skip=0
      continue
    fi
    case "\$context" in
${transitions.join('\n')}
      *) ;;
    esac
  done

  # After -- on \`vajra run\`, the words belong to the command being run.
  if (( after_dashdash )); then
    COMPREPLY=( \$(compgen -c -- "\$cur") )
    return 0
  fi

  # --flag=value: complete the part after the =.
  if [[ \$cur == *=* ]]; then
    local prefix="\${cur%%=*}" suffix="\${cur#*=}" cand
    case "\$context|\$prefix" in
${valueChoicesCases.filter(line => !line.includes('compgen -f')).join('\n')}
      *) candidates=() ;;
    esac
    COMPREPLY=()
    for cand in \$(compgen -W "\${candidates[*]}" -- "\$suffix"); do
      COMPREPLY+=("\$prefix=\$cand")
    done
    return 0
  fi

  # The previous word is a flag that takes a value: complete that value.
  case "\$context|\$prev" in
${valueChoicesCases.join('\n')}
    *) ;;
  esac
  if [[ \$prev == -* ]]; then
    for vf in "\${value_flags[@]}"; do
      if [[ \$prev == "\$vf" ]]; then
        COMPREPLY=( \$(compgen -W "\${candidates[*]}" -- "\$cur") )
        return 0
      fi
    done
  fi

  if [[ \$cur == -* ]]; then
    case "\$context" in
${flagCases.join('\n')}
      *) candidates=() ;;
    esac
  else
    case "\$context" in
${wordCases.join('\n')}
      *) candidates=() ;;
    esac
  fi
  COMPREPLY=( \$(compgen -W "\${candidates[*]}" -- "\$cur") )
  return 0
}
complete -F _vajra vajra
`
}

/* ------------------------------------------------------------------- zsh */

function zshScript(contexts: Context[]): string {
  const valueChoicesCases: string[] = []
  const transitions: string[] = []
  const flagCases: string[] = []
  const wordCases: string[] = []

  for (const context of contexts) {
    const key = context.path.replace(/'/g, '')
    for (const option of contextOptions(context)) {
      if (!option.takesValue) continue
      const completion = valueCompletion(context.path, option)
      if (completion.kind === 'choices') {
        valueChoicesCases.push(`      '${key}|${option.long}') candidates=(${words(completion.values)}) ;;`)
      } else if (completion.kind === 'files') {
        valueChoicesCases.push(`      '${key}|${option.long}') _files; return 0 ;;`)
      } else {
        valueChoicesCases.push(`      '${key}|${option.long}') candidates=() ;;`)
      }
    }

    const childNames = context.node.subcommands.map(sub => sub.name)
    if (childNames.length > 0) {
      transitions.push(`      '${key}') case "\$word" in ${childNames.join('|')}) context="\${context:+$context }\$word" ;; esac ;;`)
    }

    flagCases.push(`    '${key}') candidates=(${words(flagTokens(context))}) ;;`)
    wordCases.push(`    '${key}') candidates=(${words(wordCandidates(context))}) ;;`)
  }

  return `#compdef vajra
# zsh completion for vajra. Generated by \`vajra completion zsh\`; do not edit by hand.
#
# Install with:  vajra completion zsh > "\${fpath[1]}/_vajra"  (then restart the shell, or compinit)
_vajra() {
  local context='' word flag vf skip=0 after_dashdash=0 i cur prev prefix suffix
  local -a candidates=()
  local -a value_flags=(${words(valueFlags(contexts))})
  cur="\${words[CURRENT]}"
  prev="\${words[CURRENT-1]}"

  # Find the command path typed so far, skipping flag values (--network open ...).
  for (( i = 2; i < CURRENT; i++ )); do
    word="\${words[i]}"
    if (( skip )); then skip=0; continue; fi
    if [[ \$word == '--' ]]; then after_dashdash=1; continue; fi
    if (( after_dashdash )); then continue; fi
    if [[ \$word == -* ]]; then
      flag="\${word%%=*}"
      for vf in "\${value_flags[@]}"; do
        if [[ \$flag == \$vf ]]; then skip=1; break; fi
      done
      [[ \$word == *=* ]] && skip=0
      continue
    fi
    case "\$context" in
${transitions.join('\n')}
      *) ;;
    esac
  done

  if (( after_dashdash )); then
    # The words now belong to the command being run; offer nothing of Vajra's.
    return 1
  fi

  # --flag=value: complete the part after the =.
  if [[ \$cur == *=* ]]; then
    prefix="\${cur%%=*}" suffix="\${cur#*=}"
    case "\$context|\$prefix" in
${valueChoicesCases.filter(line => !line.includes('_files')).join('\n')}
      *) candidates=() ;;
    esac
    local -a prefixed=()
    local cand
    for cand in "\${candidates[@]}"; do prefixed+=("\$prefix=\$cand"); done
    candidates=("\${prefixed[@]}")
    compadd -a candidates
    return 0
  fi

  # The previous word is a flag that takes a value: complete that value.
  case "\$context|\$prev" in
${valueChoicesCases.join('\n')}
  esac
  if [[ \$prev == -* ]]; then
    for vf in "\${value_flags[@]}"; do
      if [[ \$prev == \$vf ]]; then
        compadd -a candidates
        return 0
      fi
    done
  fi

  if [[ \$cur == -* ]]; then
    case "\$context" in
${flagCases.join('\n')}
      *) candidates=() ;;
    esac
  else
    case "\$context" in
${wordCases.join('\n')}
      *) candidates=() ;;
    esac
  fi
  compadd -a candidates
  return 0
}
_vajra "\$@"
`
}

/* ------------------------------------------------------------------ fish */

function fishScript(contexts: Context[]): string {
  const root = contexts[0]
  const topNames = root.node.subcommands.map(sub => sub.name)
  const lines: string[] = [
    '# fish completion for vajra. Generated by `vajra completion fish`; do not edit by hand.',
    '#',
    '# Install with:  vajra completion fish > ~/.config/fish/completions/vajra.fish',
    'function __vajra_no_subcommand',
    `    not __fish_seen_subcommand_from ${topNames.join(' ')}`,
    'end',
    '',
  ]

  const conditionFor = (context: Context): string => {
    if (context.path === '') return '__vajra_no_subcommand'
    return context.path.split(' ').map(part => `__fish_seen_subcommand_from ${part}`).join('; and ')
  }

  const optionLine = (context: Context, option: CompletionOptionSpec): string => {
    const condition = conditionFor(context)
    const long = option.long.replace(/^--/, '')
    const parts = [`complete -c vajra -n '${condition}'`]
    if (option.short !== undefined) parts.push(`-s ${option.short.replace(/^-/, '')}`)
    parts.push(`-l ${long}`)
    if (option.takesValue) {
      parts.push('-r')
      const completion = valueCompletion(context.path, option)
      if (completion.kind === 'choices') parts.push(`-f -a '${completion.values.join(' ')}'`)
      else if (completion.kind === 'none') parts.push('-f')
      // 'files' keeps fish's default file completion for the value.
    }
    return parts.join(' ')
  }

  for (const context of contexts) {
    if (context.isAgent) continue
    for (const option of contextOptions(context)) lines.push(optionLine(context, option))
    const wordsOffered = wordCandidates(context)
    if (wordsOffered.length === 0) continue
    if (context.path === '') {
      lines.push(`complete -c vajra -n __vajra_no_subcommand -a '${wordsOffered.join(' ')}'`)
    } else if (context.node.subcommands.length > 0) {
      const subs = context.node.subcommands.map(sub => sub.name).join(' ')
      lines.push(`complete -c vajra -n '${conditionFor(context)}; and not __fish_seen_subcommand_from ${subs}' -a '${wordsOffered.join(' ')}'`)
    } else {
      // `vajra completion <shell>`: the candidates are an argument, not a subcommand.
      lines.push(`complete -c vajra -n '${conditionFor(context)}' -a '${wordsOffered.join(' ')}'`)
    }
  }
  return lines.join('\n') + '\n'
}

/* ------------------------------------------------------------------ entry */

/** The completion script for `shell`, generated from the parser's own Command tree. */
export function completionScript(shell: CompletionShell, program: Command): string {
  const contexts = collectContexts(completionSpec(program))
  if (shell === 'bash') return bashScript(contexts)
  if (shell === 'zsh') return zshScript(contexts)
  return fishScript(contexts)
}

/**
 * `vajra completion <bash|zsh|fish>`. A missing or unknown shell is a usage
 * error, reported through `reportUsage` exactly like the rest of the CLI:
 * the message and usage line on stderr, exit code 125, nothing on stdout.
 */
export function completionCommand(
  buildProgramSource: () => Command,
  reportUsage: (message: string, usage: string) => void,
): Command {
  return new Command('completion')
    .description('Print a shell completion script for bash, zsh or fish')
    .argument('[shell]', `the shell: ${COMPLETION_SHELLS.join(', ')}`)
    .action((shell: string | undefined, _options: unknown, command: Command) => {
      if (command.args.length > 1) {
        reportUsage(`completion: unexpected argument '${command.args[1]}'`, COMPLETION_USAGE)
        return
      }
      if (shell === undefined) {
        reportUsage(`completion: expected one of ${COMPLETION_SHELLS.join(', ')}`, COMPLETION_USAGE)
        return
      }
      if (!(COMPLETION_SHELLS as readonly string[]).includes(shell)) {
        reportUsage(`completion: unknown shell '${shell}': expected one of ${COMPLETION_SHELLS.join(', ')}`, COMPLETION_USAGE)
        return
      }
      process.stdout.write(completionScript(shell as CompletionShell, buildProgramSource()))
    })
}
