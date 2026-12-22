import { accessSync, chmodSync, constants, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { commandRulesFor, doubtfulForms, NEVER_COMMANDS, OFF_WORDS, PLAIN_OPTIONS, ruleWords, VALUE_OPTIONS, VALUE_WORDS, type CommandRule } from '../guard/command-policy.js'

// The scripts that answer for a program with command rules. Every word a rule or an option list puts in a script was checked against a plain-character pattern (guard/command-policy.ts), and it is still quoted here.

const quoted = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`

const programsOf = (rules: readonly CommandRule[]): string[] => [...new Set(rules.filter(rule => rule.effect === 'block').map(rule => ruleWords(rule.rule)[0] as string))]

// Blocked with no allowed use left: nothing about its arguments has to be looked at.
const blockedWhole = (program: string, rules: readonly CommandRule[]): CommandRule | null => {
  const own = commandRulesFor(program, rules)
  const whole = own.find(rule => rule.rule === program && rule.effect === 'block')
  return whole !== undefined && own.every(rule => rule.effect === 'block') ? whole : null
}

const sourceText = (source: string): string => source === 'built-in' ? 'a built-in rule of Vajra'
  : source === 'flag' ? 'a rule given for this session'
    : source === 'policy' ? 'a rule in the session policy'
      : 'a rule in the user\'s configuration'

function refusal(rule: CommandRule): string {
  const never = NEVER_COMMANDS.includes(rule.rule)
  const lines = [
    `vajra: \`${rule.rule}\` is blocked in this sandbox (${sourceText(rule.source)}). It was not run.`,
    'This is a decision, not a fault. Do not look for another way to do the same thing; other commands are not affected.',
    ...(never ? ['It can never work in this sandbox. If the task needs it, tell the user, who can run it outside.'] : [
      'If the task needs it, tell the user what you wanted to run and why. They can run it themselves outside the sandbox,',
      `or start the session with --allow-command '${rule.rule}'.`,
    ]),
  ]
  return `printf '%s\\n' ${lines.map(quoted).join(' ')} >&2\nexit 1\n`
}

const HEADER = '#!/bin/sh\n# Written by vajra for this session: it checks the command against the session\'s rules, then starts the real program.\n'

// Builtins only (no dirname, no subshell): this runs before every call of the program. Only the folders after this one on PATH are searched, read as the shell reads it: no patterns, and an empty entry is the current folder. So two sets of these scripts (one session inside another) lead to the program instead of to each other; when this folder is not on PATH, all of it is.
const start = (program: string): string => `vajra_here=\${0%/*}
vajra_ifs=$IFS
vajra_path=$PATH:
set -f
IFS=:
vajra_past=1
for vajra_dir in $vajra_path; do
  if [ "\${vajra_dir:-.}" -ef "$vajra_here" ]; then vajra_past=; break; fi
done
for vajra_dir in $vajra_path; do
  vajra_dir=\${vajra_dir:-.}
  if [ "$vajra_dir" -ef "$vajra_here" ]; then vajra_past=1; continue; fi
  [ -n "$vajra_past" ] || continue
  if [ -x "$vajra_dir/${program}" ] && [ ! -d "$vajra_dir/${program}" ]; then IFS=$vajra_ifs; exec "$vajra_dir/${program}" "$@"; fi
done
echo "vajra: ${program} was not found on PATH" >&2
exit 127
`

