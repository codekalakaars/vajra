import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Command } from 'commander'
import { loadProjectPolicy, POLICY_FILE, PolicyFileError } from '../guard/project-policy.js'
import { planView, ViewPolicyError } from '../view/plan.js'
import { savePolicy } from '../panel/rights.js'
import { detectProject, isOptionalOutput } from './init-proposal.js'
import { usageError } from './session-program.js'
import { resolveProject } from './project-root.js'

const INIT_USAGE = 'Usage: vajra init [--yes] [--print] [--force] [--git <mode>] [--create-output-dirs]'

const gitRisk = 'Commit mode lets Git update its index, objects, refs, logs and commit state, while config, hooks and selected metadata stay read-only. Vajra audits some risky Git state after the shell ends; it cannot prevent a new commondir redirect or executable rebase todo from being used by a developer Git command before the next start. Use this only if you accept those risks.'

export function initCommand(): Command {
  return new Command('init')
    .description('Propose and optionally write a project policy')
    .allowExcessArguments(false)
    .option('--yes', 'Write without asking (required when there is no terminal)')
    .option('--print', 'Print the proposal without writing')
    .option('--force', 'Replace an existing .vajra.json')
    .option('--git <mode>', 'Git access mode (only supported value: commit)')
    .option('--create-output-dirs', 'Create missing output folders for detected ecosystems')
    .addHelpText('after', '\nThe proposal is checked with the same policy and view checks used at shell startup.\n')
    .action(async (options: { yes?: boolean; print?: boolean; force?: boolean; git?: string; createOutputDirs?: boolean }) => {
      if (options.git !== undefined && options.git !== 'commit') {
        // A bad flag value is a usage error (125), like every other invalid option value;
        // throwing here would reach main's catch-all and exit 1.
        usageError('--git accepts only commit', INIT_USAGE)
        return
      }
      // `--print` writes nothing, so `--yes` beside it would be silently ignored.
      if (options.print === true && options.yes === true) {
        usageError('--print cannot be combined with --yes: --print writes nothing', INIT_USAGE)
        return
      }
      // The project refusals a session gets (home itself, `/`, a system directory) apply
      // here too: proposing — let alone writing — a policy for one of those is wrong-way use.
      let root: string
      try {
        root = resolveProject({}).projectRoot
      } catch (error) {
        usageError(error instanceof Error ? error.message : String(error), INIT_USAGE)
        return
      }
      const proposal = detectProject(root)
      if (options.createOutputDirs) {
        // Candidates come from the ecosystem table, literal folder names only:
        // a glob entry such as "cmake-build-*/" names no folder to create.
        const candidates = new Set<string>()
        for (const detected of proposal.detectedEcosystems) {
          for (const output of detected.outputs) {
            if (output.includes('*')) continue
            if (isOptionalOutput(output.endsWith('/') ? output.slice(0, -1) : output)) continue
            candidates.add(output.endsWith('/') ? output.slice(0, -1) : output)
          }
        }
        // lstat, not exists: a dangling symlink "exists" for lstat but not for
        // existsSync, and mkdir onto it (or through a live one) would create
        // outside the project. Any entry already there is left alone.
        const entryExists = (name: string): boolean => {
          try { lstatSync(join(root, name)); return true } catch { return false }
        }
        const missing = [...candidates].filter(name => !entryExists(name))
        if (options.print) proposal.wouldCreate = missing
        else for (const name of missing) {
          if (entryExists(name)) continue
          mkdirSync(join(root, name))
          proposal.created.push(name)
        }
        if (proposal.created.length) {
          const refreshed = detectProject(root)
          proposal.policy.paths = refreshed.policy.paths
          proposal.rows = refreshed.rows
          proposal.risks.push(...refreshed.risks.filter(line => !proposal.risks.includes(line)))
          proposal.risks = proposal.risks.filter(line => !proposal.created.some(name => line.startsWith(`${name}/ does not exist`)))
        }
      }
      if (options.git === 'commit') {
        proposal.policy.git = 'commit'
        proposal.risks = proposal.risks.filter(line => !line.startsWith('Git commits are not enabled'))
        proposal.risks.push(gitRisk)
      }

      try {
        // Run the startup parser and view planner against the proposal without changing any project file.
        const loaded = loadProjectPolicy(root, {}, new Set(), proposal.policy)
        const checked = planView(root, loaded.config, loaded.create, undefined, loaded.git)
        checked.cleanup?.()
      } catch (error) {
        if (error instanceof PolicyFileError || error instanceof ViewPolicyError) throw new Error(`proposal refused: ${error.message}`)
        throw error
      }

      const file = join(root, POLICY_FILE)
      if (existsSync(file) && !options.force) {
        console.log(render(proposal))
        console.log(`\nChanges relative to existing ${POLICY_FILE}:`)
        console.log(describeChanges(file, proposal.policy))
        console.log(`Use --force to write the proposal.`)
        return
      }
      console.log(render(proposal))
      if (options.print) return
      if (!options.yes && !process.stdin.isTTY) {
        console.log('\nNo terminal is available. Nothing was written; pass --yes to write this proposal.')
        process.exitCode = 1
        return
      }
      if (!options.yes) {
        const input = createInterface({ input: process.stdin, output: process.stdout })
        let answer: string
        try { answer = await input.question(`\nWrite ${POLICY_FILE}? [y/N] `) } finally { input.close() }
        if (!/^y(es)?$/i.test(answer.trim())) return
      }
      try { savePolicy(root, proposal.policy, { consent: 'fresh' }) } catch (error) { throw new Error(`proposal refused: ${error instanceof Error ? error.message : String(error)}`) }
      console.log(`Wrote ${POLICY_FILE}.`)
    })
}

