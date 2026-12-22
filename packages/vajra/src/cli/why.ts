import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command, Option } from 'commander'
import { AGENTS, UnknownAgentError, agentScopeLine, resolveAgents, type AgentProfile } from '../guard/agents.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { CommandTextError, judgeCommand, NEVER_COMMANDS, splitCommand, type CommandRule } from '../guard/command-policy.js'
import { commandMasks } from '../session/command-shims.js'
import { NETWORK_PRESETS, networkAllowHint } from '../guard/network-policy.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
import { printWrapped } from './format.js'
import { ScrubbedConfigStore } from '../view/scrubbed-git-config.js'
import { planView, type ViewPlan } from '../view/plan.js'
import { projectCacheDir } from '../session/caches.js'
import { detectProject } from './init-proposal.js'
import { resolveProject } from './project-root.js'
import { buildShellGuardPolicy, existingShellGrantPaths } from '../guard/shell-policy.js'
import { SHIM_DIR } from '../session/notice.js'
import { detectLinkedWorktree } from '../view/linked-worktree.js'
import { containingNodeModules, loadLaunchPolicy, resolvedPackageRoot, type LaunchPolicyResolution } from './session-launch.js'
import { bwrapRefusalMessage, resolveBubblewrap } from '../view/bwrap-resolution.js'
import { activityRoot, findSession, type StoredSession } from '../activity/log.js'
import { sessionDisplayName } from '../activity/name.js'
import { readPermissions, type PermissionRevision } from '../session/permissions-db.js'
import { loadProjectPolicy, type ProjectPolicy } from '../guard/project-policy.js'
import { policyDriftOf } from '../session/drift.js'
import { processLive } from './session-control.js'

export const WHY_EXIT_ALLOWED = 0
export const WHY_EXIT_REFUSED = 1
export const WHY_EXIT_USAGE = 125

const USAGE = 'Usage: vajra why [--session <session>] [--project <dir>] [--op <operation>] [--agent <list>] [--network open|restricted] [--json] <path|host:port> | --command <command>'

type NetworkModeChoice = 'open' | 'restricted'
type HostNetworkMode = NetworkModeChoice | 'learning'

export const WHY_OPERATIONS = ['read', 'write', 'create', 'delete', 'execute', 'connect'] as const
export type WhyOperation = (typeof WHY_OPERATIONS)[number]

interface WhyOptions {
  command?: string
  agent?: string
  network?: NetworkModeChoice
  json?: boolean
  session?: string
  project?: string
  // Commander names this option after its last long flag, so both --op and --operation land here.
  operation?: WhyOperation
}

// What a session record actually kept about the launch it describes. agent is the single granted
// agent when the record kept one, and null when it kept none (the launch granted none, several or
// all, which the record does not distinguish); agentCertain says which of those two cases this is.
interface SessionInfo {
  id: string
  name: string | null
  state: 'running'
  pid: number | null
  project: string
  agent: string | null
  agentCertain: boolean
  network: string | null
  policyLabel: string | null
  rulesChanged: boolean | null
  notes: string[]
  // Only present when a recorded permissions snapshot could be used for this answer (see
  // buildSessionContext); a legacy session keeps exactly the keys it had before.
  revision?: number
  rulesRecorded?: boolean
}

interface SessionContext {
  stored: StoredSession
  info: SessionInfo
  agent: string | null
  agentCertain: boolean
  learning: boolean
  headless: boolean
  command: string[] | null
  preset: 'balanced' | 'review' | undefined
  networkMode: NetworkModeChoice | undefined
  // The latest recorded permissions revision for this session, when one validates as a reporting
  // snapshot (never as an authorisation to launch anything).
  recorded: PermissionRevision | null
  recordedPolicy: ProjectPolicy | null
  recordedNetworkUsable: boolean
  recordedGrantsUsable: boolean
  recordedGrants: RealGrants | null
}

interface PathAnswer {
  kind: 'path'
  target: string
  path: string
  project: string
  agent: string | null
  visible: boolean
  readable: boolean
  writable: boolean
  creatable: boolean
  hidden: boolean
  masked: boolean
  allowed: boolean
  rule: string
  source: string
  // Only present when the caller opted in with --op and/or --session, so an answer without either
  // keeps exactly the keys it had before those options existed.
  operation?: WhyOperation
  deletable?: boolean
  fix?: string | null
  uncertain?: boolean
  session?: SessionInfo
}

// The judged answer plus the launch facts an operation verdict and its fix are built from. These
// never reach --json output unless the caller opted in (finishPathAnswer picks the public keys).
interface PathJudgement extends PathAnswer {
  deletable: boolean
  exists: boolean
  ruleKey: string | null
  rel: string | null
  protectedKind: 'policy-file' | 'protected-git' | 'git-read-only' | null
  viaProfile: string | null
}

interface HostAnswer {
  kind: 'host'
  target: string
  host: string
  port: number
  agent: string | null
  networkMode: HostNetworkMode
  allowed: boolean
  rule: string
  source: string
  hint: string | null
  // Only present when the caller opted in with --op and/or --session (see PathAnswer).
  operation?: WhyOperation
  fix?: string | null
  uncertain?: boolean
  session?: SessionInfo
}

function usageError(message: string): number {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
  printWrapped(USAGE, process.stderr, { indent: '' })
  return WHY_EXIT_USAGE
}

// A named session that cannot be answered for (unknown, ended or stale) is not a usage error in the
// command line itself, so it exits refused like `vajra restart` and `vajra stop` do for one.
function sessionError(message: string): number {
  printWrapped(`vajra: ${briefSafe(message)}`, process.stderr, { indent: ' '.repeat(7) })
  return WHY_EXIT_REFUSED
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

function expandTilde(given: string, home: string): string {
  if (given === '~') return home
  if (given.startsWith('~/')) return join(home, given.slice(2))
  return given
}

function resolvedSpelling(absolute: string): string {
  const rest: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync(current)
      return rest.length === 0 ? real : join(real, ...rest.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      rest.push(basename(current))
      current = parent
    }
  }
}

function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

function insideRelative(root: string, path: string): string | null {
  const rel = relative(root, path)
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null
  return rel.split('/').join('/')
}

function ancestorsOf(rel: string): string[] {
  const parts = rel.split('/')
  const found: string[] = []
  for (let index = 1; index < parts.length; index++) found.push(parts.slice(0, index).join('/'))
  return found
}

const secretLike = (rel: string): boolean =>
  rel.split('/').some(part =>
    /^\.env($|\.)/.test(part)
    || /\.(pem|key)$/i.test(part)
    || /secret|credential|id_rsa|\.ssh/i.test(part))

function entryWhere(fromFile: boolean, preset: string, recorded = false): (entry: string) => string {
  return entry => recorded
    ? `recorded session rules entry "${safe(entry)}"`
    : fromFile
      ? `.vajra.json entry "${safe(entry)}"`
      : `the ${safe(preset)} default's entry "${safe(entry)}" (in memory, nothing written)`
}

function hiddenRule(entry: string, rel: string, fromFile: boolean, preset: string, recorded = false): { rule: string; source: string } {
  const secret = secretLike(entry) || secretLike(rel)
  const entryName = entry.endsWith('/') ? entry.slice(0, -1) : entry
  const entryClause = rel === entryName ? '' : ` for "${safe(entry)}"`
  const sourceName = recorded ? 'the recorded session rules' : fromFile ? '.vajra.json' : `the ${safe(preset)} default`
  const first = secret
    ? `"${safe(rel)}" looks like a secret, so ${sourceName} hides it with read: false${entryClause} (a secret mask).`
    : `"${safe(rel)}" is hidden because ${sourceName} sets read: false${entryClause}.`
  const fromDefault = recorded || fromFile
    ? ''
    : ` The ${safe(preset)} default is in memory only and nothing was written.`
  return {
    rule: `${first}${fromDefault} The shell cannot see "${safe(rel)}" at all — it does not exist in the shell, rather than merely being unreadable.`,
    source: secret ? 'secret-mask' : 'project-policy',
  }
}

function projectRights(policy: LaunchPolicyResolution['policy'], rel: string): { read: boolean; write: boolean; delete: boolean; ruleKey: string | null } {
  const files = policy.config.files ?? {}
  const candidates: string[] = []
  if (Object.hasOwn(files, rel)) candidates.push(rel)
  if (Object.hasOwn(files, `${rel}/`)) candidates.push(`${rel}/`)
  for (const above of ancestorsOf(rel)) {
    if (Object.hasOwn(files, `${above}/`)) candidates.push(`${above}/`)
  }
  let best: string | null = null
  for (const key of candidates) {
    if (best === null || key.length > best.length) best = key
  }
  if (best === null) {
    const perms = policy.config.default
    return { read: perms.read === true, write: perms.write === true || perms.edit === true, delete: perms.delete === true, ruleKey: null }
  }
  const perms = files[best]!
  return { read: perms.read === true, write: perms.write === true || perms.edit === true, delete: perms.delete === true, ruleKey: best }
}

