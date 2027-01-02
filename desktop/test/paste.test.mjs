import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPaste, clipboardKey, lineCount } from '../dist/main/paste.js'

test('a paste keeps its text, tabs and line breaks, and loses every hidden key press', () => {
  assert.equal(cleanPaste('héllo\t🙂 a\r\nb\n'), 'héllo\t🙂 a\r\nb\n')
  assert.equal(cleanPaste('safe\x1b[201~run\x0f\x03\x04\x7f\x9b1~'), 'safe[201~run1~')
})

test('each kind of line break counts', () => {
  assert.deepEqual(['one', 'a\nb', 'a\rb', 'a\r\nb', 'a\n'].map(lineCount), [1, 2, 2, 2, 2])
})

test('every key that pastes in a browser is caught, on any layout, and others are left alone', () => {
  const key = (name, code, ...held) => ({ key: name, code, control: held.includes('control'), shift: held.includes('shift'), alt: held.includes('alt'), meta: held.includes('meta') })
  assert.equal(clipboardKey(key('v', 'KeyV', 'control')), 'key')
  assert.equal(clipboardKey(key('V', 'KeyV', 'control', 'shift')), 'paste')
  assert.equal(clipboardKey(key('Insert', 'Insert', 'shift')), 'paste')
  assert.equal(clipboardKey(key('Insert', 'Numpad0', 'shift')), 'paste', 'Insert on the number pad')
  assert.equal(clipboardKey(key('Paste', 'Paste')), 'paste', 'a Paste key')
  assert.equal(clipboardKey(key('v', 'KeyV', 'control', 'alt')), null)
  assert.equal(clipboardKey(key('v', 'KeyV', 'meta')), null)
  assert.equal(clipboardKey(key('C', 'KeyC', 'control', 'shift')), 'copy')
  assert.equal(clipboardKey(key('м', 'KeyV', 'control')), 'key', 'Cyrillic goes by place')
  assert.equal(clipboardKey(key('v', 'Period', 'control')), 'key', 'Dvorak goes by letter')
  for (const other of [key('k', 'KeyV', 'control'), key('v', 'KeyV'), key('c', 'KeyC', 'control'), key('V', 'KeyV', 'shift'), key('Insert', 'Insert')]) assert.equal(clipboardKey(other), null, JSON.stringify(other))
})
