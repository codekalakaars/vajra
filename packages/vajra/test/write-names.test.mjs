import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * Named pipes and unix sockets through the full stack: bubblewrap's view, Landlock
 * and seccomp.
 *
 * Creating either is no more powerful than creating a regular file in a folder the
 * policy already makes writable, and real tools put them in the project and in the
 * private TMPDIR (language servers, watchers, test runners, gpg-agent, ssh control
 * sockets). Device nodes are the exception and must stay denied.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

/** One shell word, so a multi-line program reaches python as it was written. */
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`

const python = (() => {
  const found = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() === '1' : false
})()
const pythonSkip = python ? false : 'python3 is not installed'

function fixture(t, policy, dirs = [], files = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-write-names-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true })
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, ...policy }))
  return root
}

test('a writable folder lets a FIFO carry a round trip', { skip }, t => {
  const root = fixture(t, { paths: { 'box/': { write: true } } }, ['box'])
  // The writer blocks until the reader opens the pipe, so background it and read after.
  const result = runInView(root, 'cd box && mkfifo p; echo hi > p & cat p', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'hi\n')
})

test('a socket created by the session accepts a connection', { skip: skip || pythonSkip }, t => {
  const root = fixture(t, { paths: { 'box/': { write: true } } }, ['box'])
  const program = [
    'import socket, threading',
    "path = 'box/s.sock'",
    'server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
    'server.bind(path)',
    'server.listen(1)',
    'def serve():',
    '    client, _ = server.accept()',
    "    assert client.recv(16) == b'ping'",
    "    client.sendall(b'pong')",
    '    client.close()',
    'thread = threading.Thread(target=serve)',
    'thread.start()',
    'client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
    'client.connect(path)',
    "client.sendall(b'ping')",
    "print(client.recv(16).decode())",
    'client.close()',
    'thread.join()',
    'server.close()',
  ].join('\n')
  const result = runInView(root, `python3 -c ${shellQuote(program)}`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'pong')
})

test('the private TMPDIR accepts a FIFO', { skip }, t => {
  const root = fixture(t, {})
  const result = runInView(root, 'mkfifo "$TMPDIR/pipe" && test -p "$TMPDIR/pipe" && echo made', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'made\n')
})

test('the private TMPDIR accepts a unix socket', { skip: skip || pythonSkip }, t => {
  const root = fixture(t, {})
  const program = [
    'import os, socket',
    "path = os.path.join(os.environ['TMPDIR'], 's.sock')",
    'server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
    'server.bind(path)',
    'server.close()',
    "print('made')",
  ].join('\n')
  const result = runInView(root, `python3 -c ${shellQuote(program)}`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'made')
})

test('a read-only folder still refuses a FIFO', { skip }, t => {
  const root = fixture(t, {}, ['ro'])
  const result = runInView(root, 'mkfifo ro/p', bwrap)
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(join(root, 'ro', 'p')), false)
})

test('a read-only folder still refuses a unix socket', { skip: skip || pythonSkip }, t => {
  const root = fixture(t, {}, ['ro'])
  const program = "import socket; socket.socket(socket.AF_UNIX).bind('ro/s.sock')"
  const result = runInView(root, `python3 -c ${shellQuote(program)}`, bwrap)
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(join(root, 'ro', 's.sock')), false)
})

test('a create folder makes new pipes and sockets but keeps existing names read-only', { skip: skip || pythonSkip }, t => {
  const root = fixture(t, { paths: { 'drop/': { create: true } } }, ['drop'], { 'drop/old.txt': 'old\n' })

  const program = [
    'import socket',
    "socket.socket(socket.AF_UNIX).bind('drop/s.sock')",
  ].join('\n')
  const made = runInView(root, `mkfifo drop/p && python3 -c ${shellQuote(program)}`, bwrap)
  assert.equal(made.status, 0, made.stderr)
  assert.equal(existsSync(join(root, 'drop', 'p')), true)
  assert.equal(existsSync(join(root, 'drop', 's.sock')), true)

  // The view pins every name that existed at launch, so the same grant cannot
  // change an old file. Only the new names are written through the folder rule.
  const changed = runInView(root, 'echo x > drop/old.txt', bwrap)
  assert.notEqual(changed.status, 0)
  assert.equal(readFileSync(join(root, 'drop', 'old.txt'), 'utf-8'), 'old\n')
})

test('a writable folder still refuses a character device node', { skip: skip || pythonSkip }, t => {
  const root = fixture(t, { paths: { 'box/': { write: true } } }, ['box'])
  const program = [
    'import errno, os, stat',
    'try:',
    "    os.mknod('box/dev-char', stat.S_IFCHR | 0o600, os.makedev(1, 3))",
    'except OSError as error:',
    '    print(errno.errorcode.get(error.errno, str(error.errno)))',
    '    raise SystemExit(0)',
    'raise SystemExit(3)',
  ].join('\n')
  const result = runInView(root, `python3 -c ${shellQuote(program)}`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  // EACCES is Landlock refusing the right; EPERM is the kernel refusing a device
  // node to an unprivileged user before Landlock is reached. Either way it is denied.
  assert.ok(['EACCES', 'EPERM'].includes(result.stdout.trim()), `unexpected errno ${result.stdout.trim()}`)
  assert.equal(existsSync(join(root, 'box', 'dev-char')), false)
})
