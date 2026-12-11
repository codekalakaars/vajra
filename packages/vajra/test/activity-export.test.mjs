import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra activity export`: a shareable report of one recorded session, as
 * Markdown by default or one stable JSON object. The record is private, so an
 * export must redact again and must render every recorded string as inert
 * text: file names, host names and command lines are agent-controlled.
 *
 * Fake sessions are written by hand under a temporary XDG_STATE_HOME, as
 * activity-retention.test.mjs does, and the real CLI is driven against them.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { snapshotTree, saveBaseline } = await import(pathToFileURL(join(dist, 'activity', 'changes.js')).href)

const START = Date.UTC(2026, 0, 15, 10, 0, 0)
const END = START + 65_000

/** A pid nothing owns, so a fabricated ended session is not running. */
function deadPid() {
  for (let pid = 999_999; pid > 100_000; pid--) {
    try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') return pid }
  }
  throw new Error('could not find a dead pid')
}
const DEAD = deadPid()

let counter = 0
function sessionId(startedAt) {
  counter++
  const d = new Date(startedAt)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `${stamp}-${(counter % 0x10000).toString(16).padStart(4, '0')}`
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-activity-export-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state')
  const home = join(root, 'home')
  const project = join(root, 'project')
  for (const dir of [state, home, project]) mkdirSync(dir, { recursive: true })
  const activity = join(state, 'vajra', 'activity')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  // No display is needed to export, and none may leak into a child process.
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const vajra = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })

  function fakeSession({ startedAt = START, endedAt = END, exitCode = 3, pid = DEAD, agent = 'claude', policy = '.vajra.json', network = 'restricted', sources = { net: true, exec: true, files: true, changes: true }, events = [], project: projectPath = project, command } = {}) {
    const id = sessionId(startedAt)
    const dir = join(activity, id)
    mkdirSync(dir, { recursive: true })
    const meta = {
      version: 1, id, pid, startedAt, project, agent, policy, network, sources,
      ...(command !== undefined ? { command } : {}),
      ...(endedAt !== null ? { endedAt } : {}),
      ...(exitCode !== null && endedAt !== null ? { exitCode } : {}),
    }
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta))
    const lines = events.map((event, i) => JSON.stringify({ t: startedAt + (i + 1) * 1000, ...event }))
    writeFileSync(join(dir, 'events.jsonl'), lines.length > 0 ? `${lines.join('\n')}\n` : '')
    return { id, dir, meta }
  }

  return { root, state, home, project, activity, vajra, fakeSession }
}

/** A traced session exercising every section, with secrets stored unredacted (as an older or hand-edited log might hold them). */
function tracedEvents() {
  return [
    { kind: 'exec', pid: 11, argv: ['git', 'status'] },
    { kind: 'exec', pid: 12, argv: ['curl', '--token=supersecretvalue', '-H', 'Authorization: Bearer abc123def', 'https://user:pw123@host.example/x'] },
    { kind: 'exec', pid: 13, argv: ['git', 'status'] },
    { kind: 'file', op: 'write', path: 'src/a.ts', zone: 'project', inView: true },
    { kind: 'file', op: 'rename', path: 'src/a.ts', path2: 'src/b.ts', zone: 'project', inView: true },
    { kind: 'file', op: 'read', path: '/etc/passwd', zone: 'system', inView: false },
    { kind: 'net', host: 'api.example', port: 443, outcome: 'allowed' },
    { kind: 'net', host: 'api.example', port: 443, outcome: 'allowed', count: 3, tally: true },
    { kind: 'net', host: 'bad.example', port: 443, outcome: 'denied', reason: 'not in the allowlist' },
    { kind: 'net', host: 'bad.example', port: 443, outcome: 'denied', reason: 'not in the allowlist' },
    { kind: 'net', host: 'flaky.example', port: 443, outcome: 'failed' },
    { kind: 'change', op: 'created', path: 'src/new.ts' },
    { kind: 'change', op: 'modified', path: 'src/a.ts' },
    { kind: 'change', op: 'deleted', path: 'src/old.ts' },
    { kind: 'note', text: 'the before/after comparison was partial: the project is large' },
    { kind: 'note', text: 'a planted policy was moved aside' },
  ]
}

test('markdown export to stdout carries the header, tables, traced sections and notes', t => {
  const fx = fixture(t)
  const session = fx.fakeSession({ events: tracedEvents() })

  const run = fx.vajra(['activity', 'export', 'last'])
  assert.equal(run.status, 0, run.stderr)
  const md = run.stdout
  assert.ok(md.startsWith(`# Vajra session ${session.id}`), md)
  for (const expected of [
    '| Agent | claude |',
    '| Command | not recorded |',
    `| Project | ${fx.project} |`,
    '| Started | 2026-01-15T10:00:00.000Z |',
    '| Ended | 2026-01-15T10:01:05.000Z |',
    '| Duration | 1m 5s |',
    '| Exit code | 3 |',
    '| Policy | .vajra.json (file) |',
    '| Network | restricted |',
    '## Files changed (3)',
    '| created | src/new.ts |',
    '| modified | src/a.ts |',
    '| deleted | src/old.ts |',
    '## Hosts reached (1)',
    '| api.example | 443 | 3 | 0 | 0 |',
    '## Hosts refused (1)',
    '| bad.example | 443 | 2 | 0 | 0 |',
    '### Hosts that failed to answer (1)',
    '| flaky.example | 443 | 1 |',
    '## Commands run (3)',
    '| git | 2 |',
    '| curl | 1 |',
    'git status',
    '## File operations (3)',
    '| write | src/a.ts |',
    '| rename | src/a.ts | src/b.ts |',
    '| read | /etc/passwd |',
    '## Notes',
    '- the before/after comparison was partial: the project is large',
    '- a planted policy was moved aside',
  ]) assert.ok(md.includes(expected), `missing ${expected}\n---\n${md}`)

  // The same session by full id and by a unique prefix exports identically.
  for (const selector of [session.id, session.id.slice(0, 15)]) {
    const byId = fx.vajra(['activity', 'export', selector])
    assert.equal(byId.status, 0, byId.stderr)
    assert.equal(byId.stdout, md)
  }
})

