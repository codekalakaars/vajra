import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { safe } from '../activity/sanitize.js'
import type { ConfigView } from './shown.js'
import { rightsBeyondSession } from './shown.js'
import { AGENTS } from '../guard/agents.js'
import { existingRealPath, startDelegateBroker, type DelegateBroker } from './broker.js'
import { DelegateError, parseCeiling, type Ceiling } from './ceiling.js'
import { lastCommit, projectPrefix } from './copy.js'
import { createDesk, type DayLedger, type Desk } from './desk.js'
import { keepGitOutOf } from './git.js'
import { helpersFor, isHelperMain } from './stored.js'
import type { Change } from './result.js'
import { createRunner } from './run.js'

// Everything one session needs to hand tasks to helpers, made when it starts with --delegate and closed with it.

const MAX_CEILING_BYTES = 1024 * 1024
const PATCH_DAYS = 30

// Where limits chosen in the dashboard were saved.
export type SavedFrom = 'every project' | 'this project'

export interface DelegateRecord {
  sha256: string
  saved?: SavedFrom
}

// What this session's agent may reach beside the project and its own state.
export interface Folders {
  read: readonly string[]
  write: readonly string[]
}

export interface DelegationSession {
  desk: Desk
  broker: DelegateBroker
  // What the permissions record says about the limits now in force.
  record: () => DelegateRecord
  // For a restart: the limits and folders of the next segment. Null limits mean helpers are off in it.
  update: (limits: { ceiling: Ceiling; saved: SavedFrom } | null, folders: Folders) => void
  // Said before the agent starts: what is allowed, and what helpers may have that this session does not.
  messages: string[]
  // Ends any helper, then says what is left for the developer to look at.
  close: () => Promise<string[]>
}

