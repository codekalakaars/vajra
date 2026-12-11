import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { FilePermissions, PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { detectLinkedWorktree, LinkedWorktreeError } from '../view/linked-worktree.js'
import { PolicyFileError, describeValue } from './policy-error.js'
import { parseNetworkPolicy, type NetworkPolicy } from './network-policy.js'
import { parseEnvPolicy, type EnvPolicy } from './env-policy.js'
import { parseOverloadPolicy, type OverloadSettings } from './overload-policy.js'
import { parseLimitsPolicy, type LimitsSettings } from './limits-policy.js'

export { PolicyFileError }

/**
 * `.vajra.json`: what the command may do to each file and folder in the project.
 *
 * It starts from read-only. A path can be given `read`, `write` and `delete`, and
 * a path that is not given a value inherits it from the folder around it.
 *
 *   {
 *     "version": 1,
 *     "default": { "read": true, "write": false, "delete": false },
 *     "paths": {
 *       "src/":        { "write": true },
 *       "secrets/":    { "read": false },
 *       "README.md":   { "write": true }
 *     }
 *   }
 *
 * The kernel (Landlock) can only add rights below a folder, never take them away,
 * and it grants a folder's rights to everything in it. So a rule that would need
 * to take a right away from something inside a folder that has it is refused, and
 * so is a delete rule on a single file, which would also let the command delete
 * the files beside it. Refusing is better than enforcing something other than what
 * the file says.
 */

export const POLICY_FILE = '.vajra.json'

/** The native walker descends this many levels generally, then follows paths to explicit node_modules/target folder rules. */
export const MAX_DEPTH = 8

/** Keep this list in sync with `should_skip_dir` in packages/native/src/permissions.rs. */
export const NOT_WALKED = new Set(['.git', 'node_modules', 'target'])

const TOP_KEYS = new Set(['version', 'default', 'paths', 'git', 'network', 'env', 'overload', 'limits'])
const RIGHT_KEYS = new Set(['read', 'write', 'delete', 'create'])

export interface ProjectPolicy {
  /** Git metadata is read-only by default; commit mode grants the project's own git directory. */
  git: 'read-only' | 'commit'
  /**
   * The rights as the file states them. `create` is not in here: it has no Landlock form, so it is the list below.
   */
  config: PermissionsConfig
  /**
   * Folders where the command may make new files and folders but change nothing that exists: a key ending in `/`,
   * and `''` for the project root. Landlock cannot grant that for one level, so `kernel` grants more and the view
   * (`view/plan.ts`) pins every existing name read-only; neither is enough alone.
   */
  create: string[]
  /**
   * The rights handed to Landlock: `config`, with write added where `create` is, and delete too where that is safe
   * (`createMayRemove`). Read denial for paths hidden by the view is omitted.
   */
  kernel: PermissionsConfig
  /** One line per path, for the summary before the command starts. */
  lines: string[]
  /** Whether a `.vajra.json` was found. */
  fromFile: boolean
  /** The policy as a `.vajra.json` would hold it: the file, with the command-line rules added. */
  json: string
  /** Whether any command-line rule was added, so the file does not already say all of it. */
  changed: boolean
  /**
   * The validated `network` key. In `restricted` mode the shell starts the egress
   * proxy from `effective` and runs in a private network namespace; `open` keeps the
   * shared host network.
   */
  network: NetworkPolicy
  /** True when the policy wrote a `network` key itself; false means the built-in default applies, which the launch decides. */
  networkExplicit: boolean
  /**
   * The validated `env` key. Absent means passthrough, exactly as before this key
   * existed, except that `deny` in a file and the secret-looking warning apply.
   */
  env: EnvPolicy
  /**
   * The validated `overload` key, as this file states it (before the user
   * configuration's floor is applied at launch): the session's own memory/CPU
   * limits and grace, in the same shape as the user configuration's. Absent
   * fields mean the defaults; the launch resolution applies the floor.
   */
  overload: OverloadSettings
  /** True when the policy wrote an `overload` key itself. */
  overloadExplicit: boolean
  /**
   * The validated `limits` key, as this file states it (before the user
   * configuration's floor is applied at launch): the session's disk growth
   * cap and process limit, in the same shape as the user configuration's.
   * Absent fields mean the built-in default (disk) or no limit (processes);
   * the launch resolution applies the floor.
   */
  limits: LimitsSettings
  /** True when the policy wrote a `limits` key itself. */
  limitsExplicit: boolean
}

/**
 * Rules given on the command line for one run. A path is project-relative, or an
 * absolute path inside the project; a folder ends in `/`.
 */
export interface PolicyChanges {
  write?: readonly string[]
  delete?: readonly string[]
  denyRead?: readonly string[]
}

type Rights = { read?: boolean; write?: boolean; delete?: boolean; create?: boolean }

const START: FilePermissions = { read: true, write: false, edit: false, delete: false }

/**
 * Load the project's policy: the file if there is one, else the read-only default,
 * with any command-line rules added on top. Throws PolicyFileError.
 */
export function loadProjectPolicy(projectDir: string, changes: PolicyChanges = {}, absent: ReadonlySet<string> = new Set(), policyOverride?: unknown): ProjectPolicy {
  const file = join(projectDir, POLICY_FILE)
  const fromFile = existsSync(file)
  const top = policyOverride === undefined ? (fromFile ? readPolicyFile(file) : { version: 1 }) : object(policyOverride, POLICY_FILE, TOP_KEYS)
  const network = parseNetworkPolicy(top.network)
  const env = parseEnvPolicy(top.env)
  const overload = parseOverloadPolicy(top.overload, POLICY_FILE, '"overload"')
  const limits = parseLimitsPolicy(top.limits, POLICY_FILE, '"limits"')
  const projectReal = realpathSync(projectDir)

  const paths: Record<string, unknown> = {}
  const existing = top.paths === undefined ? {} : plainObject(top.paths, '"paths"')
  for (const [key, value] of Object.entries(existing)) paths[key] = { ...plainObject(value, `"${key}"`) }

  let changed = false
  const add = (given: readonly string[] | undefined, right: keyof Rights, value: boolean): void => {
    for (const raw of given ?? []) {
      const key = fromCommandLine(raw, projectReal)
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
  // In the vajra shell the view removes read:false paths (and hidden folders with
  // their contents) before the command starts. Landlock is additive, so narrowing
  // READ_FILE for one hidden path would withhold it from every directory rule and
  // make files created during this session unreadable. The view enforces these
  // paths; retain every other right on the kernel entry, including delete.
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
      // A linked worktree: the pointer file itself stays read-only and no `.git/` kernel rule is
      // added. The writable pieces (this worktree's admin directory and the named common-dir
      // pieces) are granted by the guard policy instead, exactly as its read-only pieces are.
      // detectLinkedWorktree is the one validation, so a malicious pointer refuses here with
      // the same message the read-only path gives, before anything is granted.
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
  return { git, config, create, kernel, lines, fromFile, json, changed, network, networkExplicit: top.network !== undefined, env, overload, overloadExplicit: top.overload !== undefined, limits, limitsExplicit: top.limits !== undefined }
}

/**
 * Rebuild the file the way the control page saves it. The key order follows the
 * file so `network` (and anything else that is passed through) stays where the
 * developer wrote it; `JSON.stringify` of a parsed object would otherwise be the
 * only ordering, and rebuilding only the known file-rights keys would drop it.
 */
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
    } else if (key === 'paths') {
      out.paths = paths
    }
  }
  if (!('version' in out)) out.version = 1
  if (!('paths' in out)) out.paths = paths
  return JSON.stringify(out, null, 2) + '\n'
}