test('json export is one stable object with documented keys and exact values', t => {
  const fx = fixture(t)
  const session = fx.fakeSession({ events: tracedEvents() })
  const run = fx.vajra(['activity', 'export', session.id, '--format', 'json'])
  assert.equal(run.status, 0, run.stderr)
  const out = JSON.parse(run.stdout)
  assert.deepEqual(Object.keys(out), ['version', 'session', 'filesChanged', 'hosts', 'commands', 'fileOperations', 'notes'])
  assert.deepEqual(Object.keys(out.session), ['id', 'name', 'agent', 'command', 'project', 'startedAt', 'endedAt', 'durationMs', 'exitCode', 'running', 'policy', 'policySource', 'network', 'sources', 'liveChanges'])
  assert.equal(out.version, 1)
  assert.deepEqual(out.session, {
    id: session.id, name: 'claude@project', agent: 'claude', command: null, project: fx.project,
    startedAt: '2026-01-15T10:00:00.000Z', endedAt: '2026-01-15T10:01:05.000Z', durationMs: 65_000,
    exitCode: 3, running: false, policy: '.vajra.json', policySource: 'file', network: 'restricted',
    sources: { net: true, exec: true, files: true, changes: true }, liveChanges: false,
  })
  assert.deepEqual(out.filesChanged, { created: ['src/new.ts'], modified: ['src/a.ts'], deleted: ['src/old.ts'] })
  assert.deepEqual(out.hosts, {
    reached: [{ host: 'api.example', port: 443, allowed: 3, denied: 0, failed: 0 }],
    refused: [{ host: 'bad.example', port: 443, allowed: 0, denied: 2, failed: 0, reason: 'not in the allowlist' }],
    failed: [{ host: 'flaky.example', port: 443, allowed: 0, denied: 0, failed: 1 }],
  })
  assert.equal(out.commands.total, 3)
  assert.deepEqual(out.commands.programs, [{ name: 'git', count: 2 }, { name: 'curl', count: 1 }])
  assert.deepEqual(out.commands.lines, [
    'git status',
    'curl --token=<redacted> -H Authorization: <redacted> https://user:<redacted>@host.example/x',
  ])
  const projectAttempts = out.fileOperations.find(a => a.zone === 'project')
  assert.deepEqual(projectAttempts.byOp.write, ['src/a.ts'])
  assert.deepEqual(projectAttempts.byOp.rename, ['src/a.ts'])
  assert.deepEqual(out.fileOperations.find(a => a.zone === 'system').notInView, ['/etc/passwd'])
  assert.deepEqual(out.notes, ['the before/after comparison was partial: the project is large', 'a planted policy was moved aside'])
})

