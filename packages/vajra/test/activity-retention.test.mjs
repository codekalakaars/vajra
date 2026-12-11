import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Activity retention: the record is bounded when a session starts and by
 * `vajra activity prune`, running sessions are never removed, and nothing
 * that is not a recognisable session directory is ever deleted.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { ActivityLog, listSessions, pruneActivity, sessionSizeBytes } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { planPrune, formatSize, parseAgeDays, parseKeepCount, parseRetentionSize } = await import(pathToFileURL(join(dist, 'activity', 'retention.js')).href)

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 0, 31, 12, 0, 0)
const meta = { project: '/p', agent: 'claude', policy: 'balanced', network: 'open', sources: { net: false, exec: false, files: false, changes: true } }

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-activity-retention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A pid nothing owns, so a fabricated session with it is not running. */
function deadPid() {
  for (let pid = 999_999; pid > 100_000; pid--) {
    try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return pid }
  }
  throw new Error('could not find a dead pid')
}
const DEAD = deadPid()

let counter = 0
function sessionId(startedAt) {
  counter++
  const d = new Date(startedAt)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `${stamp}-${(counter % 0x10000).toString(16).padStart(4, '0')}`
}

/** A planned-session record for planPrune, without touching disk. */
function fakeStored({ startedAt, endedAt, running = false, sizeBytes = 100 }) {
  const id = sessionId(startedAt)
  return {
    meta: { version: 1, id, pid: running ? process.pid : DEAD, startedAt, ...(endedAt !== undefined ? { endedAt, exitCode: 0 } : {}), project: '/p', agent: 'claude', policy: 'balanced', network: 'open', sources: meta.sources },
    dir: `/nonexistent/${id}`,
    running,
    sizeBytes,
  }
}

/** The same, as a real directory under `root` with a meta file and an events file of `eventBytes` bytes. */
function fakeSessionOnDisk(root, { startedAt = NOW - DAY, endedAt = startedAt + 1000, pid = DEAD, eventBytes = 10, extra } = {}) {
  const id = sessionId(startedAt)
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const record = { version: 1, id, pid, startedAt, ...(endedAt !== null ? { endedAt, exitCode: 0 } : {}), project: '/p', agent: 'claude', policy: 'balanced', network: 'open', sources: meta.sources }
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(record))
  if (eventBytes > 0) writeFileSync(join(dir, 'events.jsonl'), 'x'.repeat(eventBytes))
  if (extra) extra(dir, id)
  return { id, dir, record }
}

test('keep limit alone removes the oldest sessions first', () => {
  const sessions = Array.from({ length: 5 }, (_, i) => fakeStored({ startedAt: NOW - (5 - i) * DAY }))
  const result = planPrune(sessions, { keep: 2, now: NOW })
  assert.deepEqual(result.removed.map(c => c.id), sessions.slice(0, 3).map(s => s.meta.id))
  assert.equal(result.kept, 2)
  assert.match(result.removed[0].reasons.join('; '), /keeping only the newest 2 sessions/)
})

test('age limit alone drops sessions ended long ago, judged by their end', () => {
  const oldEnded = fakeStored({ startedAt: NOW - 40 * DAY, endedAt: NOW - 31 * DAY })
  const recentEnded = fakeStored({ startedAt: NOW - 29 * DAY, endedAt: NOW - 29 * DAY })
  // A long session that only ended yesterday is a recent record.
  const longButEndedYesterday = fakeStored({ startedAt: NOW - 40 * DAY, endedAt: NOW - DAY })
  // Never ended and its owner is gone: judged by its start.
  const interruptedLongAgo = fakeStored({ startedAt: NOW - 40 * DAY })
  const result = planPrune([recentEnded, oldEnded, longButEndedYesterday, interruptedLongAgo], { olderThanDays: 30, now: NOW })
  assert.deepEqual(result.removed.map(c => c.id).sort(), [oldEnded.meta.id, interruptedLongAgo.meta.id].sort())
})

test('size limit alone removes oldest first until the total fits', () => {
  const sessions = Array.from({ length: 5 }, (_, i) => fakeStored({ startedAt: NOW - (5 - i) * DAY, sizeBytes: 100 }))
  const result = planPrune(sessions, { maxSizeBytes: 250, now: NOW })
  assert.equal(result.removed.length, 3)
  assert.equal(result.totalBytesAfter, 200)
  assert.match(result.removed[0].reasons.join('; '), /keeping the total under 250 B/)
})

