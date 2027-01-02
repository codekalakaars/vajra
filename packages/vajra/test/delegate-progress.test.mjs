import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { lineReader, progressText } = await load('delegate/progress.js')
const { HELPER_ADAPTERS } = await load('delegate/adapters.js')

test('lines are handed on whole however they arrive, and one without end is dropped', () => {
  const seen = []
  let long = 0
  const reader = lineReader(10, line => seen.push(line), () => { long += 1 })
  const bytes = Buffer.from('one\n\n€uro\n' + 'x'.repeat(50) + '\nlast')
  for (const byte of bytes) reader.push(Buffer.from([byte]))
  assert.deepEqual(seen, ['one', '€uro'])
  reader.end(); reader.end()
  assert.deepEqual(seen, ['one', '€uro', 'last'])
  assert.equal(long, 1)
})

test('progress is one short line that cannot carry control characters', () => {
  assert.equal(progressText(' a\n\tb '), 'a b')
  assert.doesNotMatch(progressText('x\u001b[31m\u202e'), /[\u001b\u202e]/)
  assert.equal(progressText('y'.repeat(5000)).length, 301)
  for (const nothing of ['', ' \n', null, 5, {}]) assert.equal(progressText(nothing), null)
})

test('each agent\'s events say what it does, and never what a file or a command gave', () => {
  const { opencode, codex, claude } = HELPER_ADAPTERS
  // Shapes as OpenCode 2.6.7, Codex 0.180.0 and Claude Code 2.1.358 print them.
  assert.deepEqual(opencode.progress({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'a.txt' }, output: 'CONTENT' } } }), ['read: a.txt'])
  assert.deepEqual(opencode.progress({ type: 'tool_use', part: { tool: 'shell', state: { input: { command: 'wc -c a.txt' }, output: 'CONTENT' } } }), ['shell: wc -c a.txt'])
  assert.deepEqual(opencode.progress({ type: 'text', part: { text: 'done' } }), ['done'])
  assert.deepEqual(codex.progress({ type: 'item.started', item: { type: 'command_execution', command: 'ls', aggregated_output: 'CONTENT' } }), ['command: ls'])
  assert.deepEqual(codex.progress({ type: 'item.completed', item: { type: 'command_execution', command: 'ls', aggregated_output: 'CONTENT' } }), [])
  assert.deepEqual(codex.progress({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } }), ['hello'])
  assert.deepEqual(codex.progress({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'b.txt', diff: 'CONTENT' }] } }), ['change: b.txt'])
  assert.deepEqual(claude.progress({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: 'looking' }, { type: 'tool_use', name: 'Write', input: { file_path: 'b.txt', content: 'CONTENT' } }] } }), [null, 'looking', 'Write: b.txt'])
  assert.deepEqual(claude.progress({ type: 'user', message: { content: [{ type: 'tool_result', content: 'CONTENT' }] } }), [])
  assert.ok(claude.keeps({ type: 'result' }) && !claude.keeps({ type: 'user' }))
  for (const odd of [null, 5, 'x', [], {}, { type: 'text' }, { type: 'assistant', message: { content: [null] } }, { type: 'tool_use', part: { tool: 5 } }, { type: 'item.completed', item: { type: 'file_change', changes: 'x' } }]) {
    for (const adapter of [opencode, codex, claude]) assert.ok(adapter.progress(odd).every(said => said === null))
  }
})
