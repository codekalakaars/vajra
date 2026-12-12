import { realpathSync } from 'node:fs'
import { release } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { Command } from 'commander'
import { type SandboxCapabilities } from '@codekalakaars/vajra-sandbox'
import { currentCapabilities, MINIMUM_KERNEL, MINIMUM_LANDLOCK_ABI } from '../guard/enforcement.js'
import { loadUserConfig, userConfigPath } from '../guard/user-config.js'
import { probeBubblewrap, probeNetworkNamespace, type BubblewrapStatus, type NetworkNamespaceStatus } from '../view/launch.js'
import { bwrapRefusalMessage } from '../view/bwrap-resolution.js'
import { resolveProject } from './project-root.js'
import { diagnose, guideFixes, readState, runCommand, type MachineState, type Problem } from './doctor-fix.js'
import {
  checkActivity,
  checkAgents,
  checkCgroup,
  checkDashboardDir,
  checkOverload,
  checkShellAgents,
  checkUser,
  projectFileRow,
  doctorOneLine,
  landlockFeatures,
  landlockFeatureSummary,
  probeCommandRecording,
  probeRestrictedNetwork,
  type DoctorRow,
} from './doctor-checks.js'

export { checkActivity, checkAgents, checkCgroup, checkDashboardDir, checkOverload, checkShellAgents, checkUser, doctorOneLine, landlockFeatures, landlockFeatureSummary, probeCommandRecording, probeRestrictedNetwork } from './doctor-checks.js'
export type { CommandRecordingProbeOptions, DashboardDirCheckOptions, DoctorRow, DoctorRowStatus, LandlockFeature, OverloadCheckOptions, RestrictedProbeOptions, ShellAgentsCheckOptions, UserCheckOptions } from './doctor-checks.js'

export const DOCTOR_EXIT_ENFORCED = 0
export const DOCTOR_EXIT_UNENFORCED = 1
export const DOCTOR_EXIT_USAGE = 125

export interface DoctorReport {
  enforced: boolean
  lines: string[]
}

// Confinement is the whole product, so this is the first thing to check: on a kernel without Landlock a "guarded" shell would only look guarded.
export function describeCapabilities(caps: SandboxCapabilities, kernel: string): DoctorReport {
  const enforced = caps.filesystem === 'enforced'
  const lines = [
    `kernel       ${kernel}`,
    `platform     ${caps.platform}`,
    `mechanism    ${caps.mechanism}${caps.abi === undefined ? '' : ` (ABI ${caps.abi})`}`,
    `filesystem   ${caps.filesystem}`,
    `details      ${caps.details}`,
    '',
    enforced
      ? 'ok: file access can be confined on this machine.'
      : 'not ok: this machine cannot confine file access, so a guarded shell would not be guarded.',
  ]
  return { enforced, lines }
}

function doctorProjectRoot(): string | null {
  try {
    const resolved = resolveProject({})
    return resolved.allowedHomeProject ? null : resolved.projectRoot
  } catch {
    return null
  }
}

function probeBubblewrapForDoctor(): BubblewrapStatus {
  return probeBubblewrap(process.env.PATH ?? '', { projectRoot: doctorProjectRoot(), env: process.env })
}

function gatherState(view: BubblewrapStatus = probeBubblewrapForDoctor()): MachineState {
  const caps = currentCapabilities()
  return {
    landlockEnforced: caps.filesystem === 'enforced',
    landlockPartial: caps.filesystem === 'partial',
    landlockDetail: caps.details,
    bwrapPath: view.path === null ? null : realpathSync(view.path),
    bwrapWorks: view.works,
    bwrapDetail: view.detail,
    bwrapRejected: view.path === null && (view.rejected?.length ?? 0) > 0
      ? bwrapRefusalMessage({ path: null, rejected: view.rejected ?? [] })
      : null,
    ...readState(),
  }
}

export interface Checklist {
  ready: boolean
  lines: string[]
  rows: DoctorRow[]
}

export interface DoctorExtra {
  rows?: readonly DoctorRow[]
}

