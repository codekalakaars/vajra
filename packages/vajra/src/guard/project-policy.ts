import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { FilePermissions, PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { detectLinkedWorktree, LinkedWorktreeError } from '../view/linked-worktree.js'
import { PolicyFileError, describeValue } from './policy-error.js'
import { parseNetworkPolicy, type NetworkPolicy } from './network-policy.js'
import { parseEnvPolicy, type EnvPolicy } from './env-policy.js'
import { parseOverloadPolicy, type OverloadSettings } from './overload-policy.js'
import { parseCommandsPolicy, type CommandsPolicy } from './command-policy.js'
import { parseLimitsPolicy, type LimitsSettings } from './limits-policy.js'

export { PolicyFileError }

// Landlock can only add rights below a folder, never take them away, so a rule needing revocation inside a granted folder is refused.
// A delete rule on a single file is refused too: it would also let the command delete the files beside it.

export const POLICY_FILE = '.vajra.json'

export const MAX_DEPTH = 8

export const NOT_WALKED = new Set(['.git', 'node_modules', 'target'])

const TOP_KEYS = new Set(['version', 'default', 'paths', 'git', 'network', 'env', 'overload', 'limits', 'commands'])
const RIGHT_KEYS = new Set(['read', 'write', 'delete', 'create'])

export interface ProjectPolicy {
  git: 'read-only' | 'commit'
  config: PermissionsConfig
  // Landlock cannot grant create for one level only, so the kernel grants more and the view pins every existing name read-only; neither alone is enough.
  create: string[]
  kernel: PermissionsConfig
  lines: string[]
  fromFile: boolean
  json: string
  changed: boolean
  network: NetworkPolicy
  networkExplicit: boolean
  env: EnvPolicy
  overload: OverloadSettings
  overloadExplicit: boolean
  limits: LimitsSettings
  limitsExplicit: boolean
  commands: CommandsPolicy
}

export interface PolicyChanges {
  write?: readonly string[]
  delete?: readonly string[]
  denyRead?: readonly string[]
}

type Rights = { read?: boolean; write?: boolean; delete?: boolean; create?: boolean }

const START: FilePermissions = { read: true, write: false, edit: false, delete: false }

export function loadProjectPolicy(projectDir: string, changes: PolicyChanges = {}, absent: ReadonlySet<string> = new Set(), policyOverride?: unknown): ProjectPolicy {
  const file = join(projectDir, POLICY_FILE)
  // A handed-in policy is the whole policy: the file beside it is neither read nor probed, so its presence can never change what a session reports about where its rules came from.
  const fromFile = policyOverride === undefined && existsSync(file)
  const top = policyOverride === undefined ? (fromFile ? readPolicyFile(file) : { version: 1 }) : object(policyOverride, POLICY_FILE, TOP_KEYS)
  const network = parseNetworkPolicy(top.network)
  const env = parseEnvPolicy(top.env)
  const overload = parseOverloadPolicy(top.overload, POLICY_FILE, '"overload"')
  const limits = parseLimitsPolicy(top.limits, POLICY_FILE, '"limits"')
  const commands = parseCommandsPolicy(top.commands, POLICY_FILE, '"commands"')
  const projectReal = realpathSync(projectDir)

  const paths: Record<string, unknown> = {}
  const existing = top.paths === undefined ? {} : plainObject(top.paths, '"paths"')
  for (const [key, value] of Object.entries(existing)) paths[usable(key)] = { ...plainObject(value, `"${key}"`) }

  let changed = false
  const add = (given: readonly string[] | undefined, right: keyof Rights, value: boolean): void => {
    for (const raw of given ?? []) {
      const key = usable(fromCommandLine(raw, projectReal))
      paths[key] = { ...((paths[key] ?? {}) as Record<string, unknown>), [right]: value }
      changed = true
    }
  }
  add(changes.write, 'write', true)
  add(changes.delete, 'delete', true)
  add(changes.denyRead, 'read', false)

  const git = top.git ?? 'read-only'
  if (git !== 'read-only' && git !== 'commit') throw new PolicyFileError(`${POLICY_FILE}: "git" must be "read-only" or "commit", not ${describeValue(git)}`)
  const { config, create, kernel, lines } = resolvePolicy(projectReal, { ...top, paths }, absent)
  // The view removes read:false paths before start; Landlock is additive, so narrowing READ_FILE on the kernel entry would withhold it from directory rules and make session-created files unreadable — retain read on the kernel entry.
  for (const [key, permissions] of Object.entries(kernel.files)) {
    const rel = key.replace(/\/$/, '')
    if (permissions.read === false && [...absent].some(hidden => rel === hidden || rel.startsWith(`${hidden}/`))) {
      kernel.files[key] = { ...permissions, read: true }
    }
  }
  if (git === 'commit') {
    const gitPath = join(projectReal, '.git')
    let info
    try { info = lstatSync(gitPath) } catch { throw new PolicyFileError(`${POLICY_FILE}: git commit mode needs the project's .git to be a real directory`) }
    if (info.isSymbolicLink()) {
      throw new PolicyFileError(`${POLICY_FILE}: git commit mode does not support .git as a symlink; the git directory for commit mode must be a real directory inside the project or a validated linked worktree pointer file`)
    }
    if (info.isDirectory()) {
      if (realpathSync(gitPath) !== gitPath) {
        throw new PolicyFileError(`${POLICY_FILE}: git commit mode does not support .git as a symlink; the git directory for commit mode must be a real directory inside the project or a validated linked worktree pointer file`)
      }
      kernel.files['.git/'] = { read: true, write: true, edit: true, delete: true }
      lines.push('.git/: read and write (commit mode; protected settings stay read-only)')
    } else if (info.isFile()) {
      try {
        detectLinkedWorktree(projectReal)
      } catch (error) {
        if (error instanceof LinkedWorktreeError) {
          throw new PolicyFileError(`${POLICY_FILE}: git commit mode needs a validated linked worktree when .git is a pointer file: ${error.message}`)
        }
        throw error
      }
      lines.push('linked worktree git: read and write on this worktree\'s admin directory and the common objects/refs/logs pieces (commit mode; config, hooks and pointers stay read-only)')
    } else {
      throw new PolicyFileError(`${POLICY_FILE}: git commit mode needs the project's .git to be a real directory or a validated linked worktree pointer file`)
    }
  }
  const json = policyJson(top, paths, git)
  return { git, config, create, kernel, lines, fromFile, json, changed, network, networkExplicit: top.network !== undefined, env, overload, overloadExplicit: top.overload !== undefined, limits, limitsExplicit: top.limits !== undefined, commands }
}

function policyJson(top: Record<string, unknown>, paths: Record<string, unknown>, git: 'read-only' | 'commit'): string {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(top)) {
    if (key === 'version') out.version = 1
    else if (key === 'default') {
      if (top.default !== undefined) out.default = top.default
    } else if (key === 'git') {
      if (git !== 'read-only') out.git = git
    } else if (key === 'network') {
      if (top.network !== undefined) out.network = top.network
    } else if (key === 'env') {
      if (top.env !== undefined) out.env = top.env
    } else if (key === 'overload') {
      if (top.overload !== undefined) out.overload = top.overload
    } else if (key === 'limits') {
      if (top.limits !== undefined) out.limits = top.limits
    } else if (key === 'commands') {
      if (top.commands !== undefined) out.commands = top.commands
    } else if (key === 'paths') {
      out.paths = paths
    }
  }
  if (!('version' in out)) out.version = 1
  if (!('paths' in out)) out.paths = paths
  return JSON.stringify(out, null, 2) + '\n'
}

