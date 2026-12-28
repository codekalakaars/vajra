#!/usr/bin/env node

// Must stay the first import: it runs before the native addon is loaded, so an unsupported platform gets the real reason rather than a loader error.
import '@codekalakaars/vajra-sandbox/platform-guard'
// Second, before everything else loads: enabling Node's compile cache here (in a validated 0700 state directory, or not at all) is what lets the imports below reuse compiled code.
import '../compile-cache.js'
import { CommanderError } from 'commander'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { baseProgram, buildSessionProgram, firstCommandWord, hasRootVersionFlag, isSessionHelpInvocation, isSessionInvocation, strict, usageError, usageFor } from './session-program.js'
import { briefSafe } from './display.js'
import { printWrapped } from './format.js'
import { timingMark } from '../timing.js'

timingMark('imports')

function isPurePrint(args: readonly string[]): boolean {
  const valueOptions = new Set(['--project', '--policy', '--allow-edit', '--allow-write', '--allow-delete', '--deny-read', '--block-command', '--allow-command', '--permissions-from', '--preset', '--network', '--allow-loopback', '--publish', '--max-processes', '--max-disk', '--max-memory', '--max-cpu', '--overload-grace', '--cgroup-dir', '--name', '--agent', '--session', '--op', '--operation', '--git'])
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

const LAZY_COMMANDS: Readonly<Record<string, () => Promise<ReturnType<typeof import('./status.js').statusCommand>>>> = {
  doctor: async () => (await import('./doctor.js')).doctorCommand(),
  why: async () => (await import('./why.js')).whyCommand(),
  config: async () => (await import('./config.js')).configCommand(),
  settings: async () => (await import('./settings.js')).settingsCommand(),
  init: async () => (await import('./init.js')).initCommand(),
  activity: async () => (await import('./activity.js')).activityCommand(),
  bugreport: async () => (await import('./bugreport.js')).bugreportCommand(),
  session: async () => (await import('./session-permissions.js')).sessionCommand(),
  status: async () => (await import('./status.js')).statusCommand(),
  stop: async () => (await import('./status.js')).stopCommand(),
  restart: async () => (await import('./restart.js')).restartCommand(),
  undo: async () => (await import('./undo.js')).undoCommand(),
  trust: async () => (await import('./trust.js')).trustCommand(),
  'helper-login': async () => (await import('./helper-login.js')).helperLoginCommand(),
  'codex-service': async () => (await import('./helper-login.js')).codexServiceCommand(),
  ui: async () => (await import('./ui.js')).uiCommand(),
}

async function lazyProgram(word: string) {
  const program = baseProgram()
  program.addCommand(strict(await (LAZY_COMMANDS[word] as () => Promise<ReturnType<typeof import('./status.js').statusCommand>>)()))
  return program
}

export async function main(): Promise<void> {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE' || error.code === 'EBADF') process.exit(1)
  })
  // Without HOME every stateful command would silently fall back to the password entry's home (Node's homedir()), writing records and config into a home the caller never named — possibly /root's in a service or container. Refuse instead.
  const args = process.argv.slice(2)
  if (!isPurePrint(args) && (process.env.HOME === undefined || process.env.HOME === '')) {
    usageError('HOME is not set; set HOME to your home directory (for example HOME=/home/you) and run the command again', usageFor(args))
    return
  }
  try {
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
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version' || error.code === 'commander.help') return
      usageError(error.message.replace(/^error: /, ''), usageFor(process.argv.slice(2)))
      return
    }
    printWrapped(`vajra: ${briefSafe(error instanceof Error ? error.message : String(error), 1000)}`, process.stderr, { indent: ' '.repeat(7) })
    process.exitCode = 1
  }
}

let isEntryPoint = false
try {
  isEntryPoint = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
} catch {
  isEntryPoint = false
}
if (isEntryPoint) void main()
