import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { loadProjectPolicy, POLICY_FILE } from '../guard/project-policy.js'
import { planView } from '../view/plan.js'
import { displaySafe } from './display.js'

// A learning run changes nothing about confinement (same view, same Landlock rules, no real secrets in its home) and only records attempts with CONTINUE — a permissive pass letting touched paths through would give a probing command real access during the very run meant to decide whether it should.
// Conservative by design: secret-looking, hidden, root, home, .git and policy-file paths get no proposed rules, never outside-project grants, and every proposal is checked by the real parser and planner before it is printed.

export const MAX_LEARN_EVENTS = 200_000

export interface LearnFileEvent {
  op: string
  path: string
  path2?: string
  inView?: boolean
}

export interface LearnExecEvent {
  argv: readonly string[]
  cwd?: string
}

export interface LearnCollector {
  files: LearnFileEvent[]
  execs: LearnExecEvent[]
  truncated: boolean
}

export function createLearnCollector(): LearnCollector {
  return { files: [], execs: [], truncated: false }
}

export function recordLearnFile(collector: LearnCollector, event: LearnFileEvent): void {
  if (collector.files.length >= MAX_LEARN_EVENTS) { collector.truncated = true; return }
  collector.files.push(event)
}

export function recordLearnExec(collector: LearnCollector, event: LearnExecEvent): void {
  if (collector.execs.length >= MAX_LEARN_EVENTS) { collector.truncated = true; return }
  collector.execs.push(event)
}

export interface LearnRights {
  read: boolean
  write: boolean
  delete: boolean
  create: boolean
}

export interface LearnContext {
  projectRoot: string
  home: string
  rightsFor: (rel: string, isDir: boolean) => LearnRights
  rootCreateGranted: boolean
  grantRead: readonly string[]
  grantWrite: readonly string[]
  policyRead?: readonly string[]
  policyWrite?: readonly string[]
  agentStatePaths: readonly string[]
  toolCachePaths: readonly string[]
  allAgentStatePaths: readonly string[]
  ecosystemOutputs: readonly { name: string; label: string }[]
}

export interface LearnEvidence {
  path: string
  op: string
  count: number
}

export interface LearnProposal {
  key: string
  rights: { write?: true; delete?: true; create?: true }
  evidence: LearnEvidence[]
  why: string
}

export interface LearnTouched {
  path: string
  ops: Map<string, number>
  reason: string
}

export interface LearnProposalResult {
  proposals: LearnProposal[]
  touchedSecrets: LearnTouched[]
  touchedOther: LearnTouched[]
  stats: { fileEvents: number; execEvents: number; alreadyGranted: number; ignoredSystem: number; truncated: boolean }
}

const SECRET_HOME_FIRST = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.password-store', '.mozilla', '.thunderbird', '.claude', '.codex'])
const SECRET_HOME_PREFIXES = [
  '.config/google-chrome/',
  '.config/chromium/',
  '.config/BraveSoftware/',
  '.config/microsoft-edge/',
  '.config/vivaldi/',
  '.config/gcloud/',
  '.local/share/keyrings/',
  '.local/state/opencode/',
  '.local/share/opencode/',
]

export function isSecretHomeRel(rel: string): boolean {
  const segments = rel.split('/').filter(part => part !== '' && part !== '.')
  if (segments.length === 0) return false
  if (segments.includes('.ssh') || segments.includes('.aws') || segments.includes('.gnupg')) return true
  if (SECRET_HOME_FIRST.has(segments[0] as string)) return true
  if (SECRET_HOME_PREFIXES.some(prefix => rel.startsWith(prefix))) return true
  const base = segments.at(-1) ?? ''
  if (base === '.netrc') return true
  if (/^id_(rsa|ed25519|ecdsa|dsa)(?:\..*)?$/.test(base)) return true
  if (/\.(pem|key)$/i.test(base)) return true
  return false
}

export function isSecretProjectRel(rel: string): boolean {
  const segments = rel.split('/').filter(part => part !== '')
  const base = segments.at(-1) ?? ''
  if (segments.some(segment => segment === 'secrets' || segment === '.secrets')) return true
  if (/^\.env(?:\..+)?$/.test(base) && !/^\.env\.(?:example|sample|template)$/.test(base)) return true
  if (/\.(pem|key)$/i.test(base)) return true
  return false
}

const SYSTEM_PREFIXES = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/proc', '/sys', '/dev', '/run']