test('a session not recorded with --trace has no traced sections, in either format', t => {
  const fx = fixture(t)
  fx.fakeSession({
    agent: null, policy: 'balanced', network: 'open', exitCode: null,
    sources: { net: false, exec: false, files: false, changes: true },
    // Even if a hand-edited log held these, the sections stay out: the
    // record says tracing was off, so they must not be presented as looked-for.
    events: [
      { kind: 'exec', pid: 11, argv: ['git', 'status'] },
      { kind: 'file', op: 'write', path: 'src/a.ts', zone: 'project', inView: true },
      { kind: 'change', op: 'modified', path: 'src/a.ts' },
    ],
  })
  const md = fx.vajra(['activity', 'export', 'last'])
  assert.equal(md.status, 0, md.stderr)
  assert.ok(!md.stdout.includes('## Commands run'), md.stdout)
  assert.ok(!md.stdout.includes('## File operations'), md.stdout)
  assert.ok(md.stdout.includes('| Agent | none recorded |'), md.stdout)
  assert.ok(md.stdout.includes('| Policy | balanced (preset) |'), md.stdout)
  assert.ok(md.stdout.includes('| Exit code | not recorded |'), md.stdout)
  assert.ok(md.stdout.includes('## Notes') === false, 'no notes were recorded')

  const json = JSON.parse(fx.vajra(['activity', 'export', 'last', '--format', 'json']).stdout)
  assert.equal(json.commands, null)
  assert.equal(json.fileOperations, null)
  assert.equal(json.session.agent, null)
  assert.equal(json.session.policySource, 'preset')
  assert.equal(json.session.exitCode, null)
  assert.deepEqual(json.filesChanged.modified, ['src/a.ts'])
})

test('credentials are redacted in commands and arguments, in both formats', t => {
  const fx = fixture(t)
  fx.fakeSession({
    events: [
      { kind: 'exec', pid: 11, argv: ['tool', '--token=supersecretvalue', 'run'] },
      { kind: 'exec', pid: 12, argv: ['tool', '--password', 'hunter2secret', 'run'] },
      { kind: 'exec', pid: 13, argv: ['curl', '-H', 'Authorization: Bearer abc123def', 'https://user:pw123@host.example/x'] },
      { kind: 'exec', pid: 14, argv: ['git', 'clone', 'https://user:hunter2@host.example/r.git'] },
      { kind: 'exec', pid: 15, argv: ['x', 'sk-abcdefghijklmnopqrstuvwxyz'] },
    ],
  })
  const secrets = ['supersecretvalue', 'hunter2secret', 'abc123def', 'pw123', 'sk-abcdefghijklmnopqrstuvwxyz']
  for (const format of ['md', 'json']) {
    const run = fx.vajra(['activity', 'export', 'last', '--format', format])
    assert.equal(run.status, 0, run.stderr)
    for (const secret of secrets) assert.ok(!run.stdout.includes(secret), `${format} leaked ${secret}\n${run.stdout}`)
    assert.ok(run.stdout.includes('<redacted>'), `${format} should show the redaction marker`)
    // The ordinary argument around a redacted value stays readable.
    assert.ok(run.stdout.includes('run'), format)
  }
  const json = JSON.parse(fx.vajra(['activity', 'export', 'last', '--format', 'json']).stdout)
  assert.ok(json.commands.lines.includes('tool --token=<redacted> run'))
  assert.ok(json.commands.lines.includes('tool --password <redacted> run'))
  assert.ok(json.commands.lines.includes('curl -H Authorization: <redacted> https://user:<redacted>@host.example/x'))
  assert.ok(json.commands.lines.includes('x <redacted>'))
})

