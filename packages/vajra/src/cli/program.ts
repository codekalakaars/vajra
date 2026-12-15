import { configCommand } from './config.js'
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
import { uiCommand } from './ui.js'
import { addSessionCommands, baseProgram, strict, usageError } from './session-program.js'

export { RUN_USAGE, ROOT_USAGE, WHY_USAGE, usageError, usageFor } from './session-program.js'

export function buildProgram() {
  const program = baseProgram()
  program.addHelpText('after', `
Start here:
  vajra doctor                 check this machine can confine an agent
  vajra claude                 run Claude confined to this folder (also opencode, codex)
  vajra init                   propose a .vajra.json for this project, from what it contains
  vajra trust                  review and trust a cloned project's .vajra.json when it asks for more than the defaults
  vajra why src/app.ts         what a confined agent may do with a path, and which rule decided
  vajra why example.com:443    the same for a host
  vajra activity show last     what the last session changed and which hosts it reached
  vajra session permissions    what the last session was allowed to do
  vajra bugreport              write a privacy-scrubbed support bundle to attach to a GitHub issue

With no .vajra.json the balanced default applies: the project's source and output folders and
its manifests (package.json and the like) are writable, the root can create new names, existing
files elsewhere are read-only unless listed, and the network reaches only the agent's model API
and the package registries the project uses. Docs: docs/quickstart.md in the Vajra repository.`)

  program.addCommand(strict(doctorCommand()))
  program.addCommand(strict(whyCommand()))
  program.addCommand(strict(configCommand()))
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
  program.addCommand(strict(completionCommand(() => buildProgram(), usageError)))
  program.addCommand(strict(manpageCommand(() => buildProgram())), { hidden: true })

  addSessionCommands(program)

  return program
}