function rightWords(read: boolean, write: boolean): string {
  const words: string[] = []
  if (read) words.push('readable')
  if (write) words.push('writable')
  return words.length === 0 ? 'no access' : words.join(', ')
}

interface RealGrants {
  readOnly: string[]
  readWrite: string[]
}

interface JudgeContext {
  resolution: LaunchPolicyResolution
  projectRoot: string
  home: string
  profiles: readonly AgentProfile[]
  agentName: string | null
  cliNetwork: NetworkModeChoice | undefined
  command?: readonly string[]
  agentChoice?: string
  grants?: RealGrants
  // True when resolution.policy is the session's recorded rules snapshot rather than a fresh
  // derivation: rule texts then name the recorded snapshot, never a checkout file.
  recordedRules?: boolean
}

function runtimePackageDirs(): string[] {
  try {
    const runtimeDir = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'))
    const vajraPackage = dirname(runtimeDir)
    const sandboxPackage = resolvedPackageRoot('@codekalakaars/vajra-sandbox', 2) ?? join(runtimeDir, '../../sandbox')
    const nativePackage = resolvedPackageRoot('@codekalakaars/vajra-native', 1) ?? join(runtimeDir, '../../native')
    const platformPackageName = process.arch === 'x64'
      ? '@codekalakaars/vajra-native-linux-x64-gnu'
      : process.arch === 'arm64'
        ? '@codekalakaars/vajra-native-linux-arm64-gnu'
        : null
    const platformPackage = platformPackageName === null ? null : resolvedPackageRoot(platformPackageName, 1)
    const sharedNodeModules = containingNodeModules(vajraPackage)
    let nodeDir: string
    try { nodeDir = dirname(realpathSync(process.execPath)) } catch { nodeDir = dirname(process.execPath) }
    return [
      runtimeDir,
      join(vajraPackage, 'package.json'),
      sandboxPackage,
      nativePackage,
      ...(platformPackage === null ? [] : [platformPackage]),
      ...(existsSync(join(vajraPackage, 'node_modules')) ? [join(vajraPackage, 'node_modules')] : []),
      ...(existsSync(join(sandboxPackage, 'node_modules')) ? [join(sandboxPackage, 'node_modules')] : []),
      ...(sharedNodeModules === null ? [] : [sharedNodeModules]),
      nodeDir,
    ]
  } catch {
    return []
  }
}

