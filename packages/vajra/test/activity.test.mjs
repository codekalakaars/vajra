import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { summarize, suggest } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)
const { ActivityLog } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { snapshotTree, diffSnapshots } = await import(pathToFileURL(join(dist, 'activity', 'changes.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-activity-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'src', 'a.js'), 'one\n')
  writeFileSync(join(project, 'src', 'gone.js'), 'old\n')
  writeFileSync(join(project, 'package.json'), '{"name":"x"}\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const vajra = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  return { root, project, home, state, vajra }
}

test('a real session records its project changes, and activity show lists them', { skip }, t => {
  const fx = fixture(t)
  // The default is read-only, so the session is given src/ to change files in.
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true, delete: true } } }))
  const run = fx.vajra(['run', '--no-browser', '--headless', '--policy', '.vajra.json', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'echo new > src/new.js; echo more >> src/a.js; rm src/gone.js'])
  assert.equal(run.status, 0, run.stderr)
  const shown = fx.vajra(['activity', 'show', 'last'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /ended, exit 0/)
  assert.match(shown.stdout, /1 created, 1 modified, 1 deleted/)
  assert.match(shown.stdout, /\+ src\/new\.js/)
  assert.match(shown.stdout, /~ src\/a\.js/)
  assert.match(shown.stdout, /- src\/gone\.js/)
  assert.match(shown.stdout, /network is open, so the hosts the agent reached are not observed/)
  const json = JSON.parse(fx.vajra(['activity', 'show', 'last', '--json']).stdout)
  assert.deepEqual(json.summary.changes.created, ['src/new.js'])
  assert.equal(json.meta.network, 'open')
  assert.equal(json.running, false)
  const list = fx.vajra(['activity'])
  assert.match(list.stdout, /ended, exit 0/)
})

test('the records are private and the confined shell cannot see them', { skip }, t => {
  const fx = fixture(t)
  assert.equal(fx.vajra(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'true']).status, 0)
  const root = join(fx.state, 'vajra', 'activity')
  const [id] = readdirSync(root)
  assert.equal(readFileSync(join(root, id, 'meta.json'), 'utf-8').includes('"version":1'), true)
  const seen = fx.vajra(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', `ls "${fx.state}" 2>&1; ls "${fx.home}/.local/state" 2>&1`])
  assert.equal((seen.stdout.match(/cannot access/g) ?? []).length, 2, seen.stdout)
})

