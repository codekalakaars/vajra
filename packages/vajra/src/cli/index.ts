#!/usr/bin/env node

// Must stay the first import: it runs before the native addon is loaded, so an
// unsupported platform gets the real reason rather than a loader error.
import '@codekalakaars/vajra-sandbox/platform-guard'
import { CommanderError } from 'commander'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildProgram, usageError, usageFor } from './program.js'

export async function main(): Promise<void> {
  try {
    await buildProgram().parseAsync()
  } catch (error: unknown) {
    if (error instanceof CommanderError) {
      // Help and version are successful exits; Commander already printed them to stdout.
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version' || error.code === 'commander.help') return
      usageError(error.message.replace(/^error: /, ''), usageFor(process.argv.slice(2)))
      return
    }
    process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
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
