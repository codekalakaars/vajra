import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PolicyFileError } from './policy-error.js'
import { assertDirCreatable } from '../activity/log.js'
import { normalizeUserAgent, parseUserConfig, userConfigPath, type UserConfig } from './user-config.js'
import type { HelperMain } from '../delegate/stored.js'
import { parseSettingValue, settingDef, SettingsError, type SettingName, type SettingValue } from '../settings/registry.js'

// Reading and writing the user configuration file: atomic (a private temp file renamed over the target), refused through a
// symlink, and validated with the same loader a session uses before anything replaces the file, so a write can never leave
// a configuration startup would refuse. Shared by `vajra config` and the dashboard's global defaults.

export type SectionName = 'default' | 'claude' | 'opencode' | 'codex'

export function readExistingRaw(path: string): Record<string, unknown> | null {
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

export function storedSectionKey(agents: Record<string, unknown>, section: SectionName): string {
  const found = Object.keys(agents).find(key => normalizeUserAgent(key) === section)
  return found ?? section
}

export function sectionOf(top: Record<string, unknown>, section: SectionName): Record<string, unknown> {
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

export function nested(section: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = section[key]
  if (existing === undefined || typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
    section[key] = {}
    return section[key] as Record<string, unknown>
  }
  return existing as Record<string, unknown>
}

export function parseCandidate(top: Record<string, unknown>, path: string): UserConfig {
  return parseUserConfig(top, path, process.env)
}

export function prune(top: Record<string, unknown>): void {
  const pruneSection = (section: Record<string, unknown>): void => {
    for (const key of ['network', 'env', 'grants', 'overload', 'limits', 'commands']) {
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

export function writeCandidate(path: string, top: Record<string, unknown>): void {
  const dir = dirname(path)
  // A symlinked parent would redirect the atomic write into another directory, so it is refused before anything is created through it.
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new PolicyFileError(`${path}: the configuration directory ${dir} is a symbolic link; refusing to follow it`)
  }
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

// Where each registered setting lives in a section of the file, and how a value is written there. The dashboard and
// `vajra settings` go through this so they write exactly what `vajra config set` would.
export function applyRegistrySetting(top: Record<string, unknown>, section: SectionName, name: SettingName, value: SettingValue): void {
  const target = sectionOf(top, section)
  switch (name) {
    case 'network': nested(target, 'network').mode = value; return
    case 'env': nested(target, 'env').mode = value; return
    case 'git': target.git = value; return
    case 'tracing': target.tracing = value; return
    case 'overloadGuard': nested(target, 'overload').enabled = value; return
    case 'clipboardImages': target.clipboardImages = value; return
  }
}

export function clearRegistrySetting(top: Record<string, unknown>, section: SectionName, name: SettingName): boolean {
  const agents = (top.agents ?? {}) as Record<string, Record<string, unknown>>
  const found = section === 'default' ? (top.default as Record<string, unknown> | undefined) : agents[storedSectionKey(agents, section)]
  if (found === undefined) return false
  const inner = (key: string): Record<string, unknown> | undefined => {
    const value = found[key]
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  }
  const drop = (record: Record<string, unknown> | undefined, key: string): boolean => {
    if (record === undefined || record[key] === undefined) return false
    delete record[key]
    return true
  }
  switch (name) {
    case 'network': return drop(inner('network'), 'mode')
    case 'env': return drop(inner('env'), 'mode')
    case 'git': return drop(found, 'git')
    case 'tracing': return drop(found, 'tracing')
    case 'overloadGuard': return drop(inner('overload'), 'enabled')
    case 'clipboardImages': return drop(found, 'clipboardImages')
  }
}

// Sets (or, with a null value, clears) one registered setting in the default section of the user configuration. Throws PolicyFileError or SettingsError with a message the person can read.
export function setGlobalDefault(name: SettingName, rawValue: unknown, path: string = userConfigPath(process.env), section: SectionName = 'default'): void {
  let value: SettingValue | null = null
  if (rawValue !== null) {
    value = parseSettingValue(name, rawValue)
    const why = settingDef(name).notDefault(value)
    if (why !== null) throw new SettingsError(`${name}: ${why}`)
  }
  const existing = readExistingRaw(path)
  if (existing === null && value === null) throw new PolicyFileError(`${path}: there is no configuration file; nothing to clear`)
  const top: Record<string, unknown> = existing ?? { version: 1 }
  if (top.version === undefined) top.version = 1
  if (value === null) {
    if (!clearRegistrySetting(top, section, name)) throw new PolicyFileError(`${path}: ${name} is not set in the ${section === 'default' ? 'default' : section} section; nothing to clear`)
  } else {
    applyRegistrySetting(top, section, name, value)
  }
  prune(top)
  parseCandidate(top, path)
  writeCandidate(path, top)
}


// The helpers one main agent may use in every project, as the dashboard saves them; null forgets the choice. The whole file is checked by the loader first, so a value a session would refuse is never written.
export function setGlobalHelpers(main: HelperMain, value: Record<string, unknown> | null, path: string = userConfigPath(process.env)): void {
  const top: Record<string, unknown> = readExistingRaw(path) ?? { version: 1 }
  if (top.version === undefined) top.version = 1
  if (value === null) delete sectionOf(top, main).helpers
  else sectionOf(top, main).helpers = value
  prune(top)
  parseCandidate(top, path)
  writeCandidate(path, top)
}
