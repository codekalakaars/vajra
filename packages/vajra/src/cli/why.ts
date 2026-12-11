import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command, Option } from 'commander'
import { AGENTS, UnknownAgentError, agentScopeLine, resolveAgents, type AgentProfile } from '../guard/agents.js'
import { POLICY_FILE } from '../guard/project-policy.js'
import { plantedPolicyAwaitsCheck } from '../guard/policy-trust.js'
import { NETWORK_PRESETS, networkAllowHint } from '../guard/network-policy.js'
import { safe } from '../activity/sanitize.js'
import { briefSafe } from './display.js'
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

/**
 * `vajra why <path|host:port>`: what a confined agent would be allowed to do
 * with one path or one host, and which rule decided it, without starting a
 * session. The policy is resolved by `loadLaunchPolicy` — the exact function
 * a real launch uses — and project paths are judged from the same view plan
 * (`view/plan.ts`) and project rights (`guard/project-policy.ts`) the
 * launcher uses, so the answer cannot drift from what a session would do.
 * Nothing is started, written or created for the path or host itself (the
 * view plan's scrubbed git-config copies live in a private store that is
 * removed again here, exactly as a launch removes its own).
 *
 * Exit codes: 0 when the answer is allowed/visible, 1 when it is
 * refused/hidden, 125 for a usage error or a policy a launch would refuse.
 */

export const WHY_EXIT_ALLOWED = 0
export const WHY_EXIT_REFUSED = 1
export const WHY_EXIT_USAGE = 125

const USAGE = 'Usage: vajra why [--agent <list>] [--network open|restricted] [--json] <path|host:port>'

type NetworkModeChoice = 'open' | 'restricted'

interface WhyOptions {
  agent?: string
  network?: NetworkModeChoice
  json?: boolean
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
}

interface HostAnswer {
  kind: 'host'
  target: string
  host: string
  port: number
  agent: string | null
  networkMode: NetworkModeChoice
  allowed: boolean
  rule: string
  source: string
  hint: string | null
}

function usageError(message: string): number {
  process.stderr.write(`vajra: ${briefSafe(message)}\n${USAGE}\n`)
  return WHY_EXIT_USAGE
}

/** `~` and `~/...` the way a person types them; anything else is left alone. */
function expandTilde(given: string, home: string): string {
  if (given === '~') return home
  if (given.startsWith('~/')) return join(home, given.slice(2))
  return given
}

/**
 * The path a grant comparison should use: the real path of the longest
 * existing ancestor, plus the (non-existent) remainder spelled as given.
 * A path that does not exist yet is still a question worth answering — a
 * session would judge a name created inside a creatable folder, or denied
 * outside the project, exactly there.
 */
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

/** Project-relative form of `path`, or null when it is not inside `root`. */
function insideRelative(root: string, path: string): string | null {
  const rel = relative(root, path)
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null
  return rel.split('/').join('/')
}

/** Ancestors of a project-relative path, nearest last (`a/b/c` → `a`, `a/b`). */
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

/**
 * Where a rule came from, in words: the project's file, or the default policy that runs in memory when there is
 * none. Saying ".vajra.json" for a rule no file holds would send the developer looking for a file that is not there.
 */
function entryWhere(fromFile: boolean, preset: string): (entry: string) => string {
  return entry => fromFile
    ? `.vajra.json entry "${safe(entry)}"`
    : `the ${safe(preset)} default's entry "${safe(entry)}" (no .vajra.json here; in memory, nothing written)`
}

/**
 * The rule that decided this path is hidden, in plain sentences: what the
 * path is, where the hiding rule came from, and that the shell cannot see
 * the path at all. A secret-looking name with `read: false` is a mask, not
 * a plain read denial, because `read: false` in `.vajra.json` removes the
 * name from the view entirely, which is what `vajra init` does with the
 * secrets it detects. The source of the rule gets its own sentence when
 * there is no `.vajra.json`, so the in-memory note never lands in the
 * middle of the sentence it belongs to.
 */
