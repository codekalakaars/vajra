import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Before a restart, the control page says what it will do: which agent is resumed and how, and which other processes in
 * the shell will end. A dev server or a build the developer started in the shell is lost by a restart, and learning
 * that afterwards is the worst time.
 */

const { restartPreview } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'preview.js')).href)

const proc = (pid, ppid, name, args = [name], extra = {}) => ({ pid, ppid, name, args, argsExact: true, ...extra })

// root bwrap -> inner guard -> bash -> claude -> (node tool, bash tool) ; bash -> vite, sleep, sleep
const table = [
  proc(100, 1, 'bwrap', ['bwrap', '--die-with-parent', 'node', '/x/shell-inner.js']),
  proc(101, 100, 'bwrap', ['bwrap', 'node', '/x/shell-inner.js']),
  proc(102, 101, 'node', ['node', '/x/shell-inner.js', 'a']),
  proc(103, 102, 'bash', ['bash']),
  proc(104, 103, 'claude', ['claude', '--model', 'opus', '--api-key=sk-secret-value'], { pgrp: 104, tpgid: 104 }),
  proc(105, 104, 'node', ['node', 'tool.js']),
  proc(106, 104, 'bash', ['bash', '-c', 'ls']),
  proc(107, 103, 'vite', ['vite', '--port', '5173']),
  proc(108, 103, 'sleep', ['sleep', '600']),
  proc(109, 103, 'sleep', ['sleep', '600']),
  proc(110, 102, 'MainThread', ['node', '/x/shell-inner.js', 'a']),
  proc(111, 103, 'MainThread', ['node', '/work/node_modules/.bin/vite', '--port', '5174']),
  proc(900, 1, 'unrelated', ['unrelated']),
]

test('the agent that will be resumed is named, with its kept options and what is dropped', () => {
  const preview = restartPreview(100, { kind: 'shell' }, table)
  assert.equal(preview.agent, 'claude')
  assert.ok(preview.resume.includes('--model'), preview.resume)
  assert.doesNotMatch(preview.resume, /sk-secret-value/, 'a secret-looking value is never shown')
  assert.ok(preview.dropped.length >= 1, 'the dropped secret flag is named')
  assert.match(preview.dropped.join(' '), /--api-key/)
  assert.doesNotMatch(preview.dropped.join(' '), /sk-secret-value/)
})

test('other processes in the shell are listed by name with counts, and the machinery and the agent are not', () => {
  const preview = restartPreview(100, { kind: 'shell' }, table)
  assert.deepEqual(preview.others, ['node vite', 'sleep ×2', 'vite'], 'a node program is named by its script, the guard helper is not listed')
  for (const name of ['bwrap', 'claude', 'bash', 'unrelated']) assert.ok(!preview.others.join(' ').includes(name), name)
})

test('the agent is left out of the list even when it is the root command of a direct run', () => {
  const direct = [proc(200, 1, 'claude', ['claude'], { pgrp: 200, tpgid: 200 }), proc(201, 200, 'node', ['node', 'tool.js'])]
  const preview = restartPreview(200, { kind: 'command', command: ['claude'] }, direct)
  assert.equal(preview.agent, 'claude')
  assert.deepEqual(preview.others, [])
})

test('a shell with nothing running says so, and the list is bounded', () => {
  const quiet = restartPreview(100, { kind: 'shell' }, table.filter(p => p.pid < 104 || p.pid === 900))
  assert.equal(quiet.agent, null)
  assert.equal(quiet.resume, null)
  assert.deepEqual(quiet.others, [])
  const crowded = [...table.slice(0, 4), ...Array.from({ length: 30 }, (_, i) => proc(300 + i, 103, `tool${i}`))]
  assert.ok(restartPreview(100, { kind: 'shell' }, crowded).others.length <= 9, 'at most eight names and a "more" entry')
})

test('names are shown as plain text: control characters and long names are cleaned', () => {
  const hostile = [...table.slice(0, 4), proc(400, 103, 'evil', ['evil\u001b[31m\nname' + 'x'.repeat(100)])]
  const [name] = restartPreview(100, { kind: 'shell' }, hostile).others
  assert.doesNotMatch(name, /[\u001b\n]/)
  assert.ok(name.length <= 40)
})
