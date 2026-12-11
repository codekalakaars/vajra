import { configCommand } from './config.js'
import { doctorCommand } from './doctor.js'
import { initCommand } from './init.js'
import { opencodeBrokerCommand } from './opencode-broker.js'
import { wrappersCommand } from './wrappers.js'
import { activityCommand } from './activity.js'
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

/**
 * The whole `vajra` command tree, built without parsing anything.
 *
 * This is the one place the parser's commands and flags are defined:
 * `cli/index.ts` runs the full tree this returns for every command but a
 * session, and the session-only tree (`session-program.ts`) for those, built
 * from the same pieces — `cli/completion.ts` generates the shell scripts by
 * walking this tree, so the two cannot drift apart. Building it has no side
 * effects, which is what lets completion (and the tests) look at it safely.
 *
 * Loading this module loads every subcommand's module, which is exactly the
 * startup cost a session invocation avoids by using the session tree instead.
 */

/** Build the command tree. See the note at the top of this file. */
export function buildProgram() {
  const program = baseProgram()
  // Only the full tree shows this: a bare `vajra --help` is routed here, never to the session tree.
  program.addHelpText('after', `
Start here:
  vajra doctor                 check this machine can confine an agent
  vajra claude                 run Claude confined to this folder (also opencode, codex)
  vajra init                   propose a .vajra.json for this project, from what it contains
  vajra trust                  review and trust a cloned project's .vajra.json when it asks for more than the defaults
  vajra why src/app.ts         what a confined agent may do with a path, and which rule decided
  vajra why example.com:443    the same for a host
  vajra activity show last     what the last session changed and which hosts it reached
  vajra bugreport              write a privacy-scrubbed support bundle to attach to a GitHub issue

With no .vajra.json the balanced default applies: the project's source and output folders and
its manifests (package.json and the like) are writable, the root can create new names, existing
files elsewhere are read-only unless listed, and the network reaches only the agent's model API
and the package registries the project uses. Docs: docs/quickstart.md in the Vajra repository.`)

  program.addCommand(strict(doctorCommand()))
  program.addCommand(strict(whyCommand()))
  program.addCommand(strict(configCommand()))
  program.addCommand(strict(initCommand()))
  program.addCommand(strict(wrappersCommand()))
  program.addCommand(strict(activityCommand()))
  program.addCommand(strict(bugreportCommand()))
  program.addCommand(strict(statusCommand()))
  program.addCommand(strict(stopCommand()))
  program.addCommand(strict(restartCommand()))
  program.addCommand(strict(undoCommand()))
  program.addCommand(strict(trustCommand()))
  program.addCommand(strict(uiCommand()))
  program.addCommand(strict(opencodeBrokerCommand()))
  program.addCommand(strict(completionCommand(() => buildProgram(), usageError)))
  program.addCommand(strict(manpageCommand(() => buildProgram())), { hidden: true })

  addSessionCommands(program)

  return program
}
