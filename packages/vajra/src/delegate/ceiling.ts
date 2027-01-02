import { safe } from '../activity/sanitize.js'
import { describeValue } from '../guard/policy-error.js'
import { parseNetworkPolicy } from '../guard/network-policy.js'
import { AGENTS, type AgentName } from '../guard/agents.js'

// The most a helper may ever get, written by the developer, and the check of one request from the confined main agent against it.
// Nothing here reads the disk: whether a path exists, and is a file or a folder, is checked against the commit when the copy is made.

export class DelegateError extends Error {}

export const MAX_TASK_BYTES = 64 * 1024
const MAX_ENTRIES = 200
const MAX_PATH = 1024
const MAX_MINUTES = 24 * 60
const MAX_RUNS = 1000
const MAX_DAY_MINUTES = 7 * 24 * 60
// Each one is a whole sandboxed session, and holds a connection of the main agent while it waits.
export const MAX_AT_ONCE = 4

export interface Ceiling {
  helpers: ReadonlyMap<AgentName, readonly string[]>
  read: readonly string[]
  write: readonly string[]
  hide: readonly string[]
  hosts: readonly string[]
  maxMinutes: number
  maxRuns: number
  // Counted over every session and project of this user (usage.ts). Absent means no daily limit.
  maxRunsPerDay?: number
  maxMinutesPerDay?: number
  // Absent means one.
  maxAtOnce?: number
}

export interface DayUse {
  runs: number
  minutes: number
}

export interface DelegateRequest {
  task: string
  agent: AgentName
  model: string
  read: readonly string[]
  write: readonly string[]
  hosts: readonly string[]
  minutes: number
}

export interface Beyond {
  what: 'agent' | 'model' | 'read' | 'write' | 'host' | 'minutes' | 'runs' | 'day-runs' | 'day-minutes'
  value: string
}

export type RequestCheck =
  | { kind: 'fits'; request: DelegateRequest }
  // Outside the ceiling, but something the developer may allow for this one request.
  | { kind: 'beyond'; request: DelegateRequest; beyond: readonly Beyond[] }
  // Malformed, or naming something no approval can give.
  | { kind: 'never'; reason: string }

const CEILING_KEYS = new Set(['version', 'helpers', 'read', 'write', 'hide', 'hosts', 'maxMinutes', 'maxRuns', 'maxRunsPerDay', 'maxMinutesPerDay', 'maxAtOnce'])
// The whole project. Only limits saved in the dashboard may say it, where the page spells out what it means: a --delegate file names its folders, and a request names the files and folders it needs, so the copy's own top folder, where the task file is, is never writable.
export const WHOLE_PROJECT = './'
const REQUEST_KEYS = new Set(['task', 'agent', 'model', 'read', 'write', 'hosts', 'minutes'])

function record(value: unknown, label: string, keys: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DelegateError(`${label} must be an object, not ${describeValue(value)}`)
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) throw new DelegateError(`${label}: unknown key ${describeValue(key)}`)
  }
  return value as Record<string, unknown>
}

function list(value: unknown, label: string, required: boolean): string[] {
  if (value === undefined && !required) return []
  if (!Array.isArray(value)) throw new DelegateError(`${label} must be a list, not ${describeValue(value)}`)
  if (required && value.length === 0) throw new DelegateError(`${label} must name at least one entry`)
  if (value.length > MAX_ENTRIES) throw new DelegateError(`${label} has more than ${MAX_ENTRIES} entries`)
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') throw new DelegateError(`${label}: ${describeValue(entry)} is not text`)
    if (seen.has(entry)) throw new DelegateError(`${label}: ${describeValue(entry)} is listed twice`)
    seen.add(entry)
  }
  return [...seen]
}

function whole(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw new DelegateError(`${label} must be a whole number from 1 to ${max}`)
  return value
}

// A name that is safe to use as one part of a path, whoever wrote it: the agent's request or a crafted Git tree.
export function safeComponent(part: string): boolean {
  return part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' && !/[\u0000-\u001f\u007f-\u009f\\/\ufffd]/.test(part)
}

