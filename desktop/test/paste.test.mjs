import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPaste, lineCount } from '../dist/main/paste.js'

test('a paste keeps its text, tabs and line breaks, and loses every hidden key press', () => {
  assert.equal(cleanPaste('héllo\t🙂 a\r\nb\n'), 'héllo\t🙂 a\r\nb\n')
  assert.equal(cleanPaste('safe\x1b[201~run\x0f\x03\x04\x7f\x9b1~'), 'safe[201~run1~')
})

test('each kind of line break counts', () => {
  assert.deepEqual(['one', 'a\nb', 'a\rb', 'a\r\nb', 'a\n'].map(lineCount), [1, 2, 2, 2, 2])
})
