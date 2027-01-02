import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHANNELS, ViewRegistry } from '../dist/main/access.js'

const registry = new ViewRegistry()
registry.set(1, { kind: 'bar', url: 'vajra-app://bar/' })
registry.set(2, { kind: 'terminal', url: 'vajra-app://term-1/', session: 1 })
registry.set(3, { kind: 'terminal', url: 'vajra-app://term-2/', session: 2 })
const from = (id, url, isMainFrame = true) => ({ id, url, isMainFrame })

test('each view may use only its own kind of channel', () => {
  for (const [channel, kind] of Object.entries(CHANNELS)) {
    assert.equal(registry.authorize(channel, from(1, 'vajra-app://bar/')) !== null, kind === 'bar', channel)
    assert.equal(registry.authorize(channel, from(2, 'vajra-app://term-1/')) !== null, kind === 'terminal', channel)
  }
})

test('the session comes from the view the app made, never from the request', () => {
  assert.equal(registry.authorize('term:input', from(2, 'vajra-app://term-1/')).session, 1)
  assert.equal(registry.authorize('term:input', from(3, 'vajra-app://term-2/')).session, 2)
})

test('an unknown view, a subframe, a changed address and an unknown channel are refused', () => {
  assert.equal(registry.authorize('bar:new', from(9, 'vajra-app://bar/')), null)
  assert.equal(registry.authorize('bar:new', from(1, 'vajra-app://bar/', false)), null)
  assert.equal(registry.authorize('bar:new', from(1, 'http://127.0.0.1:7717/')), null)
  assert.equal(registry.authorize('term:input', from(2, 'vajra-app://term-2/')), null)
  assert.equal(registry.authorize('toString', from(1, 'vajra-app://bar/')), null)
})

test('a closed view may do nothing', () => {
  const other = new ViewRegistry()
  other.set(5, { kind: 'bar', url: 'vajra-app://bar/' })
  other.delete(5)
  assert.equal(other.authorize('bar:new', from(5, 'vajra-app://bar/')), null)
})
