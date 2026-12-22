import { createHash, randomBytes } from 'node:crypto'
import { DelegateError, checkRequest, type Beyond, type Ceiling, type DelegateRequest } from './ceiling.js'

// Decides, for one session, which requests run at once, which wait for the developer and which are refused. It holds no socket and starts no process: the agent's side may only call submit, wait and stop, and decide belongs to the dashboard's side alone.

export const MAX_TURNED_AWAY = 3
const MAX_KEPT = 50

export type OutcomeKind = 'ok' | 'denied' | 'stopped' | 'not-started' | 'agent-failed' | 'blocked' | 'limit' | 'result-refused'

export interface Outcome {
  kind: OutcomeKind
  // Shown to the main agent, so it never names something the helper was not given.
  message: string
}

export interface Helper {
  // Settles once every process of the helper's session has ended and its result has been dealt with.
  done: Promise<Outcome>
  // May be called at any time, also before anything has started, and more than once.
  stop: () => void
}

export type State = { state: 'waiting' } | { state: 'running' } | { state: 'ended'; outcome: Outcome }

export type Submitted = { id: string; state: 'waiting' | 'running' } | { refused: string }

// What the dashboard shows for a waiting request. `digest` names exactly this content, and a decision must bring it back.
export interface Pending {
  id: string
  request: DelegateRequest
  beyond: readonly Beyond[]
  commit: string
  digest: string
}

export interface DeskOptions {
  ceiling: Ceiling
  // The commit a request is about, taken when it arrives, so what runs is what was asked and shown.
  base: () => Promise<string>
  // False when nobody could answer, such as in a headless session.
  canApprove: () => boolean
  start: (job: { id: string; request: DelegateRequest; commit: string }) => Helper
  // Every request and decision, for the session's record.
  note: (text: string) => void
  // Whether a request is waiting for the developer now, said each time it changes.
  onWaiting?: (waiting: boolean) => void
}

export interface Desk {
  submit: (value: unknown) => Promise<Submitted>
  // `gone` ends the wait early, when nobody is listening any more.
  wait: (id: string, ms: number, gone?: AbortSignal) => Promise<State | null>
  stop: (id: string) => boolean
  pending: () => Pending | null
  decide: (id: string, digest: string, allow: boolean) => boolean
  close: () => Promise<void>
}

interface Job {
  id: string
  state: State
  pending: Pending | null
  helper: Helper | null
  stopping: boolean
  changed: Set<() => void>
}

