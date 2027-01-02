import { configCommand } from './config.js'
import { settingsCommand } from './settings.js'
import { doctorCommand } from './doctor.js'
import { initCommand } from './init.js'
import { activityCommand } from './activity.js'
import { sessionCommand } from './session-permissions.js'
import { bugreportCommand } from './bugreport.js'
import { whyCommand } from './why.js'
import { completionCommand } from './completion.js'
import { manpageCommand } from './manpage.js'
import { statusCommand, stopCommand } from './status.js'
import { restartCommand } from './restart.js'
import { undoCommand } from './undo.js'
import { trustCommand } from './trust.js'
import { helperLoginCommand, codexServiceCommand } from './helper-login.js'
import { uiCommand } from './ui.js'
import { addSessionCommands, baseProgram, strict, usageError } from './session-program.js'

export { RUN_USAGE, ROOT_USAGE, WHY_USAGE, usageError, usageFor } from './session-program.js'

export function buildProgram() {
  const program = baseProgram()
  program.addHelpText('after', `
Start here:
  vajra doctor                 check this machine can confine an agent
  vajra claude                 run Claude confined to this folder (also opencode, codex)
  vajra init                   propose a policy for this project and print or export it (--print, --json; --yes also writes a compatibility .vajra.json)
  vajra trust                  manage the legacy trust record for a cloned project's .vajra.json (never used to authorise a launch)
  vajra why src/app.ts         what a confined agent may do with a path, and which rule decided
  vajra why example.com:443    the same for a host
  vajra activity show last     what the last session changed and which hosts it reached
  vajra session permissions    what the last session was allowed to do
  vajra settings               the defaults new sessions start with, and where each comes from (set them per project or globally)
  vajra bugreport              write a privacy-scrubbed support bundle to attach to a GitHub issue

A checkout .vajra.json is not read at launch. The balanced preset protects existing project files
and folders as read-only and can create new names at the project root when no hidden name blocks
it. The restricted network reaches the agent's model API and the package registries the project
uses. For one session, let the agent work in a folder with --allow-edit, or give one right with
--allow-write, --allow-delete or --deny-read; reuse an earlier session's grants with
--permissions-from, or apply a policy file with --policy <path>. Dashboard drafts apply inside the same session (rights and Git changes
restart it; a network allow addition applies live) and touch no checkout file.
Docs: docs/quickstart.md in the Vajra repository.`)

  program.addCommand(strict(doctorCommand()))
  program.addCommand(strict(whyCommand()))
  program.addCommand(strict(configCommand()))
  program.addCommand(strict(settingsCommand()))
  program.addCommand(strict(initCommand()))
  program.addCommand(strict(activityCommand()))
  program.addCommand(strict(sessionCommand()))
  program.addCommand(strict(bugreportCommand()))
  program.addCommand(strict(statusCommand()))
  program.addCommand(strict(stopCommand()))
  program.addCommand(strict(restartCommand()))
  program.addCommand(strict(undoCommand()))
  program.addCommand(strict(trustCommand()))
  program.addCommand(strict(uiCommand()))
  program.addCommand(strict(helperLoginCommand()))
  program.addCommand(strict(codexServiceCommand()), { hidden: true })
  program.addCommand(strict(completionCommand(() => buildProgram(), usageError)))
  program.addCommand(strict(manpageCommand(() => buildProgram())), { hidden: true })

  addSessionCommands(program)

  return program
}
