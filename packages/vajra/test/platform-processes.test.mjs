import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const {
  listProcesses,
  listLinuxProcesses,
  processExists,
  processGone,
  descendantsOf,
  parentOf,
  waitGone,
} = await import(pathToFileURL(join(dist, 'platform', 'processes.js')).href)
const { findAgent, findCommand, findShellInnerPid } = await import(pathToFileURL(join(dist, 'session', 'resume.js')).href)
const { countTree } = await import(pathToFileURL(join(dist, 'session', 'guardrails.js')).href)

test('listProcesses for a non-Linux platform is an empty list, not a guess', () => {
  assert.deepEqual(listProcesses({ platform: 'freebsd' }), [])
  assert.deepEqual(listProcesses('freebsd'), [])
})

test('the Linux reader keeps reading /proc: stat fields after the last paren, NUL-split argv, exact args', t => {
  const proc = mkdtempSync(join(tmpdir(), 'vajra-proc-read-'))
  t.after(() => rmSync(proc, { recursive: true, force: true }))
  const add = (pid, comm, ppid, pgrp, tpgid, argv) => {
    mkdirSync(join(proc, String(pid)))
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${pgrp} ${pgrp} 0 ${tpgid} 0 0 0 0 0\n`)
    writeFileSync(join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0')
  }
  add(100, 'bwrap', 1, 100, -1, ['bwrap', '--proc', '/proc'])
  add(101, 'sh (weird) name', 100, 101, 101, ['/bin/bash', '/home/a/.local/bin/claude', '--continue'])
  add(102, 'node', 101, 102, 101, ['node', '/path/with space/claude.js'])
  mkdirSync(join(proc, '103')) // vanished between the listing and the reads
  writeFileSync(join(proc, 'notapid'), 'ignore me')

  const all = listLinuxProcesses(proc)
  assert.deepEqual(all.map(p => p.pid), [100, 101, 102], 'the vanished pid is skipped and list order is kept')
  const agent = all.find(p => p.pid === 101)
  assert.equal(agent.name, 'sh (weird) name')
  assert.equal(agent.ppid, 100)
  assert.equal(agent.pgrp, 101)
  assert.equal(agent.tpgid, 101)
  assert.deepEqual(agent.args, ['/bin/bash', '/home/a/.local/bin/claude', '--continue'])
  assert.equal(agent.argsExact, true)
  assert.deepEqual(all.find(p => p.pid === 102).args, ['node', '/path/with space/claude.js'], 'a word holding a space stays one word on Linux')

  // The same directory passed as a string is read as /proc by the portable entry points.
  assert.deepEqual(listProcesses(proc).map(p => p.pid), [100, 101, 102])
  assert.deepEqual(listProcesses({ platform: 'linux', procRoot: proc }).map(p => p.pid), [100, 101, 102])
  assert.deepEqual(listLinuxProcesses(join(proc, 'missing')), [], 'a missing /proc is an empty list, not a crash')
})

test('processExists uses signal 0, counts EPERM as existing, and refuses pids that name nothing', () => {
  const killHow = code => () => { const e = new Error(code); e.code = code; throw e }
  assert.equal(processExists(1234, () => {}), true)
  assert.equal(processExists(1234, killHow('EPERM')), true, "another person's process exists")
  assert.equal(processExists(1234, killHow('ESRCH')), false)
  assert.equal(processExists(1234, killHow('EINVAL')), false)
  for (const bad of [0, -1, 1.5, NaN]) {
    let called = false
    assert.equal(processExists(bad, () => { called = true }), false, String(bad))
    assert.equal(called, false, 'signal 0 is never sent to a pid that names no process')
  }
  assert.equal(processExists(process.pid), true)
  assert.equal(processGone(process.pid), false)
})

test('a real child is reported existing, then gone once waited for', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  try {
    assert.equal(processExists(child.pid), true)
    assert.equal(await waitGone(child.pid, 200, { intervalMs: 20 }), false, 'still running at the deadline')
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('exit', resolve))
    assert.equal(await waitGone(child.pid, 2000, { intervalMs: 20 }), true)
    assert.equal(processGone(child.pid), true)
  } finally {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
})

const TABLE = [
  { pid: 100, ppid: 1, name: 'bwrap', args: ['bwrap'] },
  { pid: 101, ppid: 100, name: 'bash', args: ['bash'], pgrp: 101, tpgid: 101 },
  { pid: 102, ppid: 101, name: 'claude', args: ['claude', '--model', 'x'], pgrp: 102, tpgid: 101 },
  { pid: 103, ppid: 101, name: 'sleep', args: ['sleep', '30'] },
  { pid: 200, ppid: 1, name: 'other', args: ['other'] },
]

test('descendantsOf and parentOf walk a supplied table and cannot loop on a cycle', () => {
  assert.deepEqual(descendantsOf(100, TABLE), [101, 102, 103])
  assert.deepEqual(descendantsOf(103, TABLE), [])
  assert.equal(parentOf(102, TABLE), 101)
  assert.equal(parentOf(999, TABLE), null)
  const cyclic = [...TABLE, { pid: 300, ppid: 301, name: 'a', args: ['a'] }, { pid: 301, ppid: 300, name: 'b', args: ['b'] }]
  assert.deepEqual(descendantsOf(300, cyclic), [301], 'a cycle in the table terminates')
  // A lister function is accepted too.
  assert.deepEqual(descendantsOf(101, () => TABLE), [102, 103])
})

test('the real list contains this process, with the fields /proc gives', () => {
  const self = listProcesses().find(p => p.pid === process.pid)
  assert.ok(self, 'our own pid is listed')
  assert.equal(typeof self.ppid, 'number')
  assert.equal(self.argsExact, true)
  assert.ok(self.args.length > 0)
  assert.ok(self.name.length > 0)
})

test('findAgent works on a supplied table: foreground first, then newest, and the root itself counts', () => {
  const table = [
    { pid: 100, ppid: 1, name: 'sh', args: ['sh'] },
    // Older agent, in the foreground group: it is the one in use.
    { pid: 101, ppid: 100, name: 'claude', args: ['claude'], pgrp: 55, tpgid: 55 },
    // Newer agent, background: foreground still wins.
    { pid: 102, ppid: 100, name: 'opencode', args: ['opencode'], pgrp: 56, tpgid: 55 },
  ]
  // The chosen process's real argv and exactness travel with it, for the restart rebuild.
  assert.deepEqual(findAgent(100, table), { name: 'claude', pid: 101, argv: ['claude'], argvExact: true })
  const noForeground = table.map(p => ({ ...p, pgrp: 1, tpgid: 2 }))
  assert.deepEqual(findAgent(100, noForeground), { name: 'opencode', pid: 102, argv: ['opencode'], argvExact: true }, 'with no foreground agent the newest wins')
  assert.deepEqual(findAgent(101, table), { name: 'claude', pid: 101, argv: ['claude'], argvExact: true }, 'the root may be the agent itself')
  assert.equal(findAgent(999, table), null)
  // The older {parent, argv} spellings a table might carry are normalised too.
  assert.deepEqual(
    findAgent(100, [{ pid: 100, parent: 1, argv: ['sh'] }, { pid: 105, parent: 100, argv: ['node', '/x/codex.js'] }]),
    { name: 'codex', pid: 105, argv: ['node', '/x/codex.js'], argvExact: true },
  )
})

test('findAgent falls back to the executable name only when args are inexact', () => {
  // A supplied table marked inexact: argv[0] was split at the space in the
  // path, so it no longer names the agent; the entry's name still does.
  const table = [
    { pid: 100, ppid: 1, name: 'sh', args: ['sh'] },
    { pid: 101, ppid: 100, name: 'claude', args: ['/home/a/My', 'Apps/claude', '--continue'], argsExact: false },
  ]
  assert.deepEqual(findAgent(100, table), { name: 'claude', pid: 101, argv: ['/home/a/My', 'Apps/claude', '--continue'], argvExact: false })
  const exact = table.map(p => ({ ...p, argsExact: true, name: 'whatever' }))
  assert.equal(findAgent(100, exact), null, 'an exact argv is trusted as-is')
})

test('findCommand and findShellInnerPid work on a supplied table', () => {
  const table = [
    { pid: 100, ppid: 1, name: 'bwrap', args: ['bwrap', 'node', '/x/shell-inner.js'] },
    { pid: 101, ppid: 100, name: 'node', args: ['node', '/usr/lib/shell-inner.js'] },
    { pid: 102, ppid: 101, name: 'mytool', args: ['/opt/mytool', '--serve'] },
    { pid: 103, ppid: 101, name: 'node', args: ['node', '/opt/mytool.js', '--other'] },
  ]
  assert.equal(findShellInnerPid(100, table), 101, 'bubblewrap naming shell-inner.js is not the inner guard')
  assert.equal(findCommand(100, ['mytool', '--serve'], table), 102)
  assert.equal(findCommand(100, ['mytool'], table), 103, 'the newest match wins, as before')
  assert.equal(findCommand(100, [], table), null)
})

test('countTree counts a supplied table the same way it counted /proc', () => {
  assert.equal(countTree(100, TABLE), 4)
  assert.equal(countTree(101, TABLE), 3)
  assert.equal(countTree(999, TABLE), 0, 'a pid that is gone counts as zero')
  assert.equal(countTree(100, () => TABLE), 4)
})