function path(entry: string, label: string): string {
  const fail = (why: string): never => { throw new DelegateError(`${label}: ${describeValue(entry)} ${why}`) }
  if (entry.length > MAX_PATH) fail('is too long')
  if (entry.startsWith('/')) fail('must be relative to the project')
  const parts = parse(entry).parts
  if (parts.length === 0) fail('names nothing')
  for (const part of parts) {
    if (part.toLowerCase() === '.git') fail('is Git\'s own folder, which a helper never gets')
    if (!safeComponent(part)) fail('is not a plain path inside the project')
  }
  if (safe(entry) !== entry) fail('has a character that cannot be shown')
  if (parts.length === 1 && parts[0]?.toLowerCase() === '.vajra.json') fail('is a policy file, which a helper never gets')
  return entry
}

function parse(entry: string): { parts: string[]; folder: boolean } {
  const folder = entry.endsWith('/')
  const text = folder ? entry.slice(0, -1) : entry
  return { parts: text === '' ? [] : text.split('/'), folder }
}

// Compared part by part, so src/auth/ does not cover src/auth-old/.
function startsWithParts(parts: readonly string[], start: readonly string[]): boolean {
  return start.length <= parts.length && start.every((part, index) => parts[index] === part)
}

// A folder entry covers itself and all below it; a file entry covers only that file.
export function covers(entry: string, wanted: string): boolean {
  if (entry === WHOLE_PROJECT) return true
  const have = parse(entry)
  const want = parse(wanted)
  if (!have.folder) return !want.folder && entry === wanted
  if (have.parts.length === want.parts.length && !want.folder) return false
  return startsWithParts(want.parts, have.parts)
}

// Hiding ignores whether either side was written as a file or a folder, so a missing slash never uncovers anything.
export function isHidden(hide: readonly string[], wanted: string): boolean {
  const parts = parse(wanted).parts
  return hide.some(entry => startsWithParts(parts, parse(entry).parts))
}

function paths(value: unknown, label: string, required: boolean, whole = false): string[] {
  return list(value, label, required).map(entry => (whole && entry === WHOLE_PROJECT ? entry : path(entry, label)))
}

function writePaths(value: unknown, label: string, read: readonly string[], whole = false): string[] {
  const out = paths(value, label, false, whole)
  for (const entry of out) {
    if (!entry.endsWith('/')) throw new DelegateError(`${label}: ${describeValue(entry)} must be a folder, written with a / at the end`)
    if (!read.some(have => covers(have, entry))) throw new DelegateError(`${label}: ${describeValue(entry)} must also be readable; add it to "read"`)
  }
  return out
}

function hosts(value: unknown, label: string): string[] {
  const entries = list(value, label, false)
  try {
    return parseNetworkPolicy({ mode: 'restricted', allow: entries }, label).allow
  } catch (error) {
    throw new DelegateError(error instanceof Error ? error.message : String(error))
  }
}

function agentName(value: unknown, label: string): AgentName {
  const found = AGENTS.find(agent => agent.name === value)
  if (found === undefined) throw new DelegateError(`${label}: ${describeValue(value)} is not one of ${AGENTS.map(agent => agent.name).join(', ')}`)
  return found.name
}

// The model reaches a command line, so it can never look like an option.
export function isModelName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/:@#-]*$/.test(value)
}

function model(value: unknown, label: string): string {
  if (!isModelName(value)) throw new DelegateError(`${label}: ${describeValue(value)} is not a model name`)
  return value
}

// `saved` is for limits chosen in the dashboard: they may name the whole project, and may read nothing, so that every request waits for approval.
export function parseCeiling(value: unknown, options: { saved?: boolean } = {}): Ceiling {
  const saved = options.saved === true
  const top = record(value, 'the ceiling', CEILING_KEYS)
  if (top.version !== 1) throw new DelegateError(`the ceiling: "version" must be 1, not ${describeValue(top.version)}`)
  const named = top.helpers
  if (typeof named !== 'object' || named === null || Array.isArray(named)) throw new DelegateError('"helpers" must be an object of agent names, each with its list of models')
  const helpers = new Map<AgentName, readonly string[]>()
  for (const [name, models] of Object.entries(named)) {
    const agent = agentName(name, '"helpers"')
    helpers.set(agent, list(models, `"helpers.${agent}"`, true).map(entry => model(entry, `"helpers.${agent}"`)))
  }
  if (helpers.size === 0) throw new DelegateError('"helpers" must name at least one agent')
  const read = paths(top.read, '"read"', !saved, saved)
  const write = writePaths(top.write, '"write"', read, saved)
  const hide = paths(top.hide, '"hide"', false)
  // A right that can never be used is a mistake in the file, and the developer should hear about it.
  for (const entry of [...read, ...write]) {
    if (isHidden(hide, entry)) throw new DelegateError(`${describeValue(entry)} is also covered by "hide", so it could never be used`)
  }
  return {
    helpers, read, write, hide,
    hosts: hosts(top.hosts, '"hosts"'),
    maxMinutes: whole(top.maxMinutes, '"maxMinutes"', MAX_MINUTES),
    maxRuns: whole(top.maxRuns, '"maxRuns"', MAX_RUNS),
    ...(top.maxRunsPerDay === undefined ? {} : { maxRunsPerDay: whole(top.maxRunsPerDay, '"maxRunsPerDay"', MAX_RUNS) }),
    ...(top.maxMinutesPerDay === undefined ? {} : { maxMinutesPerDay: whole(top.maxMinutesPerDay, '"maxMinutesPerDay"', MAX_DAY_MINUTES) }),
    ...(top.maxAtOnce === undefined ? {} : { maxAtOnce: whole(top.maxAtOnce, '"maxAtOnce"', MAX_AT_ONCE) }),
  }
}