function hiddenRule(entry: string, rel: string, fromFile: boolean, preset: string): { rule: string; source: string } {
  const secret = secretLike(entry) || secretLike(rel)
  // When the path the user asked about is under the hidden entry, name that
  // entry too; when they are the same path, the first sentence already did.
  const entryName = entry.endsWith('/') ? entry.slice(0, -1) : entry
  const entryClause = rel === entryName ? '' : ` for "${safe(entry)}"`
  const sourceName = fromFile ? '.vajra.json' : `the ${safe(preset)} default`
  const first = secret
    ? `"${safe(rel)}" looks like a secret, so ${sourceName} hides it with read: false${entryClause} (a secret mask).`
    : `"${safe(rel)}" is hidden because ${sourceName} sets read: false${entryClause}.`
  const fromDefault = fromFile
    ? ''
    : ` There is no .vajra.json here, so the ${safe(preset)} default is in memory only and nothing was written.`
  return {
    rule: `${first}${fromDefault} The shell cannot see "${safe(rel)}" at all — it does not exist in the shell, rather than merely being unreadable.`,
    source: secret ? 'secret-mask' : 'project-policy',
  }
}

/**
 * What the project policy gives one project-relative path, and the entry
 * that decided it. The rights are those of the nearest folder rule above
 * the path (already inherited by `loadProjectPolicy`), else the file's
 * `default`; `create` is reported beside them because it has no Landlock
 * right of its own.
 */
function projectRights(policy: LaunchPolicyResolution['policy'], rel: string): { read: boolean; write: boolean; ruleKey: string | null } {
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
    return { read: perms.read === true, write: perms.write === true || perms.edit === true, ruleKey: null }
  }
  const perms = files[best]!
  return { read: perms.read === true, write: perms.write === true || perms.edit === true, ruleKey: best }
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
  /** The profiles a launch with this `--agent` would grant (the installed agents for a plain shell). */
  profiles: readonly AgentProfile[]
  agentName: string | null
  cliNetwork: NetworkModeChoice | undefined
  /** The direct command this answers for, as a launch would start it; undefined for the plain shell. */
  command?: readonly string[]
  /** The raw `--agent` choice, as a launch would receive it. */
  agentChoice?: string
  /** The grants a real launch builds, computed once per run. */
  grants?: RealGrants
}

/**
 * The directories a real launch grants so its own inner guard can load, computed the way
 * `prepareLaunch` computes them (same package resolution, same list), so a path inside
 * Vajra's own install is judged by the same grants the shell would get.
 */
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

/**
 * The bound grants a real launch would build for this exact launch (`buildShellGuardPolicy`
 * plus `existingShellGrantPaths`, the pair `prepareLaunch` hands the view and Landlock), so
 * an outside-project verdict comes from the same code as a session instead of a second
 * derivation that can drift: PATH parent grants, toolchain homes such as `~/.rustup`, the
 * scrubbed git configs and the agent profiles are all decided there. The placeholder
 * cache/tmp directories stand in only where a launch would have made its own; they are
 * removed afterwards and filtered out of the lists, and the real per-project cache is
 * judged separately (a launch makes it before granting it).
 */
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
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* a leftover temp dir is harmless */ }
    }
  }
}

/**
 * Judge one path. Inside the project the view plan and the project rights
 * decide, in that order — a hidden name is gone before any right is read —
 * and outside it the grants a launch builds do (`realGrants`: the same
 * `buildShellGuardPolicy` a session runs, so PATH and toolchain grants, user-config
 * grants, agent profiles, the scrubbed git configs and the per-project tool cache are
 * decided by that one builder), plus the bubblewrap system mounts. What none of
 * them grant is denied by default, which is the answer for home itself,
 * `~/.ssh` and every other project on the machine.
 */