function checked(program: string, rules: readonly CommandRule[]): string {
  const own = commandRulesFor(program, rules)
  const optionsOf = (rule: CommandRule): string[] => ruleWords(rule.rule).slice(1).filter(word => word.startsWith('-'))
  const namedOf = (rule: CommandRule): string[] => ruleWords(rule.rule).slice(1).filter(word => !word.startsWith('-'))
  const options = [...new Set(own.flatMap(optionsOf))]
  // Options an allowed use depends on: any word that could turn one off is looked for on the whole line.
  const eased = [...new Set(own.filter(rule => rule.effect === 'allow').flatMap(optionsOf))]
  const slotOf = (option: string): number => options.indexOf(option) + 1
  const takesValue = VALUE_OPTIONS[program] ?? []
  const takesNone = PLAIN_OPTIONS[program] ?? []
  // One chain in deciding order: the first rule that matches ends it, and an allowed one falls through to the program.
  const conditions = own.map((rule, index) => {
    const named = namedOf(rule).length === 0 ? [] : [`[ "$vajra_k${index + 1}" = ${namedOf(rule).length} ]`]
    const flagged = optionsOf(rule).map(word => rule.effect === 'block' ? `[ -n "$vajra_f${slotOf(word)}" ]` : `[ "$vajra_f${slotOf(word)}" = exact ] && [ -z "$vajra_d${slotOf(word)}" ]`)
    return `${index === 0 ? 'if' : 'elif'} ${[...named, ...flagged].join(' && ') || ':'}; then\n${rule.effect === 'block' ? refusal(rule) : ':\n'}`
  })
  const doubts = eased.map(option => `  case "$vajra_a" in ${[...OFF_WORDS.map(quoted), `${quoted(option)}=*`, ...doubtfulForms(option).flatMap(form => [quoted(form), `${quoted(form)}=*`])].join('|')}) vajra_d${slotOf(option)}=1 ;; esac\n`)
  const seen = options.map((option, index) => `    case "$vajra_a" in ${quoted(option)}) vajra_f${index + 1}=exact ;; ${quoted(option)}=*) vajra_f${index + 1}=\${vajra_f${index + 1}:-value} ;; esac\n`)
  // How far each rule's words have been found: a count, or x once the command cannot be the one it names.
  const steps = own.map((rule, index) => {
    const named = namedOf(rule)
    if (named.length === 0) return ''
    const found = named.map((word, position) => `${quoted(`${position}=${word}`)}) vajra_k${index + 1}=${position + 1} ;;`)
    const other = rule.effect === 'block' ? `[ -n "$vajra_perhaps" ] || vajra_k${index + 1}=x` : `vajra_k${index + 1}=x`
    const step = `case "$vajra_k${index + 1}=$vajra_a" in ${found.join(' ')} ${named.length}=*|x=*) ;; *) ${other} ;; esac`
    // An allowed use needs every word to be certain, so a doubtful one ends it unless its words were already found.
    return rule.effect === 'block' ? `  ${step}\n` : `  if [ -n "$vajra_perhaps" ] && [ "$vajra_k${index + 1}" != ${named.length} ]; then vajra_k${index + 1}=x; else ${step}; fi\n`
  })
  // The same walk as matches() in guard/command-policy.ts.
  return `${HEADER}${own.map((_, index) => `vajra_k${index + 1}=0`).join(' ')} ${options.map((_, index) => `vajra_f${index + 1}= vajra_d${index + 1}=`).join(' ')}
vajra_next=word vajra_ended= vajra_after=
for vajra_a in "$@"; do
${doubts.join('')}  vajra_kind=$vajra_next vajra_was=$vajra_after vajra_next=word vajra_after= vajra_option= vajra_perhaps=
  [ "$vajra_kind" = value ] && continue
  if [ -z "$vajra_ended" ]; then
    case "$vajra_a" in
      --) vajra_ended=1; continue ;;
      -) ;;
      -*) vajra_option=1 ;;
    esac
  fi
  if [ -n "$vajra_option" ]; then
${seen.join('')}    vajra_after=1
    case "$vajra_a" in
${takesValue.length === 0 ? '' : `      ${takesValue.map(quoted).join('|')}) vajra_next=value ;;\n`}      *=*|--no-*) ;;
${takesNone.length === 0 ? '' : `      ${takesNone.map(quoted).join('|')}) ;;\n`}      *) vajra_next=perhaps ;;
    esac
    continue
  fi
  if [ -n "$vajra_was" ]; then
    case "$vajra_a" in ${VALUE_WORDS.join('|')}) continue ;; esac
  fi
  [ "$vajra_kind" = perhaps ] && vajra_perhaps=1
  case "$vajra_a" in +*) continue ;; esac
${steps.join('')}done
${conditions.join('')}fi
${start(program)}`
}

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch { return false }
}

