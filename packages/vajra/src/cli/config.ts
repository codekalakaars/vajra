import { Command } from 'commander'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { effectiveAllowList, NETWORK_PRESETS } from '../guard/network-policy.js'
import { AGENTS } from '../guard/agents.js'
import { effectiveUserNetwork } from '../guard/default-network.js'
import { detectEcosystemPresets } from './init-proposal.js'
import { resolveProject } from './project-root.js'
import { briefSafe, displaySafe } from './display.js'
import { usageError } from './session-program.js'
import { PolicyFileError } from '../guard/policy-error.js'
import { defaultDiskCapAt, parseSize } from '../session/guardrails.js'
import { formatLimitSize, isDisabledDiskSize } from '../guard/limits-policy.js'
import { formatSize } from '../activity/retention.js'
import { assertDirCreatable } from '../activity/log.js'
import {
  canonicalUserHome,
  effectiveUserSettings,
  loadUserConfig,
  normalizeUserAgent,
  parseUserConfig,
  userConfigPath,
  validateGrantPath,
  type UserConfig,
} from '../guard/user-config.js'

/**
 * `vajra config`: the one command allowed to write the user-level config
 * file. Writes are atomic (a private temp file renamed over the target),
 * refused through a symlink, and validated with the same loader a session
 * uses before anything replaces the file, so a `set` can never leave a
 * configuration that startup would refuse.
 */

const SET_KEYS = ['preset', 'network.mode', 'network.preset', 'network.allow', 'env.mode', 'env.allow', 'env.deny', 'grants.read', 'grants.write', 'overload.maxMemory', 'overload.maxCpu', 'overload.graceSeconds', 'overload.enabled', 'limits.maxDisk', 'limits.maxProcesses'] as const
const UNSET_KEYS = [...SET_KEYS, 'git'] as const

type SectionName = 'default' | 'claude' | 'opencode' | 'codex'

function refuse(message: string): void {
  // Messages here echo the caller's section, key and value: make them terminal-safe and
  // bounded, like the usage errors, so an ESC or a 100 KiB value comes back inert.
  process.stderr.write(`vajra: ${briefSafe(message)}\n`)
  process.exitCode = 125
}

/** Make one leaf reject what it does not understand the way the top level does. The leaves
 * need their own: wrapping the parent alone left their errors to Commander's default
 * handler, which exited 1 with its message swallowed by the parent's silent output. */
function strictLeaf(command: Command): Command {
  return command.exitOverride().configureOutput({ writeErr: () => {} }).allowExcessArguments(false)
}

const CONFIG_USAGE = 'Usage: vajra config <path|show|validate|set|unset> [options]'

function sectionArg(raw: string): SectionName | null {
  return normalizeUserAgent(raw)
}