test('hostile names cannot break a markdown table, a fence, or inject markup', t => {
  const fx = fixture(t)
  const hostilePath = 'src/a|b`c<script>alert(1)</script>.ts'
  const forgedPath = 'src/line\n## forged heading'
  const escapePath = 'src/\x1b[2Jesc.ts'
  const linkPath = 'src/[click](https://evil.example).ts'
  const hostileHost = 'bad|host`evil<script>.example'
  fx.fakeSession({
    events: [
      { kind: 'exec', pid: 11, argv: ['tool', 'a|b`c<d>&e\nsecond line', '```triple'] },
      { kind: 'net', host: hostileHost, port: 443, outcome: 'denied' },
      { kind: 'net', host: 'ok.example', port: 443, outcome: 'allowed' },
      { kind: 'change', op: 'created', path: hostilePath },
      { kind: 'change', op: 'created', path: forgedPath },
      { kind: 'change', op: 'created', path: escapePath },
      { kind: 'change', op: 'modified', path: linkPath },
      { kind: 'note', text: '\x1b[31mnote\x1b[0m | pipe\n## forged note' },
    ],
  })
  const run = fx.vajra(['activity', 'export', 'last'])
  assert.equal(run.status, 0, run.stderr)
  const md = run.stdout

  // No raw markup, escape sequence, or forged line survives. (`<d>` is
  // allowed only inside the fenced command block, where Markdown renders
  // it as literal text; it appears nowhere in a table or as markup.)
  assert.ok(!md.includes('<script>'), md)
  assert.ok(!md.split('\n').filter(line => line.startsWith('|')).some(line => line.includes('<d>')), md)
  assert.ok(!md.includes('\x1b'), md)
  assert.ok(!md.split('\n').some(line => line.startsWith('## forged')), md)
  assert.ok(!md.includes('\nsecond line'), md)

  // The hostile values are visible as escaped text instead.
  assert.ok(md.includes('a\\|b\\`c&lt;script&gt;'), md)
  assert.ok(md.includes('\\\\x1b\\[2Jesc.ts'), md)
  assert.ok(md.includes('\\[click\\](https://evil.example)'), md)
  assert.ok(md.includes('bad\\|host\\`evil&lt;script&gt;.example'), md)
  assert.ok(md.includes('\\\\x1b\\[31mnote'), md)

  // Table structure holds: with escaped pipes hidden, the hostile row still
  // has exactly the two cells of the files table.
  const row = md.split('\n').find(line => line.includes('created') && line.includes('src/a'))
  assert.ok(row, md)
  assert.equal(row.replace(/\\\|/g, '').split('|').length, 4, row)

  // The command fence outlasts a backtick run inside a command: the triple
  // backtick is fenced output, not a fence ending early. The single line
  // that is exactly a fence closes only the block, at the end.
  assert.ok(md.includes('````\n'), md)
  assert.ok(md.includes('```triple'), md)
  // JSON keeps the exact stored strings (escaped by JSON itself).
  const json = JSON.parse(fx.vajra(['activity', 'export', 'last', '--format', 'json']).stdout)
  assert.deepEqual(json.filesChanged.created, [hostilePath, forgedPath, escapePath])
  assert.equal(json.hosts.refused[0].host, hostileHost)
})

