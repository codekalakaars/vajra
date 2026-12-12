#!/usr/bin/env node
// Test-only guard entry point: the public command has no guard subcommand, so kernel tests run a confined command through here with the same arguments the guard used to take.
import { Command } from 'commander'
import { guardCommand } from '../../dist/guard/command.js'

const program = new Command().name('vajra').enablePositionalOptions()
program.addCommand(guardCommand())
program.parseAsync(process.argv).catch((error) => {
  process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
