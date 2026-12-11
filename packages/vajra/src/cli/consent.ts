import { createInterface } from 'node:readline/promises'
import { displaySafe } from './display.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { POLICY_FILE } from '../guard/project-policy.js'
import { recordProjectTrust } from '../guard/project-trust.js'
import { resolveProject } from './project-root.js'
import type { ProjectConsent } from './session-launch.js'

/**
 * Asking the developer, before a session starts, whether this project's `.vajra.json` may apply the keys that are
 * looser than the defaults (guard/project-floor.ts), and recording the answer (guard/project-trust.ts).
 *
 * This runs in the outer `vajra` process only, on the developer's own terminal. It never runs headless, never inside a
 * wrapper (they are headless), and never when stdin or stdout is not a terminal: there the keys are dropped with one
 * line that names the command to run, and nothing waits for an answer.
 */

/** One plain line for each looser key, indented, as printed above the question. */
export function looseKeyLines(consent: ProjectConsent): string[] {
  return consent.loose.map(item => `  ${displaySafe(item.text)}`)
}

/** Ask a yes/no question on the given streams (stderr for the prompt, so stdout stays the command's). Anything but yes, EOF included, is no. */
export async function askYesNo(question: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<boolean> {
  const readline = createInterface({ input, output })
  try {
    const answer = await readline.question(question)
    return /^y(es)?$/i.test(answer.trim())
  } catch {
    return false
  } finally {
    readline.close()
  }
}

/** Whether a developer can be asked: a person at a terminal on both streams, and not a headless run. */
export function canAsk(headless: boolean): boolean {
  return !headless && process.stdin.isTTY === true && process.stdout.isTTY === true
}

/** Where a file of ours is shown in a message: the home directory as `~`. */
export function tildePath(path: string, home: string | undefined): string {
  const shown = home !== undefined && home !== '' && home !== '/' && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
  return displaySafe(shown)
}

/**
 * Ask whether to apply the looser keys of the project's file for this project and, on yes, record trust for exactly the
 * bytes this resolution read. Returns true when trust was recorded. A no (or Enter) records nothing; the launch that
 * follows drops the keys and prints how to trust later.
 */
export async function askProjectConsent(consent: ProjectConsent, home: string | undefined): Promise<boolean> {
  if (consent.fileHash === null) return false
  process.stderr.write(`vajra: .vajra.json in ${tildePath(consent.project, home)} asks for more than the built-in protections allow:\n`)
  for (const line of looseKeyLines(consent)) process.stderr.write(`${line}\n`)
  const yes = await askYesNo('Apply these for this project? [y/N] ', process.stdin, process.stderr)
  if (!yes) return false
  try {
    recordProjectTrust(consent.project, consent.fileHash)
  } catch (error) {
    process.stderr.write(`vajra: could not record your answer (${error instanceof Error ? error.message : String(error)}); the looser keys are not applied\n`)
    return false
  }
  process.stderr.write('vajra: trusted this .vajra.json for this project; it applies until the file changes (vajra trust --revoke removes it)\n')
  return true
}

/**
 * Whether the current directory's project has a `.vajra.json` with keys that are being ignored for want of the developer's
 * consent: what `vajra status` and `vajra doctor` say. Null when there is no such file, nothing is dropped, or the policy
 * cannot be resolved (those commands report their own problems; a file that does not load is a start's refusal to explain).
 * It loads the launch resolution lazily, so a status call in a directory with no policy file pays nothing for it.
 */
export async function untrustedLooseKeys(cwdProject?: string): Promise<{ project: string; keys: string[]; line: string } | null> {
  let projectRoot: string
  try { projectRoot = cwdProject ?? resolveProject({}).projectRoot } catch { return null }
  if (!existsSync(join(projectRoot, POLICY_FILE))) return null
  try {
    const { loadLaunchPolicy } = await import('./session-launch.js')
    const consent = loadLaunchPolicy(projectRoot).consent
    if (!consent.dropped || consent.line === null) return null
    return { project: consent.project, keys: consent.loose.map(item => item.key), line: consent.line.trim() }
  } catch {
    return null
  }
}
