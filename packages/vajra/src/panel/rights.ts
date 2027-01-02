import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { loadProjectPolicy, MAX_DEPTH, NOT_WALKED, POLICY_FILE, PolicyFileError, type ProjectPolicy } from '../guard/project-policy.js'
import { detectProject } from '../cli/init-proposal.js'
import { planView, ViewPolicyError } from '../view/plan.js'
import { checkPolicyFile, replacePolicyFile } from '../guard/policy-trust.js'
import { recordPolicyHistory, removePolicyHistoryEntry } from '../guard/policy-history.js'

export interface Rights {
  read: boolean
  write: boolean
  delete: boolean
  create: boolean
}

export type CreateSet = ReadonlySet<string>

export type Source = 'rule' | 'inherited' | 'default'

export interface Entry {
  name: string
  path: string
  isDir: boolean
  rights: Rights
  source: Source
  locked: string | null
  createLocked: string | null
  expandable: boolean
}

export class RightsError extends Error {}

const pick = (value: { read: boolean; write: boolean; delete: boolean }, create = false): Rights => ({ read: value.read, write: value.write, delete: value.delete, create })

export function inheritedRights(config: PermissionsConfig, rel: string): { rights: Rights; source: Source } {
  const parts = rel.split('/')
  for (let length = parts.length - 1; length >= 1; length--) {
    const own = config.files?.[`${parts.slice(0, length).join('/')}/`]
    if (own) return { rights: pick(own), source: 'inherited' }
  }
  return { rights: pick(config.default), source: 'default' }
}

export function rightsFor(config: PermissionsConfig, rel: string, isDir: boolean, create: CreateSet = new Set()): { rights: Rights; source: Source } {
  const key = isDir ? `${rel}/` : rel
  const own = config.files?.[key]
  if (!own) return inheritedRights(config, rel)
  return { rights: pick(own, create.has(key)), source: 'rule' }
}

export function withRights(paths: Record<string, unknown>, config: PermissionsConfig, rel: string, isDir: boolean, desired: Rights): Record<string, unknown> {
  if (!isDir && desired.delete) throw new RightsError('delete cannot be given to a single file: removing a file needs delete on its folder, which would also remove the files beside it')
  const inherited = inheritedRights(config, rel).rights
  const rule: Partial<Rights> = {}
  for (const right of ['read', 'write', 'delete'] as const) if (desired[right] !== inherited[right]) rule[right] = desired[right]
  if (!isDir && desired.create) throw new RightsError('create is for folders; to let the command change a file, give the file write')
  if (isDir && desired.create && !desired.write) rule.create = true
  const key = isDir ? `${rel}/` : rel
  const next = { ...paths }
  if (Object.keys(rule).length === 0) delete next[key]
  else next[key] = rule
  return next
}

export function cleanRelative(raw: unknown): string {
  if (typeof raw !== 'string') throw new RightsError('path must be a string')
  if (raw === '') return ''
  if (raw.includes('\0') || raw.startsWith('/') || raw.includes('\\')) throw new RightsError(`${JSON.stringify(raw)} is not a path inside the project`)
  const parts = raw.replace(/\/$/, '').split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new RightsError(`${JSON.stringify(raw)} is not a path inside the project`)
  const rel = parts.join('/')
  if (rel === '__proto__') throw new RightsError('a file called "__proto__" at the top of a project cannot have rights of its own. Rename it, or move it into a folder')
  return rel
}

const depth = (rel: string): number => (rel === '' ? 0 : rel.split('/').length)

export function listFolder(projectRoot: string, rel: string, config: PermissionsConfig, create: CreateSet = new Set()): Entry[] {
  const folder = rel === '' ? projectRoot : join(projectRoot, rel)
  if (lstatSync(folder).isSymbolicLink() || !lstatSync(folder).isDirectory()) throw new RightsError(`${rel} is not a folder`)
  const entries: Entry[] = []
  for (const name of readdirSync(folder)) {
    const path = rel === '' ? name : `${rel}/${name}`
    const info = lstatSync(join(projectRoot, path))
    const isDir = info.isDirectory()
    const { rights, source } = rightsFor(config, path, isDir, create)
    let locked: string | null = null
    let createLocked: string | null = null
    const isSkippedFolder = isDir && ['node_modules', 'target'].includes(name) && !path.split('/').slice(0, -1).some(part => NOT_WALKED.has(part))
    const hasSkippedDescendantRule = Object.keys(config.files ?? {}).some(key =>
      key.endsWith('/') && ['node_modules', 'target'].includes(key.slice(0, -1).split('/').at(-1) ?? '') && key.startsWith(`${path}/`),
    )
    if (name === POLICY_FILE && rel === '') locked = 'the policy file is always read-only for the shell'
    else if (info.isSymbolicLink()) locked = 'a symbolic link cannot have a rule; change the file it points to'
    else if (path.split('/').includes('.git')) locked = 'Git paths stay read-only in path rules; use the Git access setting'
    else if (path.split('/').some(part => NOT_WALKED.has(part)) && !(isDir && NOT_WALKED.has(name) && !path.split('/').slice(0, -1).some(part => NOT_WALKED.has(part)))) {
      const skipped = path.split('/').find(part => NOT_WALKED.has(part)) as string
      locked = `inside ${skipped}/; only the folder itself can have a rule, so its contents inherit the same rights`
    }
    else if (depth(path) > MAX_DEPTH && !isSkippedFolder) {
      locked = hasSkippedDescendantRule
        ? `deeper than ${MAX_DEPTH} folders; rights are locked, but this folder can be expanded to reach its dependency-folder rule`
        : `deeper than ${MAX_DEPTH} folders, which the sandbox does not reach`
    }
    if (isSkippedFolder) {
      createLocked = 'create is not supported here; use write to allow changes throughout the folder'
    }
    entries.push({
      name,
      path,
      isDir,
      rights,
      source,
      locked,
      createLocked,
      expandable: isDir && !path.split('/').includes('.git') && (depth(path) <= MAX_DEPTH || isSkippedFolder || hasSkippedDescendantRule),
    })
  }
  return entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
}

