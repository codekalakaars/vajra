import { withDb } from '../session/permissions-db.js'
import { overDay, type Ceiling, type DayUse, type DelegateRequest } from './ceiling.js'

// How many helpers this user started today, over every session and project, in vajra.db: the shell can neither read nor change it, and pruning activity leaves it alone.
// A run counts from before it starts, with all the minutes it asked for, and still counts if it fails, ends early or Vajra is killed: only then is a limit never passed. Tokens and cost are not here: only the helper itself could report them.

const TABLE = `CREATE TABLE IF NOT EXISTS helper_runs (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  main TEXT NOT NULL,
  project TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  minutes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS helper_runs_by_day ON helper_runs (day)`

type Db = Parameters<Parameters<typeof withDb>[1]>[0]

// Days are UTC, so a change of time zone or summer time never gives a day twice.
export function usageDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

const DAY_MS = 86_400_000

// The day a run is charged to: a later one that already has runs when the clock was set back a little, or the run would drop out of the count as that day comes round again. A day further off is from a clock that was far wrong, and must not use up every day until then.
function chargedDay(db: Db, now: number): string {
  const today = usageDay(now)
  const row = db.prepare('SELECT MAX(day) AS day FROM helper_runs WHERE day > ? AND day <= ?').get(today, usageDay(now + 2 * DAY_MS))
  return typeof row?.day === 'string' ? row.day : today
}

// Later days count as well: a clock that was set back must not open a day again.
function use(db: Db, now: number): DayUse {
  const row = db.prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(minutes), 0) AS minutes FROM helper_runs WHERE day >= ?').get(usageDay(now))
  return { runs: Number(row?.runs), minutes: Number(row?.minutes) }
}

export function usedToday(activityDir: string, now = Date.now()): DayUse {
  return withDb(activityDir, db => {
    db.exec(TABLE)
    return use(db, now)
  })
}

export interface HelperRun {
  id: string
  main: string
  project: string
  request: Pick<DelegateRequest, 'agent' | 'model' | 'minutes'>
}

// Checks and counts in one write transaction, so two sessions can never both take the last run of the day.
export function reserveRun(activityDir: string, run: HelperRun, ceiling: Ceiling | null, now = Date.now()): boolean {
  return withDb(activityDir, db => {
    db.exec(TABLE)
    db.exec('BEGIN IMMEDIATE')
    try {
      const fits = ceiling === null || overDay(ceiling, use(db, now), run.request.minutes).length === 0
      if (fits) {
        db.prepare('INSERT INTO helper_runs (id, day, started_at, main, project, agent, model, minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(run.id, chargedDay(db, now), now, run.main, run.project, run.request.agent, run.request.model, run.request.minutes)
      }
      db.exec('COMMIT')
      return fits
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

export interface UsageRow extends DayUse {
  agent: string
  model: string
}

export function usageByModel(activityDir: string, now = Date.now()): UsageRow[] {
  return withDb(activityDir, db => {
    db.exec(TABLE)
    return db.prepare('SELECT agent, model, COUNT(*) AS runs, SUM(minutes) AS minutes FROM helper_runs WHERE day >= ? GROUP BY agent, model ORDER BY agent, model').all(usageDay(now))
      .map(row => ({ agent: String(row.agent), model: String(row.model), runs: Number(row.runs), minutes: Number(row.minutes) }))
  })
}
