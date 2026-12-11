import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The control directory under the state directory: made private, and swept of the sockets that dead sessions left (a
 * SIGKILLed session cannot unlink its own). A socket whose pid is alive is never touched, and nothing but a socket is.
 */

const { prepareControlDir, controlDir, panelRecordPath, writePanelRecord, readPanelRecord } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'session', 'control.js')).href)

// A real socket file. The listener stays open for the test: closing it would make Node remove the file, and a killed
// process cannot do that, which is exactly the case the sweep is for.
async function socketAt(t, path) {
  const server = createServer()
  await new Promise(resolve => server.listen(path, resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
}

function state(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ctl-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, env: { ...process.env, XDG_STATE_HOME: join(root, 'state') } }
}

test('the control directory is made private, and a dead session\'s socket is removed while a live one is kept', async t => {
  const { env } = state(t)
  const dir = prepareControlDir(env)
  assert.equal(dir, controlDir(env))
  assert.equal(statSync(dir).mode & 0o777, 0o700)

  await socketAt(t, join(dir, '999999999.sock'))
  await socketAt(t, join(dir, `${process.pid}.sock`))
  writeFileSync(join(dir, 'notes.txt'), 'not a socket')
  writeFileSync(join(dir, '888888888.sock.tmp'), 'not a socket either')
  mkdirSync(join(dir, '777777777.sock'))

  prepareControlDir(env)
  assert.equal(existsSync(join(dir, '999999999.sock')), false, 'a dead pid\'s socket is swept')
  assert.equal(existsSync(join(dir, `${process.pid}.sock`)), true, 'a live pid\'s socket stays')
  assert.equal(existsSync(join(dir, 'notes.txt')), true, 'only sockets are removed')
  assert.equal(existsSync(join(dir, '888888888.sock.tmp')), true)
  assert.equal(existsSync(join(dir, '777777777.sock')), true, 'a folder named like a socket is left alone')
})

// The panel record is staged, then renamed into place, like ui.json and the disk-growth
// records. The staging name must be unguessable and opened exclusively: a link planted at a
// predictable staging name must not be written through (that would clobber its target and
// leave the record itself a link). The old staging name is planted here on purpose.
test('a link planted at the panel record staging name is not written through', (t) => {
  const { root, env } = state(t)
  const dir = prepareControlDir(env)
  const victim = join(root, 'victim')
  writeFileSync(victim, 'keep me\n')
  const record = { pid: 424242, port: 43111, token: 'token-for-the-test-0123456789', procStartTime: '12345' }
  symlinkSync(victim, `${panelRecordPath(record.pid, env)}.${process.pid}.tmp`)
  assert.equal(writePanelRecord(record, env), true, 'the record is still written')
  assert.equal(readFileSync(victim, 'utf-8'), 'keep me\n', 'the link target is untouched')
  assert.deepEqual(readPanelRecord(record.pid, env), record, 'the record reads back as a plain file')
  assert.equal(statSync(dir).mode & 0o777, 0o700)
})

test('a link in the control directory is never followed or removed through', async t => {
  const { root, env } = state(t)
  const dir = prepareControlDir(env)
  writeFileSync(join(root, 'precious'), 'keep')
  symlinkSync(join(root, 'precious'), join(dir, '999999998.sock'))
  prepareControlDir(env)
  assert.equal(existsSync(join(root, 'precious')), true)
})
