import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { ActivityLog, activityRoot, assertDirCreatable, findSession, listSessions, readEvents, newSessionId, uncreatableAncestor } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { redactArgv } = await import(pathToFileURL(join(dist, 'activity', 'events.js')).href)

const meta = { project: '/p', agent: 'claude', policy: 'balanced', network: 'open', sources: { net: false, exec: false, files: false, changes: true } }
const root = t => {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-activity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a state root under a special filesystem is refused at once, naming the fix, instead of looping in mkdir', () => {
  // Node's recursive mkdirSync never returns for a missing child of /proc:
  // it retries the level forever. The creatability check must turn that
  // hang into this refusal (if it ever regresses, this test times out).
  assert.equal(uncreatableAncestor('/proc/vajra-test-state/vajra/activity'), '/proc')
  assert.throws(
    () => assertDirCreatable('/proc/vajra-test-state/vajra/activity', 'the activity directory', 'point XDG_STATE_HOME at a writable directory'),
    /cannot create the activity directory .*\/proc is not writable; point XDG_STATE_HOME/,
  )
  assert.throws(() => ActivityLog.start(meta, '/proc/vajra-test-state/vajra/activity'), /cannot create the activity directory/)
})

test('a state root under a read-only directory is refused with the fix, and a writable one is creatable', t => {
  const base = root(t)
  const ro = join(base, 'ro')
  mkdirSync(ro, { mode: 0o555 })
  chmodSync(ro, 0o555)
  t.after(() => { try { chmodSync(ro, 0o755) } catch { /* the throwaway cleanup may run first */ } })
  assert.equal(uncreatableAncestor(join(ro, 'state', 'vajra', 'activity')), ro)
  assert.throws(
    () => assertDirCreatable(join(ro, 'state'), 'the activity directory', 'make it writable'),
    /is not writable; make it writable/,
  )
  assert.equal(uncreatableAncestor(join(base, 'state', 'vajra', 'activity')), null)
  assert.doesNotThrow(() => assertDirCreatable(join(base, 'state'), 'the activity directory', 'make it writable'))
})

test('the activity root follows XDG_STATE_HOME when absolute and falls back to home when not', () => {
  assert.equal(activityRoot({ XDG_STATE_HOME: '/x/state', HOME: '/h' }), '/x/state/vajra/activity')
  assert.equal(activityRoot({ XDG_STATE_HOME: 'relative', HOME: '/h' }), '/h/.local/state/vajra/activity')
  assert.equal(activityRoot({ HOME: '/h' }), '/h/.local/state/vajra/activity')
})

test('a session is recorded with private files, listed newest first, and found by prefix or last', t => {
  const base = root(t)
  const first = ActivityLog.start(meta, base)
  first.append({ kind: 'net', host: 'a.example', port: 443, outcome: 'allowed' })
  first.end(0)
  const second = ActivityLog.start({ ...meta, agent: 'opencode' }, base)
  assert.equal(statSync(base).mode & 0o777, 0o700)
  assert.equal(statSync(second.dir).mode & 0o777, 0o700)
  assert.equal(statSync(join(second.dir, 'events.jsonl')).mode & 0o777, 0o600)
  assert.equal(statSync(join(second.dir, 'meta.json')).mode & 0o777, 0o600)
  const listed = listSessions(base)
  assert.equal(listed.length, 2)
  assert.equal(listed[0].meta.agent, 'opencode')
  assert.equal(listed[0].running, true, 'the owning process (this one) is alive and no end was recorded')
  assert.equal(listed[1].running, false)
  assert.equal(listed[1].meta.exitCode, 0)
  assert.equal(findSession('last', base).meta.id, second.id)
  assert.equal(findSession(first.id.slice(0, 20), base).meta.id, first.id)
  assert.throws(() => findSession('nope', base), /no session matches/)
  second.end(null)
})

