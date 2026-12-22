import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { classifyChange } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'change.js')).href)

const base = { version: 1, default: { create: true }, env: { mode: 'filtered' }, paths: { 'src/': { write: true, delete: true } } }
const net = (...hosts) => ({ mode: 'restricted', effective: hosts })
const text = (extra = {}, network) => JSON.stringify({ ...base, ...extra, ...(network ? { network } : {}) })
const input = (over = {}) => ({
  appliedText: text(),
  pendingText: text(),
  appliedBaseline: () => base,
  appliedNetwork: net('api.example:443'),
  pendingNetwork: net('api.example:443'),
  liveAllowed: true,
  ...over,
})

test('no difference needs nothing', () => {
  assert.deepEqual(classifyChange(input()), { kind: 'none', reasons: [], added: [] })
})

test('an allowlist that only grew is applied live, naming what was added', () => {
  const result = classifyChange(input({
    pendingText: text({}, { mode: 'restricted', allow: ['more.example:443'] }),
    pendingNetwork: net('api.example:443', 'more.example:443'),
  }))
  assert.equal(result.kind, 'live')
  assert.deepEqual(result.added, ['more.example:443'])
  assert.deepEqual(result.reasons, [])
})

test('a network text change that adds nothing effective is still live: only the bookkeeping moves', () => {
  const result = classifyChange(input({ pendingText: text({}, { mode: 'restricted', presets: [] }) }))
  assert.equal(result.kind, 'live')
  assert.deepEqual(result.added, [])
})

test('a rights, env or git change needs a restart, and says which', () => {
  const rights = classifyChange(input({ pendingText: text({ paths: { 'src/': { write: true, delete: true }, 'docs/': { write: true } } }) }))
  assert.equal(rights.kind, 'restart')
  assert.match(rights.reasons.join(' '), /rights/)
  const git = classifyChange(input({ pendingText: text({ git: 'commit' }) }))
  assert.equal(git.kind, 'restart')
  assert.match(git.reasons.join(' '), /git/)
  const env = classifyChange(input({ pendingText: text({ env: { mode: 'passthrough' } }) }))
  assert.equal(env.kind, 'restart')
  assert.match(env.reasons.join(' '), /environment/)
})

test('a rights change together with a network addition restarts, and the addition rides along', () => {
  const result = classifyChange(input({
    pendingText: text({ git: 'commit' }, { mode: 'restricted', allow: ['more.example:443'] }),
    pendingNetwork: net('api.example:443', 'more.example:443'),
  }))
  assert.equal(result.kind, 'restart')
  assert.deepEqual(result.added, ['more.example:443'])
})

test('a mode change needs a restart', () => {
  const open = classifyChange(input({ pendingText: text({}, { mode: 'open' }), pendingNetwork: { mode: 'open', effective: [] } }))
  assert.equal(open.kind, 'restart')
  assert.match(open.reasons.join(' '), /network mode/)
})

test('a session that cannot take a live edit (learning) restarts for a network change', () => {
  const result = classifyChange(input({
    liveAllowed: false,
    pendingText: text({}, { mode: 'restricted', allow: ['more.example:443'] }),
    pendingNetwork: net('api.example:443', 'more.example:443'),
  }))
  assert.equal(result.kind, 'restart')
})

test('a session that started with no policy file compares against the in-memory baseline', () => {
  const same = classifyChange(input({ appliedText: '', pendingText: text({}, { mode: 'restricted', allow: ['more.example:443'] }), pendingNetwork: net('api.example:443', 'more.example:443') }))
  assert.equal(same.kind, 'live')
  const changed = classifyChange(input({ appliedText: '', pendingText: text({ git: 'commit' }) }))
  assert.equal(changed.kind, 'restart')
})

test('an unreadable policy file is a restart reason, never a throw', () => {
  const result = classifyChange(input({ pendingText: '{ nope' }))
  assert.equal(result.kind, 'restart')
  assert.match(result.reasons.join(' '), /could not be read/)
})

test('key order and whitespace in the file are not a difference', () => {
  const reordered = JSON.stringify({ paths: base.paths, env: base.env, default: base.default, version: 1 }, null, 2)
  assert.equal(classifyChange(input({ pendingText: reordered })).kind, 'none')
})

test('a removed host is applied live, naming what was removed, unless the session cannot take it live', () => {
  const over = {
    pendingText: text({}, { mode: 'restricted', allow: ['more.example:443'] }),
    pendingNetwork: net('more.example:443'),
  }
  const live = classifyChange(input(over))
  assert.equal(live.kind, 'live')
  assert.deepEqual([live.added, live.removed], [['more.example:443'], ['api.example:443']])
  const learning = classifyChange(input({ ...over, liveAllowed: false }))
  assert.equal(learning.kind, 'restart')
  assert.match(learning.reasons.join(' '), /a host was removed \(api\.example:443\)/)
})
