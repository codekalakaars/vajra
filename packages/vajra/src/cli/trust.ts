import { Command } from 'commander'
import { safe } from '../activity/sanitize.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { listProjectTrust, recordProjectTrust, revokeProjectTrust, canonicalProject } from '../guard/project-trust.js'
import { AGENTS, resolveAgents, UnknownAgentError } from '../guard/agents.js'
import { stateInsideProject } from '../session/control.js'
import { briefSafe } from './display.js'
import { askYesNo, looseKeyLines, tildePath } from './consent.js'
import { resolveProject } from './project-root.js'
import { loadLaunchPolicy } from './session-launch.js'
import { usageError } from './session-program.js'

/**
 * `vajra trust [--revoke] [--list] [--yes] [--agent <list>] [--project <dir>]`: the developer's consent to this
 * project's `.vajra.json` (guard/project-trust.ts).
 *
 * A cloned project's file cannot loosen the built-in protections (or the developer's own configuration) by being there:
 * its looser keys apply only after the developer trusted this exact file for this project. This command shows which keys
 * are looser than the floor, asks, and records the SHA-256 of the file's bytes. Editing the file revokes the trust,
 * because the hash no longer matches. Only this outer process, run by the developer, writes the record; the confined
 * shell cannot reach it.
 *
 * Exit codes: 0 trusted, revoked, listed, already trusted, or nothing to trust (no file, or no key looser than the
 * floor), or the developer answered no; 1 refused (no terminal and no --yes, an unusable file, the state directory
 * cannot be written); 125 usage error, or a policy a launch would refuse.
 */

const USAGE = 'Usage: vajra trust [--yes] [--agent <list>] [--project <dir>] | vajra trust --revoke [--project <dir>] | vajra trust --list'

interface TrustOptions {
  revoke?: boolean
  list?: boolean
  yes?: boolean
  agent?: string
  project?: string
}

function fail(message: string): number {
  process.stderr.write(`vajra: trust: ${briefSafe(message)}\n`)
  return 1
}

function out(line = ''): void {
  console.log(safe(line))
}

function listTrusted(): number {
  const home = process.env.HOME
  const records = listProjectTrust()
  if (records.length === 0) {
    out('No project has a trusted .vajra.json.')
    return 0
  }
  for (const record of records) {
    const newest = record.trusted[0]
    out(`${tildePath(record.project, home)}  trusted ${newest?.at ?? '?'}${record.trusted.length > 1 ? `  (${record.trusted.length} file versions)` : ''}`)
  }
  return 0
}