function coreRow(partial: Omit<DoctorRow, 'detail' | 'fix' | 'data'> & Partial<Pick<DoctorRow, 'detail' | 'fix' | 'data'>>): DoctorRow {
  return {
    id: partial.id,
    name: partial.name,
    status: partial.status,
    text: partial.text,
    detail: partial.detail ?? null,
    fix: partial.fix ?? null,
    data: partial.data ?? {},
  }
}

function renderRowLines(item: DoctorRow, color: boolean): string[] {
  const symbol = item.status === 'ok' ? '✔' : item.status === 'problem' ? '✘' : 'ℹ'
  const code = item.status === 'ok' ? 32 : item.status === 'problem' ? 31 : 33
  const painted = color ? `\x1b[${code}m${symbol}\x1b[0m` : symbol
  const head = `  ${painted}  ${item.name.padEnd(Math.max(12, item.name.length + 1))}${item.text}`
  const lines = [head]
  const indent = `  ${' '.repeat(3)}${' '.repeat(12)}`
  if (item.detail !== null && item.detail !== '') lines.push(`${indent}${item.detail}`)
  if (item.status === 'problem' && item.fix !== null && item.fix !== '') lines.push(`${indent}Fix: ${item.fix}`)
  return lines
}

export function renderChecklist(
  caps: SandboxCapabilities,
  kernel: string,
  view: BubblewrapStatus,
  problems: readonly Problem[],
  netns: NetworkNamespaceStatus,
  color = false,
  config?: { ok: boolean; text: string },
  extra?: DoctorExtra,
): Checklist {
  const landlockOk = caps.filesystem === 'enforced'
  const rows: DoctorRow[] = []
  rows.push(coreRow({
    id: 'kernel', name: 'Kernel', status: 'ok',
    text: `${kernel} (${caps.platform})`,
    data: { kernel, platform: caps.platform },
  }))
  const landlockText = landlockOk
    ? `enforced${caps.abi === undefined ? '' : ` (ABI ${caps.abi})`}`
    : caps.filesystem === 'partial'
      ? `only partly enforced (ABI ${caps.abi}; Vajra needs ABI ${MINIMUM_LANDLOCK_ABI}, Linux ${MINIMUM_KERNEL} or later)`
      : 'not enforced'
  const problemFix = (id: string): string | null => {
    const problem = problems.find(candidate => candidate.id === id)
    if (problem === undefined) return null
    return problem.fix ? `${problem.fix.title}; run \`vajra doctor --fix\` to apply it` : (problem.manual ?? null)
  }
  const bubblewrapProblem = problems.find(candidate => candidate.id.startsWith('bubblewrap-'))
  rows.push(coreRow({
    id: 'landlock', name: 'Landlock', status: landlockOk ? 'ok' : 'problem',
    text: landlockText,
    detail: landlockOk ? null : caps.details,
    fix: landlockOk ? null : (problemFix('landlock') ?? `upgrade to Linux ${MINIMUM_KERNEL} or later (Landlock ABI ${MINIMUM_LANDLOCK_ABI}); run \`vajra doctor\` to see the details`),
    data: { abi: caps.abi ?? null, filesystem: caps.filesystem },
  }))
  if (landlockOk && caps.abi !== undefined) {
    rows.push(coreRow({
      id: 'sockets', name: 'Sockets', status: 'ok',
      text: caps.abi >= 6
        ? 'host abstract unix sockets: blocked (Landlock ABI 6)'
        : 'host abstract unix sockets: reachable while the network is open (needs Linux 6.12); a restricted network closes this',
      detail: landlockFeatureSummary(caps.abi),
      data: { abi: caps.abi, features: landlockFeatures(caps.abi) },
    }))
  }
  if (view.works) {
    rows.push(coreRow({
      id: 'bubblewrap', name: 'Bubblewrap', status: 'ok',
      text: `works (${view.path})`,
      data: { path: view.path },
    }))
  } else if (view.path === null) {
    const rejected = view.rejected ?? []
    rows.push(coreRow({
      id: 'bubblewrap', name: 'Bubblewrap', status: 'problem',
      text: rejected.length > 0 ? `only untrusted candidates found (${rejected[0]!.candidate})` : 'not installed',
      detail: rejected.length > 0 ? (view.detail || null) : null,
      fix: (bubblewrapProblem !== undefined ? problemFix(bubblewrapProblem.id) : null) ?? 'install the "bubblewrap" package with your distribution\'s package manager, then run `vajra doctor` again',
      data: { path: null, ...(rejected.length > 0 ? { rejected: rejected.map(entry => ({ candidate: entry.candidate, realPath: entry.realPath, source: entry.source, reason: entry.reason })) } : {}) },
    }))
  } else {
    rows.push(coreRow({
      id: 'bubblewrap', name: 'Bubblewrap', status: 'problem',
      text: `installed at ${view.path}, but it cannot build the view`,
      detail: view.reason ?? null,
      fix: (bubblewrapProblem !== undefined ? problemFix(bubblewrapProblem.id) : null) ?? 'run `vajra doctor --fix` for the repair it offers for this cause, then run `vajra doctor` again',
      data: { path: view.path },
    }))
  }
  rows.push(coreRow({
    id: 'network', name: 'Network', status: netns.works ? 'ok' : 'problem',
    text: netns.works ? 'isolation: works' : `isolation: ${netns.detail}`,
    detail: netns.works ? null : (netns.reason ?? netns.detail),
    fix: netns.works ? null : 'fix bubblewrap first (see the Bubblewrap row above; `vajra doctor --fix` offers the repair), then run `vajra doctor` again',
    data: { works: netns.works },
  }))
  if (config !== undefined) {
    rows.push(coreRow({
      id: 'config', name: 'Config', status: config.ok ? 'ok' : 'problem',
      text: config.text,
      data: { ok: config.ok },
    }))
  }
  const extraRows: readonly DoctorRow[] = extra?.rows ?? []
  rows.push(...extraRows)

  const lines = ['Vajra doctor', '']
  for (const item of rows) lines.push(...renderRowLines(item, color))

  const ready = landlockOk && view.works && netns.works && problems.length === 0
    && (config?.ok ?? true)
    && extraRows.every(item => item.status !== 'problem')
  lines.push('')
  if (ready) {
    lines.push('ok: Vajra can run on this machine.')
    return { ready, lines, rows }
  }
  lines.push('not ok: Vajra cannot open a shell on this machine yet.')
  for (const problem of problems) {
    lines.push('', `  Cause   ${problem.message}`)
    lines.push(problem.fix ? `  Fix     ${problem.fix.title}` : `  To do   ${problem.manual}`)
  }
  if (problems.some(problem => problem.fix)) lines.push('', 'Run `vajra doctor --fix` to apply the fixes. It shows each command and asks first.')
  return { ready, lines, rows }
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log(`${question} (no terminal to ask on, so not running)`)
    return false
  }
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await input.question(`${question} [y/N] `)).trim())
  } finally {
    input.close()
  }
}

