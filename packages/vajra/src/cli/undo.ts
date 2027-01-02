import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Command, InvalidArgumentError } from 'commander'
import { loadProjectPolicy, POLICY_FILE } from '../guard/project-policy.js'
import { diffSummary, listPolicyHistory, recordPolicyHistory, removePolicyHistoryEntry } from '../guard/policy-history.js'
import { replacePolicyFile } from '../guard/policy-trust.js'
import { planView } from '../view/plan.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
import { printWrapped } from './format.js'
import { resolveProject } from './project-root.js'
import { usageError } from './session-program.js'

const USAGE = 'Usage: vajra undo [--list] [--steps <n>] [--yes]'

const MAX_POLICY_BYTES = 1024 * 1024

interface UndoOptions {
  list?: boolean
  steps?: number
  yes?: boolean
}

function fail(message: string): number {
  printWrapped(`vajra: undo: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(13) })
  return 1
}

function out(line = '', indent?: string): void {
  printWrapped(safe(line), process.stdout, indent === undefined ? undefined : { indent })
}

function currentPolicyText(file: string): string | null {
  let info
  try {
    info = lstatSync(file)
  } catch {
    return null
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${POLICY_FILE} is not a regular file; refusing to follow it`)
  }
  let fd = -1
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    throw new Error(`cannot read ${POLICY_FILE} without following a link (${error instanceof Error ? error.message : String(error)})`)
  }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) throw new Error(`${POLICY_FILE} is not a regular file; refusing to follow it`)
    if (opened.size > MAX_POLICY_BYTES) throw new Error(`${POLICY_FILE} is larger than 1 MiB; refusing to undo over it`)
    const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1)
    let length = 0
    for (;;) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
      if (length > MAX_POLICY_BYTES) throw new Error(`${POLICY_FILE} is larger than 1 MiB; refusing to undo over it`)
    }
    return buffer.subarray(0, length).toString('utf-8')
  } finally {
    if (fd >= 0) { try { closeSync(fd) } catch {} }
  }
}

function startProblem(projectRoot: string): string | null {
  try {
    const loaded = loadProjectPolicy(projectRoot)
    const checked = planView(projectRoot, loaded.config, loaded.create, undefined, loaded.git)
    checked.cleanup?.()
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const when = (time: number): string => new Date(time).toISOString()

async function runUndo(options: UndoOptions): Promise<number> {
  if (options.list === true && (options.steps !== undefined || options.yes === true)) {
    usageError('--list cannot be combined with --steps or --yes: listing restores nothing', USAGE)
    return 125
  }
  const steps = options.steps ?? 1
  if (!Number.isInteger(steps) || steps < 1) {
    usageError('--steps must be a positive whole number', USAGE)
    return 125
  }

  let projectRoot: string
  try {
    projectRoot = resolveProject({}).projectRoot
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const file = join(projectRoot, POLICY_FILE)

  let current: string | null
  try {
    current = currentPolicyText(file)
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  let entries
  try {
    entries = listPolicyHistory(projectRoot)
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }

  if (options.list === true) {
    if (entries.length === 0) {
      out('No saved copies of .vajra.json for this project yet. A copy is saved when vajra init or --learn-write replaces the file.')
      return 0
    }
    entries.forEach((entry, index) => {
      const prefix = `${index + 1}. ${when(entry.time)}  ${entry.name}  `
      out(`${prefix}${diffSummary(current, entry.text)}`, ' '.repeat(prefix.length))
    })
    return 0
  }

  const entry = entries[steps - 1]
  if (entry === undefined) {
    return fail(entries.length === 0
      ? `nothing to restore: no saved copies of ${POLICY_FILE} for this project yet (a copy is saved before each edit made in the dashboard)`
      : `nothing to restore: only ${entries.length} saved ${entries.length === 1 ? 'copy' : 'copies'} of ${POLICY_FILE} for this project, and --steps ${steps} asks for one ${steps} back`)
  }

  out(`Restore ${POLICY_FILE} from ${when(entry.time)} (${steps} ${steps === 1 ? 'step' : 'steps'} back):`)
  out(`  ${diffSummary(current, entry.text)}`)
  out('A running session is not changed by an undo; run `vajra restart` to apply the restored rules to it.')

  if (options.yes !== true) {
    if (!process.stdin.isTTY) {
      printWrapped('vajra: undo: no terminal is available. Nothing was restored; pass --yes to restore this copy.', process.stderr, { indent: ' '.repeat(13) })
      return 1
    }
    const input = createInterface({ input: process.stdin, output: process.stdout })
    let answer: string
    try { answer = await input.question(`Restore this copy of ${POLICY_FILE}? [y/N] `) } finally { input.close() }
    if (!/^y(es)?$/i.test(answer.trim())) {
      out('Nothing restored.')
      return 0
    }
  }

  const saved = current === null ? null : recordPolicyHistory(projectRoot, current)
  const dropSaved = (): void => {
    if (saved === null) return
    try { removePolicyHistoryEntry(projectRoot, saved) } catch {}
  }

  try {
    replacePolicyFile(projectRoot, entry.text)
  } catch (error) {
    dropSaved()
    return fail(`the saved copy could not be written (${error instanceof Error ? error.message : String(error)}); the current ${POLICY_FILE} is unchanged`)
  }

  const problem = startProblem(projectRoot)
  if (problem !== null) {
    let rolledBack = true
    let rollbackProblem = ''
    try {
      if (current === null) unlinkSync(file)
      else replacePolicyFile(projectRoot, current, { trusted: false })
    } catch (error) {
      rolledBack = false
      rollbackProblem = error instanceof Error ? error.message : String(error)
    }
    if (rolledBack) dropSaved()
    return fail(rolledBack
      ? `refused: the saved copy from ${when(entry.time)} cannot start (${problem}); the current ${POLICY_FILE} is unchanged`
      : `refused: the saved copy from ${when(entry.time)} cannot start (${problem}), and the current ${POLICY_FILE} could not be put back (${rollbackProblem}); check the file before starting a session here`)
  }

  out(`Restored ${POLICY_FILE} from ${when(entry.time)}.`)
  return 0
}

function parseSteps(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('--steps must be a positive whole number')
  const steps = Number(value)
  if (!Number.isSafeInteger(steps) || steps < 1) throw new InvalidArgumentError('--steps must be a positive whole number')
  return steps
}

export function undoCommand(): Command {
  return new Command('undo')
    .description('List the copies of .vajra.json saved when vajra init or --learn-write replaced it, or restore one of them')
    .allowExcessArguments(false)
    .option('--list', 'List the saved copies, newest first, and restore nothing')
    .option('--steps <n>', 'Restore the copy <n> steps back (default: 1)', parseSteps)
    .option('--yes', 'Restore without asking (required when there is no terminal)')
    .addHelpText('after', `\n${USAGE}\n\nExit codes: 0 restored or listed, 1 nothing to restore, refused, or a saved copy that cannot start, 125 usage error.\nNo session is changed by an undo: use the restored rules for a run with --policy .vajra.json.\n`)
    .action(async (options: UndoOptions) => {
      process.exitCode = await runUndo(options)
    })
}