function render(proposal: ReturnType<typeof detectProject>): string {
  const lines = ['Vajra init proposal', `Detected: ${proposal.ecosystems.length ? proposal.ecosystems.join(', ') : 'no known ecosystem'}`, '', 'Path                 Rights                         Why']
  for (const row of proposal.rows) lines.push(`${row.path.padEnd(21)} ${row.rights.padEnd(30)} ${row.why}`)
  if (!proposal.rows.length) lines.push('(no existing paths need a rule)')
  lines.push('', 'Risks:')
  lines.push(...proposal.risks.map(risk => `- ${risk}`))
  if (proposal.created.length) lines.push('', `Created output folders: ${proposal.created.join(', ')}`)
  if (proposal.wouldCreate?.length) lines.push('', `Would create output folders: ${proposal.wouldCreate.join(', ')} (print mode made no changes)`)
  return lines.join('\n')
}

function describeChanges(file: string, next: ReturnType<typeof detectProject>['policy']): string {
  let current: Record<string, unknown>
  try { current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> } catch { return 'The existing file is not valid JSON; the proposal would replace it.' }
  const changes: string[] = []
  for (const key of ['version', 'default', 'env', 'git', 'network'] as const) {
    const before = current[key]
    const after = next[key]
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push(`${key}: ${before === undefined ? 'not set' : JSON.stringify(before)} -> ${after === undefined ? 'not set' : JSON.stringify(after)}`)
  }
  const beforePaths = current.paths && typeof current.paths === 'object' ? current.paths as Record<string, unknown> : {}
  for (const path of new Set([...Object.keys(beforePaths), ...Object.keys(next.paths)])) {
    if (JSON.stringify(beforePaths[path]) === JSON.stringify(next.paths[path])) continue
    changes.push(`${path}: ${beforePaths[path] === undefined ? 'not set' : JSON.stringify(beforePaths[path])} -> ${next.paths[path] === undefined ? 'not set' : JSON.stringify(next.paths[path])}`)
  }
  return changes.length ? changes.map(change => `- ${change}`).join('\n') : 'No changes.'
}
