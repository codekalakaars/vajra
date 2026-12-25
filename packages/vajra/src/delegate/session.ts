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
import { createDesk, type Desk } from './desk.js'
import type { Change } from './result.js'
import { createRunner } from './run.js'

// Everything one session needs to hand tasks to helpers, made when it starts with --delegate and closed with it.

const MAX_CEILING_BYTES = 1024 * 1024
const PATCH_DAYS = 30

export interface DelegationSession {
  desk: Desk
  broker: DelegateBroker
  ceilingHash: string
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
  file: string
  projectRoot: string
  agent: string | undefined
  headless: boolean
  home: string
  // What this session's own agent may do, for saying what helpers have beyond it.
  own: ConfigView
  // Folders this session's agent may write beside the project and its own state: grants of the user configuration, and its tool caches.
  writable: readonly string[]
  // False when nobody could answer: a headless session, or one the dashboard cannot control.
  canApprove: () => boolean
  note: (text: string) => void
  onWaiting?: (waiting: boolean) => void
  env?: NodeJS.ProcessEnv
}): Promise<DelegationSession> {
  const env = options.env ?? process.env
  // The other agents' profiles, and a second session of the same agent, need work of their own first.
  if (options.agent !== 'claude') throw new DelegateError('--delegate works with `vajra --delegate <file> claude` only, for now')
  const agentStateFolders = AGENTS.filter(agent => agent.name === options.agent).flatMap(agent => agent.write({ home: options.home, env }))
  const agentFolders = [...agentStateFolders, ...options.writable]
  const { ceiling, hash } = readCeiling(options.file, options.projectRoot, agentFolders)
  // Said now, rather than at the first request.
  await lastCommit(options.projectRoot).catch(() => { throw new DelegateError('--delegate needs a project with at least one Git commit: a helper works on a copy of the last one') })
  const prefix = await projectPrefix(options.projectRoot)
  const data = env.XDG_DATA_HOME !== undefined && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(options.home, '.local/share')
  const root = join(data, 'vajra', 'delegations')
  if (inside(existingRealPath(root), realpathSync(options.projectRoot))) throw new DelegateError('--delegate: the folder for helpers\' copies is inside the project; set XDG_DATA_HOME to a folder outside it')

  forgetOldPatches(root)

  const left: string[] = []
  // The folder of the socket is added once it exists.
  // Their real places too, as they are now: the agent may be able to change a link on the way to one.
  const keepOut = [...new Set([...agentStateFolders, ...agentStateFolders.map(existingRealPath)])]
  let broker: DelegateBroker | null = null
  const desk = createDesk({
    ceiling,
    base: () => lastCommit(options.projectRoot),
    canApprove: options.canApprove,
    note: options.note,
    ...(options.onWaiting !== undefined ? { onWaiting: options.onWaiting } : {}),
    start: createRunner({
      project: options.projectRoot, root, hide: ceiling.hide, home: options.home, env, keepOut,
      publish: (id, files) => { broker?.publish(id, files) },
      tell: (id, detail) => { options.note(`delegation ${id}: ${safe(detail).slice(0, 2000)}`) },
      finished: (id, result) => { if (result.changes.length > 0) left.push(...describeChanges(id, result.patchFile, prefix, result.changes)) },
    }),
  })
  broker = startDelegateBroker({ parent: tmpdir(), ceiling, desk })
  keepOut.push(broker.dir)
  const helpers = [...ceiling.helpers].map(([agent, models]) => `${agent} (${models.join(', ')})`).join(', ')
  const made = broker
  return {
    desk, broker: made, ceilingHash: hash,
    messages: [
      `helpers: ${helpers}; at most ${ceiling.maxRuns} runs of ${ceiling.maxMinutes} minutes, one at a time`,
      ...rightsBeyondSession(ceiling, options.own),
      `helpers: what a helper reads, its own login and saved conversations included, can come back to this session`,
      ...(options.headless ? ['helpers: a request beyond the ceiling is refused, because a headless session has nobody to ask'] : []),
    ],
    close: async () => {
      await desk.close()
      made.close()
      return left
    },
  }
}