export function createDesk(options: DeskOptions): Desk {
  const jobs = new Map<string, Job>()
  // One request at a time holds the desk, from the moment it arrives until it has ended.
  let open: Job | 'arriving' | null = null
  let runs = 0
  let turnedAway = 0
  let closed = false

  const move = (job: Job, state: State): void => {
    job.state = state
    for (const wake of [...job.changed]) wake()
  }

  const answered = (job: Job): void => {
    if (job.pending === null) return
    job.pending = null
    options.onWaiting?.(false)
  }

  const end = (job: Job, outcome: Outcome): void => {
    if (job.state.state === 'ended') return
    answered(job)
    job.helper = null
    if (open === job) open = null
    options.note(`delegation ${job.id}: ${outcome.kind}`)
    move(job, { state: 'ended', outcome })
  }

  const run = (job: Job, request: DelegateRequest, commit: string): void => {
    runs += 1
    answered(job)
    options.note(`delegation ${job.id}: started ${request.agent} (${request.model})`)
    let helper: Helper
    try {
      helper = options.start({ id: job.id, request, commit })
    } catch {
      return end(job, { kind: 'not-started', message: 'the helper could not be started' })
    }
    job.helper = helper
    move(job, { state: 'running' })
    // A stop asked for wins over whatever the helper managed to finish with.
    helper.done.then(
      outcome => end(job, job.stopping ? { kind: 'stopped', message: 'the helper was stopped' } : outcome),
      () => end(job, { kind: 'not-started', message: 'the helper could not be run' }),
    )
  }

  const submit = async (value: unknown): Promise<Submitted> => {
    if (closed) return { refused: 'the session is ending' }
    if (open !== null) return { refused: 'another helper is running or waiting for approval; one is handled at a time' }
    const check = checkRequest(options.ceiling, value, runs)
    if (check.kind === 'never') {
      options.note('delegation: a request was refused as malformed or never allowed')
      return { refused: check.reason }
    }
    if (check.kind === 'beyond') {
      const what = check.beyond.map(entry => `${entry.what} ${entry.value}`).join(', ')
      if (!options.canApprove()) return { refused: `beyond the ceiling, and nobody can approve it in this session: ${what}` }
      if (turnedAway >= MAX_TURNED_AWAY) return { refused: `beyond the ceiling, and no more approvals are asked for in this session: ${what}` }
    }
    // Held before the first pause, so a second request arriving meanwhile is refused.
    open = 'arriving'
    let commit: string
    try {
      commit = await options.base()
    } catch (error) {
      open = null
      return { refused: error instanceof DelegateError ? error.message : 'the project\'s last commit could not be read' }
    }
    if (closed) {
      open = null
      return { refused: 'the session is ending' }
    }
    const job: Job = { id: randomBytes(6).toString('hex'), state: { state: 'waiting' }, pending: null, helper: null, stopping: false, changed: new Set() }
    open = job
    jobs.set(job.id, job)
    for (const [id, old] of jobs) {
      if (jobs.size <= MAX_KEPT) break
      if (old.state.state === 'ended') jobs.delete(id)
    }
    if (check.kind === 'fits') {
      run(job, check.request, commit)
      return { id: job.id, state: 'running' }
    }
    const shown = { id: job.id, request: check.request, beyond: check.beyond, commit }
    job.pending = { ...shown, digest: createHash('sha256').update(JSON.stringify(shown)).digest('hex') }
    options.note(`delegation ${job.id}: waiting for approval`)
    options.onWaiting?.(true)
    return { id: job.id, state: 'waiting' }
  }

  const turnAway = (job: Job, outcome: Outcome): void => {
    turnedAway += 1
    end(job, outcome)
  }

  const stop = (id: string): boolean => {
    const job = jobs.get(id)
    if (job === undefined || job.state.state === 'ended') return false
    // Taking back a question counts like a denial, or an agent could ask again and again without end.
    if (job.pending !== null) turnAway(job, { kind: 'stopped', message: 'the request was taken back before it was answered' })
    else if (!job.stopping) {
      job.stopping = true
      job.helper?.stop()
    }
    return true
  }

  return {
    submit,
    stop,
    pending: () => (open !== null && open !== 'arriving' ? structuredClone(open.pending) : null),
    decide: (id, digest, allow) => {
      const job = jobs.get(id)
      if (closed || job === undefined || job.pending === null || job.pending.digest !== digest) return false
      const { request, commit } = job.pending
      options.note(`delegation ${id}: ${allow ? 'allowed once' : 'denied'} by the developer`)
      if (allow) run(job, request, commit)
      else turnAway(job, { kind: 'denied', message: 'the developer did not allow this request' })
      return true
    },
    wait: (id, ms, gone) => {
      const job = jobs.get(id)
      if (job === undefined) return Promise.resolve(null)
      if (job.state.state === 'ended' || ms <= 0 || gone?.aborted === true) return Promise.resolve(job.state)
      const before = job.state
      return new Promise(resolve => {
        const wake = (): void => {
          if (job.state === before) return
          finish()
        }
        const finish = (): void => {
          clearTimeout(timer)
          job.changed.delete(wake)
          gone?.removeEventListener('abort', finish)
          resolve(job.state)
        }
        const timer = setTimeout(finish, ms)
        job.changed.add(wake)
        gone?.addEventListener('abort', finish)
      })
    },
    close: async () => {
      closed = true
      const job = open
      if (job === null || job === 'arriving') return
      if (job.pending !== null) return end(job, { kind: 'stopped', message: 'the session ended before the request was answered' })
      const done = job.helper?.done
      stop(job.id)
      await done?.catch(() => {})
    },
  }
}
