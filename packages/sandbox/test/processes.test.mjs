import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listProcesses,
  listLinuxProcesses,
  processExists,
  descendantsOf,
  parentOf,
  descendants,
} from '../dist/index.js'
import * as processes from '../dist/processes.js'

test('the Linux reader is exported from both the index and the processes submodule', () => {
  assert.equal(processes.listLinuxProcesses, listLinuxProcesses)
})

test('listProcesses with a linux override reads a directory, and a non-Linux platform gets an empty list', t => {
  const proc = mkdtempSync(join(tmpdir(), 'vajra-sandbox-proc-'))
  t.after(() => rmSync(proc, { recursive: true, force: true }))
  mkdirSync(join(proc, '100'))
  writeFileSync(join(proc, '100', 'stat'), '100 (worker) S 1 100 100 0 100 0 0 0 0 0\n')
  writeFileSync(join(proc, '100', 'cmdline'), 'worker\0--x\0')
  mkdirSync(join(proc, '101'))
  writeFileSync(join(proc, '101', 'stat'), '101 (child (x)) S 100 101 100 0 -1 0 0 0 0 0\n')
  // No cmdline file: the process is still listed (it may have just exited).
  const all = listLinuxProcesses(proc)
  assert.deepEqual(all.map(p => p.pid), [100, 101])
  assert.deepEqual(all[0].args, ['worker', '--x'])
  assert.equal(all[0].argsExact, true)
  assert.deepEqual(all[1].args, [])
  assert.equal(descendants(100, proc).length, 1)

  // The same directory through the portable entry points, and no list at all
  // for a platform with no /proc to read.
  assert.deepEqual(listProcesses({ platform: 'linux', procRoot: proc }).map(p => p.pid), [100, 101])
  assert.deepEqual(listProcesses(proc).map(p => p.pid), [100, 101])
  assert.deepEqual(listProcesses({ platform: 'freebsd' }), [])
  assert.deepEqual(listProcesses('freebsd'), [])
})

test('descendantsOf, parentOf and freeze descendants share one walk, cycles included', () => {
  const table = [
    { pid: 100, ppid: 1, name: 'worker', args: ['worker'] },
    { pid: 101, ppid: 100, name: 'build', args: ['build'] },
    { pid: 102, ppid: 101, name: 'cc', args: ['cc'] },
    { pid: 103, ppid: 100, name: 'test', args: ['test'] },
  ]
  assert.deepEqual(descendantsOf(100, table), [101, 103, 102])
  assert.deepEqual(descendants(100, () => table), [101, 103, 102])
  assert.deepEqual(descendants(102, table), [])
  assert.equal(parentOf(102, table), 101)
  assert.equal(parentOf(100, table), 1)
  assert.equal(parentOf(999, table), null)
  const cyclic = [...table, { pid: 300, ppid: 301, name: 'a', args: [] }, { pid: 301, ppid: 300, name: 'b', args: [] }]
  assert.deepEqual(descendantsOf(300, cyclic), [301])
})

test('processExists counts EPERM as existing and only ESRCH (or nonsense) as gone', () => {
  const killHow = code => () => { const e = new Error(code); e.code = code; throw e }
  assert.equal(processExists(42, () => {}), true)
  assert.equal(processExists(42, killHow('EPERM')), true)
  assert.equal(processExists(42, killHow('ESRCH')), false)
  assert.equal(processExists(0), false)
  assert.equal(processExists(-3), false)
  assert.equal(processExists(process.pid), true)
})