function judgePath(givenTarget: string, absolute: string, shown: string, ctx: JudgeContext): PathAnswer {
  const { resolution, projectRoot, home, profiles, agentName } = ctx
  const policy = resolution.policy
  const base = {
    kind: 'path' as const,
    target: safe(givenTarget),
    path: safe(shown),
    project: safe(projectRoot),
    agent: agentName,
  }

  const rel = insideRelative(projectRoot, absolute) ?? insideRelative(projectRoot, shown)
  if (rel !== null) {
    // The same view plan the launcher builds, with its own scrub store that
    // this command removes again: `why` must leave nothing behind.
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
        const { rule, source } = hiddenRule(hiddenEntry, rel, policy.fromFile, resolution.effectivePreset)
        return { ...base, visible: false, readable: false, writable: false, creatable: false, hidden: true, masked: true, allowed: false, rule, source }
      }
    }

    const rights = projectRights(policy, rel)
    let { read, write } = rights
    let rule: string
    let source = 'project-policy'
    const protectedPaths = [...view.protectedGit, ...view.gitConfigProtected]
    const isProtected = protectedPaths.some(path => shown === path || covers(existingRealOrLexicalPath(path), shown))
    if (rel === POLICY_FILE) {
      write = false
      rule = `${POLICY_FILE} itself stays read-only and undeletable under the policy default`
      source = 'project-policy'
    } else if (isProtected) {
      write = false
      rule = `protected git metadata at "${safe(rel)}" is pinned read-only in the view, whatever the folder rights say`
      source = 'project-policy'
    } else if (policy.git === 'commit' && (rel === '.git' || rel.startsWith('.git/'))) {
      write = true
      rule = `${POLICY_FILE} sets "git": "commit", so the project's own .git is writable (protected settings stay read-only)`
      source = 'project-policy'
    } else if (rights.ruleKey !== null) {
      rule = `${entryWhere(policy.fromFile, resolution.effectivePreset)(rights.ruleKey)} gives ${rightWords(read, write)}${creatable && !write ? ', and new names can be created in its folder' : ''}`
    } else if (policy.fromFile) {
      rule = `no entry in .vajra.json names "${safe(rel)}", so the file's default gives ${rightWords(read, write)}`
    } else {
      rule = `no .vajra.json here, so the ${resolution.effectivePreset} default policy (in memory, nothing written) gives ${rightWords(read, write)}`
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
    }
  }

  const envForProfiles: NodeJS.ProcessEnv = { ...process.env, HOME: home }
  // The verdict comes from the grants a real launch builds (see realGrants); the loops
  // below only name the rule that decided a grant the launch confirmed. A source that
  // names a path no launch would grant (a missing agent dir, a PATH parent a toolchain
  // rule keeps closed) falls through to the not-granted answer, exactly as a session does.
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
      }
    }
  }
  for (const grant of reads) {
    if (covers(resolvedSpelling(grant.path), shown) && (confirmed(grants.readOnly, resolvedSpelling(grant.path)) || confirmed(grants.readWrite, resolvedSpelling(grant.path)))) {
      return {
        ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
        rule: `your configuration (${grant.source === 'default' ? 'default' : grant.source}) grants "${safe(grant.path)}" readable`, source: 'user-config',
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
        }
      }
    }
  }

  const cacheDir = (() => { try { return projectCacheDir(projectRoot, home) } catch { return null } })()
  if (cacheDir !== null && covers(cacheDir, shown)) {
    return {
      ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
      rule: 'system default: the per-project tool cache made for this project is writable', source: 'system-default',
    }
  }

  const scrubbedGitConfig = [join(home, '.gitconfig'), join(home, '.config', 'git'), '/etc/gitconfig']
  for (const configPath of scrubbedGitConfig) {
    if (covers(resolvedSpelling(configPath), shown) && confirmed(grants.readOnly, resolvedSpelling(configPath))) {
      return {
        ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
        rule: `system default: git config at "${safe(configPath)}" is shown read-only, scrubbed of credentials`, source: 'system-default',
      }
    }
  }

  // Rustup's home is granted read-only by the session policy itself (the proxies in
  // ~/.cargo/bin stay closed); named here because the generic fallback below would
  // otherwise leave the deciding grant unexplained.
  const rustupHome = resolvedSpelling(join(home, '.rustup'))
  if (covers(rustupHome, shown) && confirmed(grants.readOnly, rustupHome)) {
    return {
      ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: "${safe(rustupHome)}" (rustup settings and toolchains) is read-only in the shell`, source: 'system-default',
    }
  }

  const systemRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/etc']
  const systemRoot = systemRoots.find(root => covers(root, shown))
    ?? (/^\/lib[^/]*(\/|$)/.test(shown) ? shown.split('/')[1] === undefined ? null : `/${shown.split('/')[1]}` : null)
  if (systemRoot !== null && systemRoot !== undefined) {
    return {
      ...base, visible: true, readable: true, writable: false, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: ${safe(systemRoot)} is read-only in the shell`, source: 'system-default',
    }
  }

  if (['/dev/null', '/dev/zero', '/dev/urandom', '/dev/random', '/dev/full', '/dev/tty', '/dev/ptmx'].includes(shown)) {
    return {
      ...base, visible: true, readable: true, writable: true, creatable: false, hidden: false, masked: false, allowed: true,
      rule: `system default: ${safe(shown)} is granted to every confined session`, source: 'system-default',
    }
  }

  // Any other grant a real launch built (a PATH directory or a toolchain home it opened,
  // Vajra's own runtime packages, a linked worktree's git pieces). The launch's grant list
  // decided this, never a parent re-derived here: ~/.local/bin on PATH does not open
  // ~/.local/share, because the policy that grants the one does not grant the other.
  const fallbackGrant = writeGrant ?? readGrant
  if (fallbackGrant !== undefined) {
    const writable = writeGrant !== undefined
    return {
      ...base, visible: true, readable: true, writable, creatable: false, hidden: false, masked: false, allowed: true,
      rule: writable
        ? `system default: "${safe(fallbackGrant)}" is granted writable in the shell by the session policy`
        : `system default: "${safe(fallbackGrant)}" is granted read-only in the shell by the session policy (PATH, a toolchain home or a system grant)`,
      source: 'system-default',
    }
  }

  return {
    ...base, visible: false, readable: false, writable: false, creatable: false, hidden: true, masked: false, allowed: false,
    rule: `not granted (deny by default): no rule in .vajra.json, your configuration or an agent profile grants "${safe(shown)}"`, source: 'not-granted',
  }
}

