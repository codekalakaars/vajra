import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { safe } from '../activity/sanitize.js'
import type { ConfigView } from './shown.js'
import { rightsBeyondSession } from './shown.js'
import { AGENTS, type AgentName } from '../guard/agents.js'
import { userConfigPath } from '../guard/user-config.js'
import { removeTree } from '../session/remove-tree.js'
import { existingRealPath, startDelegateBroker, type DelegateBroker } from './broker.js'
import { DelegateError, parseCeiling, type Ceiling } from './ceiling.js'
import { lastCommit, projectPrefix } from './copy.js'
import { createDesk, type DayLedger, type Desk } from './desk.js'
import { PROGRAMS, protectedPlaces, standIns } from './protected.js'
import { HELPER_AGENTS, HELPER_MAINS, isHelperMain } from './stored.js'
import { refuseReach } from '../cli/session-launch.js'
import type { Change } from './result.js'
import { createRunner, type AgentHome } from './run.js'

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
  // Looks at the mounts the session is about to get. If they reach what decides about helpers, turns helpers off and says why.
  check: (mounts: readonly string[]) => string | null
  // Off for the rest of the session, with everything earlier helpers said.
  revoke: () => void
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

// What this session's agent can reach that would let it get round its limits, or null. `own` and `write` are the folders it can change, `read` and PATH those it can only read.
export function reachable(options: { root: string; config: string; programs: readonly string[]; own: readonly string[]; read: readonly string[]; write: readonly string[]; path: string }): string | null {
  const overlap = (folders: readonly string[], place: string): string | undefined => {
    const real = existingRealPath(place)
    return folders.find(folder => {
      const at = existingRealPath(folder)
      return inside(real, at) || inside(at, real)
    })
  }
  const changes = [...options.own, ...options.write]
  // A patch waits here for the developer to apply it, and a helper's copy may hold files this session was not given.
  const patches = overlap([...changes, ...options.read, ...options.path.split(delimiter).filter(isAbsolute)], options.root)
  if (patches !== undefined) return `this session can reach ${safe(patches)}, which holds helpers' copies and patches; take that grant or PATH folder away, or set XDG_DATA_HOME to another folder`
  const config = overlap(changes, options.config)
  if (config !== undefined) return `this session can change ${safe(config)}, which holds Vajra's configuration, helpers included`
  // Vajra starts itself again, outside the sandbox, for each helper.
  const program = options.programs.map(place => overlap(changes, place)).find(found => found !== undefined)
  if (program !== undefined) return `this session can change ${safe(program)}, which holds Vajra's own program or Node, and those run outside the sandbox for each helper`
  return null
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
    // What asking OpenCode for its sign-in leaves when Vajra is killed meanwhile. It takes a minute at most.
    if (/^[0-9a-f]{12}-login$/.test(name)) {
      try { if (now - lstatSync(join(root, name)).mtimeMs > 3_600_000) removeTree(join(root, name)) } catch { /* gone, or not ours to remove */ }
      continue
    }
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
  // The agents' own folders as they were before the main agent first ran, when that is earlier than now.
  homes?: ReadonlyMap<AgentName, AgentHome>
  // False when nobody could answer: a headless session, or one the dashboard cannot control.
  canApprove: () => boolean
  note: (text: string) => void
  onWaiting?: (waiting: boolean) => void
  env?: NodeJS.ProcessEnv
}): Promise<DelegationSession> {
  const env = options.env ?? process.env
  const main = options.agent
  if (!isHelperMain(main)) throw new DelegateError(`--delegate works only with an agent started directly: ${HELPER_MAINS.map(name => `\`vajra --delegate <file> ${name}\``).join(', ')}`)
  const profile = AGENTS.filter(agent => agent.name === main)
  const places = { home: options.home, env }
  // With the folders of Vajra's own that stand in for one of the agent's.
  const agentStateFolders = [...profile.flatMap(agent => agent.write(places)), ...(main === 'opencode' ? standIns(places) : [])]
  // Their real places too, as they are now: the agent may be able to change a link on the way to one.
  const realPlaces = agentStateFolders.map(existingRealPath)
  const readOnlyFolders = profile.flatMap(agent => agent.read(places))
  const limits = 'file' in options.limits ? readCeiling(options.limits.file, options.projectRoot, [...agentStateFolders, ...options.folders.write]) : { ceiling: options.limits.ceiling, hash: hashOf(options.limits.ceiling) }
  let record: DelegateRecord = { sha256: limits.hash, ...('saved' in options.limits ? { saved: options.limits.saved } : {}) }
  const data = env.XDG_DATA_HOME !== undefined && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(options.home, '.local/share')
  const root = join(data, 'vajra', 'delegations')
  // The folder of the socket is added once it exists.
  const keepOut: string[] = []
  const socketFolder: string[] = []
  const setFolders = (folders: Folders): void => {
    if (inside(existingRealPath(root), realpathSync(options.projectRoot))) throw new DelegateError('the folder for helpers\' copies is inside the project; set XDG_DATA_HOME to a folder outside it')
    const why = reachable({
      root, config: userConfigPath(env), programs: PROGRAMS,
      own: agentStateFolders, read: [...readOnlyFolders, ...folders.read], write: [options.projectRoot, ...folders.write], path: env.PATH ?? '',
    })
    if (why !== null) throw new DelegateError(why)
    keepOut.splice(0, keepOut.length, ...new Set([...agentStateFolders, ...realPlaces, ...readOnlyFolders, ...socketFolder]))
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
    supports: agent => (HELPER_AGENTS as string[]).includes(agent),
    base: () => lastCommit(options.projectRoot),
    canApprove: options.canApprove,
    note: options.note,
    ...(options.onWaiting !== undefined ? { onWaiting: options.onWaiting } : {}),
    start: createRunner({
      project: options.projectRoot, main, root, hide: () => desk.ceiling()?.hide ?? limits.ceiling.hide, ...(options.homes !== undefined ? { homes: options.homes } : {}), home: options.home, env, keepOut,
      publish: (id, files) => { broker?.publish(id, files) },
      tell: (id, detail) => { options.note(`delegation ${id}: ${safe(detail).slice(0, 2000)}`) },
      finished: (id, result) => { if (result.changes.length > 0) left.push(...describeChanges(id, result.patchFile, prefix, result.changes)) },
    }),
  })
  broker = startDelegateBroker({ parent: tmpdir(), desk })
  socketFolder.push(broker.dir)
  keepOut.push(broker.dir)
  const made = broker
  const say = (ceiling: Ceiling, own: ConfigView): string[] => {
    const helpers = [...ceiling.helpers].map(([agent, models]) => `${agent} (${models.join(', ')})`).join(', ')
    const daily = [...(ceiling.maxRunsPerDay === undefined ? [] : [`${ceiling.maxRunsPerDay} runs`]), ...(ceiling.maxMinutesPerDay === undefined ? [] : [`${ceiling.maxMinutesPerDay} minutes`])]
    return [
      `helpers: ${helpers}; at most ${ceiling.maxRuns} runs of ${ceiling.maxMinutes} minutes, ${(ceiling.maxAtOnce ?? 1) === 1 ? 'one at a time' : `up to ${ceiling.maxAtOnce} at once`}${daily.length > 0 ? `, and ${daily.join(' and ')} a day` : ''}`,
      ...('saved' in options.limits ? [`helpers: chosen in the dashboard for ${options.limits.saved}`] : rightsBeyondSession(ceiling, own)),
      `helpers: what a helper reads, its own login and saved conversations included, can come back to this session`,
      ...(options.headless ? ['helpers: a request beyond the ceiling is refused, because a headless session has nobody to ask'] : []),
    ]
  }
  return {
    desk, broker: made,
    record: () => record,
    update: (next, folders) => {
      // The same limits, and what the session itself may not read is part of them: a helper may go on, and what it made was made under them.
      const same = next !== null && desk.ceiling() !== null && hashOf(next.ceiling) === record.sha256
      if (!same) {
        desk.setCeiling(null)
        made.forget()
      }
      if (next === null) return
      try {
        setFolders(folders)
      } catch (error) {
        desk.setCeiling(null)
        made.forget()
        throw error
      }
      record = { sha256: hashOf(next.ceiling), saved: next.saved }
      if (!same) desk.setCeiling(next.ceiling)
    },
    revoke: () => {
      desk.revoke()
      made.forget()
    },
    check: mounts => {
      const { keepOut: kept, unchanged } = protectedPlaces(root, env)
      try {
        refuseReach(kept, mounts, [], [], unchanged)
        return null
      } catch (error) {
        desk.setCeiling(null)
        made.forget()
        return (error instanceof Error ? error.message : String(error)).replace(/^vajra: /, '').replace(/; refusing to start$/, '')
      }
    },
    messages: say(limits.ceiling, options.own),
    close: async () => {
      await desk.close()
      made.close()
      return left
    },
  }
}