async function runTrust(options: TrustOptions): Promise<number> {
  if (options.list === true) {
    if (options.revoke === true || options.yes === true || options.agent !== undefined || options.project !== undefined) {
      usageError('--list cannot be combined with other options: it lists the trusted projects and changes nothing', USAGE)
      return 125
    }
    return listTrusted()
  }
  // Consent is the developer's, given outside the sandbox: a session's own view of the state directory is not the real one,
  // so a record made from inside would mean nothing, and saying so is better than pretending it was recorded.
  if (process.env.VAJRA_GUARD !== undefined && process.env.VAJRA_GUARD !== '') {
    return fail('run this outside the Vajra session: trusting a project file is for the developer, and the state directory it is recorded in is not reachable from inside')
  }
  if (options.revoke === true && (options.yes === true || options.agent !== undefined)) {
    usageError('--revoke cannot be combined with --yes or --agent: it removes the trust record for the project', USAGE)
    return 125
  }

  let projectRoot: string
  try {
    // The same refusals as a session: home, a parent of home and system directories are never projects.
    projectRoot = resolveProject({ ...(options.project !== undefined ? { project: options.project } : {}) }).projectRoot
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const project = canonicalProject(projectRoot)
  const home = process.env.HOME

  if (options.revoke === true) {
    const removed = revokeProjectTrust(project)
    out(removed
      ? `Removed the trust for ${tildePath(project, home)}. Its looser .vajra.json keys are ignored from the next start; a running session keeps its rules until it restarts.`
      : `${tildePath(project, home)} had no trust recorded; nothing to remove.`)
    return 0
  }

  // A state directory inside the project is where the confined shell could read, and plant, records; a session refuses to start then, and so does this.
  if (stateInsideProject(projectRoot)) {
    return fail('the state directory is inside the project, where the confined shell could write a trust record. Set XDG_STATE_HOME to a folder outside the project (the default, under your home, is fine)')
  }

  // The keys are judged for the launch the developer has in mind: a plain `vajra` shell by default, or the agents named.
  let command: string[] | undefined
  if (options.agent !== undefined) {
    try {
      resolveAgents(['true'], options.agent, false)
    } catch (error) {
      if (!(error instanceof UnknownAgentError)) throw error
      usageError(error.message, USAGE)
      return 125
    }
    command = ['true']
  }
  let resolution
  try {
    resolution = loadLaunchPolicy(projectRoot, { ...(command !== undefined ? { command, agent: options.agent as string } : {}) })
  } catch (error) {
    process.stderr.write(`vajra: trust: ${briefSafe(error instanceof Error ? error.message : String(error), 1000)}\n`)
    return 125
  }
  const consent = resolution.consent
  const where = tildePath(consent.project, home)

  if (!resolution.hasPolicyFile) {
    out(`There is no ${POLICY_FILE} in ${where}, so there is nothing to trust.`)
    return 0
  }
  if (consent.fileHash === null) {
    return fail(`${POLICY_FILE} in ${where} is not a regular file of at most 1 MiB (a link, a pipe or a file that large), so it cannot be trusted. Replace it with a plain file you have reviewed`)
  }
  if (consent.loose.length === 0) {
    out(`${POLICY_FILE} in ${where} asks for nothing beyond ${resolution.configName !== null ? 'your configuration and ' : ''}the built-in protections, so there is nothing to trust.${consent.guardOff ? ' (Its overload.enabled: false is never applied: only your flag or your own configuration turns overload protection off.)' : ''}`)
    return 0
  }
  out(`${POLICY_FILE} in ${where} asks for more than ${consent.loose.every(item => item.userFloor) ? 'your configuration' : 'the built-in protections'} allow${options.agent !== undefined ? ` (for ${options.agent})` : ' (for a plain vajra shell)'}:`)
  for (const line of looseKeyLines(consent)) out(line)
  if (consent.trusted) {
    out('This exact file is already trusted for this project, so these apply. Editing the file revokes that; `vajra trust --revoke` removes it now.')
    return 0
  }
  if (options.yes !== true) {
    if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      process.stderr.write('vajra: trust: no terminal is available. Nothing was trusted; review the keys above and pass --yes to apply them for this project.\n')
      return 1
    }
    const yes = await askYesNo('Apply these for this project? [y/N] ', process.stdin, process.stderr)
    if (!yes) {
      out('Nothing trusted. The looser keys stay ignored for this project.')
      return 0
    }
  }
  try {
    recordProjectTrust(consent.project, consent.fileHash)
  } catch (error) {
    return fail(`could not record the trust (${error instanceof Error ? error.message : String(error)}); nothing was trusted`)
  }
  out(`Trusted this ${POLICY_FILE} for ${where}. It applies until the file changes; \`vajra trust --revoke\` removes it. A running session keeps its rules until it restarts.`)
  return 0
}

export function trustCommand(): Command {
  return new Command('trust')
    .description('Review and trust this project\'s .vajra.json when it asks for more than the built-in protections allow, or revoke or list that trust')
    .allowExcessArguments(false)
    .option('--revoke', 'Remove the trust recorded for this project')
    .option('--list', 'List the projects whose .vajra.json is trusted')
    .option('--yes', 'Trust without asking (required when there is no terminal); the keys are still printed')
    .option('--agent <list>', `Judge the keys for this agent's launch instead of a plain shell: ${AGENTS.map(agent => agent.name).join(', ')}, all or none`)
    .option('--project <dir>', 'The project (default: the current directory)')
    .addHelpText('after', `\n${USAGE}\n\nExit codes: 0 trusted, revoked, listed, nothing to trust, or answered no; 1 refused (no terminal and no --yes, an unusable file); 125 usage error.\n`)
    .action(async (options: TrustOptions) => {
      process.exitCode = await runTrust(options)
    })
}
