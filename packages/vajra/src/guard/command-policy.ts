import { describeValue, PolicyFileError } from './policy-error.js'

// Which commands the shell answers with a refusal instead of running. A rule is a program ("terraform") or a program and its first words ("npm publish", "git push --force"). What each kind of rule is worth differs, and docs/command-rules.md says how: a whole program is also masked where it is installed, a rule with words is checked by name only.

export interface CommandsPolicy {
  block: string[]
  allow: string[]
}

export interface CommandLayer {
  source: string
  block?: readonly string[]
  allow?: readonly string[]
}

export interface CommandRule {
  rule: string
  effect: 'block' | 'allow'
  source: string
}

export interface CommandVerdict {
  allowed: boolean
  rule: CommandRule | null
}

// Refused in every session whatever the rules say: the kernel layers refuse what they do, so allowing the name would only change the message.
export const NEVER_COMMANDS = ['sudo', 'doas', 'su', 'mount', 'umount', 'fusermount', 'fusermount3', 'unshare', 'nsenter', 'chroot']

// Commands whose effect leaves this machine and cannot be taken back: publishing a package, and applying or destroying infrastructure. Git is not here, because Git access and the network already decide what a push can do. Kept short: a refusal nobody expects costs more than it saves.
export const BUILT_IN_COMMANDS: CommandsPolicy = {
  block: [
    'npm publish', 'npm unpublish', 'npm deprecate', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'bun publish',
    'cargo publish', 'cargo yank', 'gem push', 'gem yank', 'twine upload', 'uv publish', 'poetry publish', 'docker push',
    'terraform apply', 'terraform destroy', 'tofu apply', 'tofu destroy', 'pulumi up', 'pulumi destroy',
    'kubectl delete', 'helm uninstall', 'gh repo delete', 'gh release delete',
  ],
  allow: ['npm publish --dry-run', 'pnpm publish --dry-run', 'cargo publish --dry-run'],
}

// Options that always take the next word as their value, so that word is certainly not a subcommand. No list is complete: a word after an option named in neither list may be either, and a blocking rule then takes it to be a value (see matches).
export const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  npm: ['--scope', '--location', '--omit', '--include', '--globalconfig', '--script-shell', '--node-options', '--cafile', '--proxy', '--https-proxy', '--noproxy', '--registry', '--prefix', '-C', '--userconfig', '--cache', '--loglevel', '--workspace', '-w', '--tag', '--otp', '--access'],
  pnpm: ['--reporter', '--config-dir', '--store-dir', '--registry', '--dir', '-C', '--filter', '-F', '--loglevel', '--tag', '--otp', '--access'],
  yarn: ['--cwd', '--registry', '--tag', '--otp', '--access'],
  bun: ['--cwd', '--registry', '--config', '-c', '--tag', '--otp', '--access'],
  cargo: ['--config', '-C', '-Z', '--color', '--manifest-path', '--registry', '--token', '-p', '--package'],
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '-m', '--message', '--grep', '-o', '--push-option'],
  gh: ['-R', '--repo', '--hostname'],
  docker: ['--tlscacert', '--tlscert', '--tlskey', '--context', '-c', '--config', '-H', '--host', '-l', '--log-level'],
  kubectl: ['--as', '--as-group', '--request-timeout', '-v', '--v', '-n', '--namespace', '--context', '--cluster', '--kubeconfig', '--user', '-s', '--server', '--token'],
  helm: ['--kube-apiserver', '--kube-token', '--registry-config', '-n', '--namespace', '--kube-context', '--kubeconfig'],
  uv: ['--directory', '--project', '--config-file', '--color', '--token', '--index'],
  poetry: ['-C', '--directory', '-P', '--project'],
  pulumi: ['-C', '--cwd', '--color', '-s', '--stack'],
}

