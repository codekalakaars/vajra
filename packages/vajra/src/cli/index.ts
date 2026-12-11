#!/usr/bin/env node

// Must stay the first import: it runs before the native addon is loaded, so an
// unsupported platform gets the real reason rather than a loader error.
import '@codekalakaars/vajra-sandbox/platform-guard'
// Second, before everything else loads: enabling Node's compile cache here
// (in a validated 0700 state directory, or not at all) is what lets the
// imports below reuse compiled code. It creates nothing without a HOME or
// an absolute XDG_STATE_HOME, and never refuses a command.
import '../compile-cache.js'
import { CommanderError } from 'commander'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { baseProgram, buildSessionProgram, firstCommandWord, hasRootVersionFlag, isSessionHelpInvocation, isSessionInvocation, strict, usageError, usageFor } from './session-program.js'
import { briefSafe } from './display.js'
import { timingMark } from '../timing.js'

// With VAJRA_TIMING=1 this line says how long loading the session tree took; a
// full-tree invocation reports the tree it actually loaded instead (below).
timingMark('imports')

/** Words that only print (help, version, completion, the man page) need no home directory. */
function isPurePrint(args: readonly string[]): boolean {
  const valueOptions = new Set(['--project', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent'])
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string
    if (token === '--') return false
    if (token === '--help' || token === '-h' || token === '--version' || token === '-V') return true
    if (token.startsWith('--')) {
      if (!token.includes('=') && valueOptions.has(token)) i += 1
      continue
    }
    if (token.startsWith('-')) continue
    return token === 'completion' || token === 'manpage' || token === 'help'
  }
  return false
}

/**
 * The subcommands a named invocation loads on their own: each entry imports
 * only that command's module, so `vajra status` does not load the dashboard
 * page, the broker proxy or the doctor checks. `completion` and `manpage`
 * are not here — they render the whole tree — and neither is `help`, whose
 * answer is the whole tree's listing. The command objects are the very
 * factories `program.ts` registers in the full tree, so a lazy tree and the
 * full tree run a command identically; the full tree remains the one place
 * every command's shape is defined for printing.
 */
const LAZY_COMMANDS: Readonly<Record<string, () => Promise<ReturnType<typeof import('./status.js').statusCommand>>>> = {
  doctor: async () => (await import('./doctor.js')).doctorCommand(),
  why: async () => (await import('./why.js')).whyCommand(),
  config: async () => (await import('./config.js')).configCommand(),
  init: async () => (await import('./init.js')).initCommand(),
  wrappers: async () => (await import('./wrappers.js')).wrappersCommand(),
  activity: async () => (await import('./activity.js')).activityCommand(),
  bugreport: async () => (await import('./bugreport.js')).bugreportCommand(),
  status: async () => (await import('./status.js')).statusCommand(),
  stop: async () => (await import('./status.js')).stopCommand(),
  restart: async () => (await import('./restart.js')).restartCommand(),
  undo: async () => (await import('./undo.js')).undoCommand(),
  trust: async () => (await import('./trust.js')).trustCommand(),
  ui: async () => (await import('./ui.js')).uiCommand(),
  'opencode-broker': async () => (await import('./opencode-broker.js')).opencodeBrokerCommand(),
}

/** The root both trees start from, plus the one named subcommand. */
async function lazyProgram(word: string) {
  const program = baseProgram()
  program.addCommand(strict(await (LAZY_COMMANDS[word] as () => Promise<ReturnType<typeof import('./status.js').statusCommand>>)()))
  return program
}

export async function main(): Promise<void> {
  // A reader that goes away (`vajra --help | head -1`) or a closed stdout must not become
  // Node's unhandled-'error' stack trace: the write failed, the answer is simply not
  // deliverable, and 1 says so without the trace.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'EBADF') process.exit(1)
  })
  // Without HOME every stateful command would silently fall back to the password entry's
  // home (Node's `homedir()`), writing records and config into a home the caller never
  // named — in a service or container, possibly `/root`'s. Refuse instead, before the
  // parser builds anything; pure printing (help, version, completion, manpage) needs no home.
  const args = process.argv.slice(2)
  if (!isPurePrint(args) && (process.env.HOME === undefined || process.env.HOME === '')) {
    usageError('HOME is not set; set HOME to your home directory (for example HOME=/home/you) and run the command again', usageFor(args))
    return
  }
  try {
    // A session (`vajra`, `vajra run`, `vajra <agent>`) builds only the session
    // tree: loading every other subcommand's module for each T3 Code turn was
    // pure startup cost. The root's `--version` and a session command's
    // `--help` are answered from that same light tree, and a named
    // subcommand builds the root plus only its own command (see
    // `lazyCommand`): loading every subcommand's module — the dashboard,
    // the broker, the doctor checks — to run one of them was pure cost too.
    // Anything that needs the whole tree's shape (the root `--help`, an
    // unknown command, completion, the man page) still builds it in
    // program.ts, which completion and the man page also walk, so the two
    // cannot drift apart in what either prints.
    const argv = process.argv.slice(2)
    const word = firstCommandWord(argv)
    const program = isSessionInvocation(argv) || hasRootVersionFlag(argv) || isSessionHelpInvocation(argv)
      ? buildSessionProgram()
      : word !== undefined && word in LAZY_COMMANDS
        ? await lazyProgram(word)
        : (await import('./program.js')).buildProgram()
    await program.parseAsync()
  } catch (error: unknown) {
    if (error instanceof CommanderError) {
      // Help and version are successful exits; Commander already printed them to stdout.
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version' || error.code === 'commander.help') return
      usageError(error.message.replace(/^error: /, ''), usageFor(process.argv.slice(2)))
      return
    }
    process.stderr.write(`vajra: ${briefSafe(error instanceof Error ? error.message : String(error), 1000)}\n`)
    process.exitCode = 1
  }
}

// Run only as the entry point, never on import: completion generation and
// the tests build the same command tree (program.ts) without parsing the
// importer's argv. realpath resolves a `vajra` bin symlink to this file.
let isEntryPoint = false
try {
  isEntryPoint = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
} catch {
  isEntryPoint = false
}
if (isEntryPoint) void main()
