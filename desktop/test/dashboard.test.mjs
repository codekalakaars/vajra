import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALERTS, Attention, parseAddress, readSessions, startDashboard } from '../dist/main/dashboard.js'

const token = 'abcDEF_-0123456789abcdefghij'
const url = `http://127.0.0.1:7717/#${token}`
const root = mkdtempSync(join(tmpdir(), 'vajra-desktop-'))
after(() => rmSync(root, { recursive: true, force: true }))

test('the address is taken only from the line vajra announces it on, on loopback', () => {
  assert.deepEqual(parseAddress(`vajra: dashboard: ${url}\nvajra: it runs in the background\n`), { origin: 'http://127.0.0.1:7717', url, token })
  assert.equal(parseAddress(`vajra: dashboard already running: ${url}\n`).url, url)
  assert.equal(parseAddress(`vajra: warning: port 7717 is not available; the dashboard is on port 7718\nvajra: dashboard: http://127.0.0.1:7718/#${token}\n`).origin, 'http://127.0.0.1:7718')
  for (const bad of [
    '',
    url,
    `vajra: dashboard: http://example.com:7717/#${token}`,
    `vajra: dashboard: https://127.0.0.1:7717/#${token}`,
    `vajra: dashboard: http://127.0.0.1.example.com:7717/#${token}`,
    `vajra: dashboard: http://127.0.0.1:99999/#${token}`,
    'vajra: dashboard: http://127.0.0.1:7717/#short',
    `vajra: dashboard: http://127.0.0.1:7717/path#${token}`,
    `vajra: dashboard stopped: ${url}`,
    `vajra: dashboard: ${url}\nvajra: dashboard: http://127.0.0.1:7999/#${token}\n`,
  ]) assert.equal(parseAddress(bad), null, bad)
})

function script(name, body) {
  const path = join(root, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return { vajra: path, node: path }
}

test('the app runs its own unrecorded dashboard and knows when it has gone', async () => {
  const programs = script('ui', `echo "$@" > ${join(root, 'args')}\nprintf 'vajra: dashboard: http://127.0.0.1:7717/#${token}' >&2\nsleep 0.2\necho >&2\nexec sleep 30`)
  const dashboard = await startDashboard(programs, { PATH: '/bin:/usr/bin' }, root)
  assert.equal(dashboard.address.url, url)
  assert.match(readFileSync(join(root, 'args'), 'utf-8'), /^ui --new --idle-exit 600 --port \d+$/m)
  assert.equal(dashboard.alive(), true)
  dashboard.stop()
  await dashboard.exited
  assert.equal(dashboard.alive(), false)
})

test('a failing command gives an error that does not repeat its output', async () => {
  const programs = script('failing', `echo "secret-${token}" >&2\nexit 1`)
  await assert.rejects(startDashboard(programs, { PATH: '/bin:/usr/bin' }, root), error => !error.message.includes(token))
})

test('only well-formed running sessions are counted', () => {
  const sessions = readSessions({ sessions: [
    { id: 'a', pid: 1, state: 'running', helperWaiting: true },
    { id: 'b', pid: 2, state: 'ended', helperWaiting: true },
    { id: 'c', pid: 'x', state: 'running', overload: { level: 'warning' } },
    { pid: 3 }, null, 'text',
  ] })
  assert.deepEqual(sessions.map(one => [one.id, one.pid, one.waiting, one.overload]), [['a', 1, true, false], ['b', 2, false, false], ['c', null, false, true]])
  assert.deepEqual(readSessions(null), [])
  assert.deepEqual(readSessions({ sessions: 'no' }), [])
})

test('each request is announced once, in words no session wrote', () => {
  const attention = new Attention()
  const one = (id, waiting) => ({ id, pid: 1, state: 'running', waiting, overload: false })
  assert.deepEqual(attention.update([one('a', true)]), { waiting: 1, overloaded: 0, fresh: ['approval'] })
  assert.deepEqual(attention.update([one('a', true)]).fresh, [])
  assert.deepEqual(attention.update([one('a', true), one('b', true)]), { waiting: 2, overloaded: 0, fresh: ['approval'] })
  assert.deepEqual(attention.update([one('a', false), one('b', false)]), { waiting: 0, overloaded: 0, fresh: [] })
  assert.deepEqual(attention.update([one('a', true)]).fresh, ['approval'])
  for (const alert of Object.values(ALERTS)) assert.equal(typeof alert.body, 'string')
})
