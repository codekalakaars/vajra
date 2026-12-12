import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'

/**
 * The aggregate disk-growth cap across concurrent sessions (Phase 2): capped sessions publish
 * growth records to the guardrails registry in the state directory; when live sessions
 * together pass the aggregate cap, the largest grower alone is stopped (124) and the others
 * are warned in their record and in `vajra status`, never over an agent's screen. A session
 * with the cap off publishes nothing and counts for nobody, and a dead session's record is
 * swept by the next reader instead of being counted.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { assessAggregateDisk, aggregateDiskCapBytes, selectAggregateActor } = await import(pathToFileURL(join(dist, 'session', 'disk-aggregate.js')).href)
const { createDiskGrowthPublisher, readDiskGrowthRecordFile, readLiveDiskGrowthRecords, diskGrowthRecordPath, guardrailsDir } = await import(pathToFileURL(join(dist, 'session', 'disk-registry.js')).href)
const { startGuardrails } = await import(pathToFileURL(join(dist, 'session', 'guardrails.js')).href)
const { procStartTime } = await import(pathToFileURL(join(dist, 'platform', 'processes.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const GiB = 1024 ** 3
const MiB = 1024 ** 2

function record(pid, overrides = {}) {
  return {
    pid,
    procStartTime: '111',
    startedAt: 1000 + pid,
    freeAtStartBytes: 64 * GiB,
    capBytes: 10 * MiB,
    growthBytes: 0,
    baselineBytes: 0,
    ...overrides,
  }
}

function stateEnv(root) {
  return { HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'xdg') }
}

async function waitFor(predicate, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(100)
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('the aggregate cap is the tighter of the smallest cap and half the smallest free space at start', () => {
  // Two default sessions: caps are half their start-time free space, so the two bounds coincide.
  const defaults = [
    record(101, { freeAtStartBytes: 100 * GiB, capBytes: 50 * GiB, growthBytes: 30 * GiB }),
    record(102, { freeAtStartBytes: 64 * GiB, capBytes: 32 * GiB, growthBytes: 25 * GiB }),
  ]
  assert.equal(aggregateDiskCapBytes(defaults), 32 * GiB)
  const over = assessAggregateDisk(defaults)
  assert.equal(over.totalGrowthBytes, 55 * GiB)
  assert.equal(over.capBytes, 32 * GiB)
  assert.equal(over.count, 2)
  assert.equal(over.actorPid, 101, 'the largest grower stops, not the tightest session')
  assert.equal(over.breached, true)

  // Explicit huge caps do not loosen the machine-relative bound: the smallest free space at
  // any live start still bounds the total to half of it.
  const raised = [
    record(101, { freeAtStartBytes: 100 * GiB, capBytes: 500 * GiB, growthBytes: 1 * GiB }),
    record(102, { freeAtStartBytes: 8 * GiB, capBytes: 500 * GiB, growthBytes: 1 * GiB }),
  ]
  assert.equal(aggregateDiskCapBytes(raised), 4 * GiB)

  // The 1 GiB floor is the default's floor: it sizes a default cap on a nearly full disk, and
  // a default record's capBytes already carries it.
  assert.equal(aggregateDiskCapBytes([record(101, { freeAtStartBytes: 100 * MiB, capBytes: GiB })]), GiB)

  // Under the aggregate nothing breaches, whoever the largest grower is.
  const under = assessAggregateDisk([
    record(101, { growthBytes: 3 * MiB }),
    record(102, { growthBytes: 4 * MiB }),
  ])
  assert.equal(under.breached, false)
  assert.equal(under.actorPid, 102)
  assert.equal(under.capBytes, 10 * MiB, 'an explicitly configured cap below the floor bounds the total')
})

test('each session under its own tiny cap but over their total stops only the largest grower', () => {
  const assessment = assessAggregateDisk([
    record(202, { growthBytes: 6 * MiB }),
    record(101, { growthBytes: 9 * MiB }),
  ])
  assert.equal(assessment.breached, true)
  assert.equal(assessment.capBytes, 10 * MiB)
  assert.equal(assessment.actorPid, 101)
  assert.equal(selectAggregateActor([record(202, { growthBytes: 6 * MiB }), record(101, { growthBytes: 9 * MiB })]).pid, 101)
})

test('actor ties go to the lowest pid, and unusable or duplicate records do not skew the ranking', () => {
  const tied = [
    record(305, { growthBytes: 8 * MiB }),
    record(204, { growthBytes: 8 * MiB }),
    record(406, { growthBytes: 1 * MiB }),
  ]
  assert.equal(selectAggregateActor(tied).pid, 204, 'equal growth: the lowest pid is the one actor')
  assert.equal(assessAggregateDisk(tied).actorPid, 204)

  // A record with a shape the registry would never accept (a zero cap, a negative growth)
  // is dropped by the pure rule as well, and a duplicated pid keeps its newest start.
  const messy = [
    record(101, { growthBytes: 9 * MiB, startedAt: 1 }),
    record(101, { growthBytes: 2 * MiB, startedAt: 2 }),
    record(102, { capBytes: 0, growthBytes: 99 * MiB }),
    record(103, { growthBytes: -5 }),
    record(104, { growthBytes: Number.NaN }),
  ]
  const assessment = assessAggregateDisk(messy)
  assert.equal(assessment.count, 1)
  assert.equal(assessment.totalGrowthBytes, 2 * MiB)
  assert.equal(assessment.breached, false)
  assert.deepEqual(assessAggregateDisk([]), { totalGrowthBytes: 0, capBytes: null, count: 0, actorPid: null, breached: false })
})

test('the registry publishes 0600 records by staged rename for the real process, and reads them back', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-reg-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'home'))
  const env = stateEnv(root)
  const publisher = createDiskGrowthPublisher(record(process.pid, { procStartTime: procStartTime(process.pid), startedAt: 42, baselineBytes: 7 }), env)
  assert.equal(publisher.publish(1234), true)
  const path = diskGrowthRecordPath(process.pid, env)
  assert.equal(path, join(root, 'state', 'vajra', 'guardrails', `${process.pid}.json`))
  assert.equal(statSync(path).mode & 0o077, 0, 'the record is 0600')
  assert.deepEqual(readdirSync(guardrailsDir(env)), [`${process.pid}.json`], 'the staged rename leaves no temporary file behind')
  const live = readLiveDiskGrowthRecords(env)
  assert.equal(live.length, 1)
  assert.equal(live[0].growthBytes, 1234)
  assert.equal(live[0].baselineBytes, 7)
  assert.equal(publisher.assess().count, 1)
  publisher.remove()
  assert.equal(existsSync(path), false, 'a clean end removes the record')
  assert.deepEqual(readLiveDiskGrowthRecords(env), [])
  // A missing registry directory reads as empty, never as an error.
  assert.deepEqual(readLiveDiskGrowthRecords({ HOME: join(root, 'nope'), XDG_STATE_HOME: join(root, 'no-state') }), [])
})

test('registry records carry version 1; an unversioned older record reads, a newer version is not counted', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-ver-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'home'))
  const env = stateEnv(root)
  const publisher = createDiskGrowthPublisher(record(process.pid, { startedAt: 42 }), env)
  assert.equal(publisher.publish(10), true)
  const path = diskGrowthRecordPath(process.pid, env)
  const written = JSON.parse(readFileSync(path, 'utf-8'))
  assert.equal(written.version, 1, 'the writer stamps the format version')
  const { version: _dropped, ...unversioned } = written
  writeFileSync(path, `${JSON.stringify(unversioned)}\n`)
  chmodSync(path, 0o600)
  assert.equal(readDiskGrowthRecordFile(path, process.pid)?.version, 1, 'a record written before the version field reads as version 1')
  writeFileSync(path, `${JSON.stringify({ ...written, version: 2 })}\n`)
  chmodSync(path, 0o600)
  assert.equal(readDiskGrowthRecordFile(path, process.pid), null, 'a newer format version is refused, not counted')
  publisher.remove()
})

test('corrupt, loose-mode and foreign records are skipped and left alone; dead records are swept', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-sweep-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'home'))
  const env = stateEnv(root)
  const dir = guardrailsDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const write = (pid, body, mode = 0o600) => {
    const path = join(dir, `${pid}.json`)
    writeFileSync(path, body, { mode })
    chmodSync(path, mode)
    return path
  }
  // Dead: a well-shaped record whose process is not there. Readers sweep it by claiming it
  // aside, so it is gone afterwards and was never counted.
  const deadPid = spawnSync('true').pid
  const deadPath = write(deadPid, `${JSON.stringify(record(deadPid, { procStartTime: '999999' }))}\n`)
  // Corrupt: unparseable, and a well-shaped record under a loose mode. Both are skipped and
  // left where they are, because nobody can judge them.
  const corruptPath = write(910001, 'this is not json\n')
  const loosePath = write(910002, `${JSON.stringify(record(910002))}\n`, 0o644)
  // A name that is not a record at all is ignored.
  writeFileSync(join(dir, 'notes.txt'), 'hello\n')

  const live = readLiveDiskGrowthRecords(env, () => false)
  assert.deepEqual(live, [], 'nothing here is live, and the dead record is not counted')
  assert.equal(existsSync(deadPath), false, 'the dead record was swept')
  assert.equal(existsSync(corruptPath), true, 'a corrupt record is left alone')
  assert.equal(existsSync(loosePath), true, 'a loose-mode record is left alone')
})

test('sweeping and removal never delete a newer record that won the pid in between', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-race-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'home'))
  const env = stateEnv(root)
  const pid = 920001
  const path = diskGrowthRecordPath(pid, env)
  mkdirSync(guardrailsDir(env), { recursive: true, mode: 0o700 })
  const judged = record(pid, { procStartTime: '111', startedAt: 1 })
  const newer = record(pid, { procStartTime: '222', startedAt: 2, growthBytes: 5 })
  writeFileSync(path, `${JSON.stringify(judged)}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  // The liveness answer is where the race happens: this reader has just judged the old
  // record dead, and the file under its name is replaced (a new session reused the pid)
  // before it sweeps. The claim-aside must put the newer record back, not delete it.
  let swapped = false
  const live = (recordedPid, start) => {
    if (!swapped && start === '111') {
      swapped = true
      writeFileSync(path, `${JSON.stringify(newer)}\n`)
      chmodSync(path, 0o600)
      return false
    }
    return start === '222'
  }
  assert.deepEqual(readLiveDiskGrowthRecords(env, live), [])
  assert.equal(JSON.parse(readFileSync(path, 'utf-8')).startedAt, 2, 'the newer live record survived the sweep')

  // The same protection on clean-end removal: the first publisher's remove must not take
  // the second publisher's record.
  const first = createDiskGrowthPublisher(record(pid, { procStartTime: '111', startedAt: 1 }), env, live)
  const second = createDiskGrowthPublisher(record(pid, { procStartTime: '222', startedAt: 2 }), env, live)
  second.publish(5)
  first.remove()
  assert.equal(existsSync(path), true, 'removing a superseded record leaves the live one')
  second.remove()
  assert.equal(existsSync(path), false)
})

test('two guardrails over tiny caps: the largest grower breaches the aggregate, the other is warned and cleared', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-wiring-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dirA = join(root, 'a')
  const dirB = join(root, 'b')
  mkdirSync(join(root, 'home'))
  mkdirSync(dirA)
  mkdirSync(dirB)
  const env = stateEnv(root)
  // Fake pids (this process can own only one registry file), judged live by the injected
  // liveness, so both records count exactly as two real sessions' would.
  const alwaysLive = () => true
  const pubA = createDiskGrowthPublisher(record(930001, { capBytes: 10 * MiB }), env, alwaysLive)
  const pubB = createDiskGrowthPublisher(record(930002, { capBytes: 10 * MiB }), env, alwaysLive)
  const breachesA = []
  const breachesB = []
  const warningsB = []
  // Per-session caps are the same 10 MiB the records carry: 9 MiB and 6 MiB are each under
  // their own cap, and only together over the aggregate.
  const stopA = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 10 * MiB }, writableRoots: [dirA], intervalMs: 25, diskBaselineBytes: 0, diskGrowth: pubA, onBreach: breach => breachesA.push(breach) })
  const stopB = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 10 * MiB }, writableRoots: [dirB], intervalMs: 25, diskBaselineBytes: 0, diskGrowth: pubB, onBreach: breach => breachesB.push(breach), onAggregateWarning: warning => warningsB.push(warning) })
  t.after(() => { stopA(); stopB() })
  for (let i = 0; i < 9; i++) writeFileSync(join(dirA, `f${i}`), Buffer.alloc(MiB, 1))
  for (let i = 0; i < 6; i++) writeFileSync(join(dirB, `f${i}`), Buffer.alloc(MiB, 2))

  await waitFor(() => breachesA.length === 1, 'the largest grower to breach the aggregate')
  assert.equal(breachesA[0].kind, 'disk-aggregate')
  assert.match(breachesA[0].message, /the sessions together have written 15 MiB, over the aggregate disk-growth limit of 10 MiB across 2 sessions/)
  assert.equal(breachesB.length, 0, 'the smaller grower is not stopped')

  await waitFor(() => warningsB.some(warning => typeof warning === 'string' && /aggregate disk-growth limit of 10 MiB/.test(warning) && /left alone/.test(warning)), 'the other session to be warned')
  assert.equal(breachesB.length, 0)

  // The actor's record stays while its session is being stopped (removal is the clean-end
  // step when the watch stops), so the warning above could be computed from a snapshot that
  // still counted it. Once that watch stops, the other session's next tick clears the warning.
  stopA()
  await waitFor(() => warningsB.includes(null), 'the warning to clear once the actor is gone')
  stopB()
  assert.deepEqual(readdirSync(guardrailsDir(env)), [], 'both records are removed at the clean end')
})

test('a session past its own cap still breaches per-session first, not the aggregate', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-own-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'a')
  mkdirSync(join(root, 'home'))
  mkdirSync(dir)
  const env = stateEnv(root)
  const pub = createDiskGrowthPublisher(record(940001, { capBytes: 10 * MiB }), env, () => true)
  const breaches = []
  const stop = startGuardrails({ rootPid: process.pid, limits: { maxDiskBytes: 2 * MiB }, writableRoots: [dir], intervalMs: 25, diskBaselineBytes: 0, diskGrowth: pub, onBreach: breach => breaches.push(breach) })
  t.after(() => stop())
  for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}`), Buffer.alloc(MiB, 1))
  await waitFor(() => breaches.length === 1, 'the per-session breach')
  stop()
  assert.equal(breaches[0].kind, 'disk', 'its own cap, judged first, is the recorded reason')
  assert.match(breaches[0].message, /over the limit of 2 MiB/)
})

// --- Real confined sessions -------------------------------------------------

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-agg-e2e-')))
  const spawned = []
  t.after(async () => {
    for (const entry of spawned) { try { if (entry.child.exitCode === null) entry.child.kill('SIGKILL') } catch { /* gone */ } }
    // Wait for the close events themselves, bounded, not a fixed 300 ms.
    await Promise.race([
      Promise.allSettled(spawned.map(entry => entry.done)),
      delay(5000),
    ])
    await removeTree(root)
  })
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  const state = join(root, 'state')
  for (const dir of [home, xdg]) mkdirSync(dir, { recursive: true })
  // The disk poll normally ticks every 10 s, which would make each case below wait that out
  // several times over; the test knob shortens the tick (see `diskPollIntervalMs` in
  // `cli/shell.ts`). The ticks still measure real `du` growth in real sessions.
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: state, XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', VAJRA_DISK_POLL_MS: '500' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_HEADLESS

  function project(name, limits) {
    const dir = join(root, name)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}\n')
    const policy = { version: 1, paths: { 'src/': { write: true, delete: true } }, ...(limits === undefined ? {} : { limits }) }
    writeFileSync(join(dir, '.vajra.json'), `${JSON.stringify(policy, null, 2)}\n`)
    return dir
  }

  function spawnRun(projectDir, args) {
    const child = spawn(process.execPath, [cli, 'run', '--no-browser', '--headless', ...args], { cwd: projectDir, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, get stdout() { return stdout }, get stderr() { return stderr } })))
    const run = { child, pid: child.pid, done }
    spawned.push(run)
    return run
  }

  /** The record text (meta plus events) of the session that ran in `projectDir`, now ended. */
  function recordedFor(projectDir) {
    const activity = join(state, 'vajra', 'activity')
    for (const name of readdirSync(activity)) {
      const dir = join(activity, name)
      try {
        const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8'))
        if (meta.project !== projectDir) continue
        let events = ''
        try { events = readFileSync(join(dir, 'events.jsonl'), 'utf-8') } catch { /* no events file */ }
        return { meta, text: `${JSON.stringify(meta)}\n${events}` }
      } catch { /* not a readable session directory */ }
    }
    return null
  }

  return { root, env, state, project, spawnRun, recordedFor, dir: guardrailsDir(env) }
}

