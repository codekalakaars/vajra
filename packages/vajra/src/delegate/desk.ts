import { createHash, randomBytes } from 'node:crypto'
import { DelegateError, checkRequest, type Beyond, type Ceiling, type DayUse, type DelegateRequest } from './ceiling.js'

// Decides, for one session, which requests run at once, which wait for the developer and which are refused. It holds no socket and starts no process: the agent's side may only call submit, wait and stop, and decide belongs to the dashboard's side alone.

export const MAX_TURNED_AWAY = 3
const MAX_KEPT = 50
const MAX_LOG = 100
const MAX_ENDED_SHOWN = 3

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

// One helper as the developer sees it. Its log is never given to the main agent: it can name what that agent was not given.
export interface HelperView {
  id: string
  agent: string
  model: string
  // The first line of the task.
  task: string
  minutes: number
  startedAt: number
  endedAt: number | null
  outcome: Outcome | null
  stopping: boolean
  log: readonly { at: number; text: string }[]
}

export type Submitted = { id: string; state: 'waiting' | 'running' } | { refused: string }

// What the dashboard shows for a waiting request. `digest` names exactly this content, and a decision must bring it back.
export interface Pending {
  id: string
  request: DelegateRequest
  beyond: readonly Beyond[]
  commit: string
  digest: string
}

// What this user's sessions started today, kept outside every session (usage.ts).
export interface DayLedger {
  today: () => DayUse
  // Counts a run before it starts. False when `ceiling` has a daily limit that another session used up meanwhile.
  reserve: (job: { id: string; request: DelegateRequest }, ceiling: Ceiling) => boolean
}

export interface DeskOptions {
  ceiling: Ceiling
  ledger?: DayLedger
  // Whether this session can run this agent as a helper at all. No approval changes that.
  supports?: (agent: string) => boolean
  // Whether only one helper of this agent may run at a time.
  alone?: (agent: string) => boolean
  // The commit a request is about, taken when it arrives, so what runs is what was asked and shown.
  base: () => Promise<string>
  // False when nobody could answer, such as in a headless session.
  canApprove: () => boolean
  // `say` takes what the helper is doing, as it does it.
  start: (job: { id: string; request: DelegateRequest; commit: string }, say: (text: string) => void) => Helper
  // Every request and decision, for the session's record.
  note: (text: string) => void
  // Whether a request is waiting for the developer now, said each time it changes.
  onWaiting?: (waiting: boolean) => void
}

export interface Desk {
  // What requests are measured against now, or null while helpers are off.
  ceiling: () => Ceiling | null
  // For a restart: replaces the limits. A question still open was asked under the old ones, and a helper still running was given what they allowed, so both end. What this session has used so far stays counted.
  setCeiling: (ceiling: Ceiling | null) => void
  // Turns helpers off at once and for the rest of the session, restarts included: nothing more is accepted, a waiting request is closed and a running helper stopped.
  revoke: () => void
  submit: (value: unknown) => Promise<Submitted>
  // `gone` ends the wait early, when nobody is listening any more.
  wait: (id: string, ms: number, gone?: AbortSignal) => Promise<State | null>
  stop: (id: string) => boolean
  pending: () => Pending | null
  // The helpers running now and the last few that ended, oldest first.
  helpers: () => HelperView[]
  decide: (id: string, digest: string, allow: boolean) => boolean
  close: () => Promise<void>
}

interface Job {
  id: string
  agent: string
  view: HelperView | null
  state: State
  pending: Pending | null
  helper: Helper | null
  stopping: boolean
  changed: Set<() => void>
}

