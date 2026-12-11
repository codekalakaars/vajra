import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Overload protection, the decision logic: warn at a soft limit, act only when a hard limit has held for the grace period
 * and this session is a main cause, stop the session when acting does not help. Pure: samples in, events out.
 */

const { OverloadState, DEFAULT_LIMITS } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'overload.js')).href)

const MIB = 1024 ** 2
const GIB = 1024 ** 3
const proc = (pid, ppid, name, over = {}) => ({ pid, ppid, name, rss: 20 * MIB, cpuTicks: 0, ...over })
const host = (over = {}) => ({ cores: 12, load1: 1, memTotal: 16 * GIB, memAvailable: 10 * GIB, ...over })

// bwrap(100) -> inner guard(101) -> sh(102) -> agent(103) -> { node tool(104) -> children(105,106), vite(107) }
const chain = new Set([100, 101, 102, 103])
const tree = (extra = []) => [
  proc(100, 1, 'bwrap'), proc(101, 100, 'node'), proc(102, 101, 'sh'), proc(103, 102, 'claude', { rss: 300 * MIB }),
  proc(104, 103, 'node', { rss: 50 * MIB }), proc(105, 104, 'tsc', { rss: 50 * MIB }), proc(106, 104, 'tsc', { rss: 50 * MIB }),
  proc(107, 103, 'vite', { rss: 40 * MIB }), ...extra,
]
const at = seconds => seconds * 1000
const state = (limits = {}) => new OverloadState({ ...DEFAULT_LIMITS, ...limits }, () => chain)
const step = (s, seconds, over = {}) => s.step({ at: at(seconds), host: host(over.host), procs: over.procs ?? tree(), ticksPerSecond: 100 })

test('a normal busy session says nothing: a build that uses every core is not an overload', () => {
  const s = state()
  for (let t = 0; t < 600; t += 2) {
    // Load at the core count (a full build), plenty of memory, a modest tree.
    const events = step(s, t, { host: { load1: 12 }, procs: tree([proc(200, 107, 'cc1', { cpuTicks: t * 100 })]) })
    assert.deepEqual(events, [], `no event at ${t}s`)
  }
  assert.equal(s.level, 'ok')
})

test('a process explosion warns once, then recovers when it clears', () => {
  const s = state({ processesWarn: 14, processesHard: 50 })
  const many = n => Array.from({ length: n }, (_, i) => proc(1000 + i, 107, 'sleep'))
  assert.deepEqual(step(s, 0, { procs: tree(many(2)) }), [])
  const warn = step(s, 2, { procs: tree(many(8)) })
  assert.equal(warn.length, 1)
  assert.equal(warn[0].type, 'warn')
  assert.equal(warn[0].measure, 'processes')
  assert.equal(warn[0].hard, false)
  assert.equal(s.level, 'warning')
  assert.deepEqual(step(s, 4, { procs: tree(many(9)) }), [], 'one warning per episode')
  const recovered = step(s, 6, { procs: tree(many(1)) })
  assert.deepEqual(recovered.map(e => e.type), ['recover'])
  assert.equal(s.level, 'ok')
  assert.equal(step(s, 8, { procs: tree(many(9)) })[0].type, 'warn', 'a new episode warns again')
})

test('a hard limit acts only after the grace period, on the heaviest branch outside the protected chain', () => {
  const s = state({ processesWarn: 5, processesHard: 12, graceMs: 10_000 })
  // 20 sleeps under vite(107): vite's branch is the heaviest by process count; the agent and its chain are protected.
  const procs = tree(Array.from({ length: 20 }, (_, i) => proc(1000 + i, 107, 'sleep')))
  const first = step(s, 0, { procs })
  assert.deepEqual(first.map(e => e.type), ['warn'])
  assert.equal(first[0].hard, true)
  assert.equal(s.level, 'critical')
  assert.deepEqual(step(s, 5, { procs }), [], 'inside the grace period nothing is done')
  const acted = step(s, 10, { procs })
  assert.deepEqual(acted.map(e => e.type), ['act'])
  assert.equal(acted[0].victim.pid, 107)
  assert.equal(acted[0].victim.name, 'vite')
  assert.equal(acted[0].victim.subtreeSize, 21)
  assert.ok(!chain.has(acted[0].victim.pid), 'the agent chain is never the victim while there is anything else')
})

test('memory pressure picks the branch holding the most memory, not the one with the most processes', () => {
  const s = state({ graceMs: 4000 })
  const hog = [proc(300, 103, 'python', { rss: 6 * GIB }), proc(301, 103, 'sleep'), proc(302, 103, 'sleep'), proc(303, 103, 'sleep')]
  // The machine is almost out of memory and this session holds most of what is in use: it is responsible.
  const pressure = { host: { memAvailable: 0.5 * GIB } }
  assert.equal(step(s, 0, { ...pressure, procs: tree(hog) })[0].type, 'warn')
  const acted = step(s, 4, { ...pressure, procs: tree(hog) })
  assert.equal(acted[0].type, 'act')
  assert.equal(acted[0].victim.name, 'python')
  assert.equal(acted[0].measure, 'memory')
})

test('a host-wide overload this session did not cause is warned about and never acted on', () => {
  const s = state({ graceMs: 2000 })
  // Load far over the limit, but the session uses no CPU: something else is the cause.
  const events = []
  for (let t = 0; t <= 20; t += 2) events.push(...step(s, t, { host: { load1: 60 } }))
  assert.deepEqual(events.map(e => e.type), ['warn'])
  assert.equal(events[0].responsible, false)
  assert.equal(s.level, 'critical')
})