// Options known to take no value, so the word after them is a subcommand: "npm --silent run publish" runs a script. Every --no-... option is one as well.
export const PLAIN_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  npm: ['-s', '--silent', '-q', '--quiet', '-d', '-dd', '--verbose', '-g', '--global', '-y', '--yes', '-f', '--force', '--json', '--dry-run', '--color', '--workspaces', '-ws', '--offline', '--prefer-offline', '--ignore-scripts', '--if-present'],
  pnpm: ['-s', '--silent', '-r', '--recursive', '-w', '--workspace-root', '-g', '--global', '--dry-run', '--color', '--offline', '--if-present'],
  yarn: ['-s', '--silent', '--offline', '--json', '--verbose'],
  bun: ['--silent', '--dry-run', '--bun', '-b'],
  cargo: ['-v', '-vv', '--verbose', '-q', '--quiet', '--locked', '--offline', '--frozen', '--dry-run'],
  git: ['-p', '-P', '--paginate', '--bare', '--literal-pathspecs', '-v'],
}

const MAX_WORDS = 6
const MAX_LENGTH = 120
const MAX_RULES = 200
const PROGRAM = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/
const PLAIN = /^[A-Za-z0-9@%+=:,._/-]+$/
const SESSION_PROGRAMS = new Set(['sh', 'dash', 'bash', 'node', 'env', 'bwrap', 'vajra', 'cat', 'dirname'])
// Built into sh, bash or zsh: the shell answers these itself and never looks for a file, so a rule would promise what it cannot do.
const SHELL_BUILTINS = new Set(['alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen', 'complete', 'continue', 'declare', 'dirs', 'disown', 'echo', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help', 'history', 'jobs', 'kill', 'let', 'local', 'logout', 'popd', 'printf', 'pushd', 'pwd', 'read', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'suspend', 'test', 'time', 'times', 'trap', 'true', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait'])
const LAUNCHERS = new Set(['claude', 'opencode', 'codex'])
const LAUNCHER_FILES = new Set(['notice.md', 'codex-instructions', 'blocked.txt', 'clip-client.mjs', 'xclip', 'wl-paste', 'vajra-paste'])

export const ruleWords = (rule: string): string[] => rule.split(' ')

function parseRule(raw: unknown, effect: 'block' | 'allow', fail: (message: string) => never): string {
  if (typeof raw !== 'string') return fail(`each rule must be a string such as "npm publish", not ${describeValue(raw)}`)
  const words = raw.trim().split(/[ \t]+/)
  const program = words[0] as string
  const rule = words.join(' ')
  const shown = JSON.stringify(raw.slice(0, 60))
  if (rule === '') return fail('a rule is empty; write a program, or a program and its first words')
  if (rule.length > MAX_LENGTH || words.length > MAX_WORDS) return fail(`rule ${shown} is too long; a rule is at most ${MAX_WORDS} words and ${MAX_LENGTH} characters`)
  if (!words.every(word => PLAIN.test(word))) return fail(`rule ${shown} must be plain words: no quotes, wildcards or shell syntax`)
  if (program.includes('/')) return fail(`rule ${shown} must start with a program name, not a path`)
  if (!PROGRAM.test(program)) return fail(`rule ${shown} must start with a program name`)
  if (LAUNCHER_FILES.has(program) || (LAUNCHERS.has(program) && words.length > 1)) return fail(`rule ${shown} names one of Vajra's own launcher files; block an agent whole, or not at all`)
  if (SESSION_PROGRAMS.has(program)) return fail(`rule ${shown} names ${program}, which the session itself needs`)
  if (SHELL_BUILTINS.has(program)) return fail(`rule ${shown} names ${program}, which is built into the shell, so a rule cannot stop it`)
  if (effect === 'block' && words.length > 1 && NEVER_COMMANDS.includes(program)) return fail(`rule ${shown} is not needed: ${program} can never work in this sandbox`)
  if (effect === 'allow' && NEVER_COMMANDS.includes(program)) return fail(`rule ${shown} cannot be allowed: ${program} can never work in this sandbox`)
  return rule
}