test('all three limits together remove the union, oldest first, without double counting', () => {
  const sessions = [
    fakeStored({ startedAt: NOW - 10 * DAY, endedAt: NOW - 9 * DAY, sizeBytes: 100 }), // old enough for age at 5d
    fakeStored({ startedAt: NOW - 2 * DAY, endedAt: NOW - 2 * DAY, sizeBytes: 100 }),
    fakeStored({ startedAt: NOW - DAY, endedAt: NOW - DAY, sizeBytes: 100 }),
    fakeStored({ startedAt: NOW - 12 * 60 * 60 * 1000, endedAt: NOW - 12 * 60 * 60 * 1000, sizeBytes: 100 }),
  ]
  const result = planPrune(sessions, { keep: 3, olderThanDays: 5, maxSizeBytes: 250, now: NOW })
  // Age removes the first; that already satisfies keep-3. Size then needs
  // the total (300) under 250, so the next oldest goes too.
  assert.deepEqual(result.removed.map(c => c.id), [sessions[0].meta.id, sessions[1].meta.id])
  assert.match(result.removed[0].reasons.join('; '), /older than 5d/)
  assert.equal(result.kept, 2)
  assert.equal(result.totalBytesBefore, 400)
  assert.equal(result.totalBytesAfter, 200)
})

test('a running session is never removed, even by keep 0, size 0 and age 0d', () => {
  const running = fakeStored({ startedAt: NOW - 90 * DAY, running: true, sizeBytes: 10_000 })
  const ended = fakeStored({ startedAt: NOW - 80 * DAY, endedAt: NOW - 80 * DAY })
  const result = planPrune([ended, running], { keep: 0, olderThanDays: 0, maxSizeBytes: 0, now: NOW })
  assert.deepEqual(result.removed.map(c => c.id), [ended.meta.id])
  assert.equal(result.kept, 1)
})

test('running sessions count toward the keep and size limits but are skipped over', () => {
  const runningOldest = fakeStored({ startedAt: NOW - 4 * DAY, running: true })
  const sessions = [runningOldest, ...Array.from({ length: 3 }, (_, i) => fakeStored({ startedAt: NOW - (3 - i) * DAY }))]
  const byKeep = planPrune(sessions, { keep: 2, now: NOW })
  // 4 sessions, keep 2: the two oldest deletable go, the running one stays
  // even though it is the oldest of all.
  assert.deepEqual(byKeep.removed.map(c => c.id), sessions.slice(1, 3).map(s => s.meta.id))
  assert.equal(byKeep.kept, 2)
})

test('prune on disk removes sessions and leaves foreign entries alone', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  const gone = fakeSessionOnDisk(activity, { startedAt: NOW - 2 * DAY })
  const kept = fakeSessionOnDisk(activity, { startedAt: NOW - DAY })
  // Foreign entries of every flavour: a plain file, a plain directory, a
  // session-named directory with no meta, one whose meta names another id,
  // and a symlinked session directory pointing outside the activity root.
  writeFileSync(join(activity, 'random.txt'), 'not a session')
  mkdirSync(join(activity, 'not-a-session'), { recursive: true })
  writeFileSync(join(activity, 'not-a-session', 'keep.me'), 'keep me')
  mkdirSync(join(activity, '20260101-010101-beef'), { recursive: true })
  writeFileSync(join(activity, '20260101-010101-beef', 'events.jsonl'), 'no meta here')
  const mismatched = join(activity, '20260101-010101-cafe')
  mkdirSync(mismatched, { recursive: true })
  writeFileSync(join(mismatched, 'meta.json'), JSON.stringify({ version: 1, id: '20260101-010101-beef', pid: DEAD, startedAt: NOW, project: '/p', agent: null, policy: 'x', network: 'open', sources: meta.sources }))
  const outside = join(root, 'outside-target')
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'meta.json'), JSON.stringify({ version: 1, id: '20260101-010101-dead', pid: DEAD, startedAt: NOW, project: '/p', agent: null, policy: 'x', network: 'open', sources: meta.sources }))
  writeFileSync(join(outside, 'precious.txt'), 'outside the activity root')
  symlinkSync(outside, join(activity, '20260101-010101-dead'))

  assert.equal(listSessions(activity).length, 2, 'only the two real sessions list')

  const result = pruneActivity(activity, { keep: 1, olderThanDays: 3650, maxSizeBytes: 1024 ** 3, now: NOW })
  assert.deepEqual(result.removed.map(c => c.id), [gone.id])
  assert.equal(existsSync(gone.dir), false)
  assert.equal(existsSync(kept.dir), true)
  assert.equal(readFileSync(join(activity, 'random.txt'), 'utf-8'), 'not a session')
  assert.equal(readFileSync(join(activity, 'not-a-session', 'keep.me'), 'utf-8'), 'keep me')
  assert.equal(existsSync(join(activity, '20260101-010101-beef', 'events.jsonl')), true)
  assert.equal(existsSync(join(mismatched, 'meta.json')), true)
  assert.equal(existsSync(join(outside, 'precious.txt')), true, 'the symlinked target outside is untouched')
  assert.ok(lstatSync(join(activity, '20260101-010101-dead')).isSymbolicLink(), 'even the symlink itself is left in place, not unlinked by a prune')
})