// Both caps keep one search cheap enough for the dashboard to repeat on every poll of a large project.
export const FIND_MAX_MATCHES = 200
export const FIND_MAX_SCANNED = 50_000
export const FIND_MAX_QUERY = 200

export interface FindResult {
  matches: { path: string; isDir: boolean }[]
  // Every folder above a match, listed as the tree lists it, so the dashboard can open the path to
  // each match and edit it in place without one request per folder.
  folders: Record<string, Entry[]>
  truncated: boolean
}

// Finding a file or folder by name without opening every folder by hand. The walk sees the project as
// the tree does: breadth first so shallow matches come first, never through a symbolic link, never into
// .git or a dependency folder (their contents only inherit the folder's rights and can number in the
// hundreds of thousands), and no deeper than the tree can open. Text with a slash matches the whole
// relative path; otherwise only the name, so "src" finds the src folders rather than everything in them.
export function findInProject(projectRoot: string, rawQuery: unknown, config: PermissionsConfig, create: CreateSet = new Set()): FindResult {
  if (typeof rawQuery !== 'string') throw new RightsError('search text must be a string')
  const query = rawQuery.trim().toLowerCase()
  if (query === '' || query.length > FIND_MAX_QUERY || query.includes('\0')) throw new RightsError(`search text must be 1 to ${FIND_MAX_QUERY} characters`)
  const byPath = query.includes('/')
  const matches: { path: string; isDir: boolean }[] = []
  const queue = ['']
  let scanned = 0
  let truncated = false
  for (let next = 0; next < queue.length && !truncated; next += 1) {
    const rel = queue[next] as string
    let dirents
    try {
      dirents = readdirSync(rel === '' ? projectRoot : join(projectRoot, rel), { withFileTypes: true })
    } catch {
      // A folder removed or made unreadable mid-walk is skipped; the search answers for the rest.
      continue
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      scanned += 1
      if (scanned > FIND_MAX_SCANNED) { truncated = true; break }
      const path = rel === '' ? dirent.name : `${rel}/${dirent.name}`
      // A Dirent describes the link itself, so a symbolic link to a folder is never walked.
      const isDir = dirent.isDirectory()
      if ((byPath ? path : dirent.name).toLowerCase().includes(query)) {
        if (matches.length >= FIND_MAX_MATCHES) { truncated = true; break }
        matches.push({ path, isDir })
      }
      if (isDir && !NOT_WALKED.has(dirent.name) && depth(path) <= MAX_DEPTH) queue.push(path)
    }
  }
  // No prototype, so a folder named __proto__ is just another key.
  const folders: Record<string, Entry[]> = Object.create(null)
  for (const match of matches) {
    const parts = match.path.split('/')
    for (let end = 1; end < parts.length; end += 1) {
      const folder = parts.slice(0, end).join('/')
      if (!(folder in folders)) folders[folder] = listFolder(projectRoot, folder, config, create)
    }
  }
  return { matches, folders, truncated }
}

// The panel must start from the policy a session is actually running (balanced), not the file loader's read-only default, or its first edit would write a file that silently drops the balanced rights and env filtering at the restart.
export type PanelPreset = 'balanced' | 'review'

let runningNetwork: { mode: string; presets?: string[]; allow?: string[] } | null = null
export function setPanelBaseNetwork(network: { mode: string; presets: readonly string[]; allow: readonly string[] } | null): void {
  runningNetwork = network === null ? null : { mode: network.mode, ...(network.presets.length > 0 ? { presets: [...network.presets] } : {}), ...(network.allow.length > 0 ? { allow: [...network.allow] } : {}) }
}