test('last and unique prefixes resolve as in show; unknown and ambiguous selectors exit 1', t => {
  const fx = fixture(t)
  const older = fx.fakeSession({ startedAt: START, endedAt: START + 1000, exitCode: 0, events: [] })
  const newer = fx.fakeSession({ startedAt: START + 86_400_000, endedAt: START + 86_401_000, exitCode: 0, events: [] })
  const last = fx.vajra(['activity', 'export', 'last'])
  assert.equal(last.status, 0, last.stderr)
  assert.match(last.stdout, new RegExp(`# Vajra session ${newer.id}`))
  const byPrefix = fx.vajra(['activity', 'export', older.id.slice(0, 9)])
  assert.equal(byPrefix.status, 0, byPrefix.stderr)
  assert.match(byPrefix.stdout, new RegExp(`# Vajra session ${older.id}`))

  const unknown = fx.vajra(['activity', 'export', 'no-such-session'])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /no session matches/)

  // Two sessions in the same second share a long prefix: it selects neither.
  const a = fx.fakeSession({ startedAt: START + 2 * 86_400_000, endedAt: START + 2 * 86_400_000 + 1000, exitCode: 0, events: [] })
  const b = fx.fakeSession({ startedAt: START + 2 * 86_400_000, endedAt: START + 2 * 86_400_000 + 1000, exitCode: 0, events: [] })
  assert.notEqual(a.id, b.id)
  const ambiguous = fx.vajra(['activity', 'export', a.id.slice(0, 15)])
  assert.equal(ambiguous.status, 1)
  assert.match(ambiguous.stderr, /matches 2 sessions/)
})

test('exporting with no recorded sessions exits 1', t => {
  const fx = fixture(t)
  const run = fx.vajra(['activity', 'export', 'last'])
  assert.equal(run.status, 1)
  assert.match(run.stderr, /no recorded sessions/)
})

test('--output writes a private file, refuses to overwrite without --force, and --force restores mode 0600', t => {
  const fx = fixture(t)
  fx.fakeSession({ events: tracedEvents() })
  const out = join(fx.root, 'report.md')

  const first = fx.vajra(['activity', 'export', 'last', '--output', out])
  assert.equal(first.status, 0, first.stderr)
  const content = readFileSync(out, 'utf-8')
  assert.ok(content.startsWith('# Vajra session '), content)
  assert.equal(statSync(out).mode & 0o777, 0o600)
  // The file carries exactly what stdout would have.
  assert.equal(content, fx.vajra(['activity', 'export', 'last']).stdout)

  // Refused without --force, and the existing file is untouched.
  writeFileSync(out, 'sentinel\n')
  const refused = fx.vajra(['activity', 'export', 'last', '--output', out])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /already exists; use --force/)
  assert.equal(readFileSync(out, 'utf-8'), 'sentinel\n')

  // With --force it is replaced, and a pre-existing world-readable mode is
  // narrowed back to 0600 rather than kept.
  chmodSync(out, 0o644)
  const forced = fx.vajra(['activity', 'export', 'last', '--output', out, '--force'])
  assert.equal(forced.status, 0, forced.stderr)
  assert.equal(readFileSync(out, 'utf-8'), content)
  assert.equal(statSync(out).mode & 0o777, 0o600)

  // A JSON file written the same way parses as the json format.
  const outJson = join(fx.root, 'report.json')
  const jsonRun = fx.vajra(['activity', 'export', 'last', '--format', 'json', '--output', outJson])
  assert.equal(jsonRun.status, 0, jsonRun.stderr)
  assert.equal(JSON.parse(readFileSync(outJson, 'utf-8')).version, 1)
  assert.equal(statSync(outJson).mode & 0o777, 0o600)

  // A directory is not a file to overwrite, even with --force.
  const dirRun = fx.vajra(['activity', 'export', 'last', '--output', fx.root, '--force'])
  assert.equal(dirRun.status, 1)
  assert.match(dirRun.stderr, /not a regular file/)

  // Nor is a symbolic link written through, even with --force: the target
  // keeps its contents.
  const target = join(fx.root, 'target.md')
  writeFileSync(target, 'keep me\n')
  const link = join(fx.root, 'link.md')
  symlinkSync(target, link)
  const linkRun = fx.vajra(['activity', 'export', 'last', '--output', link, '--force'])
  assert.equal(linkRun.status, 1)
  assert.match(linkRun.stderr, /symbolic link/)
  assert.equal(readFileSync(target, 'utf-8'), 'keep me\n')
})