// The bound grants a real launch would build for this exact launch (the pair prepareLaunch hands the view and Landlock), so an outside-project verdict comes from the same code as a session instead of a second derivation that can drift.
function realGrants(ctx: JudgeContext): RealGrants {
  if (ctx.grants !== undefined) return ctx.grants
  const { resolution, projectRoot, home } = ctx
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${SHIM_DIR}:${process.env.PATH ?? ''}` }
  let cacheDir: string | null = null
  try { cacheDir = projectCacheDir(projectRoot, home) } catch { cacheDir = null }
  const placeholders: string[] = []
  const makePlaceholder = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'vajra-why-'))
    placeholders.push(dir)
    return dir
  }
  const cacheForPolicy = cacheDir !== null && existsSync(cacheDir) ? cacheDir : makePlaceholder()
  const tmpForPolicy = makePlaceholder()
  try {
    let linkedReadPaths: string[] = []
    let linkedWritePaths: string[] = []
    const linked = detectLinkedWorktree(projectRoot, home)
    if (linked !== null) {
      const linkedCommit = resolution.policy.git === 'commit'
      linkedReadPaths = linkedCommit
        ? [...linked.grants.filter(path => !linked.writableBinds.includes(path)), join(linked.commonDir, 'logs'), ...linked.protectedBinds]
        : linked.grants
      linkedWritePaths = linkedCommit ? linked.writableGrants : []
    }
    const policy = buildShellGuardPolicy(
      projectRoot,
      cacheForPolicy,
      tmpForPolicy,
      env,
      [SHIM_DIR],
      runtimePackageDirs(),
      ctx.command ?? null,
      ctx.agentChoice,
      linkedReadPaths,
      { read: resolution.grantRead, write: resolution.grantWrite },
      linkedWritePaths,
    )
    const grants = existingShellGrantPaths(policy, home, tmpForPolicy)
    const placeholdersReal = new Set(placeholders.map(dir => resolvedSpelling(dir)))
    ctx.grants = {
      readOnly: grants.readOnly.filter(path => !placeholdersReal.has(path)),
      readWrite: grants.readWrite.filter(path => !placeholdersReal.has(path)),
    }
    return ctx.grants
  } finally {
    for (const dir of placeholders) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  }
}

// Inside the project the view plan decides before rights (a hidden name is gone before any right is read); outside it, the grants a launch builds decide. What none of them grant is denied by default.
function judgePath(givenTarget: string, absolute: string, shown: string, ctx: JudgeContext): PathJudgement {
  const { resolution, projectRoot, home, profiles, agentName } = ctx
  const policy = resolution.policy
  const base = {
    kind: 'path' as const,
    target: safe(givenTarget),
    path: safe(shown),
    project: safe(projectRoot),
    agent: agentName,
  }
  let exists = false
  try { lstatSync(absolute); exists = true } catch { exists = false }

  const rel = insideRelative(projectRoot, absolute) ?? insideRelative(projectRoot, shown)
  if (rel !== null) {
    const scrubStore = new ScrubbedConfigStore()
    let view: ViewPlan
    try {
      view = planView(projectRoot, policy.config, policy.create, undefined, policy.git, undefined, { scrubStore, home })
    } catch (error) {
      scrubStore.cleanup()
      throw error
    }
    scrubStore.cleanup()

    const creatableFolders = policy.create.map(key => (key === '' ? '.' : key.replace(/\/$/, '')))
    const creatable = rel === '' ? creatableFolders.includes('.')
      : creatableFolders.includes(rel) || creatableFolders.includes(dirname(rel))

    if (rel !== '') {
      const hiddenEntry = view.hidden
        .filter(entry => rel === entry || rel.startsWith(`${entry}/`))
        .sort((a, b) => b.length - a.length)[0]
      if (hiddenEntry !== undefined) {
        const { rule, source } = hiddenRule(hiddenEntry, rel, policy.fromFile, resolution.effectivePreset, ctx.recordedRules === true)
        return { ...base, visible: false, readable: false, writable: false, creatable: false, hidden: true, masked: true, allowed: false, rule, source, deletable: false, exists, ruleKey: hiddenEntry, rel, protectedKind: null, viaProfile: null }
      }
    }

    const rights = projectRights(policy, rel)
    let { read, write } = rights
    // Removing a name requires delete on the parent, not on the name itself.
    let deletable = rel !== '' && rel.includes('/') && projectRights(policy, dirname(rel)).delete
    let protectedKind: 'policy-file' | 'protected-git' | 'git-read-only' | null = null
    let rule: string
    let source = 'project-policy'
    const protectedPaths = [...view.protectedGit, ...view.gitConfigProtected]
    const isProtected = protectedPaths.some(path => shown === path || covers(existingRealOrLexicalPath(path), shown))
    // A read-only project's own .git is decided by the git setting, not by any path entry (the loader refuses rules naming .git), so its rule says that instead of naming a default.
    let projectGitExists = false
    try { lstatSync(join(projectRoot, '.git')); projectGitExists = true } catch { projectGitExists = false }
    if (rel === POLICY_FILE) {
      write = false
      deletable = false
      protectedKind = 'policy-file'
      rule = `${POLICY_FILE} itself stays read-only and undeletable under the policy default`
      source = 'project-policy'
    } else if (isProtected && !(view.linkedWorktree !== null && policy.git !== 'commit' && (rel === '.git' || rel.startsWith('.git/')))) {
      write = false
      deletable = false
      protectedKind = 'protected-git'
      rule = `protected git metadata at "${safe(rel)}" is pinned read-only in the view, whatever the folder rights say`
      source = 'project-policy'
    } else if (policy.git !== 'commit' && projectGitExists && (rel === '.git' || rel.startsWith('.git/'))) {
      write = false
      protectedKind = 'git-read-only'
      rule = `git is read-only in this project, so "${safe(rel)}" is ${read ? 'readable but not writable' : 'not writable'}; path rules cannot name anything under .git`
      source = 'project-policy'
    } else if (policy.git === 'commit' && (rel === '.git' || rel.startsWith('.git/'))) {
      write = true
      deletable = true
      rule = ctx.recordedRules === true
        ? `the recorded session rules set git commit mode, so the project's own .git is writable (protected settings stay read-only)`
        : `${POLICY_FILE} sets "git": "commit", so the project's own .git is writable (protected settings stay read-only)`
      source = 'project-policy'
    } else if (rights.ruleKey !== null) {
      rule = `${entryWhere(policy.fromFile, resolution.effectivePreset, ctx.recordedRules === true)(rights.ruleKey)} gives ${rightWords(read, write)}${creatable && !write ? ', and new names can be created in its folder' : ''}`
    } else if (ctx.recordedRules === true) {
      rule = `no entry in the recorded session rules names "${safe(rel)}", so their default gives ${rightWords(read, write)}`
    } else if (policy.fromFile) {
      rule = `no entry in .vajra.json names "${safe(rel)}", so the file's default gives ${rightWords(read, write)}`
    } else {
      rule = `the ${resolution.effectivePreset} default policy for a fresh launch (in memory, nothing written; a checkout .vajra.json is not read at launch) gives ${rightWords(read, write)}`
      source = 'default-policy'
    }
    return {
      ...base,
      visible: true,
      readable: read,
      writable: write,
      creatable,
      hidden: false,
      masked: false,
      allowed: read,
      rule,
      source,
      deletable,
      exists,
      ruleKey: rights.ruleKey,
      rel,
      protectedKind,
      viaProfile: null,
    }
  }

  const envForProfiles: NodeJS.ProcessEnv = { ...process.env, HOME: home }
  const grants = realGrants(ctx)
  const writeGrant = grants.readWrite.find(grant => covers(grant, shown))
  const readGrant = grants.readOnly.find(grant => covers(grant, shown)) ?? writeGrant
  const confirmed = (list: readonly string[], root: string): boolean => list.some(grant => covers(grant, root))
  const user = resolution.user
  const writes = user?.grantsWrite ?? []
  const reads = user?.grantsRead ?? []
  for (const grant of writes) {
    if (covers(resolvedSpelling(grant.path), shown) && confirmed(grants.readWrite, resolvedSpelling(grant.path))) {
      return {
        ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
        rule: `your configuration (${grant.source === 'default' ? 'default' : grant.source}) grants "${safe(grant.path)}" writable`, source: 'user-config',
        deletable: true, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
      }
    }
  }
  for (const grant of reads) {
    if (covers(resolvedSpelling(grant.path), shown) && (confirmed(grants.readOnly, resolvedSpelling(grant.path)) || confirmed(grants.readWrite, resolvedSpelling(grant.path)))) {
      return {
        ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
        rule: `your configuration (${grant.source === 'default' ? 'default' : grant.source}) grants "${safe(grant.path)}" readable`, source: 'user-config',
        deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
      }
    }
  }

  for (const profile of profiles) {
    const env = { home, env: envForProfiles }
    for (const grant of profile.write(env)) {
      const root = resolvedSpelling(grant)
      if (covers(root, shown) && confirmed(grants.readWrite, root)) {
        return {
          ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
          rule: `agent profile grant: the ${profile.name} profile makes "${safe(root)}" writable`, source: 'agent-profile',
          deletable: true, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: profile.name,
        }
      }
    }
  }
  for (const profile of profiles) {
    const env = { home, env: envForProfiles }
    for (const grant of profile.read(env)) {
      const root = resolvedSpelling(grant)
      if (covers(root, shown) && (confirmed(grants.readOnly, root) || confirmed(grants.readWrite, root))) {
        return {
          ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
          rule: `agent profile grant: the ${profile.name} profile makes "${safe(root)}" readable (read-only)`, source: 'agent-profile',
          deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: profile.name,
        }
      }
    }
  }

  const cacheDir = (() => { try { return projectCacheDir(projectRoot, home) } catch { return null } })()
  if (cacheDir !== null && covers(cacheDir, shown)) {
    return {
      ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
      rule: 'system default: the per-project tool cache made for this project is writable', source: 'system-default',
      deletable: true, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
    }
  }

  const scrubbedGitConfig = [join(home, '.gitconfig'), join(home, '.config', 'git'), '/etc/gitconfig']
  for (const configPath of scrubbedGitConfig) {
    if (covers(resolvedSpelling(configPath), shown) && confirmed(grants.readOnly, resolvedSpelling(configPath))) {
      return {
        ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
        rule: `system default: git config at "${safe(configPath)}" is shown read-only, scrubbed of credentials`, source: 'system-default',
        deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
      }
    }
  }

  const rustupHome = resolvedSpelling(join(home, '.rustup'))
  if (covers(rustupHome, shown) && confirmed(grants.readOnly, rustupHome)) {
    return {
      ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: "${safe(rustupHome)}" (rustup settings and toolchains) is read-only in the shell`, source: 'system-default',
      deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
    }
  }

  const systemRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/etc']
  const systemRoot = systemRoots.find(root => covers(root, shown))
    ?? (/^\/lib[^/]*(\/|$)/.test(shown) ? shown.split('/')[1] === undefined ? null : `/${shown.split('/')[1]}` : null)
  if (systemRoot !== null && systemRoot !== undefined) {
    return {
      ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: ${safe(systemRoot)} is read-only in the shell`, source: 'system-default',
      deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
    }
  }

  if (['/dev/null', '/dev/zero', '/dev/urandom', '/dev/random', '/dev/full', '/dev/tty', '/dev/ptmx'].includes(shown)) {
    return {
      ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: ${safe(shown)} is granted to every confined session`, source: 'system-default',
      deletable: true, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
    }
  }

  const fallbackGrant = writeGrant ?? readGrant
  if (fallbackGrant !== undefined) {
    const writable = writeGrant !== undefined
    return {
      ...base, visible: true, readable: true, writable, creatable: false, hidden: false, masked: false, allowed: true,
      rule: writable
        ? `system default: "${safe(fallbackGrant)}" is granted writable in the shell by the session policy`
        : `system default: "${safe(fallbackGrant)}" is granted read-only in the shell by the session policy (PATH, a toolchain home or a system grant)`,
      source: 'system-default',
      deletable: writable, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
    }
  }

  return {
    ...base, visible: false, readable: false, writable: false, creatable: false, hidden: true, masked: false, allowed: false,
    rule: `not granted (deny by default): no rule in the session policy, your configuration or an agent profile grants "${safe(shown)}"`, source: 'not-granted',
    deletable: false, exists, ruleKey: null, rel: null, protectedKind: null, viaProfile: null,
  }
}

function existingRealOrLexicalPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function judgeHost(givenTarget: string, host: string, port: number, ctx: JudgeContext): HostAnswer {
  const { resolution, projectRoot, profiles, agentName, cliNetwork } = ctx
  const policy = resolution.policy
  const network = policy.network
  const target = `${host}:${port}`
  const base = { kind: 'host' as const, target: safe(givenTarget), host: safe(host), port, agent: agentName }

  // A recorded snapshot names its own network list; never re-read a checkout file to explain it.
  if (ctx.recordedRules === true) {
    if (network.mode === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: 'the recorded session network mode is open; no network restriction applies', source: 'recorded-session', hint: null }
    }
    if (network.effective.includes(target)) {
      return { ...base, networkMode: 'restricted', allowed: true, rule: `the recorded session network allowlist lists ${safe(target)}`, source: 'recorded-session', hint: null }
    }
    const hint = networkAllowHint(ctx.agentName !== null && ctx.agentName !== 'all' && ctx.agentName !== 'none' && !ctx.agentName.includes(',') ? ctx.agentName : '<agent>', target)
    return { ...base, networkMode: 'restricted', allowed: false, rule: 'not in the recorded session network allowlist (deny by default)', source: 'not-granted', hint }
  }

  if (network.mode === 'open') {
    if (cliNetwork === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: '--network open for this run overrides every other setting; the host network is shared', source: 'cli-network', hint: null }
    }
    if (resolution.user?.network?.mode === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: 'your configuration sets network.mode "open"; no network restriction applies', source: 'user-config', hint: null }
    }
    return { ...base, networkMode: 'open', allowed: true, rule: 'the resolved network mode is open; no network restriction applies', source: 'open-network', hint: null }
  }

  if (!network.effective.includes(target)) {
    const hint = networkAllowHint(ctx.agentName !== null && ctx.agentName !== 'all' && ctx.agentName !== 'none' && !ctx.agentName.includes(',') ? ctx.agentName : '<agent>', target)
    return {
      ...base, networkMode: 'restricted', allowed: false,
      rule: 'not in the restricted allowlist (deny by default)', source: 'not-granted', hint,
    }
  }

  const user = resolution.user
  const userAllow = user?.network?.allow.includes(target) ?? false
  const userPresets = user?.network?.presets ?? []

  if (userAllow) {
    const who = user?.networkAllowSource ?? 'your configuration'
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `added by your configuration (network.allow): ${safe(who)} lists ${safe(target)}, added to the restricted default`,
      source: 'user-config', hint: null,
    }
  }

  const preset = network.presets.find(name => (NETWORK_PRESETS[name] ?? []).includes(target)) ?? null
  if (preset === null) {
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `the restricted allowlist lists ${safe(target)}`, source: 'restricted-network', hint: null,
    }
  }

  const agentPresets = profiles.flatMap(profile => [...profile.networkPresets])
  if (userPresets.includes(preset)) {
    const who = user?.networkPresetsSource ?? 'your configuration'
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `your configuration (${safe(who)}) network preset "${safe(preset)}" allows ${safe(target)}`,
      source: 'user-config', hint: null,
    }
  }
  if (agentPresets.includes(preset)) {
    const names = profiles.filter(profile => profile.networkPresets.includes(preset)).map(profile => profile.name).join(', ')
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `agent preset "${safe(preset)}" (${safe(names)} default restricted network) allows ${safe(target)}`,
      source: 'agent-preset', hint: null,
    }
  }
  let ecosystemPreset = false
  try {
    const detected = detectProject(projectRoot, { agentPresets })
    ecosystemPreset = detected.detectedEcosystems.some(found => found.preset === preset)
  } catch {}
  if (ecosystemPreset) {
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `default restricted network preset "${safe(preset)}" for the ecosystem detected in this project allows ${safe(target)}`,
      source: 'preset', hint: null,
    }
  }
  return {
    ...base, networkMode: 'restricted', allowed: true,
    rule: `network preset "${safe(preset)}" allows ${safe(target)}`, source: 'preset', hint: null,
  }
}

// The operation verdict for a path, from the same judged facts the plain answer prints: writing an
// existing name needs the write right, creating one needs write on its folder or a creatable folder,
// and deleting one needs the delete right (see judgePath). Execute rides on readability, as the
// kernel grants read+execute together.
function opAllowedForPath(judgement: PathJudgement, operation: WhyOperation): boolean {
  if (!judgement.visible) return false
  switch (operation) {
    case 'read':
    case 'execute':
      return judgement.readable
    case 'write':
      return judgement.exists ? judgement.writable : judgement.writable || judgement.creatable
    case 'create':
      return judgement.writable || judgement.creatable
    case 'delete':
      return judgement.deletable
    case 'connect':
      return false
  }
}

function neededRight(operation: WhyOperation): 'read' | 'write' | 'delete' {
  if (operation === 'read' || operation === 'execute') return 'read'
  if (operation === 'delete') return 'delete'
  return 'write'
}

// The pieces commit mode pins read-only even when it is on (view/plan.ts lists the same names): writing one of those is an outside-the-shell job in both modes, never a commit-mode fix.
const PROTECTED_GIT_PIECES = ['config', 'config.worktree', 'hooks', 'info/attributes', 'objects/info/alternates', 'objects/info/http-alternates', 'worktrees', 'commondir']

function isProtectedGitPiece(underGit: string): boolean {
  return PROTECTED_GIT_PIECES.some(piece => underGit === piece || underGit.startsWith(`${piece}/`))
}

const PROTECTED_GIT_FIX = 'run git commands that change it from outside the shell; git commit mode keeps protected pieces such as config and hooks read-only'

// The only ways to make the project's own .git writable: path rules naming .git are refused by the loader. A checkout .vajra.json is not read at launch, so its "git" key alone does nothing; commit mode comes from --git commit, --policy <path>, or the dashboard for a running session.
const GIT_COMMIT_FIX = 'enable git commit mode: --git commit for this run, a policy file with "git": "commit" passed as --policy <path> for one run, or the dashboard\'s Git mode (vajra ui) to restart this session with it; path rules cannot name anything under .git'

// The actionable half of a refusal: where the deciding rule lives and what change would allow the
// operation. Mirrors the file-denial fixes the trace records, with one correction for this command:
// with no saved policy there is no .vajra.json to edit yet, so the fix says to save one first.
function pathFix(judgement: PathJudgement, operation: WhyOperation, fromFile: boolean, recorded = false): string {
  if (judgement.hidden && judgement.masked) {
    const saveFirst = recorded || fromFile ? '' : 'for the next launch, '
    return judgement.source === 'secret-mask'
      ? `leave it hidden unless the agent really needs it; then ${saveFirst}remove read: false for it in the session policy (a dashboard draft, restarted into this session, or --policy <path> for one run)`
      : `show it only if the agent really needs it; then ${saveFirst}remove read: false for it in the session policy (a dashboard draft, restarted into this session, or --policy <path> for one run)`
  }
  if (judgement.protectedKind === 'policy-file') {
    return 'edit it from outside the shell; the shell itself can never write it, and a checkout .vajra.json is not read at launch (pass --policy <path> to apply a policy file for one run)'
  }
  if (judgement.protectedKind === 'protected-git') {
    return PROTECTED_GIT_FIX
  }
  if (judgement.protectedKind === 'git-read-only') {
    const underGit = (judgement.rel ?? '.git').slice('.git/'.length)
    return isProtectedGitPiece(underGit) ? PROTECTED_GIT_FIX : GIT_COMMIT_FIX
  }
  const needed = neededRight(operation)
  if (judgement.rel !== null) {
    const rel = judgement.rel
    const where = recorded
      ? 'in the session policy for the next start (--allow-write, --allow-delete or --deny-read, --permissions-from an earlier session, --policy <path>, or a dashboard draft (vajra ui) that restarts this session)'
      : fromFile
        ? 'in .vajra.json'
        : 'in the session policy for the next launch (--allow-write, --allow-delete or --deny-read, --permissions-from an earlier session, or --policy <path>; vajra init --print can export a proposal)'
    const gitIndex = rel.split('/').indexOf('.git')
    if (gitIndex >= 0) {
      const underGit = rel.split('/').slice(gitIndex + 1).join('/')
      if (isProtectedGitPiece(underGit)) return PROTECTED_GIT_FIX
      if (gitIndex === 0) return GIT_COMMIT_FIX
      const repoFolder = rel.split('/').slice(0, gitIndex).join('/')
      return `add a "${repoFolder}/": { "${needed}": true } entry ${where} (path rules cannot name anything under a .git folder; protected git pieces such as config and hooks stay read-only)`
    }
    if (operation === 'delete') {
      const parent = dirname(rel)
      if (rel === '' || parent === '.') return 'the project root does not grant deletion of its existing direct children; move the item into a folder with delete rights'
      return `allow "delete": true for "${parent}/" ${where}`
    }
    if (judgement.ruleKey !== null) return `add "${needed}": true to "${judgement.ruleKey}" ${where}`
    const folder = dirname(rel)
    if ((operation === 'create' || (operation === 'write' && !judgement.exists)) && folder === '.') {
      return recorded
        ? 'allow new names at the project root with "create": true in the recorded session rules\' default, changed for the next start (a dashboard draft restarted into this session, or --policy <path> for one run)'
        : fromFile
          ? 'allow new names at the project root with "create": true in the .vajra.json default'
          : 'allow new names at the project root with "create": true in the session policy for the next launch (--policy <path>, or a dashboard draft (vajra ui))'
    }
    if (folder !== '.') return `add a "${folder}/": { "${needed}": true } entry ${where}`
    return `add a "${rel}": { "${needed}": true } entry ${where}`
  }
  // A linked worktree's common git directory sits outside the project, so its writes are decided by the git setting too, not by a grant.
  const shownSegments = judgement.path.split('/')
  const shownGitIndex = shownSegments.indexOf('.git')
  if (shownGitIndex >= 0) {
    const underGit = shownSegments.slice(shownGitIndex + 1).join('/')
    return isProtectedGitPiece(underGit) ? PROTECTED_GIT_FIX : GIT_COMMIT_FIX
  }
  if (judgement.source === 'system-default') {
    const shown = judgement.path
    if (shown.endsWith('/.gitconfig') || shown.includes('/.config/git/') || shown === '/etc/gitconfig') {
      return 'git configuration is shown read-only with credentials scrubbed; change it from outside the shell'
    }
    if (['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/etc'].some(root => shown === root || shown.startsWith(`${root}/`)) || /^\/lib[^/]*(\/|$)/.test(shown)) {
      return 'the agent cannot write system paths; if it needs the file, work on a copy in the project'
    }
    return 'grant it writable in your configuration (grants.write) or in the dashboard (vajra ui), only if the agent really needs it'
  }
  if (judgement.source === 'not-granted') {
    const grant = needed === 'read' ? 'grants.read' : 'grants.write'
    return `grant it in your configuration (${grant}) or in the dashboard (vajra ui), only if the agent really needs it`
  }
  // user-config and agent-profile read grants, and any other deciding grant outside the project.
  return 'grant it writable in your configuration (grants.write) or in the dashboard (vajra ui), only if the agent really needs it'
}

// A fix for the next launch does not reach a session already running under the old rules. Dashboard
// drafts apply inside the same session (rights and Git changes restart it; a network allow addition
// applies live), and neither touches a checkout file.
function sessionFixSuffix(ctx: SessionContext): string {
  return ctx.headless
    ? '; this headless session cannot restart to pick the change up (vajra restart does not apply to it): stop it and start it again with the new rules'
    : `; the running session keeps its recorded rules until they change in the dashboard (vajra ui) or it restarts (vajra restart ${ctx.info.id})`
}

interface FinishPathOptions {
  operation: WhyOperation | undefined
  sessionCtx: SessionContext | null
  fromFile: boolean
  checkCommand: () => string
}

function finishPathAnswer(judgement: PathJudgement, options: FinishPathOptions): { answer: PathAnswer; allowed: boolean } {
  const { operation, sessionCtx } = options
  let allowed = operation !== undefined ? opAllowedForPath(judgement, operation) : judgement.allowed
  // A session with a validated recorded snapshot is answered from that snapshot. Without one
  // (a legacy record), the record does not contain the full applied policy or launch grants.
  const recordedUsable = sessionCtx !== null && sessionCtx.recordedPolicy !== null
  const uncertain = sessionCtx !== null && (!recordedUsable || (judgement.rel === null && !sessionCtx.recordedGrantsUsable))
  if (uncertain) allowed = false
  let fix: string | null | undefined
  if (operation !== undefined || sessionCtx !== null) {
    if (uncertain) {
      fix = 'the session record does not contain the full applied policy, so its permissions cannot be confirmed from the current settings; check from inside the session'
    } else if (!allowed) {
      fix = `${pathFix(judgement, operation ?? 'read', options.fromFile, recordedUsable)}${sessionCtx !== null ? sessionFixSuffix(sessionCtx) : ''}; check: ${options.checkCommand()}`
    } else {
      fix = null
    }
  }
  const answer: PathAnswer = {
    kind: judgement.kind,
    target: judgement.target,
    path: judgement.path,
    project: judgement.project,
    agent: judgement.agent,
    visible: judgement.visible,
    readable: judgement.readable,
    writable: judgement.writable,
    creatable: judgement.creatable,
    hidden: judgement.hidden,
    masked: judgement.masked,
    allowed,
    rule: judgement.rule,
    source: judgement.source,
  }
  if (operation !== undefined) {
    answer.operation = operation
    answer.deletable = judgement.deletable
  }
  if (fix !== undefined) answer.fix = fix
  if (uncertain) answer.uncertain = true
  if (sessionCtx !== null) answer.session = sessionCtx.info
  return { answer, allowed }
}

interface FinishHostOptions {
  operation: WhyOperation | undefined
  sessionCtx: SessionContext | null
  checkCommand: () => string
}

function finishHostAnswer(judgement: HostAnswer, options: FinishHostOptions): { answer: HostAnswer; allowed: boolean } {
  const { operation, sessionCtx } = options
  const uncertain = sessionCtx !== null && !sessionCtx.learning && !sessionCtx.recordedNetworkUsable && sessionCtx.networkMode !== 'open'
  const allowed = uncertain ? false : judgement.allowed
  let fix: string | null | undefined
  if (operation !== undefined || sessionCtx !== null) {
    if (uncertain) {
      fix = 'the session record does not contain the full applied network allowlist, so this cannot be confirmed for the running session; check from inside the session'
    } else if (!allowed) {
      const base = judgement.hint ?? 'allow the host in the restricted network (the dashboard (vajra ui), your configuration, or --policy <path> for one run)'
      fix = `${base}${sessionCtx !== null ? sessionFixSuffix(sessionCtx) : ''}; check: ${options.checkCommand()}`
    } else {
      fix = null
    }
  }
  const answer: HostAnswer = {
    kind: judgement.kind,
    target: judgement.target,
    host: judgement.host,
    port: judgement.port,
    agent: judgement.agent,
    networkMode: judgement.networkMode,
    allowed,
    rule: judgement.rule,
    source: judgement.source,
    hint: judgement.hint,
  }
  if (operation !== undefined) answer.operation = operation
  if (fix !== undefined) answer.fix = fix
  if (uncertain) answer.uncertain = true
  if (sessionCtx !== null) answer.session = sessionCtx.info
  return { answer, allowed }
}

// A learning session allows every host on port 443 and records it; its record says so in its network
// mode, which is the one network fact a session record keeps exactly.
function learningHostAnswer(givenTarget: string, host: string, port: number, agentName: string | null): HostAnswer {
  const allowed = port === 443
  return {
    kind: 'host',
    target: safe(givenTarget),
    host: safe(host),
    port,
    agent: agentName,
    networkMode: 'learning',
    allowed,
    rule: allowed
      ? 'this session is a network learning run (--learn-network), so every host on port 443 is allowed and recorded'
      : 'this session is a network learning run (--learn-network), which allows only port 443; other ports stay refused',
    source: 'learning-run',
    hint: allowed ? null : 'to allow other ports, run with a restricted network that lists the host (the dashboard (vajra ui) or your configuration)',
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSafeHostList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string' && entry.length > 0 && entry.length <= 253 && !/[\s\x00-\x1f\x7f]/.test(entry))

const isAbsolutePathList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string' && isAbsolute(entry) && entry.length <= 4096 && !/[\x00-\x1f\x7f]/.test(entry))

interface RecordedSnapshot {
  revision: PermissionRevision | null
  policy: ProjectPolicy | null
  networkUsable: boolean
  grants: RealGrants | null
  policySource: string | null
  unusableReason: string | null
}

// The recorded rules are a normalised snapshot (the policy JSON the launch itself produced), kept so a
// session can be explained after settings moved on. They are reporting material only: they are validated
// through the same policy loader a launch uses, and a snapshot that no longer validates (a named path was
// removed, a folder became a file) falls back to the legacy estimate instead of being trusted blindly.
// Nothing here authorises a launch; loadLaunchPolicy never reads this snapshot.
function recordedSessionSnapshot(sessionId: string, projectRoot: string): RecordedSnapshot {
  const empty: RecordedSnapshot = { revision: null, policy: null, networkUsable: false, grants: null, policySource: null, unusableReason: null }
  let revision: PermissionRevision | null
  try {
    revision = readPermissions(activityRoot(), sessionId).at(-1) ?? null
  } catch {
    return empty
  }
  if (revision === null) return empty
  const record: unknown = revision.record
  if (!isPlainRecord(record)) return { ...empty, revision, unusableReason: 'the recorded permissions record is not an object' }
  if (typeof record.project !== 'string' || resolve(record.project) !== resolve(projectRoot)) {
    return { ...empty, revision, unusableReason: 'the recorded permissions are for a different project' }
  }
  const policySource = typeof record.policySource === 'string' && record.policySource !== '' ? record.policySource : null
  if (!isPlainRecord(record.rules)) return { ...empty, revision, policySource, unusableReason: 'the recorded rules snapshot is not an object' }
  let cloned: unknown
  try { cloned = JSON.parse(JSON.stringify(record.rules)) as unknown } catch { return { ...empty, revision, policySource, unusableReason: 'the recorded rules snapshot could not be copied' } }
  // Paths named by the snapshot existed at launch; a path since removed is still a rights question worth
  // answering, so name them as the loader's absent set instead of failing the whole snapshot.
  const absent = new Set<string>()
  if (isPlainRecord((cloned as Record<string, unknown>).paths)) {
    for (const key of Object.keys((cloned as Record<string, unknown>).paths as Record<string, unknown>)) {
      const body = key.replace(/\/+$/, '').replace(/^\.\//, '')
      if (body !== '') absent.add(body)
    }
  }
  let policy: ProjectPolicy
  try {
    // fromFile is forced off: whether the snapshot came from a preset, --policy or the dashboard, its
    // entries are recorded session rules, not entries in a checkout file read now.
    policy = { ...loadProjectPolicy(projectRoot, {}, absent, cloned), fromFile: false }
  } catch {
    return { ...empty, revision, policySource, unusableReason: 'the recorded rules snapshot no longer validates against this project (a path it names may have been removed or changed type)' }
  }
  const network = isPlainRecord(record.network) ? record.network : null
  const networkUsable = network !== null
    && (network.mode === 'open' || network.mode === 'restricted' || network.mode === 'learning')
    && isSafeHostList(network.hosts)
  let grants: RealGrants | null = null
  if (isPlainRecord(record.kernel) && isAbsolutePathList(record.kernel.readOnly) && isAbsolutePathList(record.kernel.readWrite)) {
    grants = { readOnly: [...record.kernel.readOnly], readWrite: [...record.kernel.readWrite] }
  }
  return { revision, policy, networkUsable, grants, policySource, unusableReason: null }
}

// A session record identifies its project and some launch settings. Sessions recorded before permissions
// snapshots existed keep only that much, so re-derivation from current settings is only an estimate for them.
function buildSessionContext(stored: StoredSession, projectRoot: string): SessionContext {
  const meta = stored.meta
  const recordedAgent = typeof meta.agent === 'string' && AGENTS.some(profile => profile.name === meta.agent) ? meta.agent : null
  const command = Array.isArray(meta.command) && meta.command.length > 0 && meta.command.every(word => typeof word === 'string') ? [...meta.command] : null
  const preset = meta.policy === 'balanced' || meta.policy === 'review' ? meta.policy : undefined
  const policyLabel = meta.policy === '.vajra.json' || preset !== undefined ? meta.policy : null
  const networkMode = meta.network === 'open' || meta.network === 'restricted' ? meta.network : undefined
  const network = networkMode ?? (meta.network === 'learning' ? 'learning' : null)
  const rulesChanged = policyDriftOf(meta)
  const snapshot = recordedSessionSnapshot(meta.id, projectRoot)
  const recordedUsable = snapshot.policy !== null
  const notes: string[] = []
  if (recordedUsable && snapshot.revision !== null) {
    notes.push(`this answer uses the recorded session rules snapshot (permissions revision ${snapshot.revision.revision}, recorded ${new Date(snapshot.revision.recordedAt).toISOString()}), not a checkout .vajra.json or current settings; a checkout policy file on disk is not read at launch and does not change this session`)
    if (rulesChanged === true) {
      notes.push('the .vajra.json on disk has changed since this session started (its hash differs from the recorded one); that does not affect this answer, which is from the recorded snapshot')
    }
  } else {
    if (snapshot.revision !== null && snapshot.unusableReason !== null) {
      notes.push(`a recorded permissions snapshot exists but was not used: ${snapshot.unusableReason}; this answer falls back to estimating from current settings`)
    }
    notes.push('the session record does not contain its full applied policy; displayed rights and rules are estimates from current settings and may differ from the running session')
    if (rulesChanged === true) {
      notes.push('the legacy .vajra.json on disk has changed since this session started (its hash differs from the recorded one); current settings cannot establish that old session\'s rules')
    } else if (rulesChanged === null) {
      notes.push('this session record has no policy hash, so whether the rules on disk are the ones it started with cannot be checked')
    }
  }
  if (recordedAgent === null && snapshot.grants === null) {
    notes.push('this session record does not name a single agent (it recorded no agent, or several), so a verdict that depends on an agent profile is reported as unknown for this session instead of guessed')
  }
  if (!recordedUsable && preset !== undefined) {
    notes.push('this session kept only an in-memory preset name, so its preset policy is re-derived from the project as it is now')
  } else if (!recordedUsable && policyLabel === null) {
    notes.push('this session record does not keep a recognisable policy label, so the preset is re-derived as a launch now would; only its project, recorded network mode and policy hash could be reused')
  }
  if (!recordedUsable && network === null) {
    notes.push('this session record does not say which network mode it started with, so the network is re-derived as a launch now would')
  }
  if (network === 'learning') {
    notes.push('this session is a network learning run: every host on port 443 is allowed and recorded')
  }
  const headless = meta.headless === true
  if (headless) {
    notes.push('this session is headless, so vajra restart cannot pick up changed rules for it; stop it and start it again')
  }
  const name = sessionDisplayName(meta)
  const info: SessionInfo = {
    id: safe(meta.id),
    name: name === null ? null : safe(name),
    state: 'running',
    pid: Number.isInteger(meta.pid) && meta.pid > 0 ? meta.pid : null,
    project: safe(projectRoot),
    agent: recordedAgent,
    agentCertain: recordedAgent !== null,
    network: recordedUsable && snapshot.networkUsable && isPlainRecord(snapshot.revision?.record) && typeof snapshot.revision.record.network === 'object' && snapshot.revision.record.network !== null && typeof (snapshot.revision.record.network as Record<string, unknown>).mode === 'string'
      ? String((snapshot.revision.record.network as Record<string, unknown>).mode)
      : network,
    policyLabel: recordedUsable && snapshot.policySource !== null ? safe(snapshot.policySource) : policyLabel,
    rulesChanged,
    notes,
  }
  if (recordedUsable && snapshot.revision !== null) {
    info.revision = snapshot.revision.revision
    info.rulesRecorded = true
  }
  return {
    stored,
    info,
    agent: recordedAgent,
    agentCertain: recordedAgent !== null,
    learning: network === 'learning',
    headless,
    command,
    preset,
    networkMode,
    recorded: recordedUsable ? snapshot.revision : null,
    recordedPolicy: snapshot.policy,
    recordedNetworkUsable: recordedUsable && snapshot.networkUsable,
    recordedGrantsUsable: recordedUsable && snapshot.grants !== null,
    recordedGrants: recordedUsable ? snapshot.grants : null,
  }
}

function sessionScopeLine(info: SessionInfo): string {
  const rules = info.rulesRecorded === true ? `recorded snapshot (revision ${info.revision ?? '?'})`
    : info.rulesChanged === null ? 'unknown' : info.rulesChanged ? 'changed on disk' : 'file unchanged'
  return `session: ${info.id}${info.name !== null ? ` (${info.name})` : ''} running${info.pid !== null ? `, pid ${info.pid}` : ''}; project ${info.project}; agent ${info.agent ?? 'not recorded'}; network ${info.network ?? 'not recorded'}; rules ${rules}`
}

function printPath(answer: PathAnswer, scope: string): void {
  const rights = [answer.visible ? 'visible' : null, answer.readable ? 'readable' : null, answer.writable ? 'writable' : null].filter(Boolean).join(', ')
  const verdict = answer.uncertain === true ? 'unknown for this session'
    : answer.operation !== undefined ? `${answer.operation} ${answer.allowed ? 'allowed' : 'refused'}${rights === '' ? '' : ` (${rights})`}`
      : answer.hidden && answer.masked ? 'hidden (masked)'
        : answer.hidden ? 'not granted (deny by default)'
          : answer.allowed ? rights
            : 'visible'
  printWrapped(`${safe(answer.target)}: ${verdict}`, process.stdout)
  printWrapped(`  rule: ${safe(answer.rule)}`, process.stdout)
  if (typeof answer.fix === 'string') printWrapped(`  fix: ${safe(answer.fix)}`, process.stdout)
  printWrapped(`  ${safe(scope)}`, process.stdout)
  for (const note of answer.session?.notes ?? []) printWrapped(`  note: ${safe(note)}`, process.stdout)
}

function printHost(answer: HostAnswer, scope: string): void {
  const verdict = answer.uncertain === true ? 'unknown for this session' : answer.allowed ? 'allowed' : 'refused'
  printWrapped(`${safe(answer.target)}: ${verdict}`, process.stdout)
  printWrapped(`  rule: ${safe(answer.rule)}`, process.stdout)
  if (typeof answer.fix === 'string') printWrapped(`  fix: ${safe(answer.fix)}`, process.stdout)
  printWrapped(`  ${safe(scope)}`, process.stdout)
  for (const note of answer.session?.notes ?? []) printWrapped(`  note: ${safe(note)}`, process.stdout)
  if (typeof answer.fix !== 'string' && answer.hint !== null) printWrapped(`  hint: ${safe(answer.hint)}`, process.stdout)
}

interface CommandAnswer {
  kind: 'command'
  command: string
  allowed: boolean
  rule: string | null
  source: string | null
  fix: string | null
  note: string | null
  session?: SessionInfo
}

const LISTS_MOUNTS = new Set(['-l', '--help', '-V'])

// The rules a session recorded, or null when it kept none this build can read; a wrong row must not become a verdict.
function recordedCommands(record: unknown): CommandRule[] | null {
  const held = isPlainRecord(record) ? record.commands : undefined
  if (!Array.isArray(held)) return null
  const usable = held.every(rule => isPlainRecord(rule) && typeof rule.rule === 'string' && typeof rule.source === 'string' && (rule.effect === 'block' || rule.effect === 'allow'))
  return usable ? held as CommandRule[] : null
}

// The files the session really masked. Worked out again from this terminal's PATH they could differ from what is mounted.
function recordedMasks(record: unknown): { program: string; dest: string }[] | null {
  const held = isPlainRecord(record) ? record.commandMasks : undefined
  return Array.isArray(held) && held.every(mask => isPlainRecord(mask) && typeof mask.program === 'string' && typeof mask.dest === 'string') ? held as { program: string; dest: string }[] : null
}

function judgeCommandText(text: string, workingDir: string, projectRoot: string, rules: readonly CommandRule[], grants: RealGrants, held: { program: string; dest: string }[] | null): CommandAnswer {
  const words = splitCommand(text)
  const typed = words[0] as string
  const answer: CommandAnswer = { kind: 'command', command: text, allowed: true, rule: null, source: null, fix: null, note: null }
  const never = 'it can never work in this sandbox, so it cannot be allowed'
  const refuse = (rule: CommandRule): CommandAnswer => NEVER_COMMANDS.includes(rule.rule) ? { ...answer, allowed: false, rule: rule.rule, source: rule.source, note: never } : ({ ...answer, allowed: false, rule: rule.rule, source: rule.source, fix: `--allow-command ${shellQuote(rule.rule)}, for one session; vajra config set default commands.allow ${shellQuote(rule.rule)}, for every session` })
  const masksNow = (): { program: string; dest: string }[] => {
    const roots = [...grants.readOnly, ...grants.readWrite, '/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64']
    return held ?? commandMasks(rules, { shimDir: SHIM_DIR, pathValue: process.env.PATH ?? '', projectRoot, visible: path => roots.some(root => covers(root, path)) }).masks
  }
  if (typed.includes('/')) {
    // Started by path, so no name is looked up: only a file masked for a program blocked whole refuses.
    // Followed as typed: folding a ".." first would name another file than the one that would start.
    const asTyped = isAbsolute(typed) ? typed : `${workingDir}/${typed}`
    let target: string
    try { target = realpathSync.native(asTyped) } catch { target = resolvedSpelling(resolve(asTyped)) }
    const mask = masksNow().find(entry => entry.dest === target)
    const rule = mask === undefined ? undefined : rules.find(entry => entry.rule === mask.program)
    if (rule !== undefined) return refuse(rule)
    const byName = judgeCommand([basename(typed), ...words.slice(1)], rules)
    return byName.allowed ? answer : { ...answer, note: `"${byName.rule?.rule}" is checked when the program is started by name; a full path is not checked by that rule` }
  }
  if (NEVER_COMMANDS.includes(typed) && !(typed === 'mount' && (words.length === 1 || (words.length === 2 && LISTS_MOUNTS.has(words[1] as string))))) {
    return { ...answer, allowed: false, rule: typed, source: 'sandbox', note: never }
  }
  const verdict = judgeCommand(words, rules)
  if (verdict.allowed) {
    // Another name for a masked file (python3.12 when python3 is blocked) meets the refusal there. A session's own masks are asked first, whatever this terminal's PATH is.
    const recordedMask = held?.find(entry => basename(entry.dest) === typed)
    const recordedRule = recordedMask === undefined ? undefined : rules.find(entry => entry.rule === recordedMask.program)
    if (recordedRule !== undefined) return refuse(recordedRule)
    for (const dir of (process.env.PATH ?? '').split(':')) {
      if (!isAbsolute(dir)) continue
      let target: string
      try { target = realpathSync.native(`${dir}/${typed}`) } catch { continue }
      const masked = masksNow().find(entry => entry.dest === target)
      const rule = masked === undefined ? undefined : rules.find(entry => entry.rule === masked.program)
      if (rule !== undefined) return refuse(rule)
      break
    }
  }
  if (!verdict.allowed) return refuse(verdict.rule as CommandRule)
  return verdict.rule === null ? answer : { ...answer, rule: verdict.rule.rule, source: verdict.rule.source }
}

function printCommand(answer: CommandAnswer, scope: string): void {
  const lines = [
    `${safe(answer.command)}: ${answer.allowed ? 'allowed' : 'refused'}`,
    `rule: ${answer.rule === null ? 'none; a command no rule names runs' : `${safe(answer.rule)} (${safe(answer.source ?? '')})`}`,
    ...(answer.fix === null ? [] : [`to allow it: ${answer.fix}`]),
    ...(answer.note === null ? [] : [`note: ${safe(answer.note)}`]),
    ...(answer.allowed ? ['note: this is about the command only; what it may read, write and reach is decided separately'] : []),
    scope,
  ]
  for (const line of lines) printWrapped(line, process.stdout, { indent: '  ' })
}

function parseHostTarget(target: string): { host: string; port: number } | 'invalid' | null {
  const match = /^([^:\s/]+):([0-9]+)$/.exec(target)
  if (match === null) {
    const attempt = /^([^:\s/]*):([^:\s/]*)$/.exec(target)
    if (attempt !== null) {
      const host = attempt[1]!
      if (host === '' || host === 'localhost' || host.includes('.')) return 'invalid'
    }
    return null
  }
  const rawHost = match[1]!
  const portText = match[2]!
  const port = Number(portText)
  const host = rawHost.toLowerCase()
  const validHost = host.length <= 253
    && !host.startsWith('.') && !host.endsWith('.')
    && host.split('.').every(label => label.length >= 1 && label.length <= 63 && /^[a-z0-9-]+$/.test(label) && !label.startsWith('-') && !label.endsWith('-'))
  if (!validHost || !Number.isInteger(port) || port < 1 || port > 65535) return 'invalid'
  return { host, port }
}

function runWhy(given: string | undefined, options: WhyOptions): number {
  if (options.command !== undefined) {
    if (given !== undefined) return usageError('--command asks about a command; leave out the path or host:port')
    if (options.operation !== undefined) return usageError('--op/--operation is for a path or a host:port, not for --command')
    try { splitCommand(options.command) } catch (error) {
      if (error instanceof CommandTextError) return usageError(`--command: ${error.message}`)
      throw error
    }
  }
  const target = given ?? ''
  if (options.command === undefined && target.trim() === '') return usageError('a path or host:port is required, or --command')
  if (options.session !== undefined && options.session.trim() === '') return usageError('--session needs a session id or name (see vajra status)')
  if (options.agent !== undefined && options.session !== undefined) {
    return usageError('--agent cannot be combined with --session: the session record decides which agents it was granted, and --agent here would answer for a different launch')
  }
  if (options.network !== undefined && options.session !== undefined) {
    return usageError('--network cannot be combined with --session: the session record keeps the network mode it started with')
  }

  // A named session is answered for from its own record and project, wherever this command runs from.
  // Only a running session can be answered for: its record keeps the policy hash it started with, not
  // the policy itself, so an ended one's rules cannot be reconstructed honestly — --project answers
  // offline from the rules on disk instead.
  let storedSession: StoredSession | null = null
  if (options.session !== undefined) {
    let stored: StoredSession
    try {
      stored = findSession(options.session)
    } catch (error) {
      return sessionError(error instanceof Error ? error.message : String(error))
    }
    const meta = stored.meta
    if (meta.endedAt !== undefined) {
      return sessionError(`session ${meta.id} has ended; vajra why --session answers for a running session (use --project <dir> for a fresh-launch answer, or vajra session permissions <session> for what it was allowed)`)
    }
    if (!Number.isInteger(meta.pid) || meta.pid <= 0) {
      return sessionError(`session ${meta.id}'s record has no usable process id; cannot answer for it as a running session`)
    }
    if (!processLive(meta.pid, meta.procStartTime)) {
      return sessionError(`session ${meta.id} is stale: process ${meta.pid} is already gone (use --project <dir> for a fresh-launch answer, vajra session permissions <session> for what it was allowed, or vajra status to list running sessions)`)
    }
    if (typeof meta.project !== 'string' || meta.project === '') {
      return sessionError(`session ${meta.id}'s record does not say which project it ran in; cannot answer for it (see vajra activity show ${meta.id})`)
    }
    storedSession = stored
  }

  let projectRoot: string
  let workingDir: string
  try {
    if (storedSession !== null) {
      const sessionProject = resolveProject({ project: storedSession.meta.project, allowHomeProject: true })
      if (options.project !== undefined) {
        const explicit = resolveProject({ project: options.project, allowHomeProject: true })
        if (explicit.projectRoot !== sessionProject.projectRoot) {
          return usageError(`--project ${options.project} does not match session ${storedSession.meta.id}'s project ${sessionProject.projectRoot}; --session already names its project (omit --project, or use --project without --session for an offline answer)`)
        }
      }
      projectRoot = sessionProject.projectRoot
      workingDir = sessionProject.workingDir
    } else {
      const resolved = resolveProject(options.project !== undefined ? { project: options.project } : {})
      projectRoot = resolved.projectRoot
      workingDir = resolved.workingDir
    }
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }

  const sessionCtx = storedSession !== null ? buildSessionContext(storedSession, projectRoot) : null

  const bwrap = resolveBubblewrap({ env: process.env, projectRoot })
  if (bwrap.path === null && bwrap.rejected.length > 0) {
    return usageError(bwrapRefusalMessage(bwrap))
  }

  let command: string[] | undefined
  let agentChoice: string | undefined
  let agentName: string | null = null
  if (sessionCtx !== null) {
    // Re-derive the launch the record describes: its command (present for a run session, absent for a
    // shell), its recorded single agent, or every agent when the record kept none (see
    // buildSessionContext for why that is the honest maximal derivation), its recorded preset and
    // network mode. Differences the record cannot show — a changed user configuration, a trust
    // revoked since, hosts added live — are exactly what the session notes leave open.
    command = sessionCtx.command ?? undefined
    agentChoice = sessionCtx.agentCertain && sessionCtx.agent !== null ? sessionCtx.agent : 'all'
  } else if (options.agent !== undefined) {
    let profiles: AgentProfile[]
    try {
      profiles = resolveAgents(['true'], options.agent, false)
    } catch (error) {
      if (!(error instanceof UnknownAgentError)) throw error
      return usageError(error.message)
    }
    command = ['true']
    agentChoice = options.agent
    agentName = profiles.length === 1 ? profiles[0]!.name : profiles.length === AGENTS.length ? 'all' : profiles.length === 0 ? 'none' : profiles.map(profile => profile.name).join(',')
  }

  let resolution: LaunchPolicyResolution
  try {
    resolution = loadLaunchPolicy(projectRoot, {
      ...(command !== undefined ? { command } : {}),
      ...(agentChoice !== undefined ? { agent: agentChoice } : {}),
      ...(sessionCtx?.preset !== undefined ? { preset: sessionCtx.preset } : {}),
      ...(sessionCtx !== null
        ? (sessionCtx.networkMode !== undefined ? { networkMode: sessionCtx.networkMode } : {})
        : (options.network !== undefined ? { networkMode: options.network } : {})),
    })
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }
  // With a recorded snapshot the fresh derivation above is only scaffolding (profiles, home); a
  // consent line about a checkout file would describe a launch that is not this session's.
  const recordedPolicy = sessionCtx?.recordedPolicy ?? null
  if (recordedPolicy !== null && sessionCtx !== null) {
    const recordedNetwork = sessionCtx.recorded !== null && sessionCtx.recordedNetworkUsable ? sessionCtx.recorded.record.network : null
    resolution = {
      ...resolution,
      policy: recordedNetwork === null
        ? recordedPolicy
        : {
            ...recordedPolicy,
            network: {
              mode: recordedNetwork.mode === 'open' ? 'open' : 'restricted',
              presets: [...recordedPolicy.network.presets],
              allow: [...recordedPolicy.network.allow],
              effective: [...recordedNetwork.hosts],
            },
          },
    }
  } else if (resolution.consent.line !== null) {
    printWrapped(resolution.consent.line, process.stderr, { indent: ' '.repeat(7) })
  }
  const profiles: readonly AgentProfile[] = resolution.chosen
  if (sessionCtx !== null) {
    agentName = sessionCtx.agent
  } else if (agentName === null && resolution.chosen.length === 1) {
    agentName = resolution.chosen[0]!.name
  }
  const scopeLine = sessionCtx !== null ? sessionScopeLine(sessionCtx.info) : agentScopeLine(profiles)
  const ctx: JudgeContext = {
    resolution,
    projectRoot,
    home: resolution.home,
    profiles,
    agentName,
    cliNetwork: sessionCtx !== null ? undefined : options.network,
    ...(sessionCtx !== null
      ? (sessionCtx.command !== null ? { command: [sessionCtx.command[0] as string] } : {})
      : (command !== undefined ? { command } : {})),
    ...(agentChoice !== undefined ? { agentChoice } : {}),
    ...(sessionCtx?.recordedGrants != null ? { grants: sessionCtx.recordedGrants } : {}),
    ...(recordedPolicy !== null ? { recordedRules: true } : {}),
  }

  const checkCommand = (): string => {
    const parts = ['vajra', 'why']
    if (sessionCtx !== null) {
      parts.push('--session', shellQuote(sessionCtx.info.id))
    } else {
      if (options.project !== undefined) parts.push('--project', shellQuote(options.project))
      if (options.agent !== undefined) parts.push('--agent', shellQuote(options.agent))
      if (options.network !== undefined) parts.push('--network', options.network)
    }
    if (options.operation !== undefined) parts.push('--op', options.operation)
    parts.push(shellQuote(target))
    return parts.join(' ')
  }

  if (options.command !== undefined) {
    try {
      const recorded = sessionCtx?.recorded == null ? null : recordedCommands(sessionCtx.recorded.record)
      const answer = judgeCommandText(options.command, workingDir, projectRoot, recorded ?? resolution.commands, realGrants(ctx), recorded === null ? null : recordedMasks(sessionCtx?.recorded?.record))
      if (sessionCtx !== null) {
        answer.session = sessionCtx.info
        if (recorded === null) answer.note = [answer.note, 'this session kept no command rules in its record, so this is the answer for a new session'].filter(Boolean).join('; ')
      }
      if (options.json === true) console.log(JSON.stringify(answer, null, 2))
      else printCommand(answer, scopeLine)
      return answer.allowed ? WHY_EXIT_ALLOWED : WHY_EXIT_REFUSED
    } catch (error) {
      return usageError(error instanceof Error ? error.message : String(error))
    }
  }

  const expanded = expandTilde(target, resolution.home)
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(workingDir, expanded)
  let isExistingPath = false
  try { lstatSync(absolute); isExistingPath = true } catch { isExistingPath = false }

  try {
    if (!isExistingPath) {
      const hostTarget = parseHostTarget(target)
      if (hostTarget === 'invalid') {
        return usageError(`"${target}" is not a valid host:port (a DNS name and a port between 1 and 65535)`)
      }
      if (hostTarget !== null) {
        if (options.operation !== undefined && options.operation !== 'connect') {
          return usageError(`--op/--operation ${options.operation} is a file operation; "${target}" is a host:port (use --op connect, or omit --op)`)
        }
        const judged = sessionCtx !== null && sessionCtx.learning
          ? learningHostAnswer(target, hostTarget.host, hostTarget.port, agentName)
          : judgeHost(target, hostTarget.host, hostTarget.port, ctx)
        const { answer, allowed } = finishHostAnswer(judged, { operation: options.operation, sessionCtx, checkCommand })
        if (options.json === true) console.log(JSON.stringify(answer, null, 2))
        else printHost(answer, scopeLine)
        return allowed ? WHY_EXIT_ALLOWED : WHY_EXIT_REFUSED
      }
    }

    if (options.operation === 'connect') {
      return usageError('--op/--operation connect is for a host:port; this target is a path (use --op read, write, create, delete or execute, or omit --op)')
    }
    const shown = resolvedSpelling(absolute)
    const judgement = judgePath(target, absolute, shown, ctx)
    const { answer, allowed } = finishPathAnswer(judgement, { operation: options.operation, sessionCtx, fromFile: resolution.policy.fromFile, checkCommand })
    if (options.json === true) console.log(JSON.stringify(answer, null, 2))
    else printPath(answer, scopeLine)
    return allowed ? WHY_EXIT_ALLOWED : WHY_EXIT_REFUSED
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }
}