function readExistingRaw(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  const info = lstatSync(path)
  if (info.isSymbolicLink()) {
    throw new PolicyFileError(`${path}: refusing to follow a symbolic link; replace the link with the real configuration file first`)
  }
  if (!info.isFile()) throw new PolicyFileError(`${path}: the configuration is not a file`)
  const mode = info.mode & 0o777
  if ((mode & 0o022) !== 0) {
    throw new PolicyFileError(`${path}: the configuration is writable by group or other (mode ${mode.toString(8).padStart(3, '0')}); fix its permissions first`)
  }
  const dirInfo = lstatSync(dirname(path))
  if (dirInfo.isSymbolicLink()) {
    throw new PolicyFileError(`${path}: the configuration directory ${dirname(path)} is a symbolic link; refusing to follow it`)
  }
  const dirMode = dirInfo.mode & 0o777
  if ((dirMode & 0o022) !== 0) {
    throw new PolicyFileError(`${path}: the configuration directory ${dirname(path)} is writable by group or other (mode ${dirMode.toString(8).padStart(3, '0')}); fix its permissions first`)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
  } catch (error) {
    throw new PolicyFileError(`${path}: the configuration is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** The key a section is actually stored under. */
function storedSectionKey(agents: Record<string, unknown>, section: SectionName): string {
  const found = Object.keys(agents).find(key => normalizeUserAgent(key) === section)
  return found ?? section
}

function sectionOf(top: Record<string, unknown>, section: SectionName): Record<string, unknown> {
  if (section === 'default') {
    const existing = top.default
    if (existing === undefined) {
      top.default = {}
      return top.default as Record<string, unknown>
    }
    return existing as Record<string, unknown>
  }
  const agents = (top.agents ?? {}) as Record<string, unknown>
  top.agents = agents
  const key = storedSectionKey(agents, section)
  const existing = agents[key]
  if (existing === undefined) {
    agents[key] = {}
    return agents[key] as Record<string, unknown>
  }
  return existing as Record<string, unknown>
}

function nested(section: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = section[key]
  if (existing === undefined || typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
    section[key] = {}
    return section[key] as Record<string, unknown>
  }
  return existing as Record<string, unknown>
}

function addToList(record: Record<string, unknown>, key: string, value: string): void {
  const list = record[key]
  const out = Array.isArray(list) ? [...list] : []
  if (!out.includes(value)) out.push(value)
  record[key] = out
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*\*?$/

function applySet(top: Record<string, unknown>, section: SectionName, key: string, value: string, path: string): void {
  const envArg = (name: string): string => {
    if (name === '' || name === '*' || !ENV_NAME.test(name)) {
      throw new PolicyFileError(`${path}: "${key}" entry "${name}" is not a valid environment variable name`)
    }
    return name
  }
  const hostArg = (entry: string): string => {
    // The loader validates the entry again on the candidate; naming it here
    // keeps the refusal about this `set`, with the same reason.
    parseCandidate({ ...top }, path)
    void entry
    return entry
  }
  const target = sectionOf(top, section)
  switch (key) {
    case 'preset': {
      if (value !== 'balanced' && value !== 'review') throw new PolicyFileError(`${path}: "preset" must be "balanced" or "review", not "${value}"`)
      target.preset = value
      return
    }
    case 'network.mode': {
      if (value !== 'open' && value !== 'restricted') throw new PolicyFileError(`${path}: "network.mode" must be "open" or "restricted", not "${value}"`)
      nested(target, 'network').mode = value
      return
    }
    case 'network.preset': {
      if (!Object.hasOwn(NETWORK_PRESETS, value)) throw new PolicyFileError(`${path}: unknown network preset "${value}"; valid presets are ${Object.keys(NETWORK_PRESETS).sort().join(', ')}`)
      const network = nested(target, 'network')
      if (network.mode === undefined) network.mode = 'restricted'
      addToList(network, 'presets', value)
      return
    }
    case 'network.allow': {
      hostArg(value)
      const network = nested(target, 'network')
      if (network.mode === undefined) network.mode = 'restricted'
      addToList(network, 'allow', value)
      return
    }
    case 'env.mode': {
      if (value !== 'passthrough' && value !== 'filtered') throw new PolicyFileError(`${path}: "env.mode" must be "passthrough" or "filtered", not "${value}"`)
      nested(target, 'env').mode = value
      return
    }
    case 'env.allow': {
      const env = nested(target, 'env')
      if (env.mode === undefined) env.mode = 'filtered'
      addToList(env, 'allow', envArg(value))
      return
    }
    case 'env.deny': {
      addToList(nested(target, 'env'), 'deny', envArg(value))
      return
    }
    case 'overload.maxMemory': {
      try { parseSize(value) } catch { throw new PolicyFileError(`${path}: "overload.maxMemory" "${value}" is not a size; use a number of bytes or a number with K, M, G or T (for example 4G)`) }
      nested(target, 'overload').maxMemory = value
      return
    }
    case 'overload.maxCpu': {
      const cores = Number(value)
      if (value.trim() === '' || !Number.isFinite(cores) || cores <= 0) throw new PolicyFileError(`${path}: "overload.maxCpu" must be a positive number of cores such as 4 or 1.5, not "${value}"`)
      nested(target, 'overload').maxCpu = cores
      return
    }
    case 'overload.graceSeconds': {
      const seconds = Number(value)
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new PolicyFileError(`${path}: "overload.graceSeconds" must be a whole number of seconds from 1 to 3600, not "${value}"`)
      nested(target, 'overload').graceSeconds = seconds
      return
    }
    case 'overload.enabled': {
      if (value !== 'true' && value !== 'false') throw new PolicyFileError(`${path}: "overload.enabled" must be "true" or "false", not "${value}"`)
      nested(target, 'overload').enabled = value === 'true'
      return
    }
    case 'limits.maxDisk': {
      // `0` turns the default-on cap off; anything else must be a size the session loader accepts.
      if (!isDisabledDiskSize(value)) {
        try { parseSize(value) } catch { throw new PolicyFileError(`${path}: "limits.maxDisk" "${value}" is not a size; use a number of bytes or a number with K, M, G or T (for example 2G), or "0" to turn the cap off`) }
      }
      nested(target, 'limits').maxDisk = value
      return
    }
    case 'limits.maxProcesses': {
      const count = Number(value)
      if (!/^\d+$/.test(value.trim()) || !Number.isInteger(count)) throw new PolicyFileError(`${path}: "limits.maxProcesses" must be a whole number of at least 1, or 0 to turn the process limit off, not "${value}"`)
      nested(target, 'limits').maxProcesses = count
      return
    }
    case 'grants.read':
    case 'grants.write': {
      const kind = key === 'grants.read' ? 'read' : 'write'
      const resolved = validateGrantPath(value, path, `"${key}"`, canonicalUserHome(process.env))
      addToList(nested(target, 'grants'), kind, resolved)
      return
    }
    default:
      throw new PolicyFileError(`${path}: unknown key "${key}"; set accepts ${SET_KEYS.join(', ')}`)
  }
}

function parseCandidate(top: Record<string, unknown>, path: string): UserConfig {
  return parseUserConfig(top, path, process.env)
}

function applyUnset(top: Record<string, unknown>, section: SectionName, key: string, value: string | undefined, path: string): void {
  const fail = (message: string): never => { throw new PolicyFileError(`${path}: ${message}`) }
  const lookup = (): Record<string, unknown> | undefined => {
    if (section === 'default') return top.default as Record<string, unknown> | undefined
    const agents = top.agents as Record<string, Record<string, unknown>> | undefined
    if (agents === undefined) return undefined
    return agents[storedSectionKey(agents, section)] as Record<string, unknown> | undefined
  }
  const found = lookup()
  if (found === undefined) throw new PolicyFileError(`${path}: "${section === 'default' ? 'default' : `agents.${section}`}" is not in the configuration; nothing to unset`)
  const target: Record<string, unknown> = found
  const scalarOrList = (record: Record<string, unknown>, field: string, scalar: boolean): void => {
    if (scalar) {
      if (value !== undefined) fail(`"${key}" is a single value; unset it without a value`)
      if (record[field] === undefined) fail(`"${key}" is not set for this section; nothing to unset`)
      delete record[field]
      return
    }
    const rawList = record[field]
    if (!Array.isArray(rawList) || rawList.length === 0) fail(`"${key}" is not set for this section; nothing to unset`)
    const list: unknown[] = rawList as unknown[]
    if (value === undefined) {
      delete record[field]
      return
    }
    const kept = list.filter((entry: unknown) => entry !== value)
    if (kept.length === list.length) fail(`"${key}" has no entry "${value}" to remove`)
    if (kept.length === 0) delete record[field]
    else record[field] = kept
  }
  switch (key) {
    case 'preset': scalarOrList(target, 'preset', true); return
    case 'git': scalarOrList(target, 'git', true); return
    case 'network.mode': scalarOrList(nestedExisting(target, 'network', fail), 'mode', true); return
    case 'network.preset': scalarOrList(nestedExisting(target, 'network', fail), 'presets', false); return
    case 'network.allow': scalarOrList(nestedExisting(target, 'network', fail), 'allow', false); return
    case 'env.mode': scalarOrList(nestedExisting(target, 'env', fail), 'mode', true); return
    case 'env.allow': scalarOrList(nestedExisting(target, 'env', fail), 'allow', false); return
    case 'env.deny': scalarOrList(nestedExisting(target, 'env', fail), 'deny', false); return
    case 'grants.read': scalarOrList(nestedExisting(target, 'grants', fail), 'read', false); return
    case 'grants.write': scalarOrList(nestedExisting(target, 'grants', fail), 'write', false); return
    case 'overload.maxMemory': scalarOrList(nestedExisting(target, 'overload', fail), 'maxMemory', true); return
    case 'overload.maxCpu': scalarOrList(nestedExisting(target, 'overload', fail), 'maxCpu', true); return
    case 'overload.graceSeconds': scalarOrList(nestedExisting(target, 'overload', fail), 'graceSeconds', true); return
    case 'overload.enabled': scalarOrList(nestedExisting(target, 'overload', fail), 'enabled', true); return
    case 'limits.maxDisk': scalarOrList(nestedExisting(target, 'limits', fail), 'maxDisk', true); return
    case 'limits.maxProcesses': scalarOrList(nestedExisting(target, 'limits', fail), 'maxProcesses', true); return
    default: fail(`unknown key "${key}"; unset accepts ${UNSET_KEYS.join(', ')}`)
  }
}

function nestedExisting(target: Record<string, unknown>, key: string, fail: (message: string) => never): Record<string, unknown> {
  const existing = target[key]
  if (existing === undefined || typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
    fail(`"${key}" is not set for this section; nothing to unset`)
  }
  return existing as Record<string, unknown>
}

/** Drop section objects the edit emptied, so the file does not accumulate husks. */
function prune(top: Record<string, unknown>): void {
  const pruneSection = (section: Record<string, unknown>): void => {
    for (const key of ['network', 'env', 'grants', 'overload', 'limits']) {
      const inner = section[key]
      if (inner !== undefined && typeof inner === 'object' && inner !== null && !Array.isArray(inner) && Object.keys(inner).length === 0) delete section[key]
    }
  }
  if (top.default !== undefined && typeof top.default === 'object' && top.default !== null) pruneSection(top.default as Record<string, unknown>)
  const agents = top.agents as Record<string, Record<string, unknown>> | undefined
  if (agents !== undefined) {
    for (const name of Object.keys(agents)) {
      pruneSection(agents[name] as Record<string, unknown>)
      if (Object.keys(agents[name] as Record<string, unknown>).length === 0) delete agents[name]
    }
    if (Object.keys(agents).length === 0) delete top.agents
  }
}

function writeCandidate(path: string, top: Record<string, unknown>): void {
  const dir = dirname(path)
  // A symlinked parent would redirect the atomic write into another
  // directory, so it is refused before anything is created through it.
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new PolicyFileError(`${path}: the configuration directory ${dir} is a symbolic link; refusing to follow it`)
  }
  // The directory is created private: the file names the developer's
  // protections, so group or other must never be able to write it.
  assertDirCreatable(dir, 'the configuration directory', 'make it writable or point XDG_CONFIG_HOME at a writable directory, then run the command again')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new PolicyFileError(`${path}: refusing to follow a symbolic link; replace the link with the real configuration file first`)
  }
  const temp = join(dir, `.config.json.tmp-${process.pid}`)
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeSync(fd, JSON.stringify(top, null, 2) + '\n')
  } finally {
    closeSync(fd)
  }
  chmodSync(temp, 0o600)
  renameSync(temp, path)
  chmodSync(path, 0o600)
}

function mutate(path: string, edit: (top: Record<string, unknown>) => void, create: boolean): boolean {
  let top: Record<string, unknown>
  try {
    const existing = readExistingRaw(path)
    if (existing === null) {
      if (!create) throw new PolicyFileError(`${path}: there is no configuration file; nothing to unset`)
      top = { version: 1 }
    } else {
      top = existing
      if (top.version === undefined) top.version = 1
    }
    edit(top)
    prune(top)
    // The candidate is validated with the same loader a session uses before
    // it replaces the file, so a bad edit leaves the old file untouched.
    parseCandidate(top, path)
  } catch (error) {
    if (error instanceof PolicyFileError) {
      refuse(error.message)
      return false
    }
    // A filesystem failure (the config directory is a file, a permission refused) is a setup
    // refusal like the ones above, not an unexpected error: say so at 125 instead of letting
    // the raw Node message reach the top level at 1.
    refuse(`${path}: could not read or change the configuration (${error instanceof Error ? error.message : String(error)}); check the directory and file permissions and run again`)
    return false
  }
  try {
    writeCandidate(path, top)
  } catch (error) {
    if (error instanceof PolicyFileError) {
      refuse(error.message)
      return false
    }
    refuse(`${path}: could not write the configuration (${error instanceof Error ? error.message : String(error)}); check the directory and file permissions and run again`)
    return false
  }
  return true
}

function showLines(config: UserConfig | null, env: Readonly<Record<string, string | undefined>>, agent: 'default' | SectionName): string[] {
  const path = userConfigPath(env)
  const lines: string[] = []
  lines.push(config === null ? `config: ${path} (not present; built-in defaults)` : `config: ${path}`)
  const effective = config === null ? null : effectiveUserSettings(config, agent === 'default' ? null : agent)
  lines.push(`agent: ${agent === 'default' ? '(default)' : agent}`)
  const from = (source: string | undefined): string => (source === undefined ? 'built-in' : source)
  // Built-in defaults are the balanced preset's own settings: balanced, the
  // restricted default network below, and the filtered env it carries.
  const preset = effective?.preset ?? 'balanced'
  lines.push(`preset: ${preset} (source: ${from(effective?.presetSource)})`)
  if (effective?.git !== undefined) lines.push(`git: ${effective.git} (source: ${from(effective.gitSource)})`)
  else lines.push(`git: read-only (source: built-in)`)
  // What a session would run: with nothing set the network is the restricted built-in default, and a
  // user's `network.allow` entries add to it (an explicit preset list still defines the base). The
  // built-in hosts are the agent's presets plus the ecosystems detected in the current project — the
  // same default a launch in this directory would get — shown separately from the user's added hosts.
  const userNetwork = effective?.network
  const agentPresets = agent === 'default' ? AGENTS.flatMap(profile => [...profile.networkPresets]) : [...(AGENTS.find(profile => profile.name === agent)?.networkPresets ?? [])]
  let ecosystemPresets: string[] = []
  try {
    ecosystemPresets = detectEcosystemPresets(resolveProject().projectRoot).filter((name): name is string => name !== undefined)
  } catch { /* not in a project directory: the agent presets are the built-in default here */ }
  const builtInPresets = [...new Set([...agentPresets, ...ecosystemPresets])]
  const builtInBase = userNetwork === undefined || (userNetwork.mode === 'restricted' && userNetwork.presets.length === 0)
  const resolvedNetwork = effectiveUserNetwork(userNetwork ?? { mode: 'restricted', presets: [], allow: [], effective: [] }, () => builtInPresets)!
  const builtInHosts = builtInBase && resolvedNetwork.mode === 'restricted' ? effectiveAllowList({ presets: builtInPresets, allow: [] }) : []
  if (userNetwork === undefined) {
    lines.push(`network.mode: restricted (built-in default) (source: built-in)`)
  } else {
    lines.push(`network.mode: ${resolvedNetwork.mode} (source: ${from(effective?.networkModeSource)})`)
  }
  const presetsSource = userNetwork !== undefined && userNetwork.presets.length > 0 ? from(effective?.networkPresetsSource) : 'built-in'
  lines.push(`network.presets: ${resolvedNetwork.presets.length > 0 ? resolvedNetwork.presets.join(', ') : 'none'} (source: ${presetsSource})`)
  lines.push(`network.allow: ${userNetwork !== undefined && userNetwork.allow.length > 0 ? userNetwork.allow.join(', ') : 'none'} (source: ${from(effective?.networkAllowSource)})`)
  lines.push(`network.built-in-hosts: ${builtInHosts.length > 0 ? builtInHosts.join(', ') : 'none'} (source: built-in)`)
  lines.push(`network.effective-hosts: ${resolvedNetwork.mode === 'open' ? 'all hosts (open network)' : resolvedNetwork.effective.length > 0 ? resolvedNetwork.effective.join(', ') : 'none (restricted: no hosts allowed)'}`)
  const envDefault = preset === 'review' ? 'passthrough' : 'filtered'
  lines.push(`env.mode: ${effective?.env?.mode ?? envDefault} (source: ${from(effective?.envModeSource)})`)
  lines.push(`env.allow: ${effective?.env !== undefined && effective.env.allow.length > 0 ? effective.env.allow.join(', ') : 'none'} (source: ${from(effective?.envAllowSource)})`)
  lines.push(`env.deny: ${effective?.env !== undefined && effective.env.deny.length > 0 ? effective.env.deny.join(', ') : 'none'} (source: ${from(effective?.envDenySource)})`)
  // Only variable names are ever shown, never a value: the loader has read
  // no environment at all, and this command reads none either.
  const grants = (list: { path: string; source: string }[]): string => list.length === 0 ? 'none (source: built-in)' : list.map(g => `${g.path} (source: ${g.source})`).join(', ')
  lines.push(`grants.read: ${grants(effective?.grantsRead ?? [])}`)
  lines.push(`grants.write: ${grants(effective?.grantsWrite ?? [])}`)
  const overload = effective?.overload
  const overloadSources = effective?.overloadSources
  lines.push(`overload.enabled: ${overload?.enabled ?? true} (source: ${from(overloadSources?.enabled)})`)
  lines.push(`overload.maxMemory: ${overload?.maxMemory ?? 'none'} (source: ${from(overloadSources?.maxMemory)})`)
  lines.push(`overload.maxCpu: ${overload?.maxCpuCores ?? 'none'} (source: ${from(overloadSources?.maxCpu)})`)
  lines.push(`overload.graceSeconds: ${overload?.graceSeconds ?? 60} (source: ${from(overloadSources?.graceSeconds)})`)
  const limits = effective?.limits
  const limitsSources = effective?.limitsSources
  if (limits?.maxDiskBytes === 0) {
    lines.push(`limits.maxDisk: disabled (source: ${from(limitsSources?.maxDisk)})`)
  } else if (limits?.maxDiskBytes !== undefined) {
    lines.push(`limits.maxDisk: ${limits.maxDisk ?? formatLimitSize(limits.maxDiskBytes)} (source: ${from(limitsSources?.maxDisk)})`)
  } else {
    // No file set the cap, so the built-in default applies: half the free space here, at least 1 GiB.
    // Shown as the size a session in this directory would start with, not as "none" — there is a cap.
    let defaultPath = process.cwd()
    try { defaultPath = resolveProject().projectRoot } catch { /* not in a project: the current directory's filesystem */ }
    lines.push(`limits.maxDisk: ${formatSize(defaultDiskCapAt(defaultPath))} (source: built-in)`)
  }
  lines.push(`limits.maxProcesses: ${limits?.maxProcesses ?? 'none'} (source: ${from(limitsSources?.maxProcesses)})`)
  return lines
}

function loadOrRefuse(): UserConfig | null | undefined {
  try {
    return loadUserConfig(userConfigPath(process.env), process.env)
  } catch (error) {
    if (error instanceof PolicyFileError) {
      refuse(error.message)
      return undefined
    }
    refuse(`${userConfigPath(process.env)}: could not read the configuration (${error instanceof Error ? error.message : String(error)}); check the directory and file permissions and run again`)
    return undefined
  }
}

/** `vajra config`: see and change the user-level per-agent configuration. */
export function configCommand(): Command {
  const config = new Command('config')
    .description('See and change the user-level per-agent configuration ($XDG_CONFIG_HOME/vajra/config.json)')
    .enablePositionalOptions()
    .action((_options: unknown, command: Command) => {
      // No subcommand is a usage error, not a silent success: there is nothing to show.
      if (command.args.length > 0) usageError(`unknown command '${command.args[0]}'`, CONFIG_USAGE)
      else usageError('a subcommand is required: path, show, validate, set or unset', CONFIG_USAGE)
    })

  config.addCommand(strictLeaf(new Command('path')
    .description('Print the user configuration path')
    .action(() => {
      process.stdout.write(`${userConfigPath(process.env)}\n`)
    })))

  config.addCommand(strictLeaf(new Command('show')
    .description('Show the effective settings for one agent (or the default section) after merging, with sources; never prints variable values')
    .option('--agent <name>', 'claude, opencode, codex, or default')
    .action((options: { agent?: string }) => {
      let agent: 'default' | SectionName = 'default'
      if (options.agent !== undefined) {
        const named = sectionArg(options.agent)
        if (named === null) {
          refuse(`--agent ${options.agent}: expected claude, opencode, codex, or default`)
          return
        }
        agent = named
      }
      const loaded = loadOrRefuse()
      if (loaded === undefined) return
      for (const line of showLines(loaded, process.env, agent)) process.stdout.write(`${line}\n`)
    })))

  config.addCommand(strictLeaf(new Command('validate')
    .description('Check the user configuration the way startup would; exit 0 when valid or absent, 125 when refused')
    .action(() => {
      const path = userConfigPath(process.env)
      const loaded = loadOrRefuse()
      if (loaded === undefined) return
      process.stdout.write(loaded === null ? `${path}: not present (built-in defaults apply)\n` : `${path}: valid\n`)
    })))

  config.addCommand(strictLeaf(new Command('set')
    .description('Set one whitelisted key for an agent or the default section, atomically')
    .argument('<section>', 'default, claude, opencode or codex')
    .argument('<key>', `one of ${SET_KEYS.join(', ')}`)
    .argument('<value>', 'the value; preset/allow entries are added to, not replaced')
    .action((rawSection: string, key: string, value: string) => {
      const section = sectionArg(rawSection)
      if (section === null) {
        refuse(`${rawSection}: expected default, claude, opencode or codex`)
        return
      }
      if (!(SET_KEYS as readonly string[]).includes(key)) {
        refuse(`unknown key "${key}" for config set; accepted keys are ${SET_KEYS.join(', ')}`)
        return
      }
      const path = userConfigPath(process.env)
      const done = mutate(path, top => applySet(top, section, key, value, path), true)
      if (done) process.stdout.write(`vajra: set ${section} ${displaySafe(key)} ${displaySafe(value)} in ${path}\n`)
    })))

  config.addCommand(strictLeaf(new Command('unset')
    .description('Remove one key (or one list entry when a value is given) for an agent or the default section')
    .argument('<section>', 'default, claude, opencode or codex')
    .argument('<key>', `one of ${UNSET_KEYS.join(', ')}`)
    .argument('[value]', 'for list keys, the entry to remove; omit to remove the whole list')
    .action((rawSection: string, key: string, value: string | undefined) => {
      const section = sectionArg(rawSection)
      if (section === null) {
        refuse(`${rawSection}: expected default, claude, opencode or codex`)
        return
      }
      if (!(UNSET_KEYS as readonly string[]).includes(key)) {
        refuse(`unknown key "${key}" for config unset; accepted keys are ${UNSET_KEYS.join(', ')}`)
        return
      }
      const path = userConfigPath(process.env)
      // A granted path is stored resolved, so compare the resolved spelling too.
      const effectiveValue = value === undefined || !key.startsWith('grants.')
        ? value
        : (() => { try { return validateGrantPath(value, path, `"${key}"`, canonicalUserHome(process.env)) } catch { return value } })()
      const done = mutate(path, top => applyUnset(top, section, key, effectiveValue, path), false)
      if (done) process.stdout.write(`vajra: unset ${section} ${displaySafe(key)}${value === undefined ? '' : ` ${displaySafe(value)}`} in ${path}\n`)
    })))

  return config
}
