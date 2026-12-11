import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { PermissionsConfig } from '@codekalakaars/vajra-sandbox'
import { loadProjectPolicy, MAX_DEPTH, NOT_WALKED, POLICY_FILE, PolicyFileError, type ProjectPolicy } from '../guard/project-policy.js'
import { detectProject } from '../cli/init-proposal.js'
import { planView, ViewPolicyError } from '../view/plan.js'
import { checkPolicyFile, replacePolicyFile } from '../guard/policy-trust.js'
import { recordPolicyHistory, removePolicyHistoryEntry } from '../guard/policy-history.js'

/**
 * What the control page shows and changes: the rights of each path in the project,
 * read from `.vajra.json` and written back to it. Nothing here touches the running
 * shell; a change takes effect when the shell is restarted.
 */

export interface Rights {
  read: boolean
  write: boolean
  delete: boolean
  /** Make new files and folders in this folder, without changing the names already there. Not inherited. */
  create: boolean
}

/** The folders that have `create`, as `ProjectPolicy.create` lists them: `a/b/` for a folder and `''` for the project root. */
export type CreateSet = ReadonlySet<string>

export type Source = 'rule' | 'inherited' | 'default'

export interface Entry {
  name: string
  /** Project-relative, with `/` as the separator. */
  path: string
  isDir: boolean
  rights: Rights
  source: Source
  /** Why the rights cannot be changed here, or null when they can. */
  locked: string | null
  /** Why Create alone cannot be changed here, or null when it can. */
  createLocked: string | null
  /** A locked deep folder can still be expanded to reach an allowed deep dependency-folder rule. */
  expandable: boolean
}

export class RightsError extends Error {}

const pick = (value: { read: boolean; write: boolean; delete: boolean }, create = false): Rights => ({ read: value.read, write: value.write, delete: value.delete, create })

/** The rights a path gets from the folder around it, ignoring any rule of its own. */
export function inheritedRights(config: PermissionsConfig, rel: string): { rights: Rights; source: Source } {
  const parts = rel.split('/')
  for (let length = parts.length - 1; length >= 1; length--) {
    const own = config.files?.[`${parts.slice(0, length).join('/')}/`]
    if (own) return { rights: pick(own), source: 'inherited' }
  }
  return { rights: pick(config.default), source: 'default' }
}

/** The rights a path has now, and where they come from. */
export function rightsFor(config: PermissionsConfig, rel: string, isDir: boolean, create: CreateSet = new Set()): { rights: Rights; source: Source } {
  const key = isDir ? `${rel}/` : rel
  const own = config.files?.[key]
  if (!own) return inheritedRights(config, rel)
  return { rights: pick(own, create.has(key)), source: 'rule' }
}

/**
 * The `paths` object with `rel` set to `desired`. Only the rights that differ from what the path would get
 * anyway are written, so a path set back to what it inherits loses its rule and the file stays short.
 */
export function withRights(paths: Record<string, unknown>, config: PermissionsConfig, rel: string, isDir: boolean, desired: Rights): Record<string, unknown> {
  if (!isDir && desired.delete) throw new RightsError('delete cannot be given to a single file: removing a file needs delete on its folder, which would also remove the files beside it')
  const inherited = inheritedRights(config, rel).rights
  const rule: Partial<Rights> = {}
  for (const right of ['read', 'write', 'delete'] as const) if (desired[right] !== inherited[right]) rule[right] = desired[right]
  if (!isDir && desired.create) throw new RightsError('create is for folders; to let the command change a file, give the file write')
  // Write already includes create, and create is not inherited, so it is written whenever it is asked for without write.
  if (isDir && desired.create && !desired.write) rule.create = true
  const key = isDir ? `${rel}/` : rel
  const next = { ...paths }
  if (Object.keys(rule).length === 0) delete next[key]
  else next[key] = rule
  return next
}

/** A project-relative path that is safe to join to the project: no `..`, no absolute path, no empty part. */
export function cleanRelative(raw: unknown): string {
  if (typeof raw !== 'string') throw new RightsError('path must be a string')
  if (raw === '') return ''
  if (raw.includes('\0') || raw.startsWith('/') || raw.includes('\\')) throw new RightsError(`${JSON.stringify(raw)} is not a path inside the project`)
  const parts = raw.replace(/\/$/, '').split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new RightsError(`${JSON.stringify(raw)} is not a path inside the project`)
  return parts.join('/')
}

const depth = (rel: string): number => (rel === '' ? 0 : rel.split('/').length)