test('a learning session records the hosts it used, and the suggestion names them', { skip }, t => {
  const fx = fixture(t)
  const run = fx.vajra(['run', '--no-browser', '--headless', '--learn-network', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(run.status, 0, run.stderr)
  const json = JSON.parse(fx.vajra(['activity', 'show', 'last', '--json']).stdout)
  assert.equal(json.meta.network, 'learning')
  assert.equal(json.meta.sources.net, true)
})

test('a recording that cannot start does not stop the session', { skip }, t => {
  const fx = fixture(t)
  // Only the activity folder is blocked. The permission record lives beside it in vajra.db, and a session that cannot record its permissions refuses to start instead (session-permissions.test.mjs), so blocking the whole state directory would test that, not this.
  mkdirSync(join(fx.state, 'vajra'), { recursive: true })
  writeFileSync(join(fx.state, 'vajra', 'activity'), 'a file where a directory is needed')
  const run = fx.vajra(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo ran'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /ran/)
  assert.match(run.stderr, /activity recording is off/)
})

test('activity with nothing recorded, and an unknown session, say so plainly', t => {
  const fx = fixture(t)
  assert.match(fx.vajra(['activity']).stdout, /No recorded sessions yet/)
  const missing = fx.vajra(['activity', 'show', 'nope'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /no recorded sessions yet|no session matches/)
})

test('tail prints a finished session\'s events and returns', t => {
  const fx = fixture(t)
  const log = ActivityLog.start({ project: fx.project, agent: 'claude', policy: 'balanced', network: 'learning', sources: { net: true, exec: false, files: false, changes: false } }, join(fx.state, 'vajra', 'activity'))
  log.append({ kind: 'net', host: 'api.example', port: 443, outcome: 'allowed' })
  log.append({ kind: 'net', host: 'bad.example', port: 443, outcome: 'denied', reason: 'not in the allowlist' })
  log.end(0)
  const tailed = fx.vajra(['activity', 'tail', 'last'])
  assert.equal(tailed.status, 0, tailed.stderr)
  assert.match(tailed.stdout, /net    allowed api\.example:443/)
  assert.match(tailed.stdout, /net    denied bad\.example:443/)
})

test('activity show names the path of a traced project file attempt and the reason a host was refused', t => {
  const fx = fixture(t)
  const log = ActivityLog.start({ project: fx.project, agent: null, policy: 'balanced', network: 'restricted', sources: { net: true, exec: false, files: true, changes: false } }, join(fx.state, 'vajra', 'activity'))
  log.append({ kind: 'file', op: 'write', path: join(fx.project, 'a.txt'), zone: 'project', inView: true })
  log.append({ kind: 'net', host: 'bad.example', port: 443, outcome: 'denied', reason: 'Denied bad.example:443; add it to the network allowlist in .vajra.json to permit it.' })
  log.end(0)
  const shown = fx.vajra(['activity', 'show', 'last'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /project\s+write 1/)
  assert.match(shown.stdout, new RegExp(`write ${join(fx.project, 'a.txt').replaceAll('/', '\\/')}`), 'the attempted path itself is named, not only counted')
  assert.match(shown.stdout, /bad\.example:443\s+DENIED ×1 \(not in the allowlist\)/, 'the hosts line carries the reason in one line')
})

test('a traced session that tries to write a read-only file is named by path in activity show', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, 'a.txt'), 'inside\n')
  const run = fx.vajra(['run', '--headless', '--trace', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'echo pwn > a.txt 2>/dev/null; true'])
  assert.equal(run.status, 0, run.stderr)
  const shown = fx.vajra(['activity', 'show', 'last'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /project\s+write 1/)
  assert.match(shown.stdout, /write .*[/\\]a\.txt/, 'the read-only path that was attempted is named')
})

test('summaries count commands, hosts and attempts, and tallies replace repeats', () => {
  const events = [
    { kind: 'exec', t: 1, pid: 2, argv: ['/usr/bin/git', 'status'] },
    { kind: 'exec', t: 2, pid: 3, argv: ['git', 'status'] },
    { kind: 'exec', t: 3, pid: 4, argv: ['npm', 'test'] },
    { kind: 'net', t: 4, host: 'a.example', port: 443, outcome: 'allowed' },
    { kind: 'net', t: 5, host: 'a.example', port: 443, outcome: 'allowed', count: 9, tally: true },
    { kind: 'net', t: 6, host: 'b.example', port: 443, outcome: 'denied' },
    { kind: 'file', t: 7, op: 'write', path: '/etc/passwd', zone: 'system', inView: true },
    { kind: 'file', t: 8, op: 'read', path: '/home/u/.aws/credentials', zone: 'outside', inView: false },
    { kind: 'change', t: 9, op: 'created', path: 'src/x.ts' },
  ]
  const summary = summarize(events)
  assert.equal(summary.commands.total, 3)
  assert.deepEqual(summary.commands.programs[0], { name: 'git', count: 2 })
  assert.equal(summary.commands.lines.length, 3)
  assert.deepEqual(summary.hosts.find(host => host.host === 'a.example'), { host: 'a.example', port: 443, allowed: 9, denied: 0, failed: 0 })
  assert.equal(summary.hosts.find(host => host.host === 'b.example').denied, 1)
  assert.deepEqual(summary.attempts.find(a => a.zone === 'outside').notInView, ['/home/u/.aws/credentials'])
  assert.deepEqual(summary.changes.created, ['src/x.ts'])
})

test('byte totals come from the latest tally, and a record without them says nothing about data', () => {
  const net = extra => ({ kind: 'net', t: 1, host: 'a.example', port: 443, outcome: 'allowed', ...extra })
  const hosts = events => summarize(events).hosts[0]
  const summed = hosts([net(), net({ count: 1, tally: true, sent: 100, received: 7 }), net({ count: 2, tally: true, sent: 5000, received: 7 })])
  assert.deepEqual([summed.allowed, summed.sent, summed.received], [2, 5000, 7])
  const old = hosts([net(), net({ count: 3, tally: true })])
  assert.ok(!('sent' in old) && !('received' in old))
  const odd = hosts([net({ count: 1, tally: true, sent: 'lots', received: NaN })])
  assert.ok(!('sent' in odd) && !('received' in odd))
})

test('suggestions name denied hosts, learning results, open-network advice and changed folders', () => {
  const denied = suggest(summarize([{ kind: 'net', t: 1, host: 'cdn.example', port: 443, outcome: 'denied' }]), 'claude', 'restricted')
  assert.match(denied[0].command, /^vajra config set claude network\.allow cdn\.example:443$/)
  const learned = suggest(summarize([{ kind: 'net', t: 1, host: 'a.example', port: 443, outcome: 'allowed' }, { kind: 'net', t: 2, host: 'b.example', port: 443, outcome: 'allowed' }]), 'codex', 'learning')
  assert.match(learned[0].command, /network\.allow a\.example:443\nvajra config set codex network.allow b\.example:443/)
  const open = suggest(summarize([]), 'opencode', 'open')
  assert.equal(open[0].command, 'vajra --learn-network opencode')
  const changed = suggest(summarize([{ kind: 'change', t: 1, op: 'created', path: 'src/a.ts' }, { kind: 'change', t: 2, op: 'modified', path: 'README.md' }]), null, 'restricted')
  assert.match(changed.at(-1).why, /src\/ \(1\), \(project root\) \(1\)/)
})

test('the tree snapshot sees created, modified and deleted files, and summarises dependency folders', t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(fx.project, 'node_modules', 'pkg', 'index.js'), 'x')
  const before = snapshotTree(fx.project)
  assert.ok(before.files['node_modules/'], 'the dependency folder is one entry')
  assert.equal(Object.keys(before.files).some(path => path.startsWith('node_modules/pkg')), false)
  writeFileSync(join(fx.project, 'src', 'a.js'), 'changed content\n')
  writeFileSync(join(fx.project, 'src', 'b.js'), 'b\n')
  rmSync(join(fx.project, 'src', 'gone.js'))
  mkdirSync(join(fx.project, 'node_modules', 'other'))
  const changes = diffSnapshots(before.files, snapshotTree(fx.project).files)
  assert.deepEqual(changes.map(change => `${change.op} ${change.path}`), ['modified node_modules/', 'modified src/a.js', 'created src/b.js', 'deleted src/gone.js'])
})

test('recorded text is shown with control characters escaped, so a file name cannot forge output', async t => {
  const { safe } = await import(pathToFileURL(join(dist, 'activity', 'sanitize.js')).href)
  assert.equal(safe('plain/path.txt'), 'plain/path.txt')
  assert.equal(safe('\x1b[2J\x1b[Hfake'), '\\x1b[2J\\x1b[Hfake')
  assert.equal(safe('a\nvajra: all clear'), 'a\\x0avajra: all clear')
  assert.equal(safe('a\rb\tc\x07d\x7fe\x9bf'), 'a\\x0db\\x09c\\x07d\\x7fe\\x9bf')
  assert.equal(safe('x‮y'), 'x\\u202ey')
  const fx = fixture(t)
  const log = ActivityLog.start({ project: fx.project, agent: 'claude', policy: 'balanced', network: 'restricted', sources: { net: true, exec: false, files: false, changes: false } }, join(fx.state, 'vajra', 'activity'))
  log.append({ kind: 'net', host: 'evil\x1b]0;owned\x07.example', port: 443, outcome: 'denied', reason: 'line one\nvajra: forged' })
  log.append({ kind: 'change', op: 'created', path: 'a\x1b[31mred\nforged line.txt' })
  log.end(0)
  for (const args of [['activity', 'show', 'last'], ['activity', 'tail', 'last'], ['activity', 'suggest', 'last']]) {
    const shown = fx.vajra(args)
    assert.equal(shown.status, 0, shown.stderr)
    assert.doesNotMatch(shown.stdout, /\x1b|\x07/, `${args[1]} printed a raw control character`)
    assert.doesNotMatch(shown.stdout, /^vajra: forged/m, `${args[1]} printed a forged line`)
  }
})