test('a running session exports its changes computed now, and an interrupted one says so', t => {
  const fx = fixture(t)
  // Baseline first, then the project changes under it: the live view show gives.
  writeFileSync(join(fx.project, 'a.txt'), 'before\n')
  const running = fx.fakeSession({ startedAt: Date.now() - 5000, endedAt: null, exitCode: null, pid: process.pid, events: [] })
  saveBaseline(join(running.dir, 'baseline.json'), snapshotTree(fx.project))
  writeFileSync(join(fx.project, 'a.txt'), 'after\n')
  writeFileSync(join(fx.project, 'new.txt'), 'new\n')

  const run = fx.vajra(['activity', 'export', 'last'])
  assert.equal(run.status, 0, run.stderr)
  assert.ok(run.stdout.includes('| Ended | still running |'), run.stdout)
  assert.ok(run.stdout.includes('(so far)'), run.stdout)
  assert.ok(run.stdout.includes('(computed now; the session has not ended)'), run.stdout)
  assert.ok(run.stdout.includes('| created | new.txt |'), run.stdout)
  assert.ok(run.stdout.includes('| modified | a.txt |'), run.stdout)
  const json = JSON.parse(fx.vajra(['activity', 'export', 'last', '--format', 'json']).stdout)
  assert.equal(json.session.running, true)
  assert.equal(json.session.liveChanges, true)
  assert.equal(json.session.endedAt, null)
  assert.ok(json.session.durationMs >= 5000, String(json.session.durationMs))

  // A session whose owner is gone without an end mark is interrupted, and
  // its header says the end and exit code were not recorded.
  const stale = fx.fakeSession({ startedAt: START, endedAt: null, exitCode: null, events: [] })
  const interrupted = fx.vajra(['activity', 'export', stale.id.slice(0, 8)])
  assert.equal(interrupted.status, 0, interrupted.stderr)
  assert.ok(interrupted.stdout.includes('| Ended | not recorded (interrupted) |'), interrupted.stdout)
  assert.ok(interrupted.stdout.includes('| Exit code | not recorded |'), interrupted.stdout)
})

test('usage errors exit 125: missing or extra session, bad format, unknown option, --force without --output', t => {
  const fx = fixture(t)
  fx.fakeSession({ events: [] })
  for (const args of [
    ['activity', 'export'],
    ['activity', 'export', 'last', 'extra'],
    ['activity', 'export', 'last', '--format', 'yaml'],
    ['activity', 'export', 'last', '--bogus'],
    ['activity', 'export', 'last', '--force'],
    ['activity', 'export', 'last', '--output'],
  ]) {
    const run = fx.vajra(args)
    assert.equal(run.status, 125, `${args.join(' ')}: ${run.stderr}`)
    assert.equal(run.stdout, '', `${args.join(' ')} printed to stdout`)
  }
  const badFormat = fx.vajra(['activity', 'export', 'last', '--format', 'yaml'])
  assert.match(badFormat.stderr, /json/)
  const forceAlone = fx.vajra(['activity', 'export', 'last', '--force'])
  assert.match(forceAlone.stderr, /--force needs --output/)
})

test('the launch command, when the record has it, is in the header, redacted and escaped', t => {
  const fx = fixture(t)
  const { id } = fx.fakeSession({ command: ['claude', '--api-key=sk-ant-supersecret', 'a|b`c'] })
  const md = fx.vajra(['activity', 'export', id])
  assert.equal(md.status, 0, md.stderr)
  const row = md.stdout.split('\n').find(line => line.startsWith('| Command |'))
  assert.ok(row, md.stdout)
  assert.doesNotMatch(row, /supersecret/)
  assert.match(row, /claude/)
  assert.doesNotMatch(row, /a\|b/, 'a pipe in the command must not split the table cell')
  const json = JSON.parse(fx.vajra(['activity', 'export', id, '--format', 'json']).stdout)
  assert.equal(json.session.command[0], 'claude')
  assert.doesNotMatch(JSON.stringify(json.session.command), /supersecret/)
  // A plain shell records null; an older record has no field and says so.
  const shell = fx.fakeSession({ startedAt: START + 60_000, endedAt: END + 60_000, command: null })
  assert.match(fx.vajra(['activity', 'export', shell.id]).stdout, /\| Command \| a shell \(vajra with no command\) \|/)
})