// Writes `files` MiB quickly, signals `src/wrote`, then waits for the host to create
// `src/release` before printing `done`. The host releases each writer exactly when the
// condition it is proving has happened (a breach, a published record, a sweep), so no case
// idles out a fixed sleep; a writer that is stopped or killed never reaches `done`.
function writerScript(files, ignoreTerm = false) {
  const write = `i=0; while [ $i -lt ${files} ]; do head -c 1048576 /dev/zero > src/f$i; i=$((i+1)); done`
  return `${ignoreTerm ? "trap '' TERM; " : ''}${write}; touch src/wrote; while [ ! -e src/release ]; do sleep 0.05; done; echo done`
}

const wrote = projectDir => existsSync(join(projectDir, 'src', 'wrote'))
const release = projectDir => writeFileSync(join(projectDir, 'src', 'release'), '')
function publishedGrowth(fx, pid) {
  try { return JSON.parse(readFileSync(diskGrowthRecordPath(pid, fx.env), 'utf-8')).growthBytes ?? 0 } catch { return 0 }
}

test('two sessions under their own caps but over the aggregate: the largest stops 124, the smaller completes', { skip }, async t => {
  const fx = fixture(t)
  const projectA = fx.project('a', { maxDisk: '10M' })
  const projectB = fx.project('b', { maxDisk: '10M' })
  // The actor ignores SIGTERM, so the SIGKILL that follows a breach a few seconds later is
  // what ends it: that keeps its registry record present while the smaller session's tick
  // (started just after, so a moment later) computes the same ranking and warns itself.
  const a = fx.spawnRun(projectA, ['--agent', 'none', '--', 'sh', '-c', writerScript(9, true)])
  await waitFor(() => existsSync(diskGrowthRecordPath(a.pid, fx.env)), 'session A to publish its registry record')
  await waitFor(() => wrote(projectA), 'session A to write its 9 MiB')
  // B stays alive on its release file until A has been stopped: A's first tick may run before
  // B's first publish of its 6 MiB (B started just after A), giving a harmless under-cap total,
  // and a later tick, with B's growth published, breaches. While A is then being stopped (the
  // SIGKILL follows the ignored SIGTERM seconds later), B's own ticks compute the same ranking
  // and warn B instead of stopping it.
  const b = fx.spawnRun(projectB, ['--agent', 'none', '--', 'sh', '-c', writerScript(6)])
  await waitFor(() => existsSync(diskGrowthRecordPath(b.pid, fx.env)), 'session B to publish its registry record')
  await waitFor(() => wrote(projectB), 'session B to write its 6 MiB')

  const resultA = await a.done
  assert.equal(resultA.code, 124, resultA.stderr)
  assert.match(resultA.stderr, /limit reached: the sessions together have written \d+ MiB, over the aggregate disk-growth limit of 10 MiB across 2 sessions; this session is the largest grower and is stopped; to allow more, raise --max-disk <size>/)
  const recordedA = fx.recordedFor(projectA)
  assert.ok(recordedA !== null, 'session A has an activity record')
  assert.match(recordedA.text, /stopped by a limit: the sessions together have written \d+ MiB, over the aggregate disk-growth limit of 10 MiB across 2 sessions/)

  release(projectB)
  const resultB = await b.done
  assert.equal(resultB.code, 0, resultB.stderr)
  assert.match(resultB.stdout, /done/)
  assert.doesNotMatch(resultB.stderr, /largest grower and is stopped/, 'the smaller grower was not the session stopped')
  const recordedB = fx.recordedFor(projectB)
  assert.ok(recordedB !== null, 'session B has an activity record')
  assert.doesNotMatch(recordedB.text, /stopped by a limit: the sessions together/, 'session B was warned, not stopped, by the aggregate')
})

