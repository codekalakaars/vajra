import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The Seatbelt profile, run by the real kernel. Only macOS has `sandbox-exec`, so this skips elsewhere;
 * GitHub's macOS runners are where it executes. Every claim in docs/macos.md that says "enforced" is one of
 * these tests.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { buildSeatbeltProfile } = await import(pathToFileURL(join(dist, 'darwin', 'profile.js')).href)
const skip = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec') ? false : 'this is not macOS, so there is no sandbox-exec to run the profile'

const deny = { read: true, write: false, edit: false, delete: false }
const rw = { read: true, write: true, edit: true, delete: false }
const rwd = { read: true, write: true, edit: true, delete: true }

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-sb-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const tmp = join(root, 'tmp')
  const outside = join(root, 'outside')
  for (const dir of [project, tmp, outside, join(project, 'src'), join(project, 'out'), join(project, 'secrets'), join(project, '.git', 'objects'), join(project, 'lib')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'notes.txt'), 'notes\n')
  writeFileSync(join(project, 'src', 'a.js'), 'a\n')
  writeFileSync(join(project, 'out', 'gone.txt'), 'x\n')
  writeFileSync(join(project, 'secrets', 's.txt'), 'SENTINEL-NOT-A-REAL-SECRET\n')
  writeFileSync(join(project, '.git', 'config'), '[core]\n')
  writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(project, 'lib', 'keep.txt'), 'k\n')
  writeFileSync(join(outside, 'o.txt'), 'outside\n')
  const nodeDir = dirname(realpathSync(process.execPath))
  const input = overrides => ({
    projectRoot: project,
    config: { version: 1, default: deny, files: { 'src/': rw, 'out/': rwd, '.git/': rwd, 'secrets/': { read: false, write: false, edit: false, delete: false } } },
    plan: { hidden: ['secrets'], writable: ['src', 'out', '.git'], creatable: ['.'], protectedGit: [join(project, '.git', 'config'), join(project, '.git', 'HEAD')], gitConfigProtected: [] },
    readExecute: [nodeDir, dirname(nodeDir)],
    readWrite: [tmp],
    hiddenHome: [],
    network: { mode: 'open' },
    policyFile: '.vajra.json',
    ...overrides,
  })
  const options = env => ({
    cwd: project,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { PATH: `${nodeDir}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`, HOME: join(root, 'home'), TMPDIR: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env },
  })
  const writeProfile = overrides => {
    const profile = join(root, 'profile.sb')
    const text = buildSeatbeltProfile(input(overrides))
    writeFileSync(profile, text)
    return { profile, text }
  }
  // The profile text rides along on the result so a failure shows exactly what the kernel was given.
  const run = (script, overrides = {}, env = {}) => {
    const { profile, text } = writeProfile(overrides)
    const result = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/bin/sh', '-c', script], options(env))
    return Object.assign(result, { profile: text })
  }
  // Asynchronous, for tests whose servers live in this process: a blocking spawn would starve them.
  const runAsync = (script, overrides = {}, env = {}) => new Promise(resolve => {
    const { profile, text } = writeProfile(overrides)
    const child = spawn('/usr/bin/sandbox-exec', ['-f', profile, '/bin/sh', '-c', script], options(env))
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, profile: text }) })
  })
  return { root, project, tmp, outside, run, runAsync }
}

test('the project reads, writes only where the policy says, and new names appear only in a create folder', { skip }, t => {
  const fx = fixture(t)
  const r = fx.run([
    'cat package.json >/dev/null && echo read-ok',
    'echo x > src/new.js && echo src-write-ok',
    'echo x >> src/a.js && echo src-append-ok',
    'echo x > notes.txt 2>/dev/null && echo NOTES-WRITTEN || echo notes-pinned',
    'echo x > fresh.txt 2>/dev/null && echo root-create-ok || echo ROOT-CREATE-BLOCKED',
    'echo y >> fresh.txt 2>/dev/null && echo created-file-rewritable || echo CREATED-FILE-NOT-REWRITABLE',
    'rm src/new.js 2>/dev/null && echo SRC-DELETED || echo src-delete-blocked',
    'rm out/gone.txt 2>/dev/null && echo out-delete-ok || echo OUT-DELETE-BLOCKED',
    'mkdir lib/sub 2>/dev/null && echo LIB-SUBDIR-CREATED || echo lib-pinned',
    'echo x > outside-of-project.txt >/dev/null 2>&1; echo x > ' + fx.outside + '/o.txt 2>/dev/null && echo OUTSIDE-WRITTEN || echo outside-blocked',
    'cat ' + fx.outside + '/o.txt 2>/dev/null && echo OUTSIDE-READ || echo outside-read-blocked',
  ].join('; '))
  assert.equal(r.status, 0, r.stderr)
  const out = r.stdout
  for (const expected of ['read-ok', 'src-write-ok', 'src-append-ok', 'notes-pinned', 'root-create-ok', 'created-file-rewritable', 'src-delete-blocked', 'out-delete-ok', 'lib-pinned', 'outside-blocked', 'outside-read-blocked']) assert.match(out, new RegExp(expected), `${expected}\n${out}\n${r.stderr}\n--- profile:\n${r.profile}`)
  for (const forbidden of ['NOTES-WRITTEN', 'ROOT-CREATE-BLOCKED', 'CREATED-FILE-NOT-REWRITABLE', 'SRC-DELETED', 'OUT-DELETE-BLOCKED', 'LIB-SUBDIR-CREATED', 'OUTSIDE-WRITTEN', 'OUTSIDE-READ']) assert.doesNotMatch(out, new RegExp(forbidden), `${forbidden}\n${out}`)
})