export function panelBaseNetwork(): Record<string, unknown> | undefined {
  return runningNetwork === null ? undefined : JSON.parse(JSON.stringify(runningNetwork)) as Record<string, unknown>
}

function balancedPolicyObject(projectRoot: string): Record<string, unknown> {
  const policy = JSON.parse(JSON.stringify(detectProject(projectRoot, { agentPresets: [] }).policy)) as Record<string, unknown>
  if (runningNetwork !== null) policy.network = JSON.parse(JSON.stringify(runningNetwork))
  return policy
}

export function checkedPolicyText(projectRoot: string): string | null {
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch {}
  let verdict
  try {
    verdict = checkPolicyFile(real)
  } catch (error) {
    throw new RightsError(error instanceof Error ? error.message : String(error))
  }
  if (verdict.message !== null) process.stderr.write(verdict.message)
  return verdict.text
}

export function readPanelPolicyObject(projectRoot: string, preset: PanelPreset | undefined = undefined): Record<string, unknown> {
  const file = join(projectRoot, POLICY_FILE)
  const judged = checkedPolicyText(projectRoot)
  if (judged !== null) return JSON.parse(judged) as Record<string, unknown>
  if (existsSync(file)) return readPolicyObject(file)
  return presetPolicyObject(projectRoot, preset)
}

export function presetPolicyObject(projectRoot: string, preset: PanelPreset | undefined = undefined): Record<string, unknown> {
  return preset === 'review' ? { version: 1, ...(runningNetwork !== null ? { network: JSON.parse(JSON.stringify(runningNetwork)) } : {}) } : balancedPolicyObject(projectRoot)
}

export function loadPanelPolicy(projectRoot: string, preset: PanelPreset | undefined = undefined): ProjectPolicy {
  const file = join(projectRoot, POLICY_FILE)
  // Judged first, so a policy file the confined command planted is set aside before anything here reads it.
  try { checkedPolicyText(projectRoot) } catch {}
  if (existsSync(file)) {
    let top: Record<string, unknown>
    try { top = readPolicyObject(file) } catch { return loadProjectPolicy(projectRoot) }
    return top.network === undefined && runningNetwork !== null
      ? loadProjectPolicy(projectRoot, {}, new Set(), { ...top, network: JSON.parse(JSON.stringify(runningNetwork)) })
      : loadProjectPolicy(projectRoot)
  }
  if (preset === 'review') return loadProjectPolicy(projectRoot, {}, new Set(), runningNetwork === null ? undefined : { version: 1, network: JSON.parse(JSON.stringify(runningNetwork)) })
  return loadProjectPolicy(projectRoot, {}, new Set(), balancedPolicyObject(projectRoot))
}

function readPolicyObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return { version: 1 }
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>
}

export function policyText(projectRoot: string): string {
  try {
    return checkedPolicyText(projectRoot) ?? ''
  } catch {
    return ''
  }
}

export function policyProblem(projectRoot: string, preset: PanelPreset | undefined = undefined): string | null {
  try {
    const loaded = loadPanelPolicy(projectRoot, preset)
    const checked = planView(projectRoot, loaded.config, loaded.create)
    checked.cleanup?.()
    return null
  } catch (error) {
    if (error instanceof PolicyFileError || error instanceof ViewPolicyError) return error.message
    throw error
  }
}