test('two sessions whose growth stays under the aggregate both complete untouched', { skip }, async t => {
  const fx = fixture(t)
  const projectA = fx.project('a', { maxDisk: '10M' })
  const projectB = fx.project('b', { maxDisk: '10M' })
  // Each writes 3 MiB and waits. The host releases them only once both records publish
  // their growth: publishing precedes assessing on every tick, so the tick that published
  // the second record assessed the aggregate (6 MiB, under the 10 MiB cap) with both
  // sessions' full growth counted, instead of the sessions ending before any tick.
  const a = fx.spawnRun(projectA, ['--agent', 'none', '--', 'sh', '-c', writerScript(3)])
  const b = fx.spawnRun(projectB, ['--agent', 'none', '--', 'sh', '-c', writerScript(3)])
  await waitFor(() => wrote(projectA) && wrote(projectB), 'both writers to write')
  await waitFor(() => publishedGrowth(fx, a.pid) >= 3 * MiB && publishedGrowth(fx, b.pid) >= 3 * MiB, 'both sessions to publish their growth')
  release(projectA)
  release(projectB)
  const [resultA, resultB] = await Promise.all([a.done, b.done])
  assert.equal(resultA.code, 0, resultA.stderr)
  assert.equal(resultB.code, 0, resultB.stderr)
  assert.doesNotMatch(resultA.stderr, /limit reached/)
  assert.doesNotMatch(resultB.stderr, /limit reached/)
})