export function parseCommandsPolicy(value: unknown, path: string, where: string): CommandsPolicy {
  const fail = (message: string): never => { throw new PolicyFileError(`${path}: ${where} ${message}`) }
  const out: CommandsPolicy = { block: [], allow: [] }
  if (value === undefined) return out
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(`must be an object, not ${describeValue(value)}`)
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) if (key !== 'block' && key !== 'allow') fail(`has unknown key "${key}"; known keys are block, allow`)
  for (const effect of ['block', 'allow'] as const) {
    const list = record[effect]
    if (list === undefined) continue
    if (!Array.isArray(list)) return fail(`"${effect}" must be a list of rules, not ${describeValue(list)}`)
    if (list.length > MAX_RULES) fail(`"${effect}" holds ${list.length} rules; at most ${MAX_RULES} are accepted`)
    for (const entry of list) {
      const rule = parseRule(entry, effect, fail)
      if (!out[effect].includes(rule)) out[effect].push(rule)
    }
  }
  const both = out.block.find(rule => out.allow.includes(rule))
  if (both !== undefined) fail(`has "${both}" both blocked and allowed; keep one`)
  return out
}

// Whether a word anywhere on the line could turn an option back off: --no-dry-run, --dry-run=false, a following "false", and the shortened and one-dash forms npm accepts. An allowed use such as "npm publish --dry-run" holds only when there is none, wherever it stands: programs differ in which word belongs to which option, and being wrong here publishes. A refusal too many is the safe side.
export const OFF_WORDS = ['false', 'no', '0', 'null']

export function doubtfulForms(option: string): string[] {
  const name = option.replace(/^--?/, '')
  const starts = Array.from({ length: name.length }, (_, index) => name.slice(0, index + 1))
  return ['-', '--'].flatMap(dash => starts.flatMap(start => [`${dash}no-${start}`, `${dash}${start}`]))
    // One dash and one letter is a different option (npm's -d only sets how much it prints).
    .filter(form => form !== option && !/^-[a-z]$/.test(form))
}

// Words that are only ever the value of the option before them ("npm --color always publish"), never a subcommand.
export const VALUE_WORDS = ['always', 'never', 'auto', 'true', 'false', 'null']

const namedWords = (rule: string): string[] => ruleWords(rule).slice(1).filter(word => !word.startsWith('-'))
const optionWords = (rule: string): string[] => ruleWords(rule).slice(1).filter(word => word.startsWith('-'))

// Whether every command the first rule names is one the second names too. Judged on the rules themselves, not by reading one as a command, where an option could swallow the word after it.
export function ruleWithin(narrow: string, wide: string): boolean {
  const named = namedWords(narrow)
  return ruleWords(narrow)[0] === ruleWords(wide)[0]
    && namedWords(wide).every((word, index) => named[index] === word)
    && optionWords(wide).every(option => optionWords(narrow).includes(option))
}

function matches(words: readonly string[], rule: string, effect: CommandRule['effect']): boolean {
  const [program, ...args] = words
  const takesValue = VALUE_OPTIONS[program as string] ?? []
  const takesNone = PLAIN_OPTIONS[program as string] ?? []
  const named = namedWords(rule)
  const flags: string[] = []
  let found = 0
  let failed = false
  let ended = false
  // What the word after the last option is: certainly its value, perhaps its value, or a word of its own.
  let next: 'value' | 'perhaps' | 'word' = 'word'
  let afterOption = false
  for (const arg of args) {
    const kind = next
    const after = afterOption
    next = 'word'
    afterOption = false
    if (kind === 'value') continue
    if (!ended && arg === '--') { ended = true; continue }
    if (!ended && arg.startsWith('-') && arg !== '-') {
      flags.push(arg)
      afterOption = true
      next = takesValue.includes(arg) ? 'value' : arg.includes('=') || arg.startsWith('--no-') || takesNone.includes(arg) ? 'word' : 'perhaps'
      continue
    }
    if (after && VALUE_WORDS.includes(arg)) continue
    if (failed || found === named.length) continue
    // "+nightly" is cargo's toolchain, before the subcommand.
    if (arg.startsWith('+')) continue
    // In doubt a block still matches and an allowed use does not, even when the doubtful word is the right one.
    if (effect === 'allow' && kind === 'perhaps') failed = true
    else if (arg === named[found]) found += 1
    else if (kind !== 'perhaps') failed = true
  }
  if (failed || found < named.length) return false
  return optionWords(rule).every(option => effect === 'block'
    ? flags.some(flag => flag === option || flag.startsWith(`${option}=`))
    : flags.includes(option) && !args.some(arg => OFF_WORDS.includes(arg) || arg.startsWith(`${option}=`) || doubtfulForms(option).some(form => arg === form || arg.startsWith(`${form}=`))))
}

