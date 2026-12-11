import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { loadProjectPolicy, POLICY_FILE } from '../guard/project-policy.js'
import { planView } from '../view/plan.js'
import { displaySafe } from './display.js'

/**
 * File learning (`--learn`): turn what a confined run *tried* to do into proposed
 * policy rights.
 *
 * The tracer is a seccomp user-notification supervisor that answers every
 * intercepted syscall with CONTINUE (packages/native/src/trace.rs): it sees the
 * attempt, never the Landlock verdict. A learning run therefore changes nothing
 * about confinement — same bubblewrap view, same Landlock rules, same private
 * home the real secrets are not in — and only records attempts, with reads
 * forced on. That is the deliberate trade against a "permissive learning pass"
 * (running once with the touched paths let through so outcomes are real): a
 * permissive pass would show the command things it may not see, and a command
 * that probes `~/.ssh` or a widened folder would get real access during the
 * very run meant to decide whether it should. Attempts are noisier evidence
 * (a tool may probe several config locations and need only one), so the rules
 * here are conservative: secret-looking paths are never proposed, hidden
 * (`read: false`) paths are never proposed to be unhidden, the project root
 * itself and the home directory itself are never granted, `.git` and the
 * policy file get no rules, and every proposal is checked by the real policy
 * parser and view planner before it is printed, let alone written.
 *
 * `.vajra.json` can only grant rights *inside* the project. Attempts outside
 * it are reported in their own bucket (a user-config grant is the mechanism
 * there, and learning never writes one), and secret-looking ones as touched,
 * never proposed.
 */

/** How many file/exec events the collector keeps; past it the report says so. */
export const MAX_LEARN_EVENTS = 200_000

export interface LearnFileEvent {
  /** The tracer's operation word: read, write, create, delete, rename, mkdir, rmdir, symlink or truncate. */
  op: string
  /** Absolute path as the confined view spelled it (lexically resolved by the tracer). */
  path: string
  /** The destination of a rename, or the target of a symlink/link. */
  path2?: string
  inView?: boolean
}

export interface LearnExecEvent {
  argv: readonly string[]
  cwd?: string
}

/** What one learning run recorded. The collector is fed from the trace supervisor callback. */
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

/** The effective rights one path has now, as the panel computes them. */
export interface LearnRights {
  read: boolean
  write: boolean
  delete: boolean
  create: boolean
}

export interface LearnContext {
  /** Real path of the project root. */
  projectRoot: string
  /** Real path of the developer's home. */
  home: string
  /** Effective rights of a project-relative path (`''` is the project root) under the policy that ran. */
  rightsFor: (rel: string, isDir: boolean) => LearnRights
  /** Whether the project root already has `create` (so new root names are not a proposal). */
  rootCreateGranted: boolean
  /** User-config grants outside the project (absolute, real paths). */
  grantRead: readonly string[]
  grantWrite: readonly string[]
  /** The launch's own policy grants outside the project (system/toolchain/runtime paths), split by right. */
  policyRead?: readonly string[]
  policyWrite?: readonly string[]
  /** Agent state and tool-cache roots this session was granted (absolute). */
  agentStatePaths: readonly string[]
  toolCachePaths: readonly string[]
  /** Every known agent's state roots (absolute), granted or not: another agent's state is a secret here. */
  allAgentStatePaths: readonly string[]
  /** Output folder names from the ecosystem table rows detected at the root (trailing `/` removed; `*` globs allowed). */
  ecosystemOutputs: readonly { name: string; label: string }[]
}

export interface LearnEvidence {
  /** Project-relative path for in-project evidence; the display path (`~/…`) elsewhere. */
  path: string
  op: string
  count: number
}

export interface LearnProposal {
  /** Policy key: `dist/`, `src/gen.txt`, or `''` for the project root's `default.create`. */
  key: string
  rights: { write?: true; delete?: true; create?: true }
  evidence: LearnEvidence[]
  why: string
}

export interface LearnTouched {
  /** Display path of the group (a folder, or the home-relative secret root). */
  path: string
  ops: Map<string, number>
  reason: string
}

export interface LearnProposalResult {
  proposals: LearnProposal[]
  /** Secret-looking paths and other agents' state: touched, never proposed. */
  touchedSecrets: LearnTouched[]
  /** Outside the project, hidden, or otherwise unproposable attempts. */
  touchedOther: LearnTouched[]
  stats: { fileEvents: number; execEvents: number; alreadyGranted: number; ignoredSystem: number; truncated: boolean }
}

