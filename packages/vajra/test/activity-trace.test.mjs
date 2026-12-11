import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, release } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `--trace` through the public command: the seccomp user-notification recorder
 * must name the commands a session ran and the files it wrote, deleted and
 * renamed, zones included, while every existing denial keeps denying. These
 * run the whole stack (bubblewrap view, Landlock, both seccomp filters, and
 * the outer supervisor) in a throwaway HOME, and skip where bubblewrap or the
 * kernel cannot support them.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const [kernelMajor, kernelMinor] = release().split('.').map(part => Number.parseInt(part, 10))
const kernelOk = kernelMajor > 5 || (kernelMajor === 5 && kernelMinor >= 5)
const skip = !view.works
  ? `bubblewrap cannot build the view here: ${view.detail}`
  : !kernelOk
    ? 'this kernel has no seccomp user notification (needs 5.5+)'
    : false

const SYS = {
  x64: { ptrace: 101, io_uring_setup: 425, unshare: 272, mount: 165 },
  arm64: { ptrace: 117, io_uring_setup: 425, unshare: 97, mount: 40 },
}
const syscalls = SYS[process.arch]
const perl = spawnSync('sh', ['-c', 'command -v perl'], { encoding: 'utf-8' }).stdout.trim()
const rawCalls = !syscalls
  ? `unsupported architecture ${process.arch}`
  : !perl
    ? 'perl is not installed, so raw syscalls cannot be made'
    : false
const rawCall = (number, args) => `perl -e 'my $r = syscall(${number}, ${args}); print $r < 0 ? $!+0 : "ok"'`

/** A throwaway world: HOME and the project are siblings, so the project is never under HOME. */
function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-trace-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(project, 'box'), { recursive: true })
  mkdirSync(join(project, 'hidden'), { recursive: true })
  writeFileSync(join(project, 'box', 'a.txt'), 'hello\n')
  writeFileSync(join(project, 'hidden', 's.txt'), 'secret\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'box/': { write: true, delete: true }, 'hidden/': { read: false } } }))
  return { root, home, project }
}

function runTraced({ home, project }, script, extra = []) {
  const env = { ...process.env, HOME: home }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_TEST_COMMAND
  return spawnSync(process.execPath, [cli, 'run', '--headless', '--trace', ...extra, '--agent', 'none', '--', 'sh', '-c', script], {
    cwd: project,
    encoding: 'utf-8',
    env,
    timeout: 120_000,
  })
}

function recorded(home) {
  const root = join(home, '.local', 'state', 'vajra', 'activity')
  const sessions = readdirSync(root)
  assert.equal(sessions.length, 1, `expected one recorded session, saw ${sessions.join(', ')}`)
  const dir = join(root, sessions[0])
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8'))
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf-8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line))
  return { meta, events }
}

const execArgv = (events, argv) => events.filter(e => e.kind === 'exec' && JSON.stringify(e.argv) === JSON.stringify(argv))
const fileEvent = (events, op, path) => events.find(e => e.kind === 'file' && e.op === op && e.path === path)

