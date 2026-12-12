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
  return parts.join('/')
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
  try { real = realpathSync(projectRoot) } catch {   }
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
  try { checkedPolicyText(projectRoot) } catch {   }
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
  try { real = realpathSync(projectRoot) } catch {   }
  return recordPolicyHistory(real, before)
}

function dropSavedPolicyText(projectRoot: string, name: string | null): void {
  if (name === null) return
  let real = projectRoot
  try { real = realpathSync(projectRoot) } catch { return }
  try { removePolicyHistoryEntry(real, name) } catch {   }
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

export function saveGitMode(projectRoot: string, mode: unknown, preset: PanelPreset | undefined = undefined): void {
  if (mode !== 'read-only' && mode !== 'commit') throw new RightsError('"git" must be "read-only" or "commit"')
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