/**
 * Secret-looking home-relative paths: the credential stores, browser profiles
 * and agent logins a command must never be granted by a learning run, however
 * often it touches them. First segments are the dot-directories; the rest are
 * path prefixes and file shapes.
 */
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

/** Secret-looking project-relative paths, mirroring what `vajra init` hides. */
export function isSecretProjectRel(rel: string): boolean {
  const segments = rel.split('/').filter(part => part !== '')
  const base = segments.at(-1) ?? ''
  if (segments.some(segment => segment === 'secrets' || segment === '.secrets')) return true
  if (/^\.env(?:\..+)?$/.test(base) && !/^\.env\.(?:example|sample|template)$/.test(base)) return true
  if (/\.(pem|key)$/i.test(base)) return true
  return false
}

const SYSTEM_PREFIXES = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/proc', '/sys', '/dev', '/run']

/** Lexically normalise an absolute path (the tracer already does; this also tames hand-fed events). */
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

/** How the report shows a path: home shortened to `~`, everything else as spelled. */
export function learnDisplayPath(abs: string, home: string): string {
  if (abs === home) return '~'
  if (abs.startsWith(`${home}/`)) return `~/${abs.slice(home.length + 1)}`
  return abs
}

interface CandidateNeed {
  kind: 'read' | 'writeFile' | 'writeDir' | 'deleteDir'
  /** Project-relative path the event acted on. */
  rel: string
  op: string
}

/**
 * What one file event needs in order to have succeeded, in policy rights.
 * A rename needs delete on the source folder and write (create) on the
 * destination folder; reads and executes need read.
 */
function needsFor(event: LearnFileEvent, rel: string): CandidateNeed[] {
  switch (event.op) {
    case 'read': return [{ kind: 'read', rel, op: 'read' }]
    case 'execute': return [{ kind: 'read', rel, op: 'execute' }]
    case 'write': case 'truncate': return [{ kind: 'writeFile', rel, op: event.op }]
    case 'create': case 'mkdir': case 'symlink': return [{ kind: 'writeDir', rel, op: event.op }]
    case 'delete': case 'rmdir': return [{ kind: 'deleteDir', rel, op: event.op }]
    // Rename is decomposed by the caller: its destination may be in a different place from its source.
    default: return []
  }
}

