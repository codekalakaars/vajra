#!/usr/bin/env node

// Must stay the first import: it runs before the native addon is loaded, so an
// unsupported platform gets the real reason rather than a loader error.
import '@codekalakaars/vajra-sandbox/platform-guard'
import { Command } from 'commander'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { AGENTS, type AgentName } from '../guard/agents.js'
import { doctorCommand } from './doctor.js'
import { initCommand } from './init.js'
import { runCommand, runProtectedShell } from './shell.js'

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const known = AGENTS.map(agent => agent.name).join(', ')

const program = new Command()

program
  .name('vajra')
  .description('Confine a shell so an AI coding agent running inside it cannot go haywire')
  .version(readPackageVersion())
  // The run and agent subcommands pass the command's own flags through untouched.
  .enablePositionalOptions()
  .option('--no-browser', 'Do not open the control page in a browser; its address is printed instead')

program.addCommand(doctorCommand())
program.addCommand(initCommand())

program.addCommand(
  new Command('run')
    .description('Run one command confined to this project, with only its own agent state')
    .argument('<command...>', 'The command and its arguments. Put them after -- so Vajra options stay Vajra\'s')
    .allowUnknownOption(true)
    .passThroughOptions()
    .option('--no-browser', 'Do not open the control page in a browser; its address is printed instead')
    .option('--agent <name>', `Which agent's state to grant: ${known}, or none (default: the command's own name, or none)`)
    .addHelpText(
      'after',
      `
The command inherits stdin, stdout and stderr unchanged, so pipes work and a command with no
terminal still runs. Vajra writes its own messages to stderr only, so stdout carries exactly
the command's output. The exit code is the command's own, or:

  125  Vajra could not start (bad option, no such project, cannot confine here)
  126  the command could not be executed
  127  the command was not found

Examples:
  vajra run -- make test
  vajra run --agent claude -- claude --model opus
  vajra run --no-browser --agent none -- sh -c 'ls'

A named --agent grants only that agent's own directories. The other agents' state directories
do not exist in the view at all. Without --agent, a command named claude, opencode, codex or pi
is recognised by name; anything else gets no agent state.
`,
    )
    .action(async (command: string[], options: { browser: boolean; agent?: string }) => {
      process.exitCode = await runCommand({ browser: options.browser, command, ...(options.agent !== undefined ? { agent: options.agent } : {}) })
    }),
)

/**
 * `vajra claude` and the other known agents: the same as `vajra run --agent <name> -- <name> ...`.
 * The agent's own flags pass through unchanged; Vajra's flags, such as `--no-browser`, go before
 * the agent name (`vajra --no-browser claude`).
 */
function agentCommand(name: AgentName): Command {
  return new Command(name)
    .description(`Run ${name} confined to this project, with only ${name}'s own state`)
    .argument('[args...]', `Arguments for ${name}, passed through unchanged`)
    .allowUnknownOption(true)
    .passThroughOptions()
    .action(async (args: string[]) => {
      process.exitCode = await runCommand({ browser: program.opts().browser, command: [name, ...args], agent: name })
    })
}

for (const agent of AGENTS) program.addCommand(agentCommand(agent.name))

program.action(async (options: { browser: boolean }) => {
  await runProtectedShell({ browser: options.browser })
})

program.parseAsync().catch((error: unknown) => {
  process.stderr.write(`vajra: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