/** The entries of one folder, folders first, with their rights and whether they can be changed. */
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

/**
 * The in-memory policy a session is actually running when the project has
 * no `.vajra.json`: `balanced` (the default, and what `vajra init --yes`
 * would write) unless the caller named `review`. The panel must start from
 * that policy, not from the file loader's read-only default, or its first
 * edit would write a file that silently drops the balanced rights and
 * env filtering at the restart.
 */
export type PanelPreset = 'balanced' | 'review'

/**
 * The network of the session that is running, so a first edit on the control page starts from what the agent is
 * really allowed and not from a default that does not know which agent this is. Set by the shell at each start;
 * without it the base is the project's own registries only.
 */
let runningNetwork: { mode: string; presets?: string[]; allow?: string[] } | null = null
export function setPanelBaseNetwork(network: { mode: string; presets: readonly string[]; allow: readonly string[] } | null): void {
  runningNetwork = network === null ? null : { mode: network.mode, ...(network.presets.length > 0 ? { presets: [...network.presets] } : {}), ...(network.allow.length > 0 ? { allow: [...network.allow] } : {}) }
}

/** The network of the running session as a plain `network` object, or undefined before one has started: what an edit starts from when the file wrote no `network` key. */
export function panelBaseNetwork(): Record<string, unknown> | undefined {
  return runningNetwork === null ? undefined : JSON.parse(JSON.stringify(runningNetwork)) as Record<string, unknown>
}

function balancedPolicyObject(projectRoot: string): Record<string, unknown> {
  // A fresh copy each time: callers spread and replace keys in what they
  // get back, and the proposal object must never be mutated through them.
  const policy = JSON.parse(JSON.stringify(detectProject(projectRoot, { agentPresets: [] }).policy)) as Record<string, unknown>
  if (runningNetwork !== null) policy.network = JSON.parse(JSON.stringify(runningNetwork))
  return policy
}

/**
 * The text of the policy file, judged the way the shell judges it at a start (`guard/policy-trust.ts`): in a session that
 * began without a policy file, a file the confined command wrote is moved aside here too, because the page builds its
 * edits on the file it finds and records what it writes as Vajra's own. Without this, planting a file and waiting for
 * any click on the page would make the planted rules trusted. The text returned is the text that was judged; null means
 * there is no usable file to read (none, moved aside, or not a small regular file).
 */
export function checkedPolicyText(projectRoot: string): string | null {
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { /* the reads below report the real problem */ }
  let verdict
  try {
    verdict = checkPolicyFile(real)
  } catch (error) {
    throw new RightsError(error instanceof Error ? error.message : String(error))
  }
  if (verdict.message !== null) process.stderr.write(verdict.message)
  return verdict.text
}

/** The policy object an edit starts from: the file's own, or the running in-memory one when there is no file. */
export function readPanelPolicyObject(projectRoot: string, preset: PanelPreset | undefined = undefined): Record<string, unknown> {
  const file = join(projectRoot, POLICY_FILE)
  const judged = checkedPolicyText(projectRoot)
  if (judged !== null) return JSON.parse(judged) as Record<string, unknown>
  if (existsSync(file)) return readPolicyObject(file)
  return presetPolicyObject(projectRoot, preset)
}

/** The policy a session with no `.vajra.json` runs from memory: what the first edit on the page starts from, and what a restart check compares against. */
export function presetPolicyObject(projectRoot: string, preset: PanelPreset | undefined = undefined): Record<string, unknown> {
  return preset === 'review' ? { version: 1, ...(runningNetwork !== null ? { network: JSON.parse(JSON.stringify(runningNetwork)) } : {}) } : balancedPolicyObject(projectRoot)
}