function readPolicyFile(file: string): Record<string, unknown> {
  if (statSync(file).size > 1024 * 1024) {
    throw new PolicyFileError(`${POLICY_FILE} is larger than 1 MiB; refusing to read a policy that size`)
  }
  return parsePolicyText(readFileSync(file, 'utf-8'))
}

export function parsePolicyText(text: string): Record<string, unknown> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new PolicyFileError(`${POLICY_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  return object(raw, POLICY_FILE, TOP_KEYS)
}

// JavaScript gives this one name a meaning of its own, so a rule stored under it would be lost without a word.
function usable(key: string): string {
  if (key.replace(/^(\.\/)+/, '') === '__proto__') throw new PolicyFileError(`${POLICY_FILE}: a file called "__proto__" at the top of a project cannot have a rule. Rename it, or move it into a folder`)
  return key
}

function fromCommandLine(given: string, projectReal: string): string {
  if (given.trim() === '') throw new PolicyFileError('a path given on the command line cannot be empty')
  if (resolve(projectReal, given) === projectReal) throw new PolicyFileError(`${given}: a right for the whole project cannot be given. Name the folders and files that need it, for example src/`)
  if (!isAbsolute(given)) return given
  const rel = relative(projectReal, resolve(given))
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new PolicyFileError(`${given}: not a path inside the project ${projectReal}`)
  }
  return given.endsWith('/') ? `${rel}/` : rel
}

function resolvePolicy(projectReal: string, top: Record<string, unknown>, absent: ReadonlySet<string>): { config: PermissionsConfig; create: string[]; kernel: PermissionsConfig; lines: string[] } {
  if (top.version !== 1) throw new PolicyFileError(`${POLICY_FILE}: "version" must be 1, not ${describeValue(top.version)}`)

  const defaults = rights(top.default ?? {}, 'default')
  if (defaults.write === true) {
    throw new PolicyFileError(`${POLICY_FILE}: default "write" must be false. The policy file has to stay read-only, and that needs the root to deny write; give write to the folders and files that need it`)
  }
  if (defaults.delete === true) {
    throw new PolicyFileError(`${POLICY_FILE}: default "delete" must be false. The policy file has to stay undeletable, and that needs the root to deny delete; give delete to the folders that need it`)
  }
  const { create: createRoot, ...rootRights } = defaults
  const root: FilePermissions = { ...START, ...rootRights, edit: false }
  const create: string[] = createRoot === true ? [''] : []

  const rules = new Map<string, { isDir: boolean; given: Rights }>()
  const paths = top.paths === undefined ? {} : plainObject(top.paths, '"paths"')
  for (const [raw, value] of Object.entries(paths)) {
    const { key, isDir } = normalizeKey(raw, projectReal, absent)
    if (rules.has(key)) throw new PolicyFileError(`${POLICY_FILE}: "${raw}" names a path that is already in the file`)
    rules.set(key, { isDir, given: rights(value, `"${raw}"`) })
  }

  const resolved = new Map<string, FilePermissions>()
  const lines: string[] = [`default: ${describe(root)}${createRoot === true ? ' (and create)' : ''}`]
  const ordered = [...rules.keys()].sort((a, b) => depth(a) - depth(b))
  for (const key of ordered) {
    const rule = rules.get(key) as { isDir: boolean; given: Rights }
    const parent = nearest(key, resolved) ?? { name: 'the project', perms: root }
    const skippedFolder = key.endsWith('/') && ['node_modules', 'target'].includes(key.slice(0, -1).split('/').at(-1) ?? '')
    if (skippedFolder && rule.given.create !== undefined) {
      throw new PolicyFileError(`${POLICY_FILE}: "create" is not supported on "${key}"; use "write" for a writable folder rule`)
    }
    if (rule.given.create !== undefined && !rule.isDir) {
      throw new PolicyFileError(`${POLICY_FILE}: "${key}" is a file, and "create" is for folders. Use "write" to let the command change it`)
    }
    const perms: FilePermissions = {
      read: rule.given.read ?? parent.perms.read,
      write: rule.given.write ?? parent.perms.write,
      edit: false,
      delete: rule.given.delete ?? parent.perms.delete,
    }
    perms.edit = perms.write

    if (parent.perms.write && !perms.write) {
      throw new PolicyFileError(`${POLICY_FILE}: "${key}" cannot lose write inside ${parent.name}, which allows it. Give write to the paths that need it instead`)
    }
    if (parent.perms.delete && !perms.delete) {
      throw new PolicyFileError(`${POLICY_FILE}: "${key}" cannot be kept from delete inside ${parent.name}, which allows it. Give delete to the paths that need it instead`)
    }
    if (!rule.isDir && perms.delete && !parent.perms.delete) {
      throw new PolicyFileError(`${POLICY_FILE}: "${key}" cannot have delete on its own. Removing one file needs delete on its folder, which would also let the command remove every file beside it. Put delete on the folder instead`)
    }

    const creates = rule.given.create === true && !perms.write
    if (creates && !perms.read) {
      throw new PolicyFileError(`${POLICY_FILE}: "${key}" has "create" and no "read". A folder that is not read is gone from the shell, so there is nothing to create in`)
    }
    if (creates) create.push(key)

    resolved.set(key, perms)
    lines.push(`${key}: ${describe(perms)}${creates ? ', create' : ''}`)
  }

  const files: Record<string, FilePermissions> = {}
  for (const [key, perms] of resolved) files[key] = perms
  const config: PermissionsConfig = { version: 1, default: root, files }
  const kernelFiles: Record<string, FilePermissions> = { ...files }
  for (const key of create) {
    if (key === '') continue
    const perms = files[key] as FilePermissions
    kernelFiles[key] = { ...perms, write: true, edit: true, delete: perms.delete || createMayRemove(projectReal, key, resolved, create) }
  }
  const kernelRoot = createRoot === true ? { ...root, write: true, edit: true, delete: createMayRemove(projectReal, '', resolved, create) } : root
  const removable = [...(kernelRoot.delete && createRoot === true ? [''] : []), ...create.filter(key => key !== '' && kernelFiles[key]?.delete === true && files[key]?.delete !== true)]
  for (const [key, perms] of Object.entries(kernelFiles)) {
    if (perms.delete || !removable.some(folder => key !== folder && key.startsWith(folder))) continue
    kernelFiles[key] = { ...perms, delete: true }
  }
  const kernel: PermissionsConfig = { version: 1, default: kernelRoot, files: kernelFiles }
  return { config, create, kernel, lines }
}

// Safe only because the view pins every launch-existing name on its own read-only mount (the kernel refuses to unlink or rename over a mount point), so only session-made names can go.
// Off when additive delete would reach a writable folder below given no delete, or when a launch-existing link (not a mount) would become removable.
function createMayRemove(projectReal: string, key: string, resolved: ReadonlyMap<string, FilePermissions>, create: readonly string[]): boolean {
  for (const [other, perms] of resolved) {
    if (other === key || !other.endsWith('/') || !other.startsWith(key)) continue
    if (perms.write && !perms.delete) return false
  }
  for (const folder of create) {
    if (!folder.startsWith(key)) continue
    let entries
    try {
      entries = readdirSync(join(projectReal, folder), { withFileTypes: true })
    } catch {
      if (folder === key) return false
      continue
    }
    if (entries.some(entry => entry.isSymbolicLink())) return false
  }
  return true
}

function nearest(key: string, resolved: Map<string, FilePermissions>): { name: string; perms: FilePermissions } | null {
  let best: string | null = null
  for (const candidate of resolved.keys()) {
    if (!candidate.endsWith('/') || candidate === key || !key.startsWith(candidate)) continue
    if (best === null || candidate.length > best.length) best = candidate
  }
  return best === null ? null : { name: best, perms: resolved.get(best) as FilePermissions }
}

function depth(key: string): number {
  return key.replace(/\/$/, '').split('/').length
}

function normalizeKey(raw: string, projectReal: string, absent: ReadonlySet<string>): { key: string; isDir: boolean } {
  if (raw.trim() === '') throw new PolicyFileError(`${POLICY_FILE}: a path cannot be empty`)
  if (raw.startsWith('/')) throw new PolicyFileError(`${POLICY_FILE}: "${raw}" must be relative to the project`)
  if (raw.includes('\\')) throw new PolicyFileError(`${POLICY_FILE}: "${raw}" must use / as the separator`)

  const wantsDir = raw.endsWith('/')
  const body = raw.replace(/\/+$/, '').replace(/^\.\//, '')
  const parts = body.split('/')
  if (body === '' || parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new PolicyFileError(`${POLICY_FILE}: "${raw}" is not a path inside the project. The project as a whole is set by "default"`)
  }
  const skippedFolderRule = wantsDir && ['node_modules', 'target'].includes(parts.at(-1) ?? '')
  if (parts.length > MAX_DEPTH && !skippedFolderRule) {
    throw new PolicyFileError(`${POLICY_FILE}: "${raw}" is more than ${MAX_DEPTH} folders deep, which the sandbox does not reach`)
  }
  const skippedIndex = parts.findIndex(part => NOT_WALKED.has(part))
  if (skippedIndex >= 0) {
    const skipped = parts[skippedIndex] as string
    const isSkippedFolderRule = wantsDir && skippedIndex === parts.length - 1 && skipped !== '.git'
    if (!isSkippedFolderRule) {
      if (skipped === '.git') {
        throw new PolicyFileError(`${POLICY_FILE}: rules for ".git" and anything inside it are refused; use the top-level "git" setting ("git": "commit", trusted with vajra trust, or the dashboard's Git mode)`)
      }
      throw new PolicyFileError(`${POLICY_FILE}: a rule may name the ${skipped}/ folder itself, with a trailing slash, but not a path inside it or a file named ${skipped}`)
    }
  }
  if (body === POLICY_FILE) {
    throw new PolicyFileError(`${POLICY_FILE}: the policy file cannot have rules of its own. It stays read-only and undeletable through "default"`)
  }

  const full = join(projectReal, body)
  let stat
  try {
    stat = statSync(full)
  } catch {
    if (absent.has(body)) return { key: wantsDir ? `${body}/` : body, isDir: wantsDir }
    throw new PolicyFileError(`${POLICY_FILE}: "${raw}" does not exist in the project. Rules apply to paths that exist when the command starts`)
  }
  if (realpathSync(full) !== full) {
    throw new PolicyFileError(`${POLICY_FILE}: "${raw}" is a symbolic link. Name the file it points to, inside the project`)
  }
  if (stat.isDirectory() !== wantsDir) {
    throw new PolicyFileError(stat.isDirectory()
      ? `${POLICY_FILE}: "${raw}" is a folder; write it with a trailing slash`
      : `${POLICY_FILE}: "${raw}" is a file; remove the trailing slash`)
  }
  return { key: wantsDir ? `${body}/` : body, isDir: stat.isDirectory() }
}