test('a session with the disk cap disabled publishes no record and is counted by nobody', { skip }, async t => {
  const fx = fixture(t)
  const projectDir = fx.project('off')
  const session = fx.spawnRun(projectDir, ['--agent', 'none', '--max-disk', '0', '--', 'sh', '-c', writerScript(15)])
  // While it runs (its `wrote` marker is touched only after the 15 MiB are written, well past
  // the startup at which a publish would have happened), the registry must hold no file for
  // its outer pid: it is the only session, so the directory must be empty.
  await waitFor(() => wrote(projectDir), 'the disabled-cap session to write and keep running')
  const names = existsSync(fx.dir) ? readdirSync(fx.dir) : []
  assert.deepEqual(names.filter(name => name === `${session.pid}.json`), [], 'no registry record for the disabled-cap session')
  assert.deepEqual(names, [], 'the registry holds nothing at all while only the disabled session runs')
  release(projectDir)
  const result = await session.done
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /done/, '15 MiB written under a disabled cap completes')
  assert.doesNotMatch(result.stderr, /limit reached/)
})

test('a SIGKILLed session record is swept by the next session and no longer counted', { skip }, async t => {
  const fx = fixture(t)
  const projectA = fx.project('a', { maxDisk: '10M' })
  const projectB = fx.project('b', { maxDisk: '10M' })
  const victim = fx.spawnRun(projectA, ['--agent', 'none', '--', 'sh', '-c', writerScript(9)])
  await waitFor(() => existsSync(diskGrowthRecordPath(victim.pid, fx.env)), 'the victim to publish its registry record')
  victim.child.kill('SIGKILL')
  await victim.done
  const deadPath = diskGrowthRecordPath(victim.pid, fx.env)
  assert.equal(existsSync(deadPath), true, 'a SIGKILLed session cannot remove its own record')

  // The next capped session ticks, sweeps the dead record instead of counting its 9 MiB,
  // and finishes cleanly, removing its own record on the way out. The host releases it only
  // once the sweep has happened, so its last ticks ran with the dead record already gone.
  const b = fx.spawnRun(projectB, ['--agent', 'none', '--', 'sh', '-c', writerScript(3)])
  await waitFor(() => !existsSync(deadPath), 'the next session to sweep the dead record on its tick')
  release(projectB)
  const resultB = await b.done
  assert.equal(resultB.code, 0, resultB.stderr)
  assert.doesNotMatch(resultB.stderr, /limit reached/)
  assert.equal(existsSync(deadPath), false, 'the dead record was swept by a reader')
  assert.deepEqual(existsSync(fx.dir) ? readdirSync(fx.dir) : [], [], 'no registry records remain afterwards')
})
