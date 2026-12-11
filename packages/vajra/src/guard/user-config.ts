import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { AGENTS, type AgentName } from './agents.js'
import { describeValue, PolicyFileError } from './policy-error.js'
import { parseNetworkPolicy, type NetworkPolicy } from './network-policy.js'
import { parseEnvPolicy, type EnvMode, type EnvPolicy } from './env-policy.js'
import { parseOverloadPolicy, type OverloadSettings } from './overload-policy.js'
import { parseLimitsPolicy, type LimitsSettings } from './limits-policy.js'

export { floorLimits } from './limits-policy.js'
export { floorOverload } from './overload-policy.js'
import { activityRoot } from '../activity/log.js'
import { sameFile } from '../cli/project-root.js'

export { PolicyFileError }

/**
 * The user-level Vajra configuration: one file, outside every project, holding
 * per-agent settings. The outer `vajra` process is the only reader in a
 * session; the confined process never sees the file (it sits under a home
 * directory the view does not contain, and no grant may name it).
 *
 *   { "version": 1,
 *     "default": { ...settings... },
 *     "agents": { "claude": { ...settings... }, ... } }
 *
 * A setting is `preset`, `network`, `env`, `grants`, `git`, `overload` or `limits`, each
 * in exactly the shape the matching `.vajra.json` key has. The merged settings
 * for one agent (`default` under `agents.<name>`) are a floor for `network`,
 * `env`, `overload` and `limits` against a project's own file: see `floorNetwork`,
 * `floorEnv`, `floorOverload` (in `overload-policy.ts`) and `floorLimits`
 * (in `limits-policy.ts`).
 */
export const USER_CONFIG_AGENTS: readonly AgentName[] = AGENTS.map(agent => agent.name)

const TOP_KEYS = new Set(['version', 'default', 'agents'])
const SETTING_KEYS = new Set(['preset', 'network', 'env', 'grants', 'git', 'overload', 'limits'])
const GRANT_KEYS = new Set(['read', 'write'])

/** Directories a grant may never name: granting one would expose the system. */
const SYSTEM_DIRS = ['/usr', '/etc', '/var', '/bin', '/sbin', '/opt', '/proc', '/sys', '/dev', '/run', '/tmp']

/** The user config path: `$XDG_CONFIG_HOME/vajra/config.json` when that variable is absolute, else the same path under `~/.config`. */
export function userConfigPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME
  if (xdg !== undefined && xdg !== '' && isAbsolute(xdg)) return join(xdg, 'vajra', 'config.json')
  const home = env.HOME ?? homedir()
  return join(home, '.config', 'vajra', 'config.json')
}

/** `agy` is Antigravity's binary name, so it names the same agent everywhere in this file. */
export function normalizeUserAgent(value: string): AgentName | 'default' | null {
  if (value === 'default') return 'default'
  const name = value === 'agy' ? 'antigravity' : value
  return (USER_CONFIG_AGENTS as readonly string[]).includes(name) ? (name as AgentName) : null
}

export interface UserGrants {
  read: string[]
  write: string[]
}

/** One section (`default` or one agent) after parsing, presence preserved so merging knows what was actually written. */
export interface UserSettings {
  preset?: 'balanced' | 'review'
  git?: 'read-only' | 'commit'
  networkMode?: NetworkPolicy['mode']
  networkPresets: string[]
  networkAllow: string[]
  networkSpecified: boolean
  envMode?: EnvMode
  envAllow: string[]
  envDeny: string[]
  envSpecified: boolean
  grants: UserGrants
  /** The section's `overload` limits, field by field; absent fields take the other section's, then the defaults. */
  overload?: OverloadSettings
  /** The section's `limits` (disk growth cap and process limit), field by field, like `overload`. */
  limits?: LimitsSettings
  /** True when the section named at least one setting; an empty section contributes nothing. */
  specified: boolean
}

export interface UserConfig {
  path: string
  default: UserSettings
  agents: Partial<Record<AgentName, UserSettings>>
}