export function whyCommand(): Command {
  return new Command('why')
    .description('Say what a confined agent could do with one path, one host or one command, and which rule decided it, without starting a session; with --session, what a running session could do')
    .allowExcessArguments(false)
    .argument('[target]', 'A path (relative to the project working directory, absolute, or ~/...) or a host:port such as api.example.com:443')
    .option('--command <command>', 'Ask about one command instead, quoted as you would type it ("npm publish --tag beta"): whether a command rule refuses it, which one, and how to allow it')
    .option('--session <session>', 'Answer for this running session (a session id, its name, or a unique prefix, as in vajra status) instead of a fresh launch: its own project, answered from its recorded rules snapshot when one was kept (falling back to an estimate from current settings for older records). Says which it used, and when the record does not keep something')
    .option('--project <path>', 'Project root for an offline answer, instead of the current directory (with --session it must name that session\'s project)')
    .addOption(new Option('--op|--operation <operation>', 'Check this operation instead of plain readability: for a path read, write, create, delete or execute; for a host:port connect. A refusal names the deciding rule and how to allow it').choices([...WHY_OPERATIONS]))
    .option('--agent <list>', `Answer for these agents' launch instead of a plain shell, one name or a comma-separated list: ${AGENTS.map(agent => agent.name).join(', ')}, all or none (not with --session)`)
    .addOption(new Option('--network <mode>', 'Answer for this run only: open or restricted, replacing every other source (not with --session)').choices(['open', 'restricted']))
    .option('--json', 'Print the answer as JSON with stable keys')
    .addHelpText('after', `\nWith --op, exit 0 says that operation is allowed and 1 that it is refused, with the rule and the fix printed. With --session, 1 also covers a verdict the session's record cannot confirm (printed as unknown for this session).\n\nExit codes:\n  0  allowed or visible\n  1  refused or hidden, an unknown or stale session, or a verdict that cannot be confirmed for the named session\n  125  usage error, or a policy a launch would refuse\n\n${USAGE}\n`)
    .action((target: string | undefined, options: WhyOptions, command: Command) => {
      // `vajra --project <dir> why ...` names the project before the subcommand, as it does for a
      // session start; honour it when --project was not given after why.
      if (options.project === undefined) {
        try {
          const parent = command.parent
          if (parent !== null && parent !== undefined && parent.getOptionValueSource('project') === 'cli') {
            const parentProject = (parent.opts() as { project?: string }).project
            if (typeof parentProject === 'string') options = { ...options, project: parentProject }
          }
        } catch {}
      }
      process.exitCode = runWhy(target, options)
    })
}