function inside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`)
}

// Read once. The file must be somewhere the agent cannot write, or it could widen the ceiling of the next session.
export function readCeiling(path: string, projectRoot: string, agentFolders: readonly string[]): { ceiling: Ceiling; hash: string } {
  const fail = (why: string): never => { throw new DelegateError(`--delegate ${safe(path)}: ${why}`) }
  const file = resolve(path)
  let real = ''
  try { real = realpathSync(file) } catch { fail('no such file') }
  if (inside(real, realpathSync(projectRoot))) fail('is inside the project, where the agent may be able to change it; keep it somewhere else')
  for (const folder of agentFolders) {
    if (inside(real, existingRealPath(folder))) fail('is in a folder the agent can write; keep it somewhere else')
  }
  let bytes = Buffer.alloc(0)
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_CEILING_BYTES) throw new Error('not usable')
      bytes = readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    fail('is not a regular file of at most 1 MiB that can be read (a link is not followed, and it may have no second name)')
  }
  let value: unknown
  try { value = JSON.parse(bytes.toString('utf-8')) } catch { fail('is not valid JSON') }
  try {
    return { ceiling: parseCeiling(value), hash: createHash('sha256').update(bytes).digest('hex') }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

const hashOf = (ceiling: Ceiling): string => createHash('sha256').update(JSON.stringify({ ...ceiling, helpers: Object.fromEntries(ceiling.helpers) })).digest('hex')

const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

// `prefix` is where the project is in its repository. Without it Git reads the patch's paths from the top of the repository, matches nothing here and still reports success.
function describeChanges(id: string, file: string, prefix: string, changes: readonly Change[]): string[] {
  const names = (list: readonly Change[]): string => list.slice(0, 10).map(change => safe(change.path)).join(', ') + (list.length > 10 ? `, and ${list.length - 10} more` : '')
  const later = changes.filter(change => change.runsLater)
  const runnable = changes.filter(change => change.newlyExecutable)
  return [
    `helper ${id} changed ${changes.length} ${changes.length === 1 ? 'file' : 'files'}: ${names(changes)}`,
    ...(later.length > 0 ? [`  look closely at these, which tools may run by themselves: ${names(later)}`] : []),
    ...(runnable.length > 0 ? [`  now executable: ${names(runnable)}`] : []),
    `  read it, then apply it in the project with: git apply ${prefix === '' ? '' : `--directory=${quoted(prefix)} `}${quoted(file)}`,
  ]
}

// Patches nobody applied would otherwise pile up. Only what the runner itself leaves is touched: a folder with a delegation's name holding a patch and nothing else.
export function forgetOldPatches(root: string, now = Date.now()): void {
  let names: string[] = []
  try { names = readdirSync(root) } catch { return }
  for (const name of names) {
    if (!/^[0-9a-f]{12}$/.test(name)) continue
    const dir = join(root, name)
    try {
      const patch = join(dir, 'changes.patch')
      if (!lstatSync(dir).isDirectory() || now - lstatSync(patch).mtimeMs < PATCH_DAYS * 86_400_000) continue
      if (readdirSync(dir).length !== 1) continue
      unlinkSync(patch)
      rmdirSync(dir)
    } catch { /* not a finished delegation, or already gone */ }
  }
}

export async function openDelegation(options: {
  // A file typed for this session, or what the developer saved in the dashboard.
  limits: { file: string } | { ceiling: Ceiling; saved: SavedFrom }
  projectRoot: string
  agent: string | undefined
  headless: boolean
  home: string
  // What this session's own agent may do, for saying what helpers have beyond it.
  own: ConfigView
  // Grants of the user configuration, and the agent's tool caches.
  folders: Folders
  ledger?: DayLedger
  // False when nobody could answer: a headless session, or one the dashboard cannot control.
  canApprove: () => boolean
  note: (text: string) => void
  onWaiting?: (waiting: boolean) => void
  env?: NodeJS.ProcessEnv
}): Promise<DelegationSession> {
  const env = options.env ?? process.env
  const main = options.agent
  if (!isHelperMain(main)) throw new DelegateError('--delegate works with `vajra --delegate <file> claude` and `vajra --delegate <file> opencode` only')
  const profile = AGENTS.filter(agent => agent.name === main)
  const agentStateFolders = profile.flatMap(agent => agent.write({ home: options.home, env }))
  const ownFolders = [...agentStateFolders, ...profile.flatMap(agent => agent.read({ home: options.home, env }))]
  const limits = 'file' in options.limits ? readCeiling(options.limits.file, options.projectRoot, [...agentStateFolders, ...options.folders.write]) : { ceiling: options.limits.ceiling, hash: hashOf(options.limits.ceiling) }
  for (const agent of limits.ceiling.helpers.keys()) {
    if (agent === main) throw new DelegateError(`--delegate: ${agent} cannot help ${main}: both would use the same login and settings folder`)
  }
  let record: DelegateRecord = { sha256: limits.hash, ...('saved' in options.limits ? { saved: options.limits.saved } : {}) }
  const data = env.XDG_DATA_HOME !== undefined && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(options.home, '.local/share')
  const root = join(data, 'vajra', 'delegations')
  // The folder of the socket is added once it exists.
  const keepOut: string[] = []
  const socketFolder: string[] = []
  const setFolders = (folders: Folders): void => {
    if (inside(existingRealPath(root), realpathSync(options.projectRoot))) throw new DelegateError('the folder for helpers\' copies is inside the project; set XDG_DATA_HOME to a folder outside it')
    // A patch waits here for the developer to apply it, and must be the one the helper's result was checked as.
    const open = [...ownFolders, ...folders.read, ...folders.write].find(folder => inside(existingRealPath(root), existingRealPath(folder)) || inside(existingRealPath(folder), existingRealPath(root)))
    if (open !== undefined) throw new DelegateError(`this session can reach ${safe(open)}, which holds helpers' copies and patches; take that grant away, or set XDG_DATA_HOME to another folder`)
    keepGitOutOf([options.projectRoot, ...agentStateFolders, ...folders.write])
    keepOut.splice(0, keepOut.length, ...ownFolders, ...socketFolder)
  }
  setFolders(options.folders)
  // Said now, rather than at the first request.
  await lastCommit(options.projectRoot).catch(() => { throw new DelegateError('helpers need a project with at least one Git commit: a helper works on a copy of the last one') })
  const prefix = await projectPrefix(options.projectRoot)

  forgetOldPatches(root)

  const left: string[] = []
  let broker: DelegateBroker | null = null
  const desk: Desk = createDesk({
    ceiling: limits.ceiling,
    ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
    supports: agent => (helpersFor(main) as string[]).includes(agent),
    base: () => lastCommit(options.projectRoot),
    canApprove: options.canApprove,
    note: options.note,
    ...(options.onWaiting !== undefined ? { onWaiting: options.onWaiting } : {}),
    start: job => createRunner({
      project: options.projectRoot, root, hide: desk.ceiling()?.hide ?? limits.ceiling.hide, home: options.home, env, keepOut,
      publish: (id, files) => { broker?.publish(id, files) },
      tell: (id, detail) => { options.note(`delegation ${id}: ${safe(detail).slice(0, 2000)}`) },
      finished: (id, result) => { if (result.changes.length > 0) left.push(...describeChanges(id, result.patchFile, prefix, result.changes)) },
    })(job),
  })
  broker = startDelegateBroker({ parent: tmpdir(), desk })
  socketFolder.push(broker.dir)
  keepOut.push(broker.dir)
  const made = broker
  const say = (ceiling: Ceiling, own: ConfigView): string[] => {
    const helpers = [...ceiling.helpers].map(([agent, models]) => `${agent} (${models.join(', ')})`).join(', ')
    const daily = [...(ceiling.maxRunsPerDay === undefined ? [] : [`${ceiling.maxRunsPerDay} runs`]), ...(ceiling.maxMinutesPerDay === undefined ? [] : [`${ceiling.maxMinutesPerDay} minutes`])]
    return [
      `helpers: ${helpers}; at most ${ceiling.maxRuns} runs of ${ceiling.maxMinutes} minutes, one at a time${daily.length > 0 ? `, and ${daily.join(' and ')} a day` : ''}`,
      ...('saved' in options.limits ? [`helpers: chosen in the dashboard for ${options.limits.saved}`] : rightsBeyondSession(ceiling, own)),
      `helpers: what a helper reads, its own login and saved conversations included, can come back to this session`,
      ...(options.headless ? ['helpers: a request beyond the ceiling is refused, because a headless session has nobody to ask'] : []),
    ]
  }
  return {
    desk, broker: made,
    record: () => record,
    update: (next, folders) => {
      desk.setCeiling(null)
      if (next === null) return
      setFolders(folders)
      record = { sha256: hashOf(next.ceiling), saved: next.saved }
      desk.setCeiling(next.ceiling)
    },
    messages: say(limits.ceiling, options.own),
    close: async () => {
      await desk.close()
      made.close()
      return left
    },
  }
}