/**
 * Build the proposal from one run's recorded attempts. Pure apart from stating
 * (never following) the filesystem to ask what exists: proposals must name
 * paths that exist when the next command starts, and must be real (not
 * symbolic-link) paths, exactly as the policy parser demands.
 */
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

  /** The ecosystem output an ancestor of `dirRel` names, shallowest first, when that folder exists. */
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
    // A node_modules/ or target/ folder anywhere names itself: only the folder may have a rule.
    const skipped = segments.findIndex(segment => segment === 'node_modules' || segment === 'target')
    if (skipped >= 0) {
      const prefix = segments.slice(0, skipped + 1).join('/')
      const stat = statRel(prefix)
      if (stat.exists && stat.isDir && !stat.isSymlink && stat.real) return { key: `${prefix}/`, label: '' }
    }
    return null
  }

  /** The smallest existing folder a write into `dirRel` can be granted on: ecosystem output, else nearest existing ancestor. */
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

  /** Why a candidate folder cannot take a rule, or null when it can. */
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
        // New names at the root are the one right the root can take: default.create.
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

    // Already granted under the policy that ran? Then there is nothing to propose.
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

    // Never proposed, however often touched.
    if (isSecretProjectRel(rel)) {
      noteTouched(secrets, rel, op, 'secret-looking path; learning never proposes it')
      return
    }
    if (need.kind === 'read') {
      // The one read that is not granted is a hidden (read: false) path: never propose unhiding it.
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
        // Inside an ecosystem output (or node_modules/target) the folder rule is the unit, not the file.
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
      // A write to a name that does not exist yet is a create in its folder.
      proposeFolder(collapseDir(dir), 'write', rel, op, rel)
      return
    }
    if (need.kind === 'writeDir') {
      proposeFolder(collapseDir(dir), 'write', rel, op, rel)
      return
    }
    // deleteDir
    proposeFolder(collapseDir(dir), 'delete', rel, op, rel)
  }

  const processProject = (event: LearnFileEvent, abs: string): void => {
    // Rename is handled here rather than through needsFor: its two paths may
    // sit in different places (one in the project, one outside it).
    if (event.op === 'rename') {
      const srcRel = relativeTo(projectRoot, abs)
      const dstAbs = event.path2 !== undefined ? normalizeAbsolute(event.path2) : null
      const dstRel = dstAbs !== null ? relativeTo(projectRoot, dstAbs) : null
      // Source needs delete on its folder (the whole source path is the evidence).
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
    // Granted places first: the per-project tool cache, granted agent state and user grants.
    if (underAny(abs, ctx.toolCachePaths)) {
      // The cache is already granted read-write; a read or write there needs no proposal.
      alreadyGranted += 1
      return
    }
    if (underAny(abs, ctx.agentStatePaths)) { alreadyGranted += 1; return }
    const writeish = ['write', 'create', 'mkdir', 'delete', 'rmdir', 'rename', 'symlink', 'truncate'].includes(event.op)
    if (underAny(abs, ctx.grantWrite) || (!writeish && underAny(abs, ctx.grantRead))) { alreadyGranted += 1; return }
    // The launch's own grants (toolchain binaries and the like) are current grants too:
    // executing the agent's own binary is not an outside-the-rights attempt.
    if (underAny(abs, ctx.policyWrite ?? []) || (!writeish && underAny(abs, ctx.policyRead ?? []))) { alreadyGranted += 1; return }

    const homeRel = relativeTo(ctx.home, abs)
    if (homeRel !== null) {
      if (homeRel === '') {
        noteTouched(secrets, '~', event.op, 'the home directory itself is never granted')
        return
      }
      if (isSecretHomeRel(homeRel) || (underAny(abs, ctx.allAgentStatePaths) && !underAny(abs, ctx.agentStatePaths))) {
        // Group by the secret root: ~/.ssh, ~/.aws, a browser profile, another agent's state folder.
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

  // Many single-file writes in one folder are one folder right, not a rule per file.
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

/** The display group for an outside path: the folder itself for folder operations, its parent otherwise. */
function outsideGroup(abs: string, op: string, home: string): string {
  const folderOp = op === 'mkdir' || op === 'rmdir' || op === 'delete'
  const target = folderOp ? abs : (abs.slice(0, abs.lastIndexOf('/')) || '/')
  return learnDisplayPath(target, home)
}

/** The display group for a secret home path: its secret root, home-shortened. */
function secretGroupOf(homeRel: string, abs: string, ctx: LearnContext): string {
  void abs
  const segments = homeRel.split('/')
  if (segments.includes('.ssh')) return `~/${segments.slice(0, segments.indexOf('.ssh') + 1).join('/')}`
  if (segments.includes('.aws')) return `~/${segments.slice(0, segments.indexOf('.aws') + 1).join('/')}`
  if (segments.includes('.gnupg')) return `~/${segments.slice(0, segments.indexOf('.gnupg') + 1).join('/')}`
  if (SECRET_HOME_PREFIXES.some(prefix => homeRel.startsWith(prefix))) {
    return `~/${homeRel.split('/').slice(0, prefixSegments(homeRel)).join('/')}`
  }
  // Another agent's state root, or the first segment for a dot-directory secret.
  let best: string | null = null
  for (const root of ctx.allAgentStatePaths) {
    const rel = relativeTo(root, join(ctx.home, homeRel))
    if (rel !== null && (best === null || root.length > best.length)) best = root
  }
  if (best !== null) return learnDisplayPath(best, ctx.home)
  return `~/${segments[0]}`
}

function prefixSegments(homeRel: string): number {
  // The browser-profile / config root: .config/<browser> or .local/share/<app>.
  const segments = homeRel.split('/')
  return segments[0] === '.config' ? 2 : 3
}

/** Merge a proposal into a policy object (the file's, or the in-memory policy that ran). */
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

/**
 * Keep only the proposals the real policy parser and view planner accept, one
 * at a time against the growing merged policy. A refused proposal is reported
 * as touched-not-proposed with the parser's reason, never silently dropped
 * and never written.
 */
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

/** The end-of-run report lines: loud about what learning is, exact about what it proposes. */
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

/** Whether the proposals may be written now, asked about first, or never (no TTY and no flag). */
export function learnWriteDecision(options: { learnWrite: boolean; isTTY: boolean; hasProposals: boolean }): 'write' | 'ask' | 'never' {
  if (!options.hasProposals) return 'never'
  if (options.learnWrite) return 'write'
  return options.isTTY ? 'ask' : 'never'
}

/** Ask on the given streams (stderr for the prompt, so stdout stays the command's). A non-yes answer, or EOF, is no. */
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