test('trace: exec and file events name what the session ran and wrote', { skip }, t => {
  const { home, project } = world(t)
  const box = join(project, 'box')
  const script = [
    'cd box',
    'ls',
    'touch new.txt',
    'echo x >> a.txt',
    'mv a.txt b.txt',
    'mkdir sub',
    'rm b.txt',
    'rmdir sub',
    `touch ${join(home, 'evil.txt')}`,
    'echo done',
  ].join('\n')
  const result = runTraced({ home, project }, script)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /done/)

  // The operations really happened where the policy allows, and nowhere else.
  assert.equal(existsSync(join(box, 'new.txt')), true)
  assert.equal(existsSync(join(box, 'a.txt')), false)
  assert.equal(existsSync(join(home, 'evil.txt')), false)

  const { meta, events } = recorded(home)
  assert.equal(meta.sources.exec, true)
  assert.equal(meta.sources.files, true)

  for (const argv of [['ls'], ['touch', 'new.txt'], ['mv', 'a.txt', 'b.txt'], ['mkdir', 'sub'], ['rm', 'b.txt'], ['rmdir', 'sub']]) {
    const found = execArgv(events, argv)
    assert.equal(found.length, 1, `one exec event for ${argv.join(' ')}`)
    assert.equal(found[0].cwd, box)
    assert.equal(typeof found[0].pid, 'number')
  }
  // The shell that ran the script is the first exec, with its argv intact.
  const firstExec = events.find(e => e.kind === 'exec')
  assert.ok(firstExec, 'the shell itself was recorded')
  assert.match(firstExec.argv[0], /sh$/)
  assert.equal(firstExec.cwd, project)

  const created = fileEvent(events, 'create', join(box, 'new.txt'))
  assert.ok(created, 'touch records a create')
  assert.equal(created.zone, 'project')
  assert.equal(created.inView, false)
  assert.equal(created.comm, 'touch')

  const written = fileEvent(events, 'write', join(box, 'a.txt'))
  assert.ok(written, 'appending records a write')
  assert.equal(written.zone, 'project')
  assert.equal(written.inView, true)

  const renamed = fileEvent(events, 'rename', join(box, 'a.txt'))
  assert.ok(renamed, 'mv records a rename')
  assert.equal(renamed.path2, join(box, 'b.txt'))
  assert.equal(renamed.inView, true)

  const deleted = fileEvent(events, 'delete', join(box, 'b.txt'))
  assert.ok(deleted, 'rm records a delete')
  assert.equal(deleted.inView, true)

  const made = fileEvent(events, 'mkdir', join(box, 'sub'))
  assert.ok(made, 'mkdir records a mkdir')
  assert.equal(made.inView, false)

  const removed = fileEvent(events, 'rmdir', join(box, 'sub'))
  assert.ok(removed, 'rmdir records a rmdir')
  assert.equal(removed.inView, true)

  // A denied attempt outside the project is recorded as an attempt: that is
  // what the developer needs to see to tune the settings.
  const attempt = fileEvent(events, 'create', join(home, 'evil.txt'))
  assert.ok(attempt, 'the denied outside write is recorded as an attempt')
  assert.equal(attempt.zone, 'outside')
  assert.equal(attempt.inView, false)
})

test('trace: reads are recorded only with --trace-reads', { skip }, t => {
  const first = world(t)
  const without = runTraced({ home: first.home, project: first.project }, 'cd box && cat a.txt')
  assert.equal(without.status, 0, without.stderr)
  const plain = recorded(first.home).events
  assert.equal(fileEvent(plain, 'read', join(first.project, 'box', 'a.txt')), undefined, 'no read event without --trace-reads')

  const second = world(t)
  const withReads = runTraced({ home: second.home, project: second.project }, 'cd box && cat a.txt; cat ../hidden/s.txt; echo after', ['--trace-reads'])
  assert.equal(withReads.status, 0, withReads.stderr)
  const traced = recorded(second.home).events
  const read = fileEvent(traced, 'read', join(second.project, 'box', 'a.txt'))
  assert.ok(read, 'the read itself is recorded with --trace-reads')
  assert.equal(read.zone, 'project')
  assert.equal(read.inView, true)
  const hidden = fileEvent(traced, 'read', join(second.project, 'hidden', 's.txt'))
  assert.ok(hidden, 'the hidden read attempt is recorded too')
  assert.equal(hidden.inView, false)
})