function readPolicyFile(file: string): Record<string, unknown> {
  // A policy is a small hand-written file; refusing an oversized one before
  // reading it whole stops a cloned repo from making startup allocate
  // unbounded memory on a file the developer has not reviewed yet.
  if (statSync(file).size > 1024 * 1024) {
    throw new PolicyFileError(`${POLICY_FILE} is larger than 1 MiB; refusing to read a policy that size`)
  }
  return parsePolicyText(readFileSync(file, 'utf-8'))
}

/**
 * The policy object a file's text holds, checked at the top level like the loader does. The launch reads the file's
 * bytes once (to hash them for the developer's consent, see `project-trust.ts`) and parses those same bytes, so what is
 * judged and what is used cannot differ.
 */
export function parsePolicyText(text: string): Record<string, unknown> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new PolicyFileError(`${POLICY_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  return object(raw, POLICY_FILE, TOP_KEYS)
}

/** A command-line path as the key the file uses: project-relative, `/` for a folder. */
function fromCommandLine(given: string, projectReal: string): string {
  if (given.trim() === '') throw new PolicyFileError('a path given on the command line cannot be empty')
  if (!isAbsolute(given)) return given
  const rel = relative(projectReal, resolve(given))
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new PolicyFileError(`${given}: not a path inside the project ${projectReal}`)
  }
  return given.endsWith('/') ? `${rel}/` : rel
}

/** Check the rules and work out what each path may do. Throws PolicyFileError. */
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

  // Resolve shallow paths first, so each rule inherits from the folder around it.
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

    // Create is not inherited: it is for the names directly in that one folder. Write already includes it.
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
  // Beneath a create folder whose grant includes removal, Landlock gives that removal to everything below it anyway
  // (its rights add up), and what keeps the names that existed at launch is the view's read-only mounts. Saying so in
  // each rule beneath changes nothing that is enforced; leaving it out made every such rule look narrower than the
  // folder above, and the sandbox warned about a narrowing that cannot happen.
  const removable = [...(kernelRoot.delete && createRoot === true ? [''] : []), ...create.filter(key => key !== '' && kernelFiles[key]?.delete === true && files[key]?.delete !== true)]
  for (const [key, perms] of Object.entries(kernelFiles)) {
    if (perms.delete || !removable.some(folder => key !== folder && key.startsWith(folder))) continue
    kernelFiles[key] = { ...perms, delete: true }
  }
  const kernel: PermissionsConfig = { version: 1, default: kernelRoot, files: kernelFiles }
  return { config, create, kernel, lines }
}

/**
 * Whether a create folder may also remove and rename names in the kernel's grant, so a new file can be saved the way
 * editors and agents save (write a temporary file, rename it over the name). That is safe only because the view pins
 * every name that existed at launch as its own read-only mount: the kernel refuses to unlink or rename over a mount
 * point, and everything inside an existing folder is on a read-only mount. So only names made in this session can go.
 *
 * Two things the mounts cannot cover turn it off. Landlock rights add up, so delete here reaches every folder beneath;
 * a writable folder rule beneath that was given no delete would lose its protection. And a link that existed at launch
 * is not a mount (a link cannot be bind-mounted over), so it would become removable.
 */
function createMayRemove(projectReal: string, key: string, resolved: ReadonlyMap<string, FilePermissions>, create: readonly string[]): boolean {
  for (const [other, perms] of resolved) {
    if (other === key || !other.endsWith('/') || !other.startsWith(key)) continue
    if (perms.write && !perms.delete) return false
  }
  // The right reaches every create folder beneath this one too (it is a writable mount of its own), so a link held by
  // any of them counts, not only one directly in this folder. A nested create folder that is absent has nothing in it.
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

/** The rights of the nearest folder rule above `key`, if there is one. */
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
        throw new PolicyFileError(`${POLICY_FILE}: rules for ".git" and anything inside it are refused; use the top-level "git" setting`)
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
    // Inside the view, a path with `read: false` is gone on purpose. The outer process checked that it existed.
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

/** A JSON object with only the allowed keys. `hidden` gets its own explanation. */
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
