import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listProcesses,
  listLinuxProcesses,
  parseMacPsOutput,
  processExists,
  descendantsOf,
  parentOf,
  descendants,
} from '../dist/index.js'
import * as processes from '../dist/processes.js'

const MAC_PS = [
  '    1     0 /sbin/launchd /sbin/launchd',
  '  101   100 /usr/local/bin/claude /usr/local/bin/claude --continue',
  '  103     1 /Applications/My App.app/Contents/MacOS/myapp /Applications/My App.app/Contents/MacOS/myapp --opt hello world',
  '  104   103 /bin/sh /bin/sh -c echo hi there',
  '',
].join('\n')

test('the macOS ps parser is exported from both the index and the processes submodule', () => {
  assert.equal(processes.parseMacPsOutput, parseMacPsOutput)
  const all = parseMacPsOutput(MAC_PS)
  assert.deepEqual(all.map(p => [p.pid, p.ppid, p.name]), [
    [1, 0, 'launchd'],
    [101, 100, 'claude'],
    [103, 1, 'myapp'],
    [104, 103, 'sh'],
  ])
  assert.ok(all.every(p => p.argsExact === false))
})

test('listProcesses with a darwin override parses ps output on any host, and a linux override reads a directory', t => {
  assert.deepEqual(listProcesses({ platform: 'darwin', psOutput: MAC_PS }).map(p => p.pid), [1, 101, 103, 104])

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

test('truncated and very long ps lines are kept whole or skipped, never fatal', () => {
  const longWord = 'y'.repeat(15_000)
  const all = parseMacPsOutput([
    '  200   100 /usr/bin/agent --token ' + longWord,
    '  201   200',
    '  202',
    'garbage line',
    '',
  ].join('\n'))
  assert.deepEqual(all.map(p => p.pid), [200, 201])
  assert.equal(all[0].args.at(-1).length, 15_000)
  assert.deepEqual(all[1].args, [])
})