export interface DoctorReportData {
  checklist: Checklist
  problems: Problem[]
  caps: SandboxCapabilities
  kernel: string
}

export interface CollectDoctorOptions {
  color?: boolean
  sessionProbes?: boolean
}

function skippedSessionProbeRow(id: string, name: string, why: string): DoctorRow {
  return {
    id,
    name,
    status: 'info',
    text: `skipped here: ${why} would start a session, and this caller must not start one; run \`vajra doctor\` for this row`,
    detail: null,
    fix: null,
    data: { skipped: true },
  }
}

export async function collectDoctorReport(options: CollectDoctorOptions = {}): Promise<DoctorReportData> {
  const caps = currentCapabilities()
  const kernel = release()
  const view = probeBubblewrapForDoctor()
  const netns: NetworkNamespaceStatus = view.path === null
    ? { works: false, detail: `cannot create a network namespace: ${view.detail}`, reason: view.reason }
    : probeNetworkNamespace(view.path)
  const configPath = userConfigPath(process.env)
  let config: { ok: boolean; text: string }
  try {
    config = loadUserConfig(configPath, process.env) === null
      ? { ok: true, text: `${configPath} not present` }
      : { ok: true, text: `${configPath} valid` }
  } catch (error) {
    config = { ok: false, text: error instanceof Error ? error.message : String(error) }
  }
  const problems = diagnose(gatherState(view))
  const sessionProbes = options.sessionProbes ?? true
  const bwrapRejection = view.path === null && (view.rejected?.length ?? 0) > 0
    ? bwrapRefusalMessage({ path: null, rejected: view.rejected ?? [] })
    : null
  const restricted = sessionProbes
    ? await probeRestrictedNetwork({
        env: process.env,
        bwrapPath: view.path,
        bwrapRejection,
        netns,
      })
    : skippedSessionProbeRow('restricted-network', 'Restricted', 'probing restricted networking')
  const recording = sessionProbes
    ? await probeCommandRecording({
        env: process.env,
        bwrapPath: view.path,
        bwrapRejection,
      })
    : skippedSessionProbeRow('command-recording', 'Recording', 'probing command recording')
  const userRow = checkUser({ env: process.env })
  const ignoredProjectKeys = sessionProbes ? await (await import('./consent.js')).untrustedLooseKeys() : null
  const extraRows: DoctorRow[] = [
    ...(userRow === null ? [] : [userRow]),
    ...(ignoredProjectKeys === null ? [] : [projectFileRow(ignoredProjectKeys)]),
    restricted,
    recording,
    checkOverload({ env: process.env }),
    checkCgroup(),
    ...checkAgents({ env: process.env }),
    checkShellAgents({ env: process.env }),
    checkActivity({ env: process.env }),
    checkDashboardDir({ env: process.env }),
  ]
  const checklist = renderChecklist(caps, kernel, view, problems, netns, options.color ?? false, config, { rows: extraRows })
  return { checklist, problems, caps, kernel }
}