/** The merged settings one session runs with, plus where each piece came from, for `vajra config show` and the status line. */
export interface EffectiveUserSettings {
  preset?: 'balanced' | 'review'
  presetSource?: string
  git?: 'read-only' | 'commit'
  gitSource?: string
  network?: NetworkPolicy
  networkModeSource?: string
  networkPresetsSource?: string
  networkAllowSource?: string
  env?: EnvPolicy
  envModeSource?: string
  envAllowSource?: string
  envDenySource?: string
  grantsRead: { path: string; source: string }[]
  grantsWrite: { path: string; source: string }[]
  /** The merged `overload` limits, when either section set any field. */
  overload?: OverloadSettings
  /** Where each merged overload field came from (`default`, `agents.<name>`), for `config show` and doctor. */
  overloadSources?: { maxMemory?: string; maxCpu?: string; graceSeconds?: string; enabled?: string }
  /** The merged `limits`, when either section set any field. */
  limits?: LimitsSettings
  /** Where each merged limits field came from (`default`, `agents.<name>`), for `config show` and doctor. */
  limitsSources?: { maxDisk?: string; maxProcesses?: string }
  /** The `default` section named at least one setting. */
  defaultContributed: boolean
  /** This agent's section named at least one setting (false when there is no single agent). */
  agentContributed: boolean
}

function fail(path: string, message: string): never {
  throw new PolicyFileError(`${path}: ${message}`)
}

function plainObject(value: unknown, path: string, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, `${where} must be an object, not ${describeValue(value)}`)
  }
  return value as Record<string, unknown>
}

/** `$HOME` canonicalised the way a session sees it, for grant checks. */
export function canonicalUserHome(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env.HOME ?? homedir()
  try { return realpathSync(resolve(raw)) } catch { return resolve(raw) }
}

/**
 * One grant path, validated and resolved. A grant must be absolute, name an
 * existing path (Vajra creates nothing for a grant), contain no `..`, and not
 * be the home directory, an ancestor of it, `/` or a system directory. The
 * stored path is the resolved one, so a symlink cannot smuggle a grant into
 * a place the written path does not name.
 */
export function validateGrantPath(raw: unknown, path: string, where: string, home: string): string {
  if (typeof raw !== 'string') fail(path, `${where} must be an absolute path string, not ${describeValue(raw)}`)
  const given = raw as string
  if (given === '' || !isAbsolute(given)) fail(path, `${where} "${given}" must be an absolute path`)
  if (given.split('/').includes('..')) fail(path, `${where} "${given}" must not contain ".."; write the path it resolves to`)
  let real: string
  try {
    real = realpathSync(given)
  } catch {
    fail(path, `${where} "${given}" does not exist; Vajra creates nothing for a grant, so create the path first`)
  }
  if (real === '/') fail(path, `${where} "${given}" must not be "/"; that would grant the whole filesystem`)
  // By inode as well as spelling: a bind mount of home (or of a system
  // directory, checked below) onto an innocent path resolves to that
  // path, not to its source, so string comparison alone would miss it.
  if (real === home || sameFile(real, home)) fail(path, `${where} "${given}" is the home directory itself; name the one folder or file inside it instead`)
  if (home.startsWith(`${real}/`)) fail(path, `${where} "${given}" is a parent of the home directory (${home}); name a path inside home instead`)
  // `/tmp` itself is refused, but a named folder below it is a normal grant
  // target (tests and build trees live there); below a real system directory
  // a grant would expose that tree, so descendants are refused too.
  const systemTree = SYSTEM_DIRS.filter(dir => dir !== '/tmp')
  if (SYSTEM_DIRS.includes(real) || systemTree.some(dir => real.startsWith(`${dir}/`)) || SYSTEM_DIRS.some(dir => sameFile(real, dir)) || /^\/lib[^/]*$/.test(real) || /^\/lib[^/]*\//.test(real)) {
    fail(path, `${where} "${given}" is a system directory; a grant there would expose the system`)
  }
  return real
}