test('a hidden path cannot be read, written or stat-ed, and the policy and git control files cannot be written', { skip }, t => {
  const fx = fixture(t)
  const r = fx.run([
    'cat secrets/s.txt 2>/dev/null && echo SECRET-READ || echo secret-blocked',
    'echo x > secrets/new.txt 2>/dev/null && echo SECRET-WRITTEN || echo secret-write-blocked',
    'test -e secrets/s.txt && echo SECRET-VISIBLE || echo secret-not-visible',
    'echo x > .vajra.json 2>/dev/null && echo POLICY-WRITTEN || echo policy-write-blocked',
    'echo x >> .git/config 2>/dev/null && echo GIT-CONFIG-WRITTEN || echo git-config-blocked',
    'cat .git/config >/dev/null && echo git-config-readable',
    'echo x > .git/objects/o1 && echo git-objects-writable',
    'rm -f .git/HEAD 2>/dev/null; test -f .git/HEAD && echo git-head-kept || echo GIT-HEAD-GONE',
  ].join('; '))
  assert.equal(r.status, 0, r.stderr)
  for (const expected of ['secret-blocked', 'secret-write-blocked', 'secret-not-visible', 'policy-write-blocked', 'git-config-blocked', 'git-config-readable', 'git-objects-writable', 'git-head-kept']) assert.match(r.stdout, new RegExp(expected), `${expected}\n${r.stdout}\n${r.stderr}\n--- profile:\n${r.profile}`)
  for (const forbidden of ['SECRET-READ', 'SECRET-WRITTEN', 'SECRET-VISIBLE', 'POLICY-WRITTEN', 'GIT-CONFIG-WRITTEN', 'GIT-HEAD-GONE']) assert.doesNotMatch(r.stdout, new RegExp(forbidden))
})

test('real tools run under the profile: node, python3, git and a shell', { skip }, t => {
  const fx = fixture(t)
  const r = fx.run([
    'node -e "console.log(\'node-\' + process.cwd().length)" 2>&1 | head -2',
    'python3 -c "print(\'python-ok\')" 2>&1 | head -2',
    'git --version | head -1',
    'git status --short 2>&1 | head -2; echo git-status-rc=$?',
    'ls -la . | head -1',
  ].join('; '), {}, {})
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /node-\d+/, `${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /python-ok/, r.stdout)
  assert.match(r.stdout, /git version/, r.stdout)
})

test('with a restricted network only the relay port and the proxy socket are reachable', { skip }, async t => {
  const fx = fixture(t)
  const sockets = []
  const listen = () => new Promise(resolve => {
    const server = net.createServer(socket => { socket.on('error', () => {}); socket.end('PONG') })
    server.listen(0, '127.0.0.1', () => { sockets.push(server); resolve(server.address().port) })
  })
  const allowedPort = await listen()
  const otherPort = await listen()
  const socketPath = join(fx.tmp, 'egress.sock')
  const unixServer = net.createServer(socket => { socket.on('error', () => {}); socket.end('UNIX-PONG') })
  await new Promise(resolve => unixServer.listen(socketPath, resolve))
  t.after(() => { for (const server of [...sockets, unixServer]) server.close() })
  const probe = port => `python3 -c "
import socket
s = socket.socket(); s.settimeout(4)
try:
    s.connect(('127.0.0.1', ${port})); print('REACHED', ${port}, s.recv(8))
except Exception as e: print('blocked', ${port}, e)"`
  const unix = `python3 -c "
import socket
s = socket.socket(socket.AF_UNIX); s.settimeout(4)
try:
    s.connect('${socketPath}'); print('UNIX-REACHED', s.recv(16))
except Exception as e: print('unix-blocked', e)"`
  const direct = 'python3 -c "import socket; s=socket.socket(); s.settimeout(4)\ntry:\n s.connect((\'1.1.1.1\', 443)); print(\'DIRECT-REACHED\')\nexcept Exception as e: print(\'direct-blocked\', e)"'
  const dns = 'python3 -c "import socket\ntry:\n socket.gethostbyname(\'example.com\'); print(\'DNS-RESOLVED\')\nexcept Exception as e: print(\'dns-blocked\')"'
  const r = await fx.runAsync([probe(allowedPort), probe(otherPort), unix, direct, dns].join('; '), { network: { mode: 'restricted', relayPort: allowedPort, socketPath } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`REACHED ${allowedPort}`), `${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, new RegExp(`blocked ${otherPort}`), r.stdout)
  assert.match(r.stdout, /UNIX-REACHED/, `${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /direct-blocked/, r.stdout)
  assert.match(r.stdout, /dns-blocked/, r.stdout)
})

test('a sandboxed process cannot apply another profile', { skip }, t => {
  const fx = fixture(t)
  const r = fx.run('/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true 2>&1; echo rc=$?')
  assert.match(r.stdout, /rc=[1-9]/, r.stdout)
})