test('trace: denied file attempts carry the policy verdict, and activity show and export group them', { skip }, t => {
  const { home, project } = world(t)
  writeFileSync(join(project, 'ro.txt'), 'pinned\n')
  writeFileSync(join(home, '.bash_history'), 'history\n')
  const script = [
    'cd box',
    'cat a.txt',
    'echo x >> a.txt',
    'cat ../hidden/s.txt || true',
    'echo y > ../ro.txt || true',
    `cat ${join(home, '.bash_history')} || true`,
    `python3 -c "open('../ro-'+chr(27)+'bad'+chr(10)+'x.txt','w')" || true`,
    'echo done',
  ].join('\n')
  const result = runTraced({ home, project }, script, ['--trace-reads'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /done/)
  assert.equal(readFileSync(join(project, 'ro.txt'), 'utf-8'), 'pinned\n', 'the denied write did not land')
  assert.match(readFileSync(join(project, 'box', 'a.txt'), 'utf-8'), /hello\nx\n/, 'the allowed write landed')

  const { events } = recorded(home)
  const box = join(project, 'box')
  const allowedRead = fileEvent(events, 'read', join(box, 'a.txt'))
  assert.ok(allowedRead, 'the allowed read is traced with --trace-reads')
  assert.equal(allowedRead.denied, undefined, 'an allowed read carries no verdict')
  const allowedWrite = fileEvent(events, 'write', join(box, 'a.txt'))
  assert.ok(allowedWrite, 'the allowed write is traced')
  assert.equal(allowedWrite.denied, undefined, 'an allowed write carries no verdict')

  const hiddenRead = fileEvent(events, 'read', join(project, 'hidden', 's.txt'))
  assert.ok(hiddenRead, 'the hidden read attempt is traced')
  assert.equal(hiddenRead.inView, false)
  assert.equal(hiddenRead.denied?.kind, 'hidden', 'a hidden path is an ENOENT denial, not a permission error')
  assert.match(hiddenRead.denied?.rule ?? '', /read: false/)
  assert.match(hiddenRead.denied?.fix ?? '', /vajra why/)

  const deniedWrite = fileEvent(events, 'write', join(project, 'ro.txt'))
  assert.ok(deniedWrite, 'the denied write is traced')
  assert.equal(deniedWrite.denied?.kind, 'refused')
  assert.match(deniedWrite.denied?.rule ?? '', /default gives readable/)
  assert.match(deniedWrite.denied?.fix ?? '', /"write": true/)

  const homeRead = fileEvent(events, 'read', join(home, '.bash_history'))
  assert.ok(homeRead, 'the attempt on an ungranted home path is traced')
  assert.equal(homeRead.denied?.kind, 'hidden', 'an ungranted home path does not exist in the view')
  assert.match(homeRead.denied?.rule ?? '', /not granted \(deny by default\)/)

  const hostile = events.find(e => e.kind === 'file' && e.path.includes('bad') && e.path.includes('\n'))
  assert.ok(hostile, 'the hostile-named denied write is traced with its exact name in the record')
  assert.equal(hostile.denied?.kind, 'refused')

  // The grouped surfaces: text show, JSON show, and the Markdown export.
  const activityEnv = { ...process.env, HOME: home }
  delete activityEnv.DISPLAY
  delete activityEnv.WAYLAND_DISPLAY
  delete activityEnv.XAUTHORITY
  delete activityEnv.VAJRA_HEADLESS
  const show = spawnSync(process.execPath, [cli, 'activity', 'show', 'last'], { cwd: project, encoding: 'utf-8', env: activityEnv, timeout: 120_000 })
  assert.equal(show.status, 0, show.stderr)
  assert.match(show.stdout, /denied by policy evaluation \(the kernel's verdict is not observed\)/)
  assert.match(show.stdout, /read .*hidden\/s\.txt.*hidden: does not exist in the shell \(ENOENT\)/)
  assert.match(show.stdout, /write .*ro\.txt.*refused by the policy/)
  assert.doesNotMatch(show.stdout, /\x1b/, 'no raw ESC reaches the terminal from a hostile path')
  assert.match(show.stdout, /ro-\\x1bbad\\x0ax\.txt/, 'the hostile name is shown with visible markers')

  const showJson = spawnSync(process.execPath, [cli, 'activity', 'show', 'last', '--json'], { cwd: project, encoding: 'utf-8', env: activityEnv, timeout: 120_000 })
  assert.equal(showJson.status, 0, showJson.stderr)
  const parsed = JSON.parse(showJson.stdout)
  const deniedPaths = parsed.summary.attempts.flatMap(attempt => attempt.denied.map(entry => `${entry.op} ${entry.path} ${entry.kind}`))
  assert.ok(deniedPaths.some(line => line.includes('hidden/s.txt hidden')), deniedPaths.join('\n'))
  assert.ok(deniedPaths.some(line => line.includes('ro.txt refused')), deniedPaths.join('\n'))

  const exported = spawnSync(process.execPath, [cli, 'activity', 'export', 'last'], { cwd: project, encoding: 'utf-8', env: activityEnv, timeout: 120_000 })
  assert.equal(exported.status, 0, exported.stderr)
  assert.match(exported.stdout, /## File attempts denied by policy evaluation/)
  assert.match(exported.stdout, /the kernel's verdict is not observed/)
  assert.doesNotMatch(exported.stdout, /\x1b/, 'the export escapes the hostile name too')
})

test('trace: verdicts stop at the distinct-denied cap and the record says so', { skip }, t => {
  const { home, project } = world(t)
  // 1005 distinct denied creates at the read-only project root: the first
  // 1000 distinct denied paths carry a verdict, the rest are plain attempts.
  const script = `python3 -c "
import time
for i in range(1005):
    try:
        open(f'ro{i}.txt', 'w')
    except OSError:
        pass
    time.sleep(0.002)
print('done')
"`
  const result = runTraced({ home, project }, script)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /done/)
  const { events } = recorded(home)
  const attempts = events.filter(e => e.kind === 'file' && /ro\d+\.txt$/.test(e.path))
  const marked = new Set(attempts.filter(e => e.denied).map(e => e.path))
  assert.equal(marked.size, 1000, `expected 1000 marked paths, saw ${marked.size} of ${attempts.length} attempts`)
  assert.ok(attempts.length > 1000, 'attempts past the cap are still recorded as plain attempts')
  const note = events.find(e => e.kind === 'note' && /cap of 1000 distinct denied paths/.test(e.text))
  assert.ok(note, 'the record says when the cap is hit')
})

test('trace: the deny filter still denies, and denied execs are recorded', { skip: skip || rawCalls }, t => {
  const { home, project } = world(t)
  const EPERM = '1'
  const script = [
    rawCall(syscalls.ptrace, '16, 999999999, 0, 0'),
    rawCall(syscalls.io_uring_setup, '0, 0'),
    rawCall(syscalls.unshare, '0'),
    rawCall(syscalls.mount, '0, 0, 0, 0, 0'),
    'echo past',
  ].join('\n')
  const result = runTraced({ home, project }, script)
  assert.equal(result.status, 0, result.stderr)
  // Each denied call prints exactly the EPERM number (perl prints without a
  // newline), as in the guard tests: the observation filter allowed nothing
  // the deny filter blocks.
  assert.equal(result.stdout.trim(), '1111past')

  const { events } = recorded(home)
  assert.ok(events.some(e => e.kind === 'exec' && Array.isArray(e.argv) && e.argv[0] === 'perl'), 'the perl execs were recorded')
})

test('trace: the command cannot see the listener or socket, and cannot switch tracing off', { skip }, t => {
  const { home, project } = world(t)
  const script = [
    'ls -l /proc/self/fd',
    'grep -E "^Seccomp" /proc/self/status',
    'cd box && touch after.txt',
    'echo done',
  ].join('\n')
  const result = runTraced({ home, project }, script)
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /seccomp notify/, 'no seccomp listener fd is visible inside')
  // The only fds present are stdio (0, 1, 2) and ls's own directory stream
  // for the listing (3): the trace socket and listener copy were closed in
  // the guard before the command started, and both are close-on-exec.
  const fdNumbers = [...result.stdout.matchAll(/^l[^\n]*?\s(\d+) ->/gm)].map(m => Number(m[1]))
  assert.ok(fdNumbers.length > 0, 'the fd listing was captured')
  assert.ok(Math.max(...fdNumbers) <= 3, `no inherited fd beyond the listing itself: saw ${fdNumbers.join(', ')}`)
  assert.match(result.stdout, /^Seccomp:\s*2$/m, 'both filters are in force')
  const filters = result.stdout.match(/^Seccomp_filters:\s*(\d+)$/m)
  assert.ok(filters, 'Seccomp_filters is reported')
  assert.ok(Number(filters[1]) >= 2, 'the deny filter and the trace filter are both installed')

  // Tracing kept working after the command looked at its own filters: filters
  // are irrevocable, so there is no call that detaches the observation one.
  const { events } = recorded(home)
  const after = fileEvent(events, 'create', join(project, 'box', 'after.txt'))
  assert.ok(after, 'events after the probe are still recorded')
})
