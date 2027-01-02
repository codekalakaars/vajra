import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { parseCeiling, checkRequest, DelegateError, MAX_TASK_BYTES } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'delegate', 'ceiling.js')).href)

const ceilingJson = (over = {}) => ({
  version: 1,
  helpers: { opencode: ['opencode/small-1'], claude: ['claude-small'] },
  read: ['src/', 'test/', 'package.json'],
  write: ['src/auth/', 'test/auth/'],
  hide: ['src/keys/', 'src/auth/private.ts'],
  hosts: ['registry.npmjs.org:443'],
  maxMinutes: 20,
  maxRuns: 2,
  ...over,
})
const requestJson = (over = {}) => ({ task: 'do it', agent: 'opencode', model: 'opencode/small-1', read: ['src/auth/'], write: ['src/auth/'], hosts: [], minutes: 20, ...over })
const check = (over, runs = 0, ceiling = {}) => checkRequest(parseCeiling(ceilingJson(ceiling)), requestJson(over), runs)
const beyond = result => result.beyond.map(entry => `${entry.what} ${entry.value}`)

test('a request equal to the ceiling, or beneath it, fits', () => {
  assert.equal(check().kind, 'fits')
  assert.equal(check({ read: ['src/', 'test/', 'package.json'], write: ['src/auth/', 'test/auth/'], hosts: ['registry.npmjs.org:443'] }).kind, 'fits')
  assert.equal(check({ read: ['src/auth/deep/er/', 'src/auth/one.ts'], write: ['src/auth/deep/er/'] }).kind, 'fits')
})

test('a parent, a sibling with the same start and another case go beyond', () => {
  assert.deepEqual(beyond(check({ read: ['src/auth-old/'], write: [] }, 0, { read: ['src/auth/'], write: [], hide: [] })), ['read src/auth-old/'])
  assert.deepEqual(beyond(check({ read: ['Src/'], write: [] })), ['read Src/'])
  assert.deepEqual(beyond(check({ read: ['src/'], write: ['src/'] })), ['write src/'])
  assert.deepEqual(beyond(check({ read: ['package.json/'], write: [] })), ['read package.json/'])
  assert.deepEqual(beyond(check({ read: ['package.json/x'], write: [] })), ['read package.json/x'])
  assert.deepEqual(beyond(check({ read: ['src'], write: [] })), ['read src'])
})

test('every excess is named, and nothing is trimmed from the request', () => {
  const result = check({ agent: 'codex', model: 'big', read: ['docs/', 'src/auth/'], write: ['docs/'], hosts: ['example.com:443'], minutes: 21 }, 2)
  assert.equal(result.kind, 'beyond')
  assert.deepEqual(beyond(result), ['agent codex', 'model big', 'read docs/', 'write docs/', 'host example.com:443', 'minutes 21', 'runs 3'])
  assert.deepEqual(result.request.read, ['docs/', 'src/auth/'])
})

test('a model allowed for one agent is not allowed for another', () => {
  assert.deepEqual(beyond(check({ agent: 'claude' })), ['model opencode/small-1'])
  assert.deepEqual(beyond(check({ model: 'Opencode/small-1' })), ['model Opencode/small-1'])
})

test('the last run and the last minute fit, the next do not', () => {
  assert.equal(check({}, 1).kind, 'fits')
  assert.deepEqual(beyond(check({}, 2)), ['runs 3'])
})

test('a hidden path is never allowed, however it is written, also beside things that could be approved', () => {
  for (const read of ['src/keys/', 'src/keys', 'src/keys/a.pem', 'src/keys/deep/', 'src/auth/private.ts', 'src/auth/private.ts/']) {
    assert.equal(check({ read: [read], write: [] }).kind, 'never', read)
    assert.equal(check({ read: ['docs/', read], write: [], minutes: 500 }).kind, 'never', read)
  }
  assert.equal(check({ read: ['src/keys/x'], write: [] }, 0, { hide: ['src/keys'] }).kind, 'never', 'a folder hidden without its slash')
  assert.equal(check({ read: ['src/'], write: [] }).kind, 'fits', 'a hidden path inside a requested folder is only left out')
  assert.equal(check({ read: ['src/keys-public/'], write: [] }).kind, 'fits')
})

const badPaths = ['', '/', '/etc/passwd', '.', './', './src/', '..', '../x', 'src/../..', 'src/./a', 'src//a', 'src//', '.git', '.git/', '.GIT/config', 'src/.git/hooks/', '.vajra.json', '.Vajra.json', 'src\\a', 'src/\na', 'src/\u0000', 'src/\u009b', 'a'.repeat(1025), 7, null, ['src/']]
test('paths that are not plain project paths are never allowed, in a request or a ceiling', () => {
  for (const path of badPaths) {
    assert.equal(check({ read: ['src/auth/', path], write: [] }).kind, 'never', JSON.stringify(path))
    for (const key of ['read', 'hide']) assert.throws(() => parseCeiling(ceilingJson({ write: [], [key]: [path] })), DelegateError, `${key} ${JSON.stringify(path)}`)
  }
})