export function programInstalled(program: string, pathValue: string): boolean {
  return pathValue.split(':').some(dir => {
    if (!isAbsolute(dir)) return false
    return runnable(`${dir}/${program}`)
  })
}

export function writeCommandShims(dir: string, rules: readonly CommandRule[], options: { pathValue: string }): string[] {
  const written: string[] = []
  for (const program of programsOf(rules)) {
    const whole = blockedWhole(program, rules)
    // Tools choose a package manager by whether its name is on PATH, so a check on arguments must not make a missing program look installed.
    if (whole === null && !programInstalled(program, options.pathValue)) continue
    const file = join(dir, program)
    // An agent's launcher may already be here, read-only; a rule that blocks the agent replaces it.
    rmSync(file, { force: true })
    writeFileSync(file, whole === null ? checked(program, rules) : `${HEADER}${refusal(whole)}`, { flag: 'wx' })
    chmodSync(file, 0o555)
    written.push(program)
  }
  return written
}

export interface CommandMask {
  source: string
  dest: string
  program: string
}

export interface MaskOptions {
  shimDir: string
  pathValue: string
  projectRoot: string
  // Whether the shell's view holds this path at all; a mask over a path that is not there has nowhere to go.
  visible: (path: string) => boolean
}

// The native call, because the JavaScript one folds ".." away before it follows links.
const real = (path: string): string | null => { try { return realpathSync.native(path) } catch { return null } }

// Where a program blocked whole is installed, so its full path is refused too: the refusal is mounted read-only over the file. The file is what is covered, so every name that leads to it is refused; when one of those names is not blocked the file is left alone and the caller says so.
export function commandMasks(rules: readonly CommandRule[], options: MaskOptions): { masks: CommandMask[]; notes: string[] } {
  const masks: CommandMask[] = []
  const notes: string[] = []
  const whole = programsOf(rules).filter(program => blockedWhole(program, rules) !== null)
  if (whole.length === 0) return { masks, notes }
  const dirs = [...new Set(options.pathValue.split(':').filter(isAbsolute))]
  const needed = new Set([real(process.execPath), real('/bin/sh'), real('/bin/bash'), real('/usr/bin/env')])
  // Reading every PATH folder takes tens of milliseconds, so it happens only when a program is blocked whole and found.
  let names: Map<string, Set<string>> | null = null
  const namesOf = (target: string): Set<string> => {
    if (names === null) {
      names = new Map()
      for (const dir of dirs) {
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
        const realDir = real(dir) ?? dir
        for (const entry of entries) {
          const path = entry.isSymbolicLink() ? real(`${dir}/${entry.name}`) : join(realDir, entry.name)
          if (path === null) continue
          const known = names.get(path)
          if (known === undefined) names.set(path, new Set([entry.name]))
          else known.add(entry.name)
        }
      }
    }
    return names.get(target) ?? new Set()
  }
  for (const program of whole) {
    for (const dir of dirs) {
      // Joined as text: a ".." after a link must be followed the way the kernel follows it, not folded away.
      const target = real(`${dir}/${program}`)
      // A file on PATH that is not a program (a PATH holding /etc has a "passwd") is not what the rule is about, and hiding it would break something else.
      if (target === null || !runnable(target)) continue
      if (needed.has(target)) throw new Error(`vajra: the command rule "${program}" would block ${target}, which the session itself needs; remove the rule`)
      if (target === options.projectRoot || target.startsWith(`${options.projectRoot}/`) || !options.visible(target) || masks.some(mask => mask.dest === target)) continue
      // A versioned file such as deploy-1.2 or python3.12 is the program itself; any other name on PATH, Xorg for X included, is a different one.
      const others = [...namesOf(target)].filter(name => name !== program && !whole.includes(name) && !(name === basename(target) && name.startsWith(program) && /^[-._]?v?\d[\d.]*$/.test(name.slice(program.length))))
      if (others.length > 0) {
        notes.push(`"${program}" is blocked by name only: its file ${target} is also ${others.sort().slice(0, 5).map(name => `"${name}"`).join(', ')}, so it can still be started by its full path`)
        continue
      }
      masks.push({ source: join(options.shimDir, program), dest: target, program })
    }
  }
  return { masks, notes: [...new Set(notes)] }
}