function parseRequest(value: unknown): DelegateRequest {
  const top = record(value, 'the request', REQUEST_KEYS)
  if (typeof top.task !== 'string' || top.task.trim() === '') throw new DelegateError('"task" must say what to do')
  if (Buffer.byteLength(top.task) > MAX_TASK_BYTES) throw new DelegateError(`"task" is larger than ${MAX_TASK_BYTES / 1024} KiB`)
  // The developer may have to approve this text, so it holds nothing that would be shown as something else or not at all.
  if (top.task.split(/[\n\t]/).some(part => safe(part) !== part)) throw new DelegateError('"task" has an invisible or control character; only spaces, tabs and new lines are allowed')
  const read = paths(top.read, '"read"', true)
  return {
    task: top.task,
    agent: agentName(top.agent, '"agent"'),
    model: model(top.model, '"model"'),
    read,
    write: writePaths(top.write, '"write"', read),
    hosts: hosts(top.hosts, '"hosts"'),
    minutes: whole(top.minutes, '"minutes"', MAX_MINUTES),
  }
}

// Whether one more run of `minutes` still fits today's limits.
export function overDay(ceiling: Ceiling, today: DayUse, minutes: number): Beyond[] {
  const out: Beyond[] = []
  if (ceiling.maxRunsPerDay !== undefined && today.runs + 1 > ceiling.maxRunsPerDay) out.push({ what: 'day-runs', value: String(today.runs + 1) })
  if (ceiling.maxMinutesPerDay !== undefined && today.minutes + minutes > ceiling.maxMinutesPerDay) out.push({ what: 'day-minutes', value: String(today.minutes + minutes) })
  return out
}

// `runs` is how many helpers this session has already started; `today` what every session of this user has started today.
export function checkRequest(ceiling: Ceiling, value: unknown, runs: number, today: DayUse = { runs: 0, minutes: 0 }): RequestCheck {
  let request: DelegateRequest
  try {
    request = parseRequest(value)
  } catch (error) {
    if (error instanceof DelegateError) return { kind: 'never', reason: error.message }
    throw error
  }
  for (const entry of [...request.read, ...request.write]) {
    if (isHidden(ceiling.hide, entry)) return { kind: 'never', reason: `${describeValue(entry)} is hidden from helpers` }
  }
  const beyond: Beyond[] = []
  const models = ceiling.helpers.get(request.agent)
  if (models === undefined) beyond.push({ what: 'agent', value: request.agent })
  if (models === undefined || !models.includes(request.model)) beyond.push({ what: 'model', value: request.model })
  for (const entry of request.read) if (!ceiling.read.some(have => covers(have, entry))) beyond.push({ what: 'read', value: entry })
  for (const entry of request.write) if (!ceiling.write.some(have => covers(have, entry))) beyond.push({ what: 'write', value: entry })
  for (const host of request.hosts) if (!ceiling.hosts.includes(host)) beyond.push({ what: 'host', value: host })
  if (request.minutes > ceiling.maxMinutes) beyond.push({ what: 'minutes', value: String(request.minutes) })
  if (runs >= ceiling.maxRuns) beyond.push({ what: 'runs', value: String(runs + 1) })
  beyond.push(...overDay(ceiling, today, request.minutes))
  return beyond.length === 0 ? { kind: 'fits', request } : { kind: 'beyond', request, beyond }
}