test('a session that is the cause of a host load overload is acted on after the grace period', () => {
  const s = state({ graceMs: 6000 })
  let ticks = 0
  const sample = t => {
    ticks += 2 * 100 * 8 // eight cores busy for two seconds
    return tree([proc(400, 103, 'cc', { cpuTicks: ticks }), proc(401, 400, 'cc', { cpuTicks: ticks })])
  }
  const events = []
  for (let t = 0; t <= 12; t += 2) events.push(...step(s, t, { host: { load1: 60 }, procs: sample(t) }))
  const types = events.map(e => e.type)
  assert.equal(types[0], 'warn')
  assert.ok(types.includes('act'), `acted: ${types}`)
  assert.equal(events.find(e => e.type === 'act').victim.pid, 400, 'the busy branch, not the agent')
})

test('acting again waits another grace period, and the session is stopped after three actions that did not help', () => {
  const s = state({ processesWarn: 5, processesHard: 12, graceMs: 4000 })
  const procs = tree(Array.from({ length: 20 }, (_, i) => proc(1000 + i, 107, 'sleep')))
  const types = []
  for (let t = 0; t <= 24; t += 2) types.push(...step(s, t, { procs }).map(e => e.type))
  assert.deepEqual(types.filter(type => type !== 'warn'), ['act', 'act', 'act', 'stop'])
  const times = []
  const s2 = state({ processesWarn: 5, processesHard: 12, graceMs: 4000 })
  for (let t = 0; t <= 24; t += 2) if (step(s2, t, { procs }).some(e => e.type === 'act')) times.push(t)
  assert.deepEqual(times, [4, 8, 12], 'one action per grace period')
})

test('with nothing to stop but the agent, the session is stopped', () => {
  const s = state({ processesWarn: 3, processesHard: 4, graceMs: 2000 })
  const only = [proc(100, 1, 'bwrap'), proc(101, 100, 'node'), proc(102, 101, 'sh'), proc(103, 102, 'claude')]
  const crowd = [...only, ...Array.from({ length: 2 }, (_, i) => proc(500 + i, 103, 'sleep'))]
  // Four protected plus two others is six: over the hard limit of four, but the others are small. Make everything protected.
  const everything = new OverloadState({ ...DEFAULT_LIMITS, processesWarn: 3, processesHard: 4, graceMs: 2000 }, () => new Set(crowd.map(p => p.pid)))
  const events = []
  for (let t = 0; t <= 6; t += 2) events.push(...everything.step({ at: at(t), host: host(), procs: crowd, ticksPerSecond: 100 }))
  assert.ok(events.some(e => e.type === 'stop'), events.map(e => e.type).join())
  void s
})

test('dropping back under the hard limit resets the grace timer', () => {
  const s = state({ processesWarn: 12, processesHard: 20, graceMs: 6000 })
  const big = tree(Array.from({ length: 20 }, (_, i) => proc(1000 + i, 107, 'sleep')))
  const calm = tree(Array.from({ length: 2 }, (_, i) => proc(1000 + i, 107, 'sleep')))
  step(s, 0, { procs: big })
  step(s, 4, { procs: big })
  assert.deepEqual(step(s, 6, { procs: calm }).map(e => e.type), ['recover'])
  step(s, 8, { procs: big })
  assert.deepEqual(step(s, 12, { procs: big }), [], 'the clock restarted at 8s, so 12s is only 4s into a 6s grace')
  assert.deepEqual(step(s, 14, { procs: big }).map(e => e.type), ['act'])
})

test('explicit memory and cpu limits for the session warn at 80% and act at the limit', () => {
  const s = state({ maxMemoryBytes: 1 * GIB, graceMs: 2000 })
  const at80 = tree([proc(600, 103, 'node', { rss: 700 * MIB })]) // 300+20*3+50+50+50+40+700 > 800 MiB
  assert.equal(step(s, 0, { procs: at80 })[0].type, 'warn')
  const over = tree([proc(600, 103, 'node', { rss: 1 * GIB })])
  step(s, 2, { procs: over })
  const acted = step(s, 4, { procs: over })
  assert.equal(acted.find(e => e.type === 'act').victim.pid, 600)

  const c = state({ maxCpuCores: 2, graceMs: 2000 })
  let ticks = 0
  const events = []
  for (let t = 0; t <= 8; t += 2) { ticks += 2 * 100 * 4; events.push(...step(c, t, { procs: tree([proc(700, 103, 'cc', { cpuTicks: ticks })]) })) }
  assert.ok(events.some(e => e.type === 'act' && e.measure === 'cpu'), events.map(e => e.type).join())
})

test('a process that stands between the protected chain and the root is never the victim', () => {
  // bwrap(100) -> bwrap(110) -> node(101) -> sh(102) -> agent(103) -> hog(300). Only 101..103 are named protected;
  // 110 holds them up, so it must not be chosen even though its subtree is the heaviest of all.
  const procs = [proc(100, 1, 'bwrap'), proc(110, 100, 'bwrap'), proc(101, 110, 'node'), proc(102, 101, 'sh'), proc(103, 102, 'claude'), proc(300, 103, 'hog', { rss: 6 * GIB })]
  const s = new OverloadState({ ...DEFAULT_LIMITS, graceMs: 2000 }, () => new Set([100, 101, 102, 103]))
  const pressure = { host: { memAvailable: 0.5 * GIB }, procs }
  step(s, 0, pressure)
  const acted = step(s, 2, pressure)
  assert.equal(acted[0].type, 'act')
  assert.equal(acted[0].victim.pid, 300, 'the hog, not the bwrap that holds the session up')
})