export function doctorCommand(): Command {
  return new Command('doctor')
    .description('Check whether this machine can run Vajra, end to end')
    .allowExcessArguments(false)
    .option('--fix', 'Show what is wrong and offer to run the commands that fix it (asks before each; may use sudo)')
    .option('--json', 'Print every row as JSON for scripts (cannot be combined with --fix)')
    .addHelpText('after', '\nExit codes:\n  0  Vajra can run here (with --fix: and nothing is left to fix)\n  1  it cannot or a check row is a problem\n  125  bad options (--json with --fix)\n')
    .action(async (options: { fix?: boolean; json?: boolean }) => {
      if (options.json && options.fix) {
        process.stderr.write('vajra: doctor: --json and --fix cannot be combined; --fix is interactive and --json is for scripts\n')
        process.exitCode = DOCTOR_EXIT_USAGE
        return
      }
      const color = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined && !options.json
      const first = await collectDoctorReport({ color })
      if (options.json) {
        const report = {
          ready: first.checklist.ready,
          enforced: first.caps.filesystem === 'enforced',
          kernel: first.kernel,
          platform: first.caps.platform,
          landlockAbi: first.caps.abi ?? null,
          rows: first.checklist.rows,
          problems: first.problems.map(problem => ({
            id: problem.id,
            message: problem.message,
            fix: problem.fix?.title ?? null,
            manual: problem.manual ?? null,
          })),
        }
        console.log(JSON.stringify(report, null, 2))
        process.exitCode = first.checklist.ready ? DOCTOR_EXIT_ENFORCED : DOCTOR_EXIT_UNENFORCED
        return
      }
      for (const line of first.checklist.lines) console.log(line)
      if (!options.fix) {
        process.exitCode = first.checklist.ready ? DOCTOR_EXIT_ENFORCED : DOCTOR_EXIT_UNENFORCED
        return
      }
      if (first.checklist.ready) return
      if (first.problems.length === 0) {
        console.log('')
        console.log('Nothing here has a repair `vajra doctor --fix` can run; the rows above name the exact fix for each problem.')
        process.exitCode = DOCTOR_EXIT_UNENFORCED
        return
      }
      console.log('')
      const ready = await guideFixes(first.problems, {
        write: line => console.log(line),
        confirm,
        run: runCommand,
        recheck: () => diagnose(gatherState()),
      })
      process.exitCode = ready ? DOCTOR_EXIT_ENFORCED : DOCTOR_EXIT_UNENFORCED
    })
}