function rights(value: unknown, where: string): Rights {
  const given = object(value, where, RIGHT_KEYS)
  const out: Rights = {}
  for (const [name, flag] of Object.entries(given)) {
    if (typeof flag !== 'boolean') throw new PolicyFileError(`${POLICY_FILE}: ${where} "${name}" must be true or false, not ${describeValue(flag)}`)
    out[name as keyof Rights] = flag
  }
  return out
}

function plainObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PolicyFileError(`${POLICY_FILE}: ${where} must be an object`)
  }
  return value as Record<string, unknown>
}

function object(value: unknown, where: string, allowed: Set<string>): Record<string, unknown> {
  const record = plainObject(value, where)
  for (const key of Object.keys(record)) {
    if (key === 'hidden') {
      throw new PolicyFileError(`${POLICY_FILE}: "hidden" is not supported. The kernel can stop a path being read, but it cannot hide the name from a folder listing, so the name would still show. Use "read": false`)
    }
    if (!allowed.has(key)) throw new PolicyFileError(`${POLICY_FILE}: unknown key "${key}" in ${where}`)
  }
  return record
}

function describe(perms: Pick<FilePermissions, 'read' | 'write' | 'delete'>): string {
  const words = (['read', 'write', 'delete'] as const).filter(name => perms[name] === true)
  return words.length === 0 ? 'none' : words.join(', ')
}