/** Load the policy the panel should show: the file's, or the running in-memory preset when there is no file. */
export function loadPanelPolicy(projectRoot: string, preset: PanelPreset | undefined = undefined): ProjectPolicy {
  const file = join(projectRoot, POLICY_FILE)
  // A policy that wrote no `network` key runs with the default, so the page shows the running session's network
  // for it rather than the loader's bare "open", which would misstate what the shell is allowed to reach.
  // Judged first, so a file the confined command planted is set aside before anything here reads it.
  try { checkedPolicyText(projectRoot) } catch { /* the loader below reports the problem with the file */ }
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

/** The text of the policy file, or an empty string when there is none: what a running shell was started from. */
export function policyText(projectRoot: string): string {
  try {
    return checkedPolicyText(projectRoot) ?? ''
  } catch {
    return ''
  }
}

/** Why the policy on disk cannot be used, or null when the shell could start from it. */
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

const policyJson = (policy: unknown): string => JSON.stringify(policy, null, 2) + '\n'

/** What an edit puts back if the new file cannot be used: the judged text of the file now, or null when there is none. */
function priorPolicyText(projectRoot: string): string | null {
  const judged = checkedPolicyText(projectRoot)
  if (judged !== null) return judged
  const file = join(projectRoot, POLICY_FILE)
  return existsSync(file) ? readFileSync(file, 'utf-8') : null
}

/** Put the old policy back by the same replace as a write, and not recorded as new: it is not text Vajra just wrote. */
function restorePolicyFile(projectRoot: string, file: string, before: string | null): void {
  if (before === null) unlinkSync(file)
  else replacePolicyFile(projectRoot, before, { trusted: false })
}

/**
 * Save the text an edit is about to replace, so `vajra undo` can bring it back. Best effort (one
 * warning, never a stopped edit; see `guard/policy-history.ts`), and skipped when the edit changes
 * nothing. The entry name is returned so a rolled-back edit can drop the copy it just made: the
 * file is back where it was, and a copy of it as the newest entry would make the next undo a no-op.
 */
function saveReplacedPolicyText(projectRoot: string, before: string | null, nextText: string): string | null {
  if (before === null || before === nextText) return null
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { /* recordPolicyHistory keys by the path it is given */ }
  return recordPolicyHistory(real, before)
}

/** Drop a copy {@link saveReplacedPolicyText} made for an edit that did not stay. */
function dropSavedPolicyText(projectRoot: string, name: string | null): void {
  if (name === null) return
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { return }
  try { removePolicyHistoryEntry(real, name) } catch { /* the copy stays; it is the text already on disk */ }
}

/**
 * Write a proposed policy and keep it only if a shell start would accept it. Every control-page
 * edit goes through this: the temporary file, the atomic rename, the start check, and the restore
 * of the old text are one path, so no edit can leave a file that refuses to start.
 */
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

/**
 * Set one path's rights in `.vajra.json`. The new file is checked the way the shell would check it, and if it
 * cannot be used the old file is put back and the reason is returned, so the file is never left unusable.
 */
export function saveRights(projectRoot: string, rawPath: unknown, isDir: boolean, desired: Rights, preset: PanelPreset | undefined = undefined): void {
  const rel = cleanRelative(rawPath)
  const file = join(projectRoot, POLICY_FILE)
  const before = priorPolicyText(projectRoot)
  // Loaded first: it reports a file that is not valid JSON, or not a policy, in words, before anything is parsed here.
  // With no file it is the running in-memory preset (balanced by default), so the file this
  // writes starts from the rights the session already has, not from a read-only default.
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
    // The project as a whole: read, write and delete are fixed by "default" in the file, and the root cannot be
    // written or deleted from at all. Create is the one right that can be given here.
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

/** Save git access through the same validate-before-keep path used by rights changes. */
export function saveGitMode(projectRoot: string, mode: unknown, preset: PanelPreset | undefined = undefined): void {
  if (mode !== 'read-only' && mode !== 'commit') throw new RightsError('"git" must be "read-only" or "commit"')
  const file = join(projectRoot, POLICY_FILE)
  let top: Record<string, unknown>
  // With no file the edit starts from the running in-memory preset, as a
  // rights edit does, instead of from an empty read-only policy.
  try { top = readPanelPolicyObject(projectRoot, preset) } catch (error) { throw new RightsError(`the current policy is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) }
  const next: Record<string, unknown> = { ...top, version: 1 }
  if (mode === 'commit') next.git = 'commit'
  else delete next.git
  writePolicyFile(projectRoot, next, preset)
}

/** Save a complete policy proposal through the same validate-and-rollback path as control-page edits. */
export function savePolicy(projectRoot: string, policy: unknown, options: { consent?: 'carry' | 'fresh' } = {}): void {
  const file = join(projectRoot, POLICY_FILE)
  const before = priorPolicyText(projectRoot)
  const text = policyJson(policy)
  const saved = saveReplacedPolicyText(projectRoot, before, text)
  try {
    // `fresh` is `vajra init`: a proposal made from what the project contains, written by the developer's own command,
    // so it is trusted whatever file it replaces. Every other save builds on the file that was there and carries consent
    // over only from a text the developer trusted (guard/project-trust.ts).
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