function parseGrants(value: unknown, path: string, where: string, home: string): UserGrants {
  if (value === undefined) return { read: [], write: [] }
  const record = plainObject(value, path, where)
  for (const key of Object.keys(record)) {
    if (!GRANT_KEYS.has(key)) fail(path, `unknown key "${key}" in ${where}`)
  }
  const out: UserGrants = { read: [], write: [] }
  for (const kind of ['read', 'write'] as const) {
    const list = record[kind]
    if (list === undefined) continue
    if (!Array.isArray(list)) fail(path, `${where}.${kind} must be an array of absolute paths`)
    for (const [index, entry] of list.entries()) {
      const resolved = validateGrantPath(entry, path, `${where}.${kind}[${index}]`, home)
      // The same path twice is one grant; listing it once per section is a
      // merge artefact, not a mistake worth refusing over.
      if (!out[kind].includes(resolved)) out[kind].push(resolved)
    }
  }
  return out
}

const emptySettings = (): UserSettings => ({
  networkPresets: [], networkAllow: [], networkSpecified: false,
  envAllow: [], envDeny: [], envSpecified: false,
  grants: { read: [], write: [] }, specified: false,
})

function parseSettings(value: unknown, path: string, where: string, home: string): UserSettings {
  const record = plainObject(value, path, where)
  for (const key of Object.keys(record)) {
    if (!SETTING_KEYS.has(key)) fail(path, `unknown key "${key}" in ${where}; known keys are preset, network, env, grants, git, overload, limits`)
  }
  const out = emptySettings()
  out.specified = Object.keys(record).length > 0

  if (record.preset !== undefined) {
    if (record.preset !== 'balanced' && record.preset !== 'review') {
      fail(path, `${where}.preset must be "balanced" or "review", not ${describeValue(record.preset)}`)
    }
    out.preset = record.preset
  }
  if (record.git !== undefined) {
    if (record.git !== 'read-only' && record.git !== 'commit') {
      fail(path, `${where}.git must be "read-only" or "commit", not ${describeValue(record.git)}`)
    }
    out.git = record.git
  }
  if (record.network !== undefined) {
    out.networkSpecified = true
    const network = plainObject(record.network, path, `${where}.network`)
    // Validate entries with the network parser, forcing a mode for this pass
    // only: whether the merged mode (which may come from `default`) can carry
    // the lists is decided on the merged settings below.
    const forced = parseNetworkPolicy({ ...network, mode: typeof network.mode === 'string' ? network.mode : 'restricted' }, path)
    out.networkMode = typeof network.mode === 'string' ? forced.mode : undefined
    out.networkPresets = forced.presets
    out.networkAllow = forced.allow
  }
  if (record.env !== undefined) {
    out.envSpecified = true
    const env = plainObject(record.env, path, `${where}.env`)
    const forced = parseEnvPolicy({ ...env, mode: typeof env.mode === 'string' ? env.mode : 'filtered' }, path)
    out.envMode = typeof env.mode === 'string' ? forced.mode : undefined
    out.envAllow = forced.allow
    out.envDeny = forced.deny
  }
  if (record.overload !== undefined) {
    out.overload = parseOverloadPolicy(record.overload, path, `${where}.overload`)
  }
  if (record.limits !== undefined) {
    out.limits = parseLimitsPolicy(record.limits, path, `${where}.limits`)
  }
  out.grants = parseGrants(record.grants, path, `${where}.grants`, home)
  return out
}

function unionInOrder(first: readonly string[], second: readonly string[]): string[] {
  const out = [...first]
  for (const entry of second) if (!out.includes(entry)) out.push(entry)
  return out
}

/**
 * Validate the merged network/env of one section pair the strict way a
 * project policy is validated: an open mode carrying a list, or a
 * passthrough env carrying `allow`, looks restrictive while changing
 * nothing, so it is refused here exactly as in `.vajra.json`.
 */