test('a session with a symlinked events file is removed without following the link', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  const victim = join(root, 'victim.jsonl')
  writeFileSync(victim, 'y'.repeat(10_000))
  const session = fakeSessionOnDisk(activity, { eventBytes: 0, extra: dir => symlinkSync(victim, join(dir, 'events.jsonl')) })
  // The link counts as nothing: the target's 10000 bytes are not this session's.
  assert.equal(sessionSizeBytes(session.dir), statSync(join(session.dir, 'meta.json')).size)
  const listed = listSessions(activity)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sizeBytes, statSync(join(session.dir, 'meta.json')).size)

  const result = pruneActivity(activity, { keep: 0, olderThanDays: 3650, maxSizeBytes: 1024 ** 3, now: NOW })
  assert.deepEqual(result.removed.map(c => c.id), [session.id])
  assert.equal(existsSync(session.dir), false)
  assert.equal(readFileSync(victim, 'utf-8'), 'y'.repeat(10_000), 'the file the link pointed at survives intact')
})

test('dry-run plans the removal and deletes nothing', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  const first = fakeSessionOnDisk(activity, { startedAt: NOW - 2 * DAY })
  const second = fakeSessionOnDisk(activity, { startedAt: NOW - DAY })
  const result = pruneActivity(activity, { keep: 0, olderThanDays: 3650, maxSizeBytes: 1024 ** 3, dryRun: true, now: NOW })
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.removed.map(c => c.id), [first.id, second.id])
  assert.equal(existsSync(first.dir), true)
  assert.equal(existsSync(second.dir), true)
  assert.equal(result.totalBytesAfter, 0)
})

test('starting a session prunes the record to the default keep limit first', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  // Automatic retention judges ages against the real clock, so these
  // sessions are minutes old on that clock, not on the fixed NOW above.
  const realNow = Date.now()
  const ids = []
  for (let i = 0; i < 205; i++) ids.push(fakeSessionOnDisk(activity, { startedAt: realNow - (205 - i) * 60_000 }).id)
  const log = ActivityLog.start(meta, activity)
  log.end(0)
  const listed = listSessions(activity)
  // 205 existed, the start pruned 5 oldest to reach 200, then added its own.
  assert.equal(listed.length, 201)
  for (const id of ids.slice(0, 5)) assert.ok(!listed.some(s => s.meta.id === id), `${id} was pruned at start`)
  assert.ok(listed.some(s => s.meta.id === ids[5]), 'the sixth-oldest session remains')
})

test('automatic retention at start never removes a running session', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  const realNow = Date.now()
  const running = fakeSessionOnDisk(activity, { startedAt: realNow - 90 * DAY, endedAt: null, pid: process.pid })
  for (let i = 0; i < 205; i++) fakeSessionOnDisk(activity, { startedAt: realNow - (205 - i) * 60_000 })
  // 206 sessions exist (one running, and older than the 30d default too);
  // starting must leave 201 including the running one.
  const log = ActivityLog.start(meta, activity)
  log.end(0)
  const listed = listSessions(activity)
  assert.equal(listed.length, 201)
  assert.ok(listed.some(s => s.meta.id === running.id), 'the running session survived automatic retention')
  assert.equal(listed.find(s => s.meta.id === running.id).running, true)
})

test('pruning a directory of 1000 sessions stays fast', t => {
  const root = tempRoot(t)
  const activity = join(root, 'activity')
  for (let i = 0; i < 1000; i++) fakeSessionOnDisk(activity, { startedAt: NOW - i * 60_000 })
  const began = performance.now()
  const result = pruneActivity(activity, { keep: 200, olderThanDays: 3650, maxSizeBytes: 1024 ** 3, now: NOW })
  const elapsed = performance.now() - began
  assert.equal(result.removed.length, 800)
  assert.equal(listSessions(activity).length, 200)
  // 10 s, not 1 s: the bound catches an accidental quadratic prune while
  // leaving room for a loaded machine's scheduling and filesystem latency,
  // which a synchronous 1000-directory walk cannot shrug off.
  assert.ok(elapsed < 10_000, `pruning 1000 sessions took ${Math.round(elapsed)}ms`)
})

