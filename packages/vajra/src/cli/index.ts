#!/usr/bin/env node

// Must stay the first import: it runs before the native addon is loaded, so an
// unsupported platform gets the real reason rather than a loader error.
import '@codekalakaars/vajra-sandbox/platform-guard'
import { CommanderError } from 'commander'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildSessionProgram, isSessionInvocation, usageError, usageFor } from './session-program.js'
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
    // pure startup cost. Anything else builds the full tree in program.ts.
    const program = isSessionInvocation(process.argv.slice(2))
      ? buildSessionProgram()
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
