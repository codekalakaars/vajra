import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activityRoot } from '../activity/log.js'
import { safe } from '../activity/sanitize.js'
import { DelegateError, type Ceiling } from '../delegate/ceiling.js'
import { helperCodexHome, signedIn } from '../delegate/codex/places.js'
import { HELPER_ADAPTERS } from '../delegate/adapters.js'
import { HELPER_AGENTS, HELPER_MAINS, parseHelperPolicy, wideningSentence, type HelperMain, type HelperPolicy } from '../delegate/stored.js'
import { usageByModel, usedToday, type UsageRow } from '../delegate/usage.js'
import type { AgentName } from '../guard/agents.js'
import { findExecutable } from '../guard/launch.js'
import { loadUserConfig } from '../guard/user-config.js'
import { setGlobalHelpers } from '../guard/user-config-write.js'
import { projectCacheDir } from '../session/caches.js'
import { removeTree } from '../session/remove-tree.js'
import { readProjectHelpers, writeProjectHelpers } from '../session/settings-db.js'

// The dashboard's Helpers window: which agents may help `vajra claude` and `vajra opencode`, with which models and how much. It runs in the dashboard's own process, outside any session, so the agent has no way in.

export interface HelperChoices {
  main: HelperMain
  // `signIn`: whether Codex helpers have theirs. Absent for an agent that needs none.
  options: { agent: AgentName; installed: boolean; signIn?: boolean }[]
  everywhere: Record<string, unknown> | null
  project: Record<string, unknown> | null
}

export interface HelpersView {
  mains: HelperChoices[]
  project: string | null
  today: { runs: number; minutes: number; models: UsageRow[] }
}

const installed = (agent: string): boolean => findExecutable(agent, process.env.PATH ?? '') !== null

function globalHelpers(main: HelperMain): HelperPolicy | null {
  return loadUserConfig()?.agents[main]?.helpers ?? null
}

// An unreadable choice keeps helpers off in a session, and is shown as off here so that it can be replaced.
function ownHelpers(project: string, main: HelperMain): HelperPolicy | null {
  try { return readProjectHelpers(activityRoot(), project, main) } catch { return { ceiling: null, kept: { enabled: false } } }
}

export function helpersView(project: string | null): HelpersView {
  return {
    mains: HELPER_MAINS.map(main => ({
      main,
      options: HELPER_AGENTS.map(agent => ({ agent, installed: installed(agent), ...(agent === 'codex' ? { signIn: signedIn(helperCodexHome()) } : {}) })),
      everywhere: globalHelpers(main)?.kept ?? null,
      project: project === null ? null : ownHelpers(project, main)?.kept ?? null,
    })),
    project,
    today: { ...usedToday(activityRoot()), models: usageByModel(activityRoot()) },
  }
}

// Returns the sentence still to be confirmed, or null once saved. What counts is what sessions would get: clearing a project's own choice can allow more too, when the general one is wider.
export function saveHelpers(choice: { main: HelperMain; project: string | null; value: unknown; confirm: unknown }): string | null {
  const { main, project } = choice
  const next = choice.value === null ? null : parseHelperPolicy(choice.value, main)
  const everywhere = globalHelpers(main)
  let before: Ceiling | null = everywhere?.ceiling ?? null
  let after: Ceiling | null = next?.ceiling ?? null
  if (project !== null) {
    const own = ownHelpers(project, main)
    if (own !== null) before = own.ceiling
    if (next === null) after = everywhere?.ceiling ?? null
  }
  const sentence = wideningSentence(main, project, before, after)
  if (sentence !== null && choice.confirm !== sentence) return sentence
  if (project === null) setGlobalHelpers(main, next?.kept ?? null)
  else writeProjectHelpers(activityRoot(), project, main, next?.kept ?? null)
  return null
}

const LIST_MS = 60_000
const MAX_LIST_BYTES = 8 * 1024 * 1024
const MAX_MODELS = 500
const KEEP_MS = 10 * 60_000

const listed = new Map<AgentName, { at: number; models: Promise<string[]> }>()

// Asks the agent's own command for its models. It runs in an ordinary confined session on an empty folder, because an agent's data folder can be written from inside earlier sessions, so what it starts with is not to be trusted outside. Its records go with the folder: this is not a session of the user's.
function askForModels(agent: AgentName): Promise<string[]> {
  const adapter = HELPER_ADAPTERS[agent]
  if (adapter === undefined) return Promise.reject(new DelegateError(`${agent} cannot be a helper`))
  const { models } = adapter
  if ('known' in models) return Promise.resolve([...models.known])
  const home = process.env.HOME ?? homedir()
  const cache = join(home, '.cache')
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(cache, 'vajra-models-'))
  const project = join(dir, 'project')
  mkdirSync(project, { mode: 0o700 })
  // Worked out now: it goes by the folder's real path, which is gone at the end.
  const toolCache = projectCacheDir(project, home)
  const cli = join(fileURLToPath(import.meta.url), '..', '..', 'cli', 'index.js')
  return new Promise<string[]>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'run', '--headless', '--stop-with-parent', '--no-trace', '--no-config-grants', '--project', project, '--agent', agent, '--', ...models.command], {
      cwd: '/', env: { ...process.env, XDG_STATE_HOME: join(dir, 'state'), VAJRA_DASHBOARD: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    let size = 0
    let errors = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), LIST_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_LIST_BYTES) child.kill('SIGTERM')
      else out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString('utf-8')).slice(-4096) })
    child.on('error', error => { clearTimeout(timer); reject(new DelegateError(error.message)) })
    child.on('close', code => {
      clearTimeout(timer)
      const names = code === 0 && size <= MAX_LIST_BYTES ? models.names(Buffer.concat(out).toString('utf-8')) : []
      if (names.length > 0) return resolve([...new Set(names)].slice(0, MAX_MODELS))
      const why = safe(errors.trim().split('\n').at(-1) ?? '').slice(0, 300)
      reject(new DelegateError(`${agent} gave no list of models${why === '' ? '' : `: ${why}`}. Type the names instead`))
    })
  }).finally(() => { for (const path of [dir, toolCache]) removeTree(path) })
}

// Only ever suggestions: a name counts once the developer picks it.
export function listModels(agent: AgentName, now = Date.now()): Promise<string[]> {
  const known = listed.get(agent)
  if (known !== undefined && now - known.at < KEEP_MS) return known.models
  const models = askForModels(agent)
  listed.set(agent, { at: now, models })
  models.catch(() => { if (listed.get(agent)?.models === models) listed.delete(agent) })
  return models
}