// Later layers win for the same rule, and blocking a rule also ends what an earlier layer allowed within it: "block npm" in the configuration is not left with the built-in dry run. The result is in deciding order: more words first, and a block before an allow of the same length, so the first rule that matches is the answer.
export function resolveCommandRules(layers: readonly CommandLayer[]): CommandRule[] {
  const rules = new Map<string, CommandRule>()
  for (const { source, block = [], allow = [] } of layers) {
    for (const rule of allow) rules.set(rule, { rule, effect: 'allow', source })
    for (const rule of block) {
      for (const [known, held] of rules) if (held.effect === 'allow' && held.source !== source && known !== rule && ruleWithin(known, rule)) rules.delete(known)
      rules.set(rule, { rule, effect: 'block', source })
    }
  }
  return [...rules.values()].sort((a, b) =>
    ruleWords(b.rule).length - ruleWords(a.rule).length
    || (a.effect === b.effect ? 0 : a.effect === 'block' ? -1 : 1)
    || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0))
}

export const commandRulesFor = (program: string, rules: readonly CommandRule[]): CommandRule[] =>
  rules.filter(rule => ruleWords(rule.rule)[0] === program)

// The same walk the script in session/command-shims.ts makes; command-rules.test.mjs compares the two on the same words.
export function judgeCommand(words: readonly string[], rules: readonly CommandRule[]): CommandVerdict {
  const program = words[0]
  if (program === undefined) return { allowed: true, rule: null }
  const rule = commandRulesFor(program, rules).find(candidate => matches(words, candidate.rule, candidate.effect))
  return rule === undefined ? { allowed: true, rule: null } : { allowed: rule.effect === 'allow', rule }
}

export class CommandTextError extends Error {}

// Splits one plain command the way a shell would. Anything whose result depends on a running shell (a variable, a pattern, a pipe) is refused, because a verdict on it would be a guess.
export function splitCommand(text: string): string[] {
  const fail = (why: string): never => { throw new CommandTextError(`this is not one plain command: ${why}`) }
  const words: string[] = []
  let word: string | null = null
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string
    if (char < ' ' && char !== '\t') fail('it holds a line break or a control character')
    if (quote === "'") {
      if (char === "'") quote = null
      else word += char
      continue
    }
    if (char === '$' || char === '`') fail('a variable or a nested command is only known when it runs')
    if (char === '\\') {
      const next = text[i + 1]
      if (next === undefined) return fail('it ends in a backslash')
      if (quote === '"' && !'"\\$`'.includes(next)) { word += char; continue }
      word = (word ?? '') + next
      i += 1
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      else word += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; word ??= ''; continue }
    if (char === ' ' || char === '\t') {
      if (word !== null) { words.push(word); word = null }
      continue
    }
    if (';|&<>()'.includes(char)) fail(`"${char}" joins or redirects commands; ask about one at a time`)
    if ('*?['.includes(char) || (char === '~' && word === null)) fail(`"${char}" is expanded only when it runs; quote it if it is meant literally`)
    word = (word ?? '') + char
  }
  if (quote !== null) fail('a quote is not closed')
  if (word !== null) words.push(word)
  let start = 0
  while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start] as string)) start += 1
  if (start === words.length) fail('there is no command in it')
  return words.slice(start)
}
