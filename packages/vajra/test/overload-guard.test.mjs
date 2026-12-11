import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * The part of overload protection that touches the machine, against a fake /proc and a fake kill: parsing, the tree, the
 * host, and the guard loop's signalling (which branch, never a reused pid, escalation to a stop of the session).
 */

const { parseStat, readTree, readHost, startOverloadGuard } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'overload-guard.js')).href)

// A line as the kernel writes it: pid (name) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime prio nice threads itreal starttime vsize rss ...
const line = (pid, name, ppid, { utime = 0, stime = 0, start = 1000, rssPages = 100 } = {}) =>
  `${pid} (${name}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000000 ${rssPages} 0 0 0`

function fakeProc(t, processes, { loadavg = '0.50 0.40 0.30 1/200 999', meminfo = 'MemTotal:       16000000 kB\nMemAvailable:    9000000 kB\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-fakeproc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const p of processes) {
    mkdirSync(join(root, String(p.pid)))
    writeFileSync(join(root, String(p.pid), 'stat'), line(p.pid, p.name, p.ppid, p))
    writeFileSync(join(root, String(p.pid), 'cmdline'), (p.args ?? [p.name]).join('\0') + '\0')
  }
  mkdirSync(join(root, 'self'))
  writeFileSync(join(root, 'loadavg'), loadavg)
  writeFileSync(join(root, 'meminfo'), meminfo)
  return root
}

test('a stat line is parsed even when the name holds spaces and parentheses', () => {
  const stat = parseStat(42, line(42, 'we ird) (name', 7, { utime: 30, stime: 12, start: 5555, rssPages: 250 }))
  assert.deepEqual(stat, { pid: 42, ppid: 7, name: 'we ird) (name', start: '5555', cpuTicks: 42, rss: 250 * 4096 })
  assert.equal(parseStat(1, 'garbage'), null)
  assert.equal(parseStat(1, '1 (x) S notanumber'), null)
})

test('the tree is the root and everything under it, from a /proc directory', t => {
  const root = fakeProc(t, [
    { pid: 100, name: 'bwrap', ppid: 1 }, { pid: 101, name: 'node', ppid: 100 }, { pid: 102, name: 'sh', ppid: 101 },
    { pid: 103, name: 'claude', ppid: 102, rssPages: 5000 }, { pid: 900, name: 'unrelated', ppid: 1 },
  ])
  const tree = readTree(100, root)
  assert.deepEqual(tree.map(p => p.pid).sort(), [100, 101, 102, 103])
  assert.equal(tree.find(p => p.pid === 103).rss, 5000 * 4096)
  assert.deepEqual(readTree(555, root), [], 'a root that is gone has no tree')
  assert.deepEqual(readTree(100, join(root, 'nope')), [], 'an unreadable /proc is empty, not a throw')
})

test('the host is the load, the cores and the memory numbers', t => {
  const root = fakeProc(t, [], { loadavg: '7.25 3.00 2.00 3/300 12', meminfo: 'MemTotal:       8000000 kB\nMemFree:         100 kB\nMemAvailable:    2000000 kB\n' })
  assert.deepEqual(readHost(root, 12), { cores: 12, load1: 7.25, memTotal: 8000000 * 1024, memAvailable: 2000000 * 1024 })
  assert.deepEqual(readHost(join(root, 'nope'), 4), { cores: 4, load1: 0, memTotal: 0, memAvailable: 0 })
})

const CHAIN = [{ pid: 100, name: 'bwrap', ppid: 1 }, { pid: 101, name: 'node', ppid: 100 }, { pid: 102, name: 'sh', ppid: 101 }, { pid: 103, name: 'claude', ppid: 102 }]
const protectedChain = () => new Set([100, 101, 102, 103])

test('a quiet session is never signalled and never reported', async t => {
  const root = fakeProc(t, CHAIN)
  const events = []; const kills = []
  const stop = startOverloadGuard({ rootPid: 100, procRoot: root, intervalMs: 10, protectedPids: protectedChain, onEvent: e => events.push(e), onStop: () => assert.fail('no stop'), kill: (pid, signal) => kills.push([pid, signal]) })
  t.after(stop)
  await delay(120)
  assert.deepEqual(events, [])
  assert.deepEqual(kills, [])
})