export function createDesk(options: DeskOptions): Desk {
  const jobs = new Map<string, Job>()
  // Waiting or running: each takes one of the places there are, from its arrival until it has really ended.
  const open = new Set<Job>()
  // Requests are taken one after another, so two arriving together cannot both take the last place.
  let arriving: Promise<void> | null = null
  let runs = 0
  let turnedAway = 0
  let closed = false
  let revoked = false
  let ceiling: Ceiling | null = options.ceiling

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
    open.delete(job)
    if (job.view !== null) Object.assign(job.view, { endedAt: Date.now(), outcome })
    options.note(`delegation ${job.id}: ${outcome.kind}`)
    move(job, { state: 'ended', outcome })
  }

  const run = (job: Job, request: DelegateRequest, commit: string, limits: Ceiling): void => {
    let counted = false
    try {
      counted = options.ledger?.reserve({ id: job.id, request }, limits) ?? true
    } catch {
      return end(job, { kind: 'not-started', message: 'today\'s use of helpers could not be recorded, so the helper was not started' })
    }
    if (!counted) return end(job, { kind: 'not-started', message: 'another session used up today\'s limit for helpers in the meantime; ask again to have the user decide' })
    runs += 1
    answered(job)
    options.note(`delegation ${job.id}: started ${request.agent} (${request.model})`)
    const log: { at: number; text: string }[] = []
    job.view = { id: job.id, agent: request.agent, model: request.model, task: (request.task.trim().split('\n')[0] ?? '').slice(0, 200), minutes: request.minutes, startedAt: Date.now(), endedAt: null, outcome: null, stopping: false, log }
    let helper: Helper
    try {
      helper = options.start({ id: job.id, request, commit }, text => {
        if (job.state.state === 'ended') return
        log.push({ at: Date.now(), text })
        if (log.length > MAX_LOG) log.shift()
      })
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

  // Why there is no place for one more, or null.
  const full = (limits: Ceiling, agent: string): string | null => {
    const places = limits.maxAtOnce ?? 1
    if (open.size >= places) return places === 1 ? 'another helper is running or waiting for approval; one is handled at a time' : `${open.size} helpers are running or waiting for approval, which is as many as are allowed at once; wait for one to end`
    if (options.alone?.(agent) === true && [...open].some(job => job.agent === agent)) return `another ${agent} helper is running or waiting for approval, and only one ${agent} runs at a time`
    return null
  }

  const take = async (value: unknown): Promise<Submitted> => {
    if (closed) return { refused: 'the session is ending' }
    if (ceiling === null) return { refused: 'helpers are off in this session' }
    let today: DayUse
    try {
      today = options.ledger?.today() ?? { runs: 0, minutes: 0 }
    } catch {
      return { refused: 'today\'s use of helpers could not be read' }
    }
    const limits = ceiling
    const check = checkRequest(limits, value, runs, today)
    if (check.kind === 'never') {
      options.note('delegation: a request was refused as malformed or never allowed')
      return { refused: check.reason }
    }
    if (options.supports !== undefined && !options.supports(check.request.agent)) return { refused: `${check.request.agent} cannot be a helper in this session` }
    const noPlace = full(limits, check.request.agent)
    if (noPlace !== null) return { refused: noPlace }
    if (check.kind === 'beyond') {
      const what = check.beyond.map(entry => `${entry.what} ${entry.value}`).join(', ')
      if (!options.canApprove()) return { refused: `beyond the ceiling, and nobody can approve it in this session: ${what}` }
      if ([...open].some(job => job.pending !== null)) return { refused: `beyond the ceiling, and another request is already waiting for the user; ask again once it is answered: ${what}` }
      if (turnedAway >= MAX_TURNED_AWAY) return { refused: `beyond the ceiling, and no more approvals are asked for in this session: ${what}` }
    }
    let commit: string
    try {
      commit = await options.base()
    } catch (error) {
      return { refused: error instanceof DelegateError ? error.message : 'the project\'s last commit could not be read' }
    }
    if (closed || ceiling !== limits) {
      return { refused: closed ? 'the session is ending' : 'the user has just changed what helpers may do; look at the ceiling again' }
    }
    const job: Job = { id: randomBytes(6).toString('hex'), agent: check.request.agent, view: null, state: { state: 'waiting' }, pending: null, helper: null, stopping: false, changed: new Set() }
    open.add(job)
    jobs.set(job.id, job)
    for (const [id, old] of jobs) {
      if (jobs.size <= MAX_KEPT) break
      if (old.state.state === 'ended') jobs.delete(id)
    }
    if (check.kind === 'fits') {
      run(job, check.request, commit, limits)
      return { id: job.id, state: 'running' }
    }
    const shown = { id: job.id, request: check.request, beyond: check.beyond, commit }
    job.pending = { ...shown, digest: createHash('sha256').update(JSON.stringify(shown)).digest('hex') }
    options.note(`delegation ${job.id}: waiting for approval`)
    options.onWaiting?.(true)
    return { id: job.id, state: 'waiting' }
  }

  const submit = (value: unknown): Promise<Submitted> => {
    const mine = arriving === null ? take(value) : arriving.then(() => take(value))
    const settled: Promise<void> = mine.then(() => {}, () => {}).then(() => { if (arriving === settled) arriving = null })
    arriving = settled
    return mine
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
      if (job.view !== null) job.view.stopping = true
      job.helper?.stop()
    }
    return true
  }

  const setCeiling = (next: Ceiling | null): void => {
    ceiling = revoked ? null : next
    // What an earlier helper had to say can quote what it read, an error included.
    for (const job of jobs.values()) {
      if (job.state.state === 'ended') job.state = { state: 'ended', outcome: { kind: job.state.outcome.kind, message: 'the user has changed what helpers may do since, so this answer is gone' } }
    }
    for (const job of [...open]) {
      if (job.pending !== null) end(job, { kind: 'stopped', message: 'the user changed what helpers may do before this was answered' })
      else stop(job.id)
    }
  }

  return {
    submit,
    stop,
    ceiling: () => ceiling,
    setCeiling,
    revoke: () => {
      if (closed || revoked) return
      options.note('delegation: helpers were turned off by the developer')
      revoked = true
      setCeiling(null)
    },
    pending: () => structuredClone([...open].find(job => job.pending !== null)?.pending ?? null),
    helpers: () => {
      const views = [...jobs.values()].flatMap(job => (job.view === null ? [] : [job.view]))
      const ended = views.filter(view => view.endedAt !== null).slice(-MAX_ENDED_SHOWN)
      return structuredClone(views.filter(view => view.endedAt === null || ended.includes(view)))
    },
    decide: (id, digest, allow) => {
      const job = jobs.get(id)
      if (closed || job === undefined || job.pending === null || job.pending.digest !== digest) return false
      const { request, commit, beyond } = job.pending
      options.note(`delegation ${id}: ${allow ? 'allowed once' : 'denied'} by the developer`)
      if (allow && ceiling !== null) {
        // The answer is about what was shown. A daily limit that was not over then still holds, however long the question waited.
        const { maxRunsPerDay, maxMinutesPerDay, ...rest } = ceiling
        const over = (what: Beyond['what']): boolean => beyond.some(entry => entry.what === what)
        // Others may have started while this one waited.
        if (runs >= ceiling.maxRuns && !over('runs')) {
          end(job, { kind: 'not-started', message: 'this session used up its limit for helpers in the meantime; ask again to have the user decide' })
          return true
        }
        run(job, request, commit, {
          ...rest,
          ...(maxRunsPerDay === undefined || over('day-runs') ? {} : { maxRunsPerDay }),
          ...(maxMinutesPerDay === undefined || over('day-minutes') ? {} : { maxMinutesPerDay }),
        })
      }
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
      await Promise.all([...open].map(async job => {
        if (job.pending !== null) return end(job, { kind: 'stopped', message: 'the session ended before the request was answered' })
        const done = job.helper?.done
        stop(job.id)
        await done?.catch(() => {})
      }))
    },
  }
}