function validateMerged(path: string, settings: UserSettings, where: string): void {
  const network = parseNetworkPolicy({
    mode: settings.networkMode ?? 'open',
    ...(settings.networkPresets.length > 0 ? { presets: settings.networkPresets } : {}),
    ...(settings.networkAllow.length > 0 ? { allow: settings.networkAllow } : {}),
  }, path)
  void network
  const env = parseEnvPolicy({
    mode: settings.envMode ?? 'passthrough',
    ...(settings.envAllow.length > 0 ? { allow: settings.envAllow } : {}),
    ...(settings.envDeny.length > 0 ? { deny: settings.envDeny } : {}),
  }, path)
  void env
  void where
}

function mergeSettings(base: UserSettings, over: UserSettings | undefined): UserSettings {
  if (over === undefined) return base
  return {
    preset: over.preset ?? base.preset,
    git: over.git ?? base.git,
    networkMode: over.networkMode ?? base.networkMode,
    networkPresets: unionInOrder(base.networkPresets, over.networkPresets),
    networkAllow: unionInOrder(base.networkAllow, over.networkAllow),
    networkSpecified: base.networkSpecified || over.networkSpecified,
    envMode: over.envMode ?? base.envMode,
    envAllow: unionInOrder(base.envAllow, over.envAllow),
    envDeny: unionInOrder(base.envDeny, over.envDeny),
    envSpecified: base.envSpecified || over.envSpecified,
    grants: {
      read: unionInOrder(base.grants.read, over.grants.read),
      write: unionInOrder(base.grants.write, over.grants.write),
    },
    // Overload fields override field by field, like `preset`: the agent's
    // section names what it changes and inherits the rest from `default`.
    overload: base.overload === undefined && over.overload === undefined
      ? undefined
      : {
          ...(base.overload ?? {}),
          ...(over.overload?.maxMemoryBytes !== undefined ? { maxMemory: over.overload.maxMemory, maxMemoryBytes: over.overload.maxMemoryBytes } : {}),
          ...(over.overload?.maxCpuCores !== undefined ? { maxCpuCores: over.overload.maxCpuCores } : {}),
          ...(over.overload?.graceSeconds !== undefined ? { graceSeconds: over.overload.graceSeconds } : {}),
          ...(over.overload?.enabled !== undefined ? { enabled: over.overload.enabled } : {}),
        },
    // Limits fields override field by field, like `overload`.
    limits: base.limits === undefined && over.limits === undefined
      ? undefined
      : {
          ...(base.limits ?? {}),
          ...(over.limits?.maxDiskBytes !== undefined ? { maxDisk: over.limits.maxDisk, maxDiskBytes: over.limits.maxDiskBytes } : {}),
          ...(over.limits?.maxProcesses !== undefined ? { maxProcesses: over.limits.maxProcesses } : {}),
        },
    specified: base.specified || over.specified,
  }
}

/**
 * Parse a user config object (already read from disk, or a candidate a
 * `config set` is about to write). Every section is validated, including
 * agents this session will not run: a file that is wrong for one agent is
 * wrong, and startup says so rather than failing only that agent later.
 */
export function parseUserConfig(value: unknown, path: string, env: Readonly<Record<string, string | undefined>> = process.env): UserConfig {
  const home = canonicalUserHome(env)
  const top = plainObject(value, path, 'the configuration')
  for (const key of Object.keys(top)) {
    if (!TOP_KEYS.has(key)) fail(path, `unknown key "${key}" in the configuration; known keys are version, default, agents`)
  }
  if (top.version !== 1) fail(path, `"version" must be 1, not ${describeValue(top.version)}`)

  const defaults = top.default === undefined ? emptySettings() : parseSettings(top.default, path, '"default"', home)
  validateMerged(path, defaults, '"default"')

  const agents: Partial<Record<AgentName, UserSettings>> = {}
  if (top.agents !== undefined) {
    const record = plainObject(top.agents, path, '"agents"')
    for (const [rawName, rawSettings] of Object.entries(record)) {
      const name = normalizeUserAgent(rawName)
      if (name === null || name === 'default') {
        fail(path, `unknown agent "${rawName}" in "agents"; known agents are ${USER_CONFIG_AGENTS.join(', ')} (agy is an alias for antigravity)`)
      }
      if (agents[name as AgentName] !== undefined) {
        fail(path, `"agents.${rawName}" and the antigravity section name the same agent; keep only one of them`)
      }
      const label = rawName === 'agy' ? '"agents.agy"' : `"agents.${rawName}"`
      const settings = parseSettings(rawSettings, path, label, home)
      // The merged settings are what a session for this agent would run, so
      // they are what must pass the strict checks.
      validateMerged(path, mergeSettings(defaults, settings), label)
      agents[name as AgentName] = settings
    }
  }
  return { path, default: defaults, agents }
}