// The per-session policy store: the host-side pending policy for one session, held only in memory.
// It is seeded once (from a --policy import or from the standing policy a launch resolved) and is
// the only thing the dashboard reads or writes for that session: nothing here touches the project's
// .vajra.json, and a restart re-resolves from this object, so a file planted or edited in the
// project during the run cannot change what the session allows. Every replacement is validated
// (loaded and planned) before it is kept, so a change the shell could not start from is refused
// with the old policy still in place. The explicit file helpers below (savePolicy, saveRights and
// friends) stay for the commands that write a file on purpose: vajra init, --learn-write, undo.
export const clonePolicyTop = (top: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(JSON.stringify(top)) as Record<string, unknown>

export function loadPolicyTop(projectRoot: string, top: Record<string, unknown>): ProjectPolicy {
  return loadProjectPolicy(projectRoot, {}, new Set(), clonePolicyTop(top))
}

function policyTopProblem(projectRoot: string, top: Record<string, unknown>, allowUnscrubbedGitConfig?: boolean): string | null {
  try {
    const loaded = loadPolicyTop(projectRoot, top)
    const checked = planView(projectRoot, loaded.config, loaded.create, undefined, loaded.git, undefined,
      allowUnscrubbedGitConfig ? { allowUnscrubbedGitConfig: true } : {})
    checked.cleanup?.()
    return null
  } catch (error) {
    if (error instanceof PolicyFileError || error instanceof ViewPolicyError) return error.message
    throw error
  }
}

export interface SessionPolicyStore {
  // A deep copy: callers edit what they are handed and replace() it, never the store's own object.
  get(): Record<string, unknown>
  text(): string
  problem(): string | null
  // Sets the seeded policy (the import, or the standing policy of the launch that resolved it).
  seed(top: Record<string, unknown>): void
  // Validates, then replaces. A dashboard edit: the shell marks the source accordingly, so a
  // restart applies it as the developer's own choice for this session rather than a file's.
  replace(top: Record<string, unknown>): Record<string, unknown>
}

export function createSessionPolicyStore(projectRoot: string, initial: Record<string, unknown> = { version: 1 }, options: { onReplace?: () => void; allowUnscrubbedGitConfig?: boolean } = {}): SessionPolicyStore {
  let top = clonePolicyTop(initial)
  return {
    get: () => clonePolicyTop(top),
    text: () => JSON.stringify(top, null, 2) + '\n',
    problem: () => policyTopProblem(projectRoot, top, options.allowUnscrubbedGitConfig),
    seed: next => { top = clonePolicyTop(next) },
    replace: next => {
      const copy = clonePolicyTop(next)
      const problem = policyTopProblem(projectRoot, copy, options.allowUnscrubbedGitConfig)
      if (problem !== null) throw new RightsError(problem)
      top = copy
      options.onReplace?.()
      return clonePolicyTop(top)
    },
  }
}

// The next pending top with one path's rights changed, worked out against a loaded top exactly as
// the file save below works it out against the file: the same depends-on-each-other rules refuse.
export function rightsTopWith(projectRoot: string, top: Record<string, unknown>, rawPath: unknown, isDir: boolean, desired: Rights): Record<string, unknown> {
  const rel = cleanRelative(rawPath)
  let config: PermissionsConfig
  try {
    config = loadPolicyTop(projectRoot, top).config
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  const next = clonePolicyTop(top)
  const paths = next.paths === undefined ? {} : (next.paths as Record<string, unknown>)
  if (rel === '') {
    if (desired.read !== config.default.read || desired.write || desired.delete) {
      throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
    }
    const given = { ...((next.default ?? {}) as Record<string, unknown>) }
    if (desired.create) given.create = true
    else delete given.create
    next.version = 1
    next.paths = paths
    if (Object.keys(given).length > 0) next.default = given
    else delete next.default
    return next
  }
  next.version = 1
  next.paths = withRights(paths, config, rel, isDir, desired)
  return next
}

export function gitTopWith(top: Record<string, unknown>, mode: unknown): Record<string, unknown> {
  cleanGitMode(mode)
  const next = clonePolicyTop(top)
  next.version = 1
  if (mode === 'commit') next.git = 'commit'
  else delete next.git
  return next
}

// Staging against a pending top: the same refusals as validateDraftRights on disk, against the
// policy this session actually holds.
export function validateDraftRightsTop(projectRoot: string, top: Record<string, unknown>, rawPath: unknown, isDir: boolean, desired: Rights): string {
  const rel = cleanRelative(rawPath)
  if (rel === POLICY_FILE) throw new RightsError('the policy file is always read-only for the shell, so it cannot have a rule')
  if (rel.split('/').includes('.git')) throw new RightsError('Git paths stay read-only in path rules; use the Git access setting')
  let config: PermissionsConfig
  try {
    config = loadPolicyTop(projectRoot, top).config
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  if (rel === '') {
    if (desired.read !== config.default.read || desired.write || desired.delete) {
      throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
    }
    return rel
  }
  withRights({}, config, rel, isDir, desired)
  return rel
}

export function draftBeforeRightsTop(projectRoot: string, top: Record<string, unknown>, rel: string, isDir: boolean): Rights {
  let loaded: ProjectPolicy
  try {
    loaded = loadPolicyTop(projectRoot, top)
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  if (rel === '') return { read: loaded.config.default.read, write: false, delete: false, create: loaded.create.includes('') }
  return rightsFor(loaded.config, rel, isDir, new Set(loaded.create)).rights
}

// The next pending top with a reviewed draft batch applied, folder by folder from the top down
// (see saveDraftChanges, which does the same work and then writes the file instead).
export function draftTopWith(projectRoot: string, top: Record<string, unknown>, changes: readonly DraftRightsChange[], gitTo: GitMode | null): Record<string, unknown> {
  let loaded: ProjectPolicy
  try {
    loaded = loadPolicyTop(projectRoot, top)
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so these changes cannot be saved: ${error.message}`)
    throw error
  }
  const sorted = [...changes].sort((a, b) => depth(a.path) - depth(b.path))
  const simulated: PermissionsConfig = JSON.parse(JSON.stringify(loaded.config)) as PermissionsConfig
  let paths = { ...((top.paths ?? {}) as Record<string, unknown>) }
  let defaults = { ...((top.default ?? {}) as Record<string, unknown>) }
  let hasDefault = top.default !== undefined
  for (const change of sorted) {
    const rel = cleanRelative(change.path)
    if (rel === '') {
      if (change.after.read !== loaded.config.default.read || change.after.write || change.after.delete) {
        throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
      }
      if (change.after.create) defaults.create = true
      else delete defaults.create
      hasDefault = Object.keys(defaults).length > 0
      continue
    }
    paths = withRights(paths, simulated, rel, change.isDir, change.after)
    const key = change.isDir ? `${rel}/` : rel
    const fragment = (paths[key] ?? {}) as { read?: boolean; write?: boolean; delete?: boolean }
    const inherited = inheritedRights(simulated, rel).rights
    const own = simulated.files ?? {}
    simulated.files = {
      ...own,
      [key]: {
        read: fragment.read ?? inherited.read,
        write: fragment.write ?? inherited.write,
        edit: fragment.write ?? inherited.write,
        delete: fragment.delete ?? inherited.delete,
      },
    }
  }
  const next: Record<string, unknown> = { ...clonePolicyTop(top), version: 1, paths }
  if (hasDefault) next.default = defaults
  else delete next.default
  if (gitTo === 'commit') next.git = 'commit'
  else if (gitTo === 'read-only') delete next.git
  return next
}

const policyJson = (policy: unknown): string => JSON.stringify(policy, null, 2) + '\n'

function priorPolicyText(projectRoot: string): string | null {
  const judged = checkedPolicyText(projectRoot)
  if (judged !== null) return judged
  const file = join(projectRoot, POLICY_FILE)
  return existsSync(file) ? readFileSync(file, 'utf-8') : null
}

function restorePolicyFile(projectRoot: string, file: string, before: string | null): void {
  if (before === null) unlinkSync(file)
  else replacePolicyFile(projectRoot, before, { trusted: false })
}

function saveReplacedPolicyText(projectRoot: string, before: string | null, nextText: string): string | null {
  if (before === null || before === nextText) return null
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch {}
  return recordPolicyHistory(real, before)
}

function dropSavedPolicyText(projectRoot: string, name: string | null): void {
  if (name === null) return
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { return }
  try { removePolicyHistoryEntry(real, name) } catch {}
}

export function writePolicyFile(projectRoot: string, next: Record<string, unknown>, preset: PanelPreset | undefined = undefined): void {
  const file = join(projectRoot, POLICY_FILE)
  const before = priorPolicyText(projectRoot)
  const text = policyJson(next)
  const saved = saveReplacedPolicyText(projectRoot, before, text)
  try {
    replacePolicyFile(projectRoot, text)
  } catch (error) {
    dropSavedPolicyText(projectRoot, saved)
    throw error
  }
  const problem = policyProblem(projectRoot, preset)
  if (problem === null) return
  dropSavedPolicyText(projectRoot, saved)
  restorePolicyFile(projectRoot, file, before)
  throw new RightsError(problem)
}

// The new file is checked the way the shell would check it, and if it cannot be used the old file is put back, so the file is never left unusable.
export function saveRights(projectRoot: string, rawPath: unknown, isDir: boolean, desired: Rights, preset: PanelPreset | undefined = undefined): void {
  const rel = cleanRelative(rawPath)
  const file = join(projectRoot, POLICY_FILE)
  const before = priorPolicyText(projectRoot)
  let config: PermissionsConfig
  let create: CreateSet
  try {
    const loaded = loadPanelPolicy(projectRoot, preset)
    config = loaded.config
    create = new Set(loaded.create)
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  const top = readPanelPolicyObject(projectRoot, preset)
  const paths = top.paths === undefined ? {} : (top.paths as Record<string, unknown>)
  let next: Record<string, unknown>
  if (rel === '') {
    if (desired.read !== config.default.read || desired.write || desired.delete) {
      throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
    }
    const given = { ...((top.default ?? {}) as Record<string, unknown>) }
    if (desired.create) given.create = true
    else delete given.create
    next = { ...top, version: 1, paths }
    if (Object.keys(given).length > 0) next.default = given
    else delete next.default
  } else {
    next = { ...top, version: 1, paths: withRights(paths, config, rel, isDir, desired) }
  }

  const text = policyJson(next)
  const saved = saveReplacedPolicyText(projectRoot, before, text)
  try {
    replacePolicyFile(projectRoot, text)
  } catch (error) {
    dropSavedPolicyText(projectRoot, saved)
    throw error
  }
  const problem = policyProblem(projectRoot, preset)
  if (problem === null) return
  dropSavedPolicyText(projectRoot, saved)
  restorePolicyFile(projectRoot, file, before)
  throw new RightsError(problem)
}

export type GitMode = 'read-only' | 'commit'

export function cleanGitMode(mode: unknown): GitMode {
  if (mode !== 'read-only' && mode !== 'commit') throw new RightsError('"git" must be "read-only" or "commit"')
  return mode
}

// A staged (unsaved) change, as the dashboard's Files tab holds it in the session until the person
// reviews the batch and saves it: the rights a path should have, against the rights it has on disk.
export interface DraftRightsChange {
  path: string
  isDir: boolean
  before: Rights
  after: Rights
}

export const sameRights = (a: Rights, b: Rights): boolean => a.read === b.read && a.write === b.write && a.delete === b.delete && a.create === b.create

// Staging a change checks everything saving it would check, but writes nothing: the path rules the
// listing locks (the policy file, Git paths), the project-root rule, and the depends-on-each-other
// rights rules all refuse here exactly as they would when the batch is saved.
export function validateDraftRights(projectRoot: string, rawPath: unknown, isDir: boolean, desired: Rights, preset: PanelPreset | undefined = undefined): string {
  const rel = cleanRelative(rawPath)
  if (rel === POLICY_FILE) throw new RightsError('the policy file is always read-only for the shell, so it cannot have a rule')
  if (rel.split('/').includes('.git')) throw new RightsError('Git paths stay read-only in path rules; use the Git access setting')
  let config: PermissionsConfig
  try {
    config = loadPanelPolicy(projectRoot, preset).config
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  if (rel === '') {
    if (desired.read !== config.default.read || desired.write || desired.delete) {
      throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
    }
    return rel
  }
  withRights({}, config, rel, isDir, desired)
  return rel
}

// The rights a path has on disk now, as the review shows them before a staged change.
export function draftBeforeRights(projectRoot: string, rel: string, isDir: boolean, preset: PanelPreset | undefined = undefined): Rights {
  let loaded: ProjectPolicy
  try {
    loaded = loadPanelPolicy(projectRoot, preset)
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so it cannot be edited here: ${error.message}`)
    throw error
  }
  if (rel === '') return { read: loaded.config.default.read, write: false, delete: false, create: loaded.create.includes('') }
  return rightsFor(loaded.config, rel, isDir, new Set(loaded.create)).rights
}

export interface BlockedFileAllow {
  // The path the staged rule would name (project-relative, '' for the root), whether it is a
  // folder, and the full rights to stage for it: the rights it has now with the one right the
  // denied attempt needed added (with the rights that right depends on, as the tree enforces).
  path: string
  isDir: boolean
  rights: Rights
  needed: 'read' | 'write' | 'delete' | 'create'
}

function blockedStat(project: string, rel: string): { isDir: boolean } | null {
  try {
    const full = join(project, rel)
    const info = lstatSync(full)
    // A rule naming a symbolic link (or a path through one) is refused by the policy loader
    // itself, so no staged change is offered for it; the fix text beside the attempt says why.
    if (info.isSymbolicLink() || realpathSync(full) !== full) return null
    return { isDir: info.isDirectory() }
  } catch {
    return null
  }
}

// The staged change that would let one recorded, policy-denied file attempt succeed, or null
// when the policy cannot grant it that way: hidden paths (kind 'hidden', read: false, secret
// masks), the policy file and Git paths, anything outside the project, a rename (it needs two
// rights at once), and anything the loader would refuse (a rule for a path that does not exist,
// a symbolic link, deeper than the sandbox reaches). The target is the narrowest one that
// works: the file itself for a write to a file that is there, its folder for creating or
// deleting a name in it (deleting a file needs delete on its folder), the project root's
// create for a new name there, and the node_modules/target folder itself for a path inside it
// (the loader allows no rule deeper in). This only computes the change; staging it is the
// caller's, through the same draft flow as a ticked box, and nothing is saved here.
export function blockedFileAllow(projectRoot: string, recordedPath: unknown, op: unknown, kind: unknown, loaded?: ProjectPolicy, preset?: PanelPreset): BlockedFileAllow | null {
  if (kind !== 'refused' || typeof recordedPath !== 'string' || recordedPath === '') return null
  let project = projectRoot
  try { project = realpathSync(projectRoot) } catch { return null }
  let rel: string
  if (recordedPath.startsWith('/')) {
    if (recordedPath === project) return null
    if (!recordedPath.startsWith(`${project}/`)) return null
    rel = recordedPath.slice(project.length + 1)
  } else {
    rel = recordedPath
  }
  try { rel = cleanRelative(rel) } catch { return null }
  if (rel === '' || rel === POLICY_FILE || rel.split('/').includes('.git')) return null

  let policy: ProjectPolicy
  try { policy = loaded ?? loadPanelPolicy(project, preset) } catch { return null }
  const config = policy.config
  const createSet = new Set(policy.create)
  // A path the current rules hide (read: false, a secret mask) stays hidden: offering to stage
  // write on it would also have to unhide it, which is a different decision than allowing the
  // attempt. Its verdicts are 'hidden' already; this refuses the same paths spelled differently.
  if (!rightsFor(config, rel, blockedStat(project, rel)?.isDir ?? false, createSet).rights.read) return null

  const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  let target = rel
  let needed: BlockedFileAllow['needed']
  switch (op) {
    case 'read': target = rel; needed = 'read'; break
    case 'write':
    case 'truncate': target = rel; needed = 'write'; break
    case 'create': target = parent; needed = 'create'; break
    case 'mkdir':
    case 'symlink': target = parent; needed = 'write'; break
    case 'delete':
    case 'rmdir': target = parent; needed = 'delete'; break
    default: return null
  }
  // An attempt to write a file that is not there yet needs the right on its folder (a rule for
  // the file itself would name a path that does not exist, which the loader refuses).
  if (target === rel && needed === 'write' && blockedStat(project, rel) === null && !existsSync(join(project, rel))) {
    target = parent
  }
  if (needed === 'delete' && target === '') return null
  const parts = rel.split('/')
  const skippedAt = parts.findIndex(part => NOT_WALKED.has(part))
  if (skippedAt >= 0) {
    target = parts.slice(0, skippedAt + 1).join('/')
    needed = op === 'delete' || op === 'rmdir' ? 'delete' : op === 'read' ? 'read' : 'write'
  }
  if (target !== '' && depth(target) > MAX_DEPTH && !(blockedStat(project, target)?.isDir && ['node_modules', 'target'].includes(target.split('/').at(-1) ?? ''))) return null

  let isDir: boolean
  let current: Rights
  if (target === '') {
    isDir = true
    current = { read: config.default.read, write: false, delete: false, create: createSet.has('') }
    if (needed === 'delete') return null
    needed = 'create'
  } else {
    const stat = blockedStat(project, target)
    if (stat === null) return null
    isDir = stat.isDir
    current = rightsFor(config, target, isDir, createSet).rights
    // Create is not supported on the dependency folders; write on the folder itself is the
    // supported way to let the agent work in them, as the tree says on those rows.
    if (needed === 'create' && ['node_modules', 'target'].includes(target.split('/').at(-1) ?? '')) needed = 'write'
    if (needed === 'create' && !isDir) return null
    // A folder was asked for (creating, deleting or linking a name in it): a file there is no use.
    if (target !== rel && !isDir) return null
  }
  if (!current.read && target !== '') return null
  const desired: Rights = { ...current }
  if (needed === 'read') desired.read = true
  else if (needed === 'write') { desired.write = true; desired.read = true }
  else if (needed === 'delete') { desired.delete = true; desired.write = true; desired.read = true }
  else { desired.create = true; desired.read = true }
  if (!isDir) { desired.create = false; desired.delete = false }
  if (target === '') {
    desired.write = false; desired.delete = false
  }
  if (sameRights(desired, current)) return null
  try { withRights({}, config, target, isDir, desired) } catch { return null }
  return { path: target, isDir, rights: desired, needed }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function pathsOf(top: Record<string, unknown>): Record<string, unknown> {
  const paths = top.paths
  return paths !== null && typeof paths === 'object' && !Array.isArray(paths) ? paths as Record<string, unknown> : {}
}

// The snapshot a draft started from stands against the policy the session holds now: a change
// made since (a direct save, another staged batch saved first) that touched the same rule a
// staged change would write makes saving refuse rather than overwrite it. Changes elsewhere in
// the policy (a host allowed live, say) do not conflict: the batch is applied onto it as it is.
export function draftConflict(baseTop: Record<string, unknown>, currentTop: Record<string, unknown>, changes: readonly DraftRightsChange[], gitTo: GitMode | null): string | null {
  if (gitTo !== null) {
    const baseGit: GitMode = baseTop.git === 'commit' ? 'commit' : 'read-only'
    const currentGit: GitMode = currentTop.git === 'commit' ? 'commit' : 'read-only'
    if (currentGit !== baseGit && currentGit !== gitTo) {
      return `Git access changed in this session's pending policy since these unsaved changes were made (was ${baseGit}, now ${currentGit}), so saving would overwrite that change. Discard the unsaved changes, then choose the Git access again.`
    }
  }
  for (const change of changes) {
    if (change.path !== '' && canonical(baseTop.default ?? null) !== canonical(currentTop.default ?? null)) {
      return `The project defaults changed in this session's pending policy since these unsaved changes were made, so the rights reviewed for ${change.path} may have changed. Discard the unsaved changes, then make the change again.`
    }
    const parts = change.path.split('/')
    for (let length = 1; length < parts.length; length++) {
      const ancestor = `${parts.slice(0, length).join('/')}/`
      if (canonical(pathsOf(baseTop)[ancestor] ?? null) !== canonical(pathsOf(currentTop)[ancestor] ?? null)) {
        return `The rights for ${ancestor}, which ${change.path} inherits, changed in this session's pending policy since these unsaved changes were made. Discard the unsaved changes, then make the change again.`
      }
    }
    if (change.path === '') {
      if (canonical(baseTop.default ?? null) !== canonical(currentTop.default ?? null)) {
        return 'The project defaults changed in this session\'s pending policy since these unsaved changes were made, so saving would overwrite that change. Discard the unsaved changes, then make the change again.'
      }
    } else {
      const key = change.isDir ? `${change.path}/` : change.path
      if (canonical(pathsOf(baseTop)[key] ?? null) !== canonical(pathsOf(currentTop)[key] ?? null)) {
        return `The rights for ${change.isDir ? `${change.path}/` : change.path} changed in this session's pending policy since these unsaved changes were made, so saving would overwrite that change. Discard the unsaved changes, then make the change again.`
      }
    }
  }
  return null
}

// Saving a reviewed batch writes the file once, with every staged change in it, through the same
// checked-and-rolled-back write the single edits use. Fragments are worked out folder by folder
// from the top down against the rights the changes above them already give, so a folder and a file
// inside it saved together end with the rights that were reviewed, not the ones on disk when the
// batch started. A batch the shell could not start from puts the old file back and refuses, and
// the caller keeps the batch unsaved.
export function saveDraftChanges(projectRoot: string, changes: readonly DraftRightsChange[], gitTo: GitMode | null, preset: PanelPreset | undefined = undefined): void {
  let top: Record<string, unknown>
  try {
    top = readPanelPolicyObject(projectRoot, preset)
  } catch (error) {
    throw new RightsError(`the current policy is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  let loaded: ProjectPolicy
  try {
    loaded = loadPanelPolicy(projectRoot, preset)
  } catch (error) {
    if (error instanceof PolicyFileError) throw new RightsError(`the current policy is not usable, so these changes cannot be saved: ${error.message}`)
    throw error
  }
  const sorted = [...changes].sort((a, b) => depth(a.path) - depth(b.path))
  // The resolved rights the batch builds on, updated as each folder's fragment lands: withRights
  // measures a fragment against what a path inherits, and inside one batch that inheritance is
  // the staged folders above it, not only what is on disk.
  const simulated: PermissionsConfig = JSON.parse(JSON.stringify(loaded.config)) as PermissionsConfig
  let paths = { ...(top.paths === undefined ? {} : top.paths as Record<string, unknown>) }
  let defaults = { ...((top.default ?? {}) as Record<string, unknown>) }
  let hasDefault = top.default !== undefined
  for (const change of sorted) {
    const rel = cleanRelative(change.path)
    if (rel === '') {
      if (change.after.read !== loaded.config.default.read || change.after.write || change.after.delete) {
        throw new RightsError('the project as a whole can only be given create here. Its other rights are "default" in the file, and the root cannot be written or deleted from')
      }
      if (change.after.create) defaults.create = true
      else delete defaults.create
      hasDefault = Object.keys(defaults).length > 0
      continue
    }
    paths = withRights(paths, simulated, rel, change.isDir, change.after)
    const key = change.isDir ? `${rel}/` : rel
    const fragment = (paths[key] ?? {}) as { read?: boolean; write?: boolean; delete?: boolean }
    const inherited = inheritedRights(simulated, rel).rights
    const own = simulated.files ?? {}
    simulated.files = {
      ...own,
      [key]: {
        read: fragment.read ?? inherited.read,
        write: fragment.write ?? inherited.write,
        edit: fragment.write ?? inherited.write,
        delete: fragment.delete ?? inherited.delete,
      },
    }
  }
  const next: Record<string, unknown> = { ...top, version: 1, paths }
  if (hasDefault) next.default = defaults
  else delete next.default
  if (gitTo === 'commit') next.git = 'commit'
  else if (gitTo === 'read-only') delete next.git
  writePolicyFile(projectRoot, next, preset)
}

export function saveGitMode(projectRoot: string, mode: unknown, preset: PanelPreset | undefined = undefined): void {
  cleanGitMode(mode)
  const file = join(projectRoot, POLICY_FILE)
  let top: Record<string, unknown>
  try { top = readPanelPolicyObject(projectRoot, preset) } catch (error) { throw new RightsError(`the current policy is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) }
  const next: Record<string, unknown> = { ...top, version: 1 }
  if (mode === 'commit') next.git = 'commit'
  else delete next.git
  writePolicyFile(projectRoot, next, preset)
}

export function savePolicy(projectRoot: string, policy: unknown, options: { consent?: 'carry' | 'fresh' } = {}): void {
  const file = join(projectRoot, POLICY_FILE)
  const before = priorPolicyText(projectRoot)
  const text = policyJson(policy)
  const saved = saveReplacedPolicyText(projectRoot, before, text)
  try {
    replacePolicyFile(projectRoot, text, { trusted: true, ...(options.consent !== undefined ? { consent: options.consent } : {}) })
  } catch (error) {
    dropSavedPolicyText(projectRoot, saved)
    throw error
  }
  const problem = policyProblem(projectRoot)
  if (problem === null) return
  dropSavedPolicyText(projectRoot, saved)
  restorePolicyFile(projectRoot, file, before)
  throw new RightsError(problem)
}