/** A path the view plan pinned, spelled the way the plan spelled it. */
function existingRealOrLexicalPath(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** The `network` object a `.vajra.json` actually wrote, for naming its entry. */
function rawProjectNetwork(projectRoot: string | null): Record<string, unknown> | null {
  if (projectRoot === null) return null
  try {
    const top = JSON.parse(readFileSync(join(projectRoot, POLICY_FILE), 'utf-8')) as Record<string, unknown>
    const network = top.network
    return typeof network === 'object' && network !== null && !Array.isArray(network) ? network as Record<string, unknown> : null
  } catch {
    return null
  }
}

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])

/**
 * Judge one `host:port` against the resolved network. An open mode allows
 * everything and the rule says where the openness came from. In restricted
 * mode the exact allowlist a launch would hand the egress proxy decides,
 * and the rule names the preset, the project entry or the user-config
 * entry holding the host — or, on a refusal, the same remedy line the
 * network session already prints at the first denial (`network/session.ts`).
 */
function judgeHost(givenTarget: string, host: string, port: number, ctx: JudgeContext): HostAnswer {
  const { resolution, projectRoot, profiles, agentName, cliNetwork } = ctx
  const policy = resolution.policy
  const network = policy.network
  const target = `${host}:${port}`
  const rawNetwork = rawProjectNetwork(policy.fromFile ? projectRoot : null)
  const base = { kind: 'host' as const, target: safe(givenTarget), host: safe(host), port, agent: agentName }

  if (network.mode === 'open') {
    if (cliNetwork === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: '--network open for this run overrides every other setting; the host network is shared', source: 'cli-network', hint: null }
    }
    if (rawNetwork?.mode === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: '.vajra.json network.mode is "open"; no network restriction applies', source: 'project-policy', hint: null }
    }
    if (resolution.user?.network?.mode === 'open') {
      return { ...base, networkMode: 'open', allowed: true, rule: 'your configuration sets network.mode "open"; no network restriction applies', source: 'user-config', hint: null }
    }
    return { ...base, networkMode: 'open', allowed: true, rule: 'the resolved network mode is open; no network restriction applies', source: 'open-network', hint: null }
  }

  if (!network.effective.includes(target)) {
    // The same advice the proxy prints at the first refusal, with the agent named when one was chosen.
    const hint = networkAllowHint(ctx.agentName !== null && ctx.agentName !== 'all' && ctx.agentName !== 'none' && !ctx.agentName.includes(',') ? ctx.agentName : '<agent>', target)
    return {
      ...base, networkMode: 'restricted', allowed: false,
      rule: 'not in the restricted allowlist (deny by default)', source: 'not-granted', hint,
    }
  }

  const user = resolution.user
  const userAllow = user?.network?.allow.includes(target) ?? false
  const userPresets = user?.network?.presets ?? []
  const projectAllow = stringList(rawNetwork?.allow).includes(target)
  const projectPresets = stringList(rawNetwork?.presets)

  if (userAllow) {
    const who = user?.networkAllowSource ?? 'your configuration'
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `added by your configuration (network.allow): ${safe(who)} lists ${safe(target)}, added to the restricted default${projectAllow ? '; .vajra.json also lists it' : ''}`,
      source: 'user-config', hint: null,
    }
  }

  if (network.allow.includes(target)) {
    if (userAllow && projectAllow) {
      return {
        ...base, networkMode: 'restricted', allowed: true,
        rule: `.vajra.json network.allow and your configuration both list ${safe(target)}; the user-config floor keeps it`,
        source: 'user-config', hint: null,
      }
    }
    if (userAllow && !projectAllow) {
      const who = user?.networkAllowSource ?? 'your configuration'
      return {
        ...base, networkMode: 'restricted', allowed: true,
        rule: `your configuration (${safe(who)}) network.allow lists ${safe(target)}`, source: 'user-config', hint: null,
      }
    }
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `.vajra.json network.allow lists ${safe(target)}`, source: 'project-policy', hint: null,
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
  const userContributedPreset = userPresets.includes(preset) && !projectPresets.includes(preset)
    && (!policy.fromFile || policy.networkExplicit === false || userAllow)
  if (userContributedPreset) {
    const who = user?.networkPresetsSource ?? 'your configuration'
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `your configuration (${safe(who)}) network preset "${safe(preset)}" allows ${safe(target)}`,
      source: 'user-config', hint: null,
    }
  }
  if (projectPresets.includes(preset)) {
    return {
      ...base, networkMode: 'restricted', allowed: true,
      rule: `.vajra.json network.presets includes "${safe(preset)}", which allows ${safe(target)}`,
      source: 'project-policy', hint: null,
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
  } catch { /* the launch resolution already reported what matters; naming is a courtesy here */ }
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

function printPath(answer: PathAnswer, agents: string): void {
  const verdict = answer.hidden && answer.masked ? 'hidden (masked)'
    : answer.hidden ? 'not granted (deny by default)'
      : answer.allowed ? [answer.visible ? 'visible' : null, answer.readable ? 'readable' : null, answer.writable ? 'writable' : null].filter(Boolean).join(', ')
        : 'visible'
  console.log(`${safe(answer.target)}: ${verdict}`)
  console.log(`  rule: ${safe(answer.rule)}`)
  console.log(`  ${safe(agents)}`)
}

function printHost(answer: HostAnswer, agents: string): void {
  console.log(`${safe(answer.target)}: ${answer.allowed ? 'allowed' : 'refused'}`)
  console.log(`  rule: ${safe(answer.rule)}`)
  console.log(`  ${safe(agents)}`)
  if (answer.hint !== null) console.log(`  hint: ${safe(answer.hint)}`)
}

/**
 * The one `host:port` shape this command reads as a host: a DNS-ish name, a
 * colon and a decimal port, with no path separator. A matching argument
 * that exists as a path was already taken as a path by the caller.
 */
function parseHostTarget(target: string): { host: string; port: number } | 'invalid' | null {
  const match = /^([^:\s/]+):([0-9]+)$/.exec(target)
  if (match === null) {
    // A host:port attempt whose port is missing or not a number (`example.com:`,
    // `example.com:banana`, `localhost:banana`, `:443`) is not a path answer either:
    // read as a path it would cheerfully report a made-up file "visible, readable".
    // The attempt is recognised narrowly — one colon, no path separator, and a host
    // that is empty, `localhost`, or dotted — so a plain colon in a file name
    // (`a:b`, not an existing path) is still judged as the path it is.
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

function runWhy(target: string, options: WhyOptions): number {
  if (target.trim() === '') return usageError('a path or host:port is required')

  let projectRoot: string
  try {
    projectRoot = resolveProject({}).projectRoot
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }

  // The answer must not describe a session that cannot start as this
  // project would start it: when the only `bwrap` candidates resolution
  // finds are refused (inside this project, wrongly owned, writable), a
  // launch here refuses at 125 naming them, so `why` refuses the same way
  // (its usage exit is also 125, for "a policy a launch would refuse").
  // No candidate at all is not this case: `why` still answers policy
  // questions on a machine with no bubblewrap installed.
  const bwrap = resolveBubblewrap({ env: process.env, projectRoot })
  if (bwrap.path === null && bwrap.rejected.length > 0) {
    return usageError(bwrapRefusalMessage(bwrap))
  }

  // `--agent` names the launch this answers for, exactly as `vajra <agent>`
  // and `vajra run --agent <list>` resolve it. No `--agent` is the plain
  // shell, which grants the installed agents (all of them when none is detected).
  let command: string[] | undefined
  let agentName: string | null = null
  if (options.agent !== undefined) {
    let profiles: AgentProfile[]
    try {
      profiles = resolveAgents(['true'], options.agent, false)
    } catch (error) {
      if (!(error instanceof UnknownAgentError)) throw error
      return usageError(error.message)
    }
    command = ['true']
    agentName = profiles.length === 1 ? profiles[0]!.name : profiles.length === AGENTS.length ? 'all' : profiles.length === 0 ? 'none' : profiles.map(profile => profile.name).join(',')
  }

  // This command moves nothing, so a policy file a confined command wrote is still in place; say that the answer below
  // comes from a file the next start here will set aside (see guard/policy-trust.ts).
  if (plantedPolicyAwaitsCheck(projectRoot)) {
    process.stderr.write(`vajra: warning: ${POLICY_FILE} appeared while a session ran here without one, so the confined command may have written it. The next vajra here will move it aside and not use it, and this answer is from it\n`)
  }

  let resolution: LaunchPolicyResolution
  try {
    resolution = loadLaunchPolicy(projectRoot, {
      ...(command !== undefined ? { command, ...(options.agent !== undefined ? { agent: options.agent } : {}) } : {}),
      ...(options.network !== undefined ? { networkMode: options.network } : {}),
    })
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }
  // The answer is from the policy a launch would run, which leaves out the keys of this file that are looser than the
  // floor until the developer trusts the file; say so, because a developer reading it may expect what the file asks for.
  if (resolution.consent.line !== null) process.stderr.write(resolution.consent.line)
  // The resolution's profiles are the answer's scope either way: a direct launch's chosen
  // agents, or a plain shell's chosen/installed ones.
  const profiles: readonly AgentProfile[] = resolution.chosen
  if (agentName === null && resolution.chosen.length === 1) {
    agentName = resolution.chosen[0]!.name
  }
  const agentsLine = agentScopeLine(profiles)
  const ctx: JudgeContext = {
    resolution,
    projectRoot,
    home: resolution.home,
    profiles,
    agentName,
    cliNetwork: options.network,
    ...(command !== undefined ? { command } : {}),
    ...(options.agent !== undefined ? { agentChoice: options.agent } : {}),
  }

  const expanded = expandTilde(target, resolution.home)
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded)
  let isExistingPath = false
  try { lstatSync(absolute); isExistingPath = true } catch { isExistingPath = false }

  try {
    if (!isExistingPath) {
      const hostTarget = parseHostTarget(target)
      if (hostTarget === 'invalid') {
        return usageError(`"${target}" is not a valid host:port (a DNS name and a port between 1 and 65535)`)
      }
      if (hostTarget !== null) {
        const answer = judgeHost(target, hostTarget.host, hostTarget.port, ctx)
        if (options.json === true) console.log(JSON.stringify(answer, null, 2))
        else printHost(answer, agentsLine)
        return answer.allowed ? WHY_EXIT_ALLOWED : WHY_EXIT_REFUSED
      }
    }

    const shown = resolvedSpelling(absolute)
    const answer = judgePath(target, absolute, shown, ctx)
    if (options.json === true) console.log(JSON.stringify(answer, null, 2))
    else printPath(answer, agentsLine)
    return answer.allowed ? WHY_EXIT_ALLOWED : WHY_EXIT_REFUSED
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error))
  }
}

export function whyCommand(): Command {
  return new Command('why')
    .description('Say what a confined agent could do with one path or one host, and which rule decided it, without starting a session')
    .allowExcessArguments(false)
    .argument('<target>', 'A path (relative to the current directory, absolute, or ~/...) or a host:port such as api.example.com:443')
    .option('--agent <list>', `Answer for these agents' launch instead of a plain shell, one name or a comma-separated list: ${AGENTS.map(agent => agent.name).join(', ')}, all or none`)
    .addOption(new Option('--network <mode>', 'Answer for this run only: open or restricted, replacing every other source').choices(['open', 'restricted']))
    .option('--json', 'Print the answer as JSON with stable keys')
    .addHelpText('after', `\nExit codes:\n  0  allowed or visible\n  1  refused or hidden\n  125  usage error, or a policy a launch would refuse\n\n${USAGE}\n`)
    .action((target: string, options: WhyOptions) => {
      process.exitCode = runWhy(target, options)
    })
}
