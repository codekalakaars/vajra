// OpenCode 2.5.1 by default attaches to a background server ("service") running outside any sandbox, whose
// commands then run outside it. Inside the sandbox it must always use its own private server instead, which is
// what --standalone selects. The flag is global on the TUI and on run, mini, session, api, models, reload,
// machine, auth and stats (checked against the real binary's --help), and unknown to service, serve, acp,
// debug, mcp, plugin, pair, upgrade, update and uninstall, which manage or are that server or need no client
// server at all; adding it there would only break them. A user- or agent-given --server names a server to run
// commands on instead, so it is refused rather than silently dropped or left beside --standalone (which
// OpenCode itself rejects as a combination): connecting to a named outside server is the escape this prevents.

export const OPENCODE_NO_STANDALONE_SUBCOMMANDS: readonly string[] = [
  'service', 'serve', 'acp', 'debug', 'mcp', 'plugin', 'pair', 'upgrade', 'update', 'uninstall',
]

// Long flags that take the next word as their value, so that word is never taken for the subcommand.
export const OPENCODE_VALUE_FLAGS: readonly string[] = [
  '--model', '--session', '--prompt', '--agent', '--log-level', '--title', '--file', '--format',
  '--hostname', '--port', '--data', '--header', '--param', '--url', '--cors', '--method', '--project',
  '--days', '--year', '--limit', '--server',
]

export const OPENCODE_VALUE_SHORT_FLAGS: readonly string[] = ['m', 's', 'p', 'f']

export const OPENCODE_SERVER_REFUSAL = 'vajra: refusing opencode --server inside this sandbox: it would run the agent on a server outside the sandbox, where its commands are not confined. OpenCode here runs with its own private server instead; run the command without --server'

export type OpencodeStandalonePlan =
  | { action: 'inject' }
  | { action: 'keep' }
  | { action: 'refuse-server' }

// `args` is OpenCode's own arguments, without its program name. Flags after a `--` are the command's message,
// not OpenCode's, so the scan stops there.
export function planOpencodeStandalone(args: readonly string[]): OpencodeStandalonePlan {
  let firstPositional: string | null = null
  let standalone = false
  let skipValue = false
  for (const word of args) {
    if (word === '--') break
    if (word === '--server' || word.startsWith('--server=')) return { action: 'refuse-server' }
    if (word === '--standalone') standalone = true
    if (skipValue) {
      skipValue = false
      continue
    }
    if (word.startsWith('--')) {
      if (!word.includes('=') && OPENCODE_VALUE_FLAGS.includes(word)) skipValue = true
      continue
    }
    if (word.startsWith('-') && word.length > 1) {
      // A short cluster whose last letter takes a value consumes the next word only when nothing is attached.
      const letters = word.slice(1)
      const last = letters.at(-1)
      if (last !== undefined && OPENCODE_VALUE_SHORT_FLAGS.includes(last) && letters.length === 1) skipValue = true
      continue
    }
    if (firstPositional === null) firstPositional = word
  }
  if (firstPositional !== null && OPENCODE_NO_STANDALONE_SUBCOMMANDS.includes(firstPositional)) return { action: 'keep' }
  if (standalone) return { action: 'keep' }
  return { action: 'inject' }
}

// The arguments to run OpenCode with, or null when they name a server to connect to.
export function opencodeStandaloneArgs(args: readonly string[]): string[] | null {
  const plan = planOpencodeStandalone(args)
  if (plan.action === 'refuse-server') return null
  return plan.action === 'inject' ? ['--standalone', ...args] : [...args]
}