function normalizeAbsolute(raw: string): string | null {
  if (!raw.startsWith('/')) return null
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { parts.pop(); continue }
    parts.push(part)
  }
  return `/${parts.join('/')}`
}

function relativeTo(root: string, abs: string): string | null {
  if (abs === root) return ''
  if (!abs.startsWith(`${root}/`)) return null
  return abs.slice(root.length + 1)
}

function parentOf(rel: string): string {
  const index = rel.lastIndexOf('/')
  return index < 0 ? '' : rel.slice(0, index)
}

function globSegmentMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`).test(name)
}

export function learnDisplayPath(abs: string, home: string): string {
  if (abs === home) return '~'
  if (abs.startsWith(`${home}/`)) return `~/${abs.slice(home.length + 1)}`
  return abs
}

interface CandidateNeed {
  kind: 'read' | 'writeFile' | 'writeDir' | 'deleteDir'
  rel: string
  op: string
}

function needsFor(event: LearnFileEvent, rel: string): CandidateNeed[] {
  switch (event.op) {
    case 'read': return [{ kind: 'read', rel, op: 'read' }]
    case 'execute': return [{ kind: 'read', rel, op: 'execute' }]
    case 'write': case 'truncate': return [{ kind: 'writeFile', rel, op: event.op }]
    case 'create': case 'mkdir': case 'symlink': return [{ kind: 'writeDir', rel, op: event.op }]
    case 'delete': case 'rmdir': return [{ kind: 'deleteDir', rel, op: event.op }]
    default: return []
  }
}

export function buildLearnProposal(collector: LearnCollector, ctx: LearnContext): LearnProposalResult {
  const projectRoot = ctx.projectRoot
  const proposals = new Map<string, LearnProposal>()
  const secrets = new Map<string, LearnTouched>()
  const other = new Map<string, LearnTouched>()
  let alreadyGranted = 0
  let ignoredSystem = 0

  const statRel = (rel: string): { exists: boolean; isDir: boolean; isSymlink: boolean; real: boolean } => {
    const abs = rel === '' ? projectRoot : join(projectRoot, rel)
    try {
      const info = lstatSync(abs)
      let real = false
      try { real = realpathSync(abs) === abs } catch { real = false }
      return { exists: true, isDir: info.isDirectory(), isSymlink: info.isSymbolicLink(), real }
    } catch {
      return { exists: false, isDir: false, isSymlink: false, real: false }
    }
  }

  const noteTouched = (map: Map<string, LearnTouched>, group: string, op: string, reason: string): void => {
    let entry = map.get(group)
    if (entry === undefined) { entry = { path: group, ops: new Map(), reason }; map.set(group, entry) }
    entry.ops.set(op, (entry.ops.get(op) ?? 0) + 1)
  }

  const addEvidence = (proposal: LearnProposal, rel: string, op: string): void => {
    const found = proposal.evidence.find(item => item.path === rel && item.op === op)
    if (found) found.count += 1
    else proposal.evidence.push({ path: rel, op, count: 1 })
  }

  const folderProposal = (key: string, why: string): LearnProposal => {
    let proposal = proposals.get(key)
    if (proposal === undefined) {
      proposal = { key, rights: {}, evidence: [], why }
      proposals.set(key, proposal)
    }
    return proposal
  }

  const ecosystemFolder = (dirRel: string): { key: string; label: string } | null => {
    if (dirRel === '') return null
    const segments = dirRel.split('/')
    for (let length = 1; length <= segments.length; length += 1) {
      const prefix = segments.slice(0, length).join('/')
      for (const output of ctx.ecosystemOutputs) {
        const name = output.name
        const matches = name.includes('/')
          ? prefix === name
          : length === 1 && globSegmentMatches(name, segments[0] as string)
        if (!matches) continue
        const stat = statRel(prefix)
        if (stat.exists && stat.isDir && !stat.isSymlink && stat.real) return { key: `${prefix}/`, label: output.label }
      }
    }
    const skipped = segments.findIndex(segment => segment === 'node_modules' || segment === 'target')
    if (skipped >= 0) {
      const prefix = segments.slice(0, skipped + 1).join('/')
      const stat = statRel(prefix)
      if (stat.exists && stat.isDir && !stat.isSymlink && stat.real) return { key: `${prefix}/`, label: '' }
    }
    return null
  }

  const collapseDir = (dirRel: string): string => {
    const ecosystem = ecosystemFolder(dirRel)
    if (ecosystem !== null) return ecosystem.key.replace(/\/$/, '')
    let current = dirRel
    for (;;) {
      if (current === '') return ''
      const stat = statRel(current)
      if (stat.exists && stat.isDir) return current
      current = parentOf(current)
    }
  }

  const folderProblem = (dirRel: string): string | null => {
    if (dirRel === '') return null
    const stat = statRel(dirRel)
    if (!stat.exists || !stat.isDir) return 'that folder does not exist yet (create it, then re-run --learn to refine the proposal)'
    if (stat.isSymlink || !stat.real) return 'it is a symbolic link; rules must name a real path'
    if (dirRel.split('/').length > 8 && !['node_modules', 'target'].includes(dirRel.split('/').at(-1) ?? '')) return 'it is more than 8 folders deep, which the sandbox does not reach'
    return null
  }

  const proposeFolder = (dirRel: string, right: 'write' | 'delete', relEvidence: string, op: string, originalRel: string): void => {
    if (dirRel === '') {
      if (right === 'write') {
        if (ctx.rootCreateGranted) { alreadyGranted += 1; return }
        let proposal = proposals.get('')
        if (proposal === undefined) {
          proposal = { key: '', rights: { create: true }, evidence: [], why: 'new names directly in the project root' }
          proposals.set('', proposal)
        }
        addEvidence(proposal, relEvidence, op)
        return
      }
      noteTouched(other, originalRel, op, 'delete at the project root is never granted (the policy file must stay undeletable); such a file needs a folder with its own rule')
      return
    }
    const problem = folderProblem(dirRel)
    if (problem !== null) {
      noteTouched(other, originalRel, op, `not proposed: ${problem}`)
      return
    }
    const ecosystem = ecosystemFolder(dirRel)
    const why = ecosystem !== null && ecosystem.label !== ''
      ? `output folder named by the ${ecosystem.label} row of the ecosystem table`
      : 'the smallest existing folder around the attempts'
    const proposal = folderProposal(`${dirRel}/`, why)
    proposal.rights[right] = true
    addEvidence(proposal, relEvidence, op)
  }

  const processProjectNeed = (need: CandidateNeed): void => {
    const { rel, op } = need
    const dir = parentOf(rel)
    const relStat = statRel(rel)
    const isDirTarget = relStat.exists && relStat.isDir

    if (need.kind === 'read') {
      if (ctx.rightsFor(rel, isDirTarget).read) { alreadyGranted += 1; return }
    } else if (need.kind === 'writeFile') {
      if (relStat.exists && !relStat.isDir && ctx.rightsFor(rel, false).write) { alreadyGranted += 1; return }
      if (!relStat.exists && (ctx.rightsFor(dir, true).write || ctx.rightsFor(dir, true).create)) { alreadyGranted += 1; return }
    } else if (need.kind === 'writeDir') {
      const eff = ctx.rightsFor(dir, true)
      if (eff.write || eff.create) { alreadyGranted += 1; return }
    } else if (need.kind === 'deleteDir') {
      if (ctx.rightsFor(dir, true).delete) { alreadyGranted += 1; return }
    }

    if (isSecretProjectRel(rel)) {
      noteTouched(secrets, rel, op, 'secret-looking path; learning never proposes it')
      return
    }
    if (need.kind === 'read') {
      noteTouched(other, rel, op, 'hidden by the current policy (read: false); learning never proposes unhiding it')
      return
    }

    if (need.kind === 'writeFile') {
      if (relStat.exists && !relStat.isDir) {
        if (relStat.isSymlink || !relStat.real) {
          noteTouched(other, rel, op, 'not proposed: it is a symbolic link; rules must name a real path')
          return
        }
        if (rel === POLICY_FILE) {
          noteTouched(other, rel, op, 'the policy file itself is never granted; it stays read-only')
          return
        }
        const ecosystem = ecosystemFolder(dir)
        if (ecosystem !== null) {
          proposeFolder(ecosystem.key.replace(/\/$/, ''), 'write', rel, op, rel)
          return
        }
        if (rel.split('/').length > 8) {
          noteTouched(other, rel, op, 'not proposed: more than 8 folders deep, which the sandbox does not reach')
          return
        }
        const proposal = folderProposal(rel, 'an existing file the command changed')
        proposal.rights.write = true
        addEvidence(proposal, rel, op)
        return
      }
      proposeFolder(collapseDir(dir), 'write', rel, op, rel)
      return
    }
    if (need.kind === 'writeDir') {
      proposeFolder(collapseDir(dir), 'write', rel, op, rel)
      return
    }
    proposeFolder(collapseDir(dir), 'delete', rel, op, rel)
  }

  const processProject = (event: LearnFileEvent, abs: string): void => {
    if (event.op === 'rename') {
      const srcRel = relativeTo(projectRoot, abs)
      const dstAbs = event.path2 !== undefined ? normalizeAbsolute(event.path2) : null
      const dstRel = dstAbs !== null ? relativeTo(projectRoot, dstAbs) : null
      if (srcRel !== null && srcRel !== '') {
        processProjectNeed({ kind: 'deleteDir', rel: srcRel, op: 'rename' })
      }
      if (dstRel !== null && dstRel !== '') {
        processProjectNeed({ kind: 'writeDir', rel: dstRel, op: 'rename' })
      } else if (dstAbs !== null && dstRel === null) {
        noteTouched(other, outsideGroup(dstAbs, 'rename', ctx.home), 'rename', 'outside the project; .vajra.json cannot grant it')
      }
      return
    }
    const rel = relativeTo(projectRoot, abs)
    if (rel === null || rel === '') return
    const segments = rel.split('/')
    if (segments.includes('.git')) {
      noteTouched(other, '.git/', event.op, 'inside .git/; path rules cannot name it — use the top-level "git" setting')
      return
    }
    if (rel === POLICY_FILE) {
      noteTouched(other, rel, event.op, 'the policy file itself is never granted; it stays read-only')
      return
    }
    for (const need of needsFor(event, rel)) processProjectNeed(need)
  }

  const underAny = (abs: string, roots: readonly string[]): boolean => roots.some(root => abs === root || abs.startsWith(`${root}/`))

  const processOutside = (event: LearnFileEvent, abs: string): void => {
    if (abs === '/') {
      noteTouched(other, '/', event.op, 'the filesystem root is never granted')
      return
    }
    if (underAny(abs, ctx.toolCachePaths)) {
      alreadyGranted += 1
      return
    }
    if (underAny(abs, ctx.agentStatePaths)) { alreadyGranted += 1; return }
    const writeish = ['write', 'create', 'mkdir', 'delete', 'rmdir', 'rename', 'symlink', 'truncate'].includes(event.op)
    if (underAny(abs, ctx.grantWrite) || (!writeish && underAny(abs, ctx.grantRead))) { alreadyGranted += 1; return }
    if (underAny(abs, ctx.policyWrite ?? []) || (!writeish && underAny(abs, ctx.policyRead ?? []))) { alreadyGranted += 1; return }

    const homeRel = relativeTo(ctx.home, abs)
    if (homeRel !== null) {
      if (homeRel === '') {
        noteTouched(secrets, '~', event.op, 'the home directory itself is never granted')
        return
      }
      if (isSecretHomeRel(homeRel) || (underAny(abs, ctx.allAgentStatePaths) && !underAny(abs, ctx.agentStatePaths))) {
        const group = secretGroupOf(homeRel, abs, ctx)
        noteTouched(secrets, group, event.op, 'secret-looking path (or another agent\'s state); touched, not proposed')
        return
      }
      noteTouched(other, outsideGroup(abs, event.op, ctx.home), event.op, 'outside the project; .vajra.json cannot grant it')
      return
    }
    if (SYSTEM_PREFIXES.some(prefix => abs === prefix || abs.startsWith(`${prefix}/`))) { ignoredSystem += 1; return }
    if (abs === '/tmp' || abs.startsWith('/tmp/')) { ignoredSystem += 1; return }
    noteTouched(other, outsideGroup(abs, event.op, ctx.home), event.op, 'outside the project; .vajra.json cannot grant it')
  }

  const processEvent = (event: LearnFileEvent): void => {
    const abs = normalizeAbsolute(event.path)
    if (abs === null) return
    if (relativeTo(projectRoot, abs) !== null) processProject(event, abs)
    else processOutside(event, abs)
  }

  for (const event of collector.files) processEvent(event)
  for (const exec of collector.execs) {
    const target = exec.argv[0]
    if (target === undefined || target === '') continue
    let abs: string | null = null
    if (target.startsWith('/')) abs = normalizeAbsolute(target)
    else if (target.includes('/') && exec.cwd !== undefined) abs = normalizeAbsolute(`${exec.cwd}/${target}`)
    if (abs === null) continue
    processEvent({ op: 'execute', path: abs })
  }

  const byParent = new Map<string, LearnProposal[]>()
  for (const proposal of [...proposals.values()]) {
    if (proposal.key === '' || proposal.key.endsWith('/')) continue
    const parent = parentOf(proposal.key)
    const list = byParent.get(parent) ?? []
    list.push(proposal)
    byParent.set(parent, list)
  }
  for (const [parent, files] of byParent) {
    if (files.length < 2 || parent === '') continue
    const collapsed = collapseDir(parent)
    if (collapsed === '') continue
    for (const file of files) {
      proposals.delete(file.key)
      const target = folderProposal(`${collapsed}/`, 'the folder around the repeatedly changed files')
      target.rights.write = true
      for (const item of file.evidence) addEvidence(target, item.path, item.op)
    }
  }
  const order = (a: LearnProposal, b: LearnProposal): number => a.key.localeCompare(b.key)
  return {
    proposals: [...proposals.values()].sort(order),
    touchedSecrets: [...secrets.values()].sort((a, b) => a.path.localeCompare(b.path)),
    touchedOther: [...other.values()].sort((a, b) => a.path.localeCompare(b.path)),
    stats: { fileEvents: collector.files.length, execEvents: collector.execs.length, alreadyGranted, ignoredSystem, truncated: collector.truncated },
  }
}

function outsideGroup(abs: string, op: string, home: string): string {
  const folderOp = op === 'mkdir' || op === 'rmdir' || op === 'delete'
  const target = folderOp ? abs : (abs.slice(0, abs.lastIndexOf('/')) || '/')
  return learnDisplayPath(target, home)
}

function secretGroupOf(homeRel: string, abs: string, ctx: LearnContext): string {
  void abs
  const segments = homeRel.split('/')
  if (segments.includes('.ssh')) return `~/${segments.slice(0, segments.indexOf('.ssh') + 1).join('/')}`
  if (segments.includes('.aws')) return `~/${segments.slice(0, segments.indexOf('.aws') + 1).join('/')}`
  if (segments.includes('.gnupg')) return `~/${segments.slice(0, segments.indexOf('.gnupg') + 1).join('/')}`
  if (SECRET_HOME_PREFIXES.some(prefix => homeRel.startsWith(prefix))) {
    return `~/${homeRel.split('/').slice(0, prefixSegments(homeRel)).join('/')}`
  }
  let best: string | null = null
  for (const root of ctx.allAgentStatePaths) {
    const rel = relativeTo(root, join(ctx.home, homeRel))
    if (rel !== null && (best === null || root.length > best.length)) best = root
  }
  if (best !== null) return learnDisplayPath(best, ctx.home)
  return `~/${segments[0]}`
}

function prefixSegments(homeRel: string): number {
  const segments = homeRel.split('/')
  return segments[0] === '.config' ? 2 : 3
}

export function mergeLearnPolicy(base: Record<string, unknown>, result: LearnProposalResult): Record<string, unknown> {
  const merged = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
  const paths = (merged.paths !== undefined && typeof merged.paths === 'object' && !Array.isArray(merged.paths)
    ? merged.paths as Record<string, unknown>
    : {}) as Record<string, unknown>
  for (const proposal of result.proposals) {
    if (proposal.key === '') {
      const current = (merged.default !== undefined && typeof merged.default === 'object' && !Array.isArray(merged.default)
        ? merged.default as Record<string, unknown>
        : {})
      merged.default = { ...current, create: true }
      continue
    }
    const existing = (paths[proposal.key] !== undefined && typeof paths[proposal.key] === 'object' && !Array.isArray(paths[proposal.key])
      ? paths[proposal.key] as Record<string, unknown>
      : {})
    paths[proposal.key] = { ...existing, ...proposal.rights }
  }
  merged.paths = paths
  if (merged.version === undefined) merged.version = 1
  return merged
}

export function filterValidProposals(projectRoot: string, base: Record<string, unknown>, result: LearnProposalResult): { result: LearnProposalResult; rejected: LearnTouched[] } {
  const kept: LearnProposal[] = []
  const rejected: LearnTouched[] = []
  let working = JSON.parse(JSON.stringify(base)) as Record<string, unknown>
  for (const proposal of result.proposals) {
    const trial = mergeLearnPolicy(working, { ...result, proposals: [proposal] })
    try {
      const loaded = loadProjectPolicy(projectRoot, {}, new Set(), trial)
      const checked = planView(projectRoot, loaded.config, loaded.create, undefined, loaded.git)
      checked.cleanup?.()
      kept.push(proposal)
      working = trial
    } catch (error) {
      rejected.push({
        path: proposal.key === '' ? '(project root)' : proposal.key,
        ops: new Map(proposal.evidence.map(item => [item.op, item.count])),
        reason: `not proposed: the policy parser refused it (${error instanceof Error ? error.message : String(error)})`,
      })
    }
  }
  return { result: { ...result, proposals: kept }, rejected }
}

const opSummary = (ops: Map<string, number>): string =>
  [...ops.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([op, count]) => `${op} ×${count}`).join(', ')

const evidenceSummary = (evidence: LearnEvidence[]): string =>
  evidence
    .map(item => `${item.path} (${item.op} ×${item.count})`)
    .join('; ')

export function learnReportLines(result: LearnProposalResult, rejected: readonly LearnTouched[] = []): string[] {
  const lines: string[] = [
    'vajra: LEARNING RUN (--learn) ended: the command ran under the normal policy — nothing was loosened, and the file attempts below are attempts the tracer saw, not Landlock verdicts.',
  ]
  if (result.stats.truncated) {
    lines.push(`vajra: warning: the learning trace reached its cap (${MAX_LEARN_EVENTS} events); later attempts were not recorded, so this proposal may be incomplete`)
  }
  if (result.proposals.length === 0) {
    lines.push('vajra: learning: no attempts outside the current rights were recorded, so there is nothing to propose')
  } else {
    lines.push('vajra: learning: proposed .vajra.json rights (each checked by the real policy parser; review the evidence before writing):')
    const pathRules = result.proposals.filter(proposal => proposal.key !== '')
    const rootCreate = result.proposals.find(proposal => proposal.key === '')
    if (pathRules.length > 0) {
      lines.push('"paths": {')
      for (const proposal of pathRules) {
        lines.push(`  ${JSON.stringify(proposal.key)}: ${JSON.stringify(proposal.rights)}`)
        lines.push(`      evidence: ${evidenceSummary(proposal.evidence)} — ${proposal.why}`)
      }
      lines.push('}')
    }
    if (rootCreate !== undefined) {
      lines.push('"default": { "create": true }')
      lines.push(`      evidence: ${evidenceSummary(rootCreate.evidence)} — ${rootCreate.why}`)
    }
  }
  const notProposed = [...result.touchedSecrets, ...rejected]
  const capped = (entries: LearnTouched[]): LearnTouched[] => entries.slice().sort((a, b) => a.path.localeCompare(b.path))
  if (notProposed.length > 0) {
    lines.push('vajra: learning: touched, not proposed:')
    for (const entry of capped(notProposed).slice(0, 25)) lines.push(`  ${entry.path} — ${opSummary(entry.ops)} (${entry.reason})`)
    if (notProposed.length > 25) lines.push(`  … and ${notProposed.length - 25} more (the activity record has the full trace)`)
  }
  if (result.touchedOther.length > 0) {
    lines.push('vajra: learning: outside the current rights, not proposed as .vajra.json rules:')
    for (const entry of capped(result.touchedOther).slice(0, 25)) lines.push(`  ${entry.path} — ${opSummary(entry.ops)} (${entry.reason})`)
    if (result.touchedOther.length > 25) lines.push(`  … and ${result.touchedOther.length - 25} more (the activity record has the full trace)`)
  }
  lines.push('vajra: LEARNING RUN (--learn) ended.')
  return lines.map(line => displaySafe(line))
}

export function learnWriteDecision(options: { learnWrite: boolean; isTTY: boolean; hasProposals: boolean }): 'write' | 'ask' | 'never' {
  if (!options.hasProposals) return 'never'
  if (options.learnWrite) return 'write'
  return options.isTTY ? 'ask' : 'never'
}

export async function askLearnWrite(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<boolean> {
  const readline = createInterface({ input, output })
  try {
    const answer = await readline.question('Write these rights to .vajra.json? The previous file is kept, so `vajra undo` can revert. [y/N] ')
    return /^y(es)?$/i.test(answer.trim())
  } catch {
    return false
  } finally {
    readline.close()
  }
}
