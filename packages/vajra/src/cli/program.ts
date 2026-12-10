import { configCommand } from './config.js'
import { doctorCommand } from './doctor.js'
import { initCommand } from './init.js'
import { opencodeBrokerCommand } from './opencode-broker.js'
import { wrappersCommand } from './wrappers.js'
import { activityCommand } from './activity.js'
import { whyCommand } from './why.js'
import { completionCommand } from './completion.js'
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

  program.addCommand(strict(doctorCommand()))
  program.addCommand(strict(whyCommand()))
  program.addCommand(strict(configCommand()))
  program.addCommand(strict(initCommand()))
  program.addCommand(strict(wrappersCommand()))
  program.addCommand(strict(activityCommand()))
  program.addCommand(strict(opencodeBrokerCommand()))
  program.addCommand(strict(completionCommand(() => buildProgram(), usageError)))

  addSessionCommands(program)

  return program
}