test('the prune argument parsers accept the documented forms and refuse the rest', () => {
  assert.equal(parseKeepCount('0'), 0)
  assert.equal(parseKeepCount('50'), 50)
  assert.throws(() => parseKeepCount('-1'), /not a session count/)
  assert.throws(() => parseKeepCount('1.5'), /not a session count/)
  assert.throws(() => parseKeepCount('many'), /not a session count/)

  assert.equal(parseAgeDays('30d'), 30)
  assert.equal(parseAgeDays('7'), 7)
  assert.equal(parseAgeDays('1.5d'), 1.5)
  assert.throws(() => parseAgeDays('30x'), /not an age/)
  assert.throws(() => parseAgeDays('d'), /not an age/)
  assert.throws(() => parseAgeDays('-3d'), /not an age/)

  assert.equal(parseRetentionSize('1048576'), 1048576)
  assert.equal(parseRetentionSize('500M'), 500 * 1024 ** 2)
  assert.equal(parseRetentionSize('2G'), 2 * 1024 ** 3)
  assert.equal(parseRetentionSize('0'), 0)
  assert.throws(() => parseRetentionSize('bogus'), /not a size/)
  assert.throws(() => parseRetentionSize('-5'), /not a size/)
})

test('formatSize renders byte counts for scanning, not parsing', () => {
  assert.equal(formatSize(0), '0 B')
  assert.equal(formatSize(512), '512 B')
  assert.equal(formatSize(1536), '1.5 KiB')
  assert.equal(formatSize(500 * 1024 * 1024), '500 MiB')
  assert.equal(formatSize(2 * 1024 ** 3), '2 GiB')
})

function cliFixture(t) {
  const root = tempRoot(t)
  const state = join(root, 'state')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  // No display is needed to prune, and none may leak into a child process.
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const vajra = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })
  return { root, state, activity: join(state, 'vajra', 'activity'), vajra }
}

test('vajra activity list shows the total size of the record', t => {
  const fx = cliFixture(t)
  fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - DAY, eventBytes: 100 })
  fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - 1000, eventBytes: 200 })
  const expected = listSessions(fx.activity).reduce((sum, s) => sum + s.sizeBytes, 0)
  const list = fx.vajra(['activity'])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, new RegExp(`Total size: .* \\(${expected} bytes\\) across 2 sessions`))
})

test('vajra activity prune --dry-run prints what would go and removes nothing; prune then removes it', t => {
  const fx = cliFixture(t)
  const older = fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - 2 * DAY })
  const newer = fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - DAY })

  const dry = fx.vajra(['activity', 'prune', '--keep', '1', '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /^Dry run: would remove 1 session/m)
  assert.match(dry.stdout, new RegExp(older.id))
  assert.match(dry.stdout, /keeping only the newest 1 sessions/)
  assert.equal(existsSync(older.dir), true, 'dry-run removed nothing')
  assert.equal(existsSync(newer.dir), true)

  const done = fx.vajra(['activity', 'prune', '--keep', '1'])
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /^Removed 1 session/m)
  assert.match(done.stdout, new RegExp(older.id))
  assert.equal(existsSync(older.dir), false)
  assert.equal(existsSync(newer.dir), true)
  assert.deepEqual(readdirSync(fx.activity), [newer.id])

  const again = fx.vajra(['activity', 'prune', '--keep', '1'])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /Nothing to prune/)
})

test('vajra activity prune applies --older-than and --max-size from the command line', t => {
  const fx = cliFixture(t)
  const old = fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - 40 * DAY, eventBytes: 50 })
  const recent = fakeSessionOnDisk(fx.activity, { startedAt: Date.now() - DAY, eventBytes: 50 })
  const byAge = fx.vajra(['activity', 'prune', '--older-than', '30d', '--dry-run'])
  assert.equal(byAge.status, 0, byAge.stderr)
  assert.match(byAge.stdout, new RegExp(`would remove 1 session.*\n  ${old.id}.*older than 30d`))
  assert.equal(existsSync(old.dir), true)

  // A size limit that fits exactly the newest session removes only the
  // oldest: the total is then at the limit, not over it.
  const newestSize = listSessions(fx.activity).find(s => s.meta.id === recent.id).sizeBytes
  const bySize = fx.vajra(['activity', 'prune', '--max-size', String(newestSize), '--older-than', '365d'])
  assert.equal(bySize.status, 0, bySize.stderr)
  assert.match(bySize.stdout, new RegExp(old.id))
  assert.equal(existsSync(old.dir), false)
  assert.equal(existsSync(recent.dir), true)
})

test('vajra activity prune refuses a bad limit as a usage error', t => {
  const fx = cliFixture(t)
  const run = fx.vajra(['activity', 'prune', '--keep', 'bogus'])
  assert.equal(run.status, 125)
  assert.match(run.stderr, /not a session count/)
})