/** Refuse a config file or its directory when group or other can write it: anyone who can write it can change the developer's protections. */
function refuseWorldWritable(path: string, file: string, isDirectory = false): void {
  // lstat, not stat: the mode that matters is the entry itself, and callers
  // have already refused a symbolic link here, so nothing is followed.
  const mode = lstatSync(file).mode & 0o777
  if ((mode & 0o022) !== 0) {
    const named = isDirectory ? `the configuration directory ${file}` : file
    fail(path, `${named} is writable by group or other (mode ${mode.toString(8).padStart(3, '0')}); refusing to trust a configuration anyone can change`)
  }
}

/**
 * Read the user config from disk. A missing file is not an error: it means
 * no user configuration and every built-in default applies. Anything present
 * but unreadable, world-writable, malformed or invalid is refused with the
 * file, the key and the reason named.
 */
export function loadUserConfig(path: string = userConfigPath(), env: Readonly<Record<string, string | undefined>> = process.env): UserConfig | null {
  let info
  try {
    info = lstatSync(path)
  } catch {
    return null
  }
  const dir = resolve(path, '..')
  try {
    // A symlinked config file or directory is refused outright, as
    // `vajra config set` already refuses it: following it would let a
    // planted link silently substitute another file for the developer's
    // protections, and a link the developer placed for dotfiles is exactly
    // the habit this refusal is meant to break.
    const dirInfo = lstatSync(dir)
    if (dirInfo.isSymbolicLink()) fail(path, `the configuration directory ${dir} is a symbolic link; refusing to follow it`)
    if (!dirInfo.isDirectory()) fail(path, `the configuration directory ${dir} is not a directory`)
    refuseWorldWritable(path, dir, true)
  } catch (error) {
    if (error instanceof PolicyFileError) throw error
    fail(path, `the configuration directory ${dir} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    if (info.isSymbolicLink()) fail(path, `the configuration ${path} is a symbolic link; refusing to follow it`)
    if (!info.isFile()) fail(path, `the configuration is not a file`)
    if (info.size > 1024 * 1024) fail(path, `the configuration is larger than 1 MiB; refusing to read a configuration that size`)
    refuseWorldWritable(path, path)
  } catch (error) {
    if (error instanceof PolicyFileError) throw error
    fail(path, `the configuration cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (error) {
    if (error instanceof SyntaxError) fail(path, `the configuration is not valid JSON: ${error.message}`)
    fail(path, `the configuration cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  return parseUserConfig(raw, path, env)
}

/** The merged settings for one agent (or only `default` when `agent` is null), with sources. */
export function effectiveUserSettings(config: UserConfig, agent: AgentName | null): EffectiveUserSettings {
  const base = config.default
  const over = agent === null ? undefined : config.agents[agent]
  const merged = mergeSettings(base, over)
  const agentLabel = agent === null ? null : `agents.${agent}`
  const source = (fromAgent: boolean, fromDefault: boolean): string | undefined => {
    if (fromAgent && fromDefault) return `default+${agentLabel}`
    if (fromAgent) return agentLabel ?? undefined
    if (fromDefault) return 'default'
    return undefined
  }

  const out: EffectiveUserSettings = {
    grantsRead: [
      ...base.grants.read.map(path => ({ path, source: 'default' })),
      ...(agent === null ? [] : (over?.grants.read ?? []).filter(p => !base.grants.read.includes(p)).map(path => ({ path, source: agentLabel as string }))),
    ],
    grantsWrite: [
      ...base.grants.write.map(path => ({ path, source: 'default' })),
      ...(agent === null ? [] : (over?.grants.write ?? []).filter(p => !base.grants.write.includes(p)).map(path => ({ path, source: agentLabel as string }))),
    ],
    defaultContributed: base.specified,
    agentContributed: over?.specified ?? false,
  }
  if (merged.preset !== undefined) {
    out.preset = merged.preset
    out.presetSource = source(over?.preset !== undefined, base.preset !== undefined)
  }
  if (merged.git !== undefined) {
    out.git = merged.git
    out.gitSource = source(over?.git !== undefined, base.git !== undefined)
  }
  if (merged.networkSpecified) {
    out.network = parseNetworkPolicy({
      mode: merged.networkMode ?? 'open',
      ...(merged.networkPresets.length > 0 ? { presets: merged.networkPresets } : {}),
      ...(merged.networkAllow.length > 0 ? { allow: merged.networkAllow } : {}),
    }, config.path)
    out.networkModeSource = source(over?.networkMode !== undefined, base.networkMode !== undefined)
    out.networkPresetsSource = source((over?.networkPresets.length ?? 0) > 0, base.networkPresets.length > 0)
    out.networkAllowSource = source((over?.networkAllow.length ?? 0) > 0, base.networkAllow.length > 0)
  }
  if (merged.envSpecified) {
    out.env = parseEnvPolicy({
      mode: merged.envMode ?? 'passthrough',
      ...(merged.envAllow.length > 0 ? { allow: merged.envAllow } : {}),
      ...(merged.envDeny.length > 0 ? { deny: merged.envDeny } : {}),
    }, config.path)
    out.envModeSource = source(over?.envMode !== undefined, base.envMode !== undefined)
    out.envAllowSource = source((over?.envAllow.length ?? 0) > 0, base.envAllow.length > 0)
    out.envDenySource = source((over?.envDeny.length ?? 0) > 0, base.envDeny.length > 0)
  }
  if (merged.overload !== undefined && Object.keys(merged.overload).length > 0) {
    out.overload = merged.overload
    out.overloadSources = {
      maxMemory: source(over?.overload?.maxMemoryBytes !== undefined, base.overload?.maxMemoryBytes !== undefined),
      maxCpu: source(over?.overload?.maxCpuCores !== undefined, base.overload?.maxCpuCores !== undefined),
      graceSeconds: source(over?.overload?.graceSeconds !== undefined, base.overload?.graceSeconds !== undefined),
      enabled: source(over?.overload?.enabled !== undefined, base.overload?.enabled !== undefined),
    }
  }
  if (merged.limits !== undefined && Object.keys(merged.limits).length > 0) {
    out.limits = merged.limits
    out.limitsSources = {
      maxDisk: source(over?.limits?.maxDiskBytes !== undefined, base.limits?.maxDiskBytes !== undefined),
      maxProcesses: source(over?.limits?.maxProcesses !== undefined, base.limits?.maxProcesses !== undefined),
    }
  }
  return out
}

const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

/**
 * Overlap by spelling or by inode: a bind mount of `b` onto an unrelated
 * path has `b`'s inode under a different name, and a grant naming that
 * path (or a path under it, or a path with `b` under it) covers the same
 * directory the spelling check is guarding. Ancestors of both sides are
 * compared by device+inode, the same test the project guard uses for home.
 */
function overlapsByInode(a: string, b: string): boolean {
  if (overlaps(a, b)) return true
  const ancestors = (path: string): string[] => {
    const out: string[] = []
    let current = path
    for (;;) {
      out.push(current)
      const parent = resolve(current, '..')
      if (parent === current) return out
      current = parent
    }
  }
  return ancestors(a).some(path => sameFile(path, b)) || ancestors(b).some(path => sameFile(path, a))
}

/** A resolved path under `root`, for comparing a grant against directories that may not exist yet. */
function resolvedOrGiven(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

export interface GrantSessionContext {
  /** The canonical home directory. */
  home: string
  /** The canonical project root. */
  projectRoot: string
  /** The user config path, which no grant may expose. */
  configPath: string
  /** Environment the agent profiles are read with (overrides included). */
  env: Readonly<Record<string, string | undefined>>
  /** Profiles this session resolved; a grant inside any other profile's state is refused. */
  resolvedAgents: readonly AgentName[]
}

/**
 * The session-specific grant refusals a plain parse cannot know: a grant
 * inside or overlapping the project, inside another agent's state, over a
 * directory a profile deliberately keeps read-only, over the config file
 * itself, or over Vajra's per-project caches. Refusing beats letting the
 * kernel add the right up, which is how a grant would silently override a
 * profile or the project policy.
 */
export function validateGrantsForSession(effective: EffectiveUserSettings, context: GrantSessionContext): void {
  const path = context.configPath
  const project = resolvedOrGiven(context.projectRoot)
  const cacheRoot = resolvedOrGiven(join(context.home, '.cache', 'vajra'))
  // Resolved, not spelled: a config path that reaches its directory through
  // a symlink must still match the real directory a stored grant names, or
  // the comparison quietly passes over the very directory it guards.
  const configDir = resolvedOrGiven(resolve(path, '..'))
  // The activity records are the developer's private evidence of what an
  // agent did; a grant covering them would let the confined process read
  // or rewrite its own record, so they are refused like the config itself.
  const activityDir = resolvedOrGiven(activityRoot(context.env))
  const resolved = new Set(context.resolvedAgents)
  const otherState: { name: AgentName; path: string }[] = []
  const ownReadOnly = new Set<string>()
  for (const profile of AGENTS) {
    const env = { home: context.home, env: context.env }
    const writes = new Set(profile.write(env).map(resolvedOrGiven))
    for (const statePath of [...profile.read(env), ...profile.write(env)]) {
      const real = resolvedOrGiven(statePath)
      if (!resolved.has(profile.name)) otherState.push({ name: profile.name, path: real })
      else if (!writes.has(real)) ownReadOnly.add(real)
    }
  }
  const check = (grant: { path: string; source: string }, kind: 'read' | 'write'): void => {
    const where = `${grant.source === 'default' ? '"default"' : `"${grant.source}"`}.grants.${kind} "${grant.path}"`
    // Re-resolved at session time: a component swapped for a symlink since
    // the grant was parsed must be judged by where it points now.
    const grantPath = resolvedOrGiven(grant.path)
    if (overlapsByInode(grantPath, project)) {
      fail(path, `${where} overlaps the project ${project}; rights inside the project come only from .vajra.json`)
    }
    if (overlapsByInode(grantPath, configDir)) {
      fail(path, `${where} covers the configuration directory; the configuration file itself is never visible inside a session`)
    }
    if (overlapsByInode(grantPath, activityDir)) {
      fail(path, `${where} covers the activity records under ${activityDir}; an agent must not read or rewrite its own record`)
    }
    if (overlapsByInode(grantPath, cacheRoot)) {
      fail(path, `${where} covers Vajra's per-project caches under ${cacheRoot}; another project's cache must stay unreachable`)
    }
    const other = otherState.find(entry => overlapsByInode(grantPath, entry.path))
    if (other !== undefined) {
      fail(path, `${where} is inside ${other.name}'s state directory (${other.path}); one agent's session must not reach another agent's login`)
    }
    if (kind === 'write') {
      const readOnly = [...ownReadOnly].find(statePath => overlapsByInode(grantPath, statePath))
      if (readOnly !== undefined) {
        fail(path, `${where} is inside ${readOnly}, which the agent's profile deliberately keeps read-only; a write grant there would undo that`)
      }
    }
  }
  for (const grant of effective.grantsRead) check(grant, 'read')
  for (const grant of effective.grantsWrite) check(grant, 'write')
}

/**
 * Whether the pattern `wanted` (a name or one trailing-`*` prefix) is
 * covered by one of `patterns`: every variable `wanted` matches is also
 * matched by the covering pattern. An exact name is covered by itself or by
 * a wildcard whose prefix it starts with; a wildcard is covered only by a
 * wildcard with a prefix of its own prefix.
 */
export function patternCovered(wanted: string, patterns: readonly string[]): boolean {
  const wantedWild = wanted.endsWith('*')
  const wantedPrefix = wantedWild ? wanted.slice(0, -1) : wanted
  return patterns.some(pattern => {
    if (pattern.endsWith('*')) return wantedPrefix.startsWith(pattern.slice(0, -1))
    return !wantedWild && pattern === wanted
  })
}

export interface Floored<T> {
  effective: T
  /** True when a looser part of the project setting was dropped for the user's floor. */
  ignored: boolean
}

/**
 * The network floor. Open is looser than restricted; a restricted project
 * allowlist carrying any host the user's effective list does not is looser
 * in those hosts, which are dropped (the intersection stays). A project
 * restricted to a subset of the user's list is stricter and honoured as
 * written, and a project restricted under a user's open mode is likewise
 * stricter and honoured.
 */
export function floorNetwork(project: NetworkPolicy, user: NetworkPolicy | undefined): Floored<NetworkPolicy> {
  if (user === undefined) return { effective: project, ignored: false }
  if (project.mode === 'open') {
    if (user.mode === 'restricted') return { effective: user, ignored: true }
    return { effective: project, ignored: false }
  }
  if (user.mode === 'open') return { effective: project, ignored: false }
  const allowed = new Set(user.effective)
  const extra = project.effective.filter(host => !allowed.has(host))
  if (extra.length === 0) return { effective: project, ignored: false }
  const kept = project.effective.filter(host => allowed.has(host))
  return { effective: { mode: 'restricted', presets: [], allow: kept, effective: kept }, ignored: true }
}

/**
 * The env floor. Passthrough is looser than filtered; in filtered mode an
 * `allow` entry the user's allow list does not cover is looser and is
 * dropped; a `deny` pattern the project does not carry is looser still, so
 * the user's deny always survives as a union. A filtered project under a
 * user's passthrough is stricter and honoured, with the user's deny added.
 */
export function floorEnv(project: EnvPolicy, user: EnvPolicy | undefined): Floored<EnvPolicy> {
  if (user === undefined) return { effective: project, ignored: false }
  const deny = unionInOrder(project.deny, user.deny)
  const denyDropped = user.deny.some(pattern => !patternCovered(pattern, project.deny))
  if (user.mode === 'filtered' && project.mode === 'passthrough') {
    return { effective: { mode: 'filtered', allow: [...user.allow], deny }, ignored: true }
  }
  if (project.mode === 'passthrough') {
    return { effective: { mode: 'passthrough', allow: [], deny }, ignored: denyDropped }
  }
  if (user.mode === 'passthrough') {
    return { effective: { mode: 'filtered', allow: project.allow, deny }, ignored: denyDropped }
  }
  const keptAllow = project.allow.filter(pattern => patternCovered(pattern, user.allow))
  const ignored = denyDropped || keptAllow.length !== project.allow.length
  return { effective: { mode: 'filtered', allow: keptAllow, deny }, ignored }
}

/** True when a path exists on disk; used by `vajra config` before writing. */
export function userConfigExists(path: string): boolean {
  return existsSync(path)
}

/** Where this session's agent state lives, for tests and messages; not used to grant anything. */
export function agentStatePaths(name: AgentName, home: string, env: Readonly<Record<string, string | undefined>>): string[] {
  const profile = AGENTS.find(agent => agent.name === name)
  if (profile === undefined) return []
  return [...profile.read({ home, env }), ...profile.write({ home, env })]
}