test('write needs a folder and its own read, in the same request', () => {
  assert.equal(check({ write: ['src/auth/a.ts'] }).kind, 'never')
  assert.equal(check({ read: ['src/auth/'], write: ['test/auth/'] }).kind, 'never')
  assert.throws(() => parseCeiling(ceilingJson({ write: ['lib/'] })), /readable/)
  assert.throws(() => parseCeiling(ceilingJson({ write: ['src/keys/'] })), /hide/)
})

test('malformed requests are never allowed', () => {
  const cases = [
    { task: '' }, { task: '  ' }, { task: 5 }, { task: 'a\u0000b' }, { task: 'x'.repeat(MAX_TASK_BYTES + 1) }, { task: '\u00e9'.repeat(MAX_TASK_BYTES / 2 + 1) },
    { agent: 'cursor' }, { agent: undefined }, { agent: '__proto__' }, { agent: ['opencode'] },
    { model: '--dangerous' }, { model: 'a b' }, { model: '' }, { model: 'a\nb' }, { model: undefined },
    { read: [] }, { read: 'src/' }, { read: undefined }, { read: ['src/auth/', 'src/auth/'] }, { read: Array.from({ length: 201 }, (_, i) => `src/${i}/`) },
    { hosts: ['*.example.com:443'] }, { hosts: ['example.com'] }, { hosts: ['example.com:80'] }, { hosts: ['127.0.0.1:443'] }, { hosts: ['Example.com:443'] },
    { minutes: 0 }, { minutes: -1 }, { minutes: 1.5 }, { minutes: '5' }, { minutes: 1e9 }, { minutes: undefined },
    { command: 'sh' }, { env: {} },
  ]
  for (const over of cases) assert.equal(check(over).kind, 'never', JSON.stringify(over).slice(0, 80))
  for (const value of [null, [], 'x', 3, undefined]) assert.equal(checkRequest(parseCeiling(ceilingJson()), value, 0).kind, 'never')
  assert.equal(check({ task: 'x'.repeat(MAX_TASK_BYTES) }).kind, 'fits')
})

test('malformed ceilings are refused', () => {
  const cases = [
    { version: 2 }, { version: undefined }, { helpers: {} }, { helpers: [] }, { helpers: { cursor: ['x'] } }, { helpers: { opencode: [] } }, { helpers: { opencode: ['-x'] } },
    { helpers: JSON.parse('{"__proto__": ["x"]}') }, { read: [] }, { maxMinutes: 0 }, { maxMinutes: undefined }, { maxRuns: 1.5 }, { maxRuns: undefined }, { hosts: ['http://x:443'] }, { extra: 1 },
  ]
  for (const over of cases) assert.throws(() => parseCeiling(ceilingJson(over)), DelegateError, JSON.stringify(over))
  assert.throws(() => parseCeiling([]), DelegateError)
})

test('a message never carries control characters from the request', () => {
  assert.doesNotMatch(check({ read: ['src/\u001b[2J\n'], write: [] }).reason, /[\u0000-\u001f]/)
})

test('nothing in a request can look like something else when it is shown for approval', () => {
  const made = parseCeiling({ version: 1, helpers: { opencode: ['m'] }, read: ['src/'], maxMinutes: 5, maxRuns: 1 })
  const asked = { task: 'go', agent: 'opencode', model: 'm', read: ['src/'], minutes: 1 }
  for (const bad of ['a\u0000', 'a\rb', 'a\u001b[2J', 'a\u202eb', 'a\u200bb', 'a\u0085b']) {
    assert.match(checkRequest(made, { ...asked, task: bad }, 0).reason, /invisible or control/, JSON.stringify(bad))
  }
  for (const bad of ['src/a\u202eb', 'src/a\u200bb/']) assert.match(checkRequest(made, { ...asked, read: [bad] }, 0).reason, /cannot be shown/)
  assert.equal(checkRequest(made, { ...asked, task: 'one\n\ttwo \\x09 caf\u00e9' }, 0).kind, 'fits')
})

test('how many helpers may run at once is a small whole number', () => {
  const base = { version: 1, helpers: { opencode: ['m'] }, read: ['src/'], maxMinutes: 5, maxRuns: 9 }
  assert.equal(parseCeiling(base).maxAtOnce, undefined)
  assert.equal(parseCeiling({ ...base, maxAtOnce: 4 }).maxAtOnce, 4)
  for (const maxAtOnce of [0, 5, 1.5, '2', null]) assert.throws(() => parseCeiling({ ...base, maxAtOnce }), /maxAtOnce/)
})