test('events carry a time, a torn last line is skipped, and the cap stops growth with one note', t => {
  const base = root(t)
  const log = ActivityLog.start(meta, base)
  log.append({ kind: 'exec', pid: 5, argv: ['ls', '-la'] })
  log.end(0)
  writeFileSync(join(log.dir, 'events.jsonl'), readFileSync(join(log.dir, 'events.jsonl'), 'utf-8') + '{"kind":"net","ho')
  const events = readEvents(log.dir)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'exec')
  assert.equal(typeof events[0].t, 'number')
})

test('appending after the session ended or the directory is gone never throws', t => {
  const base = root(t)
  const log = ActivityLog.start(meta, base)
  log.end(1)
  assert.doesNotThrow(() => log.append({ kind: 'note', text: 'late' }))
  rmSync(log.dir, { recursive: true, force: true })
  assert.doesNotThrow(() => log.end(1))
})

test('a symlinked activity directory is refused', t => {
  const base = root(t)
  const real = join(base, 'real')
  mkdirSync(real)
  const link = join(base, 'link')
  symlinkSync(real, link)
  assert.throws(() => ActivityLog.start(meta, link), /symbolic link/)
})

test('session ids sort by time and differ within one second', () => {
  const when = new Date(2026, 11, 10, 9, 8, 7)
  const a = newSessionId(when)
  const b = newSessionId(when)
  assert.match(a, /^20261210-090807-[0-9a-f]{4}$/)
  assert.notEqual(a, b)
})

test('argv redaction hides secret-looking values and keeps the rest readable', () => {
  assert.deepEqual(redactArgv(['curl', '-H', 'Authorization: Bearer abc123', 'https://x.example']), ['curl', '-H', 'Authorization: <redacted>', 'https://x.example'])
  assert.deepEqual(redactArgv(['tool', '--token=abc', 'API_KEY=zzz', '--name=ok']), ['tool', '--token=<redacted>', 'API_KEY=<redacted>', '--name=ok'])
  assert.deepEqual(redactArgv(['tool', '--password', 'hunter2', 'run']), ['tool', '--password', '<redacted>', 'run'])
  assert.deepEqual(redactArgv(['git', 'clone', 'https://user:pw123@host.example/r.git']), ['git', 'clone', 'https://user:<redacted>@host.example/r.git'])
  assert.deepEqual(redactArgv(['x', 'Bearer abcdef']), ['x', 'Bearer <redacted>'])
  const long = redactArgv(['a'.repeat(2000)])
  assert.equal(long[0].length, 513)
  const many = redactArgv(Array.from({ length: 100 }, (_, i) => `a${i}`))
  assert.equal(many.length, 65)
  assert.match(many[64], /36 more/)
})

test('argv redaction also finds a credential inside a larger argument, and leaves ordinary text and numbers readable', () => {
  const secret = 'S3cr3tV4lue99'
  const hidden = [
    `{"env":{"MY_TOKEN":"${secret}"}}`, `{"apiKey": "${secret}", "model": "x"}`, `X-Auth-Token: ${secret}`, `x-api-key: ${secret}`,
    `model_providers.x.experimental_bearer_token="${secret}"`, `--header=Cookie: sid=${secret}`, `AWS_SECRET_ACCESS_KEY=${secret}`,
    'use sk-abcdefgh12345678 here', 'ghp_abcdefghijkl', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig', 'xoxb-1234567890-abcdef',
  ]
  for (const word of hidden) {
    const [out] = redactArgv([word])
    assert.ok(!out.includes(secret) && !out.includes('abcdefgh12') && !out.includes('abcdefghijkl') && !out.includes('eyJhbGciOiJIUzI1NiJ9') && !out.includes('1234567890-abcdef'), `${word} -> ${out}`)
    assert.ok(out.includes('<redacted>'), `${word} -> ${out}`)
  }
  assert.deepEqual(redactArgv(['x', '--settings', '{"maxTokens": 4096, "verbose": true}', 'git', 'commit', '-m', 'fix the token cache']), ['x', '--settings', '{"maxTokens": 4096, "verbose": true}', 'git', 'commit', '-m', 'fix the token cache'])
  const start = process.hrtime.bigint()
  redactArgv(['token'.repeat(100_000), 'a'.repeat(500_000)])
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 1500, 'bounded work per word')
})