test('past the grace period the heaviest branch is signalled, the agent is not, and a reused pid is spared', async t => {
  const crowd = Array.from({ length: 30 }, (_, i) => ({ pid: 1000 + i, name: 'sleep', ppid: 500 }))
  const root = fakeProc(t, [...CHAIN, { pid: 500, name: 'node', ppid: 103, args: ['node', '/work/node_modules/.bin/vite'] }, ...crowd])
  // One member of the branch is replaced by a different process with the same pid after it was sampled: its start time differs.
  const events = []; const kills = []
  const stop = startOverloadGuard({
    rootPid: 100, procRoot: root, intervalMs: 10, limits: { processesWarn: 10, processesHard: 20, graceMs: 40 }, protectedPids: protectedChain,
    onEvent: (e, text) => events.push({ e, text }), onStop: () => {}, kill: (pid, signal) => kills.push([pid, signal]),
  })
  t.after(stop)
  // Swap pid 1007 for a "new" process, as a pid reuse would, before the guard can act.
  writeFileSync(join(root, '1007', 'stat'), line(1007, 'other', 1, { start: 99999 }))
  await delay(400)
  const types = events.map(x => x.e.type)
  assert.equal(types[0], 'warn')
  assert.ok(types.includes('act'), types.join())
  const act = events.find(x => x.e.type === 'act')
  assert.equal(act.e.victim.pid, 500)
  assert.equal(act.e.victim.name, 'node vite', 'named from its command line, not the thread name')
  assert.match(act.text, /stopped node vite and the 29 processes under it/)
  const termed = kills.filter(([, s]) => s === 'SIGTERM').map(([pid]) => pid)
  assert.ok(termed.includes(500) && termed.includes(1000), 'the branch is signalled')
  for (const pid of [100, 101, 102, 103]) assert.ok(!termed.includes(pid), `the agent chain is spared (${pid})`)
  assert.ok(!termed.includes(1007), 'a pid that is no longer the sampled process is never signalled')
})

test('when acting does not help the session is stopped, once', async t => {
  const crowd = Array.from({ length: 30 }, (_, i) => ({ pid: 1000 + i, name: 'sleep', ppid: 500 }))
  const root = fakeProc(t, [...CHAIN, { pid: 500, name: 'node', ppid: 103 }, ...crowd])
  const stops = []
  const texts = []
  const stop = startOverloadGuard({
    rootPid: 100, procRoot: root, intervalMs: 5, limits: { processesWarn: 10, processesHard: 20, graceMs: 15 }, protectedPids: protectedChain,
    onEvent: (event, text) => texts.push(text), onStop: reason => stops.push(reason), kill: () => {},
  })
  t.after(stop)
  await delay(500)
  assert.equal(stops.length, 1, 'asked for once')
  assert.match(stops[0], /30|31|3\d processes/)
  const stopText = texts.find(text => text.includes('stopping the session'))
  assert.ok(stopText !== undefined, 'the stop was said')
  assert.match(stopText, /stopping the session; these machine-wide thresholds cannot be raised; turn overload protection off with --no-overload-guard, or overload\.enabled: false in your configuration/, 'the stop line names the measured overload and the exact switch that turns the protection off')
})

test('the level is reported when it changes', async t => {
  const crowd = Array.from({ length: 30 }, (_, i) => ({ pid: 1000 + i, name: 'sleep', ppid: 500 }))
  const root = fakeProc(t, [...CHAIN, { pid: 500, name: 'node', ppid: 103 }, ...crowd])
  const levels = []
  const stop = startOverloadGuard({
    rootPid: 100, procRoot: root, intervalMs: 10, limits: { processesWarn: 10, processesHard: 20, graceMs: 100_000 }, protectedPids: protectedChain,
    onEvent: () => {}, onLevel: (level, why) => levels.push([level, why]), onStop: () => {}, kill: () => {},
  })
  t.after(stop)
  await delay(100)
  assert.equal(levels.length, 1, 'one change, not one per sample')
  assert.equal(levels[0][0], 'critical')
  assert.match(levels[0][1], /processes/)
})
