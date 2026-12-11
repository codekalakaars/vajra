import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Session names (`--name`): validation, the derived default, the stored
 * record, every listing that shows a session, lookup by name in `stop` and
 * `activity show`, hostile names, and the plain shell's prompt. Crafted
 * records need no sandbox; the real-run tests are skipped without bubblewrap.
 * Every spawned process gets a temporary HOME/state home and no display.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { parseSessionName, defaultSessionName, sessionDisplayName, sessionPrompt } = await import(pathToFileURL(join(dist, 'activity', 'name.js')).href)
const { ActivityLog, findSession } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const { sessionSummaryLines } = await import(pathToFileURL(join(dist, 'activity', 'session-summary.js')).href)
const { summarize } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipReal = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-session-name-')))
  const project = join(root, 'api-server')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'VAJRA_HEADLESS', 'VAJRA_TEST_COMMAND']) delete env[name]
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf-8', timeout: 60_000 })
  const activityDir = join(state, 'vajra', 'activity')
  /** A hand-made record, as an older build or a crash might leave one. */
  const record = (id, meta) => {
    const dir = join(activityDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1, id, pid: 1, startedAt: Date.now() - 60_000, project, agent: null,
      policy: 'balanced', network: 'open',
      sources: { net: false, exec: false, files: false, changes: true }, ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    return dir
  }
  return { root, project, home, state, env, run, record }
}

test('a session name is 1 to 40 printable characters with no controls', () => {
  assert.equal(parseSessionName('fix api-server_2'), 'fix api-server_2')
  assert.equal(parseSessionName('  padded  '), 'padded')
  assert.equal(parseSessionName('café démo'), 'café démo')
  assert.equal(parseSessionName('x'.repeat(40)).length, 40)
  assert.equal([...parseSessionName('😀'.repeat(40))].length, 40)
  for (const bad of ['', '   ', 'x'.repeat(41), 'a\nb', 'a\rb', 'a\x1bb', 'a\x07b', 'a\x7fb', 'a\x85b', 'x‮y', '​x']) {
    assert.throws(() => parseSessionName(bad), /1 to 40 printable characters/, JSON.stringify(bad))
  }
})

test('the default name is <agent-or-shell>@<project folder>, bounded at 40', () => {
  assert.equal(defaultSessionName('claude', '/srv/api-server'), 'claude@api-server')
  assert.equal(defaultSessionName(null, '/srv/api-server'), 'shell@api-server')
  assert.equal(defaultSessionName('none', '/srv/api-server'), 'shell@api-server')
  assert.equal(defaultSessionName(undefined, '/srv/api-server/'), 'shell@api-server')
  assert.equal(defaultSessionName('claude', '/'), 'claude@root')
  const long = defaultSessionName('claude', `/srv/${'folder-'.repeat(20)}`)
  assert.ok(long.length <= 40 && long.startsWith('claude@folder-'), long)
  // A folder name carrying controls is made printable, never carried raw.
  assert.equal(defaultSessionName(null, '/srv/evil\nname\x1b[31m'), 'shell@evil-name-[31m')
})

test('an old record shows its stored name, else the derived default, else nothing', () => {
  assert.equal(sessionDisplayName({ name: 'mine', agent: 'claude', project: '/x/api-server' }), 'mine')
  assert.equal(sessionDisplayName({ agent: 'claude', project: '/x/api-server' }), 'claude@api-server')
  assert.equal(sessionDisplayName({ name: '', agent: null, project: '/x/api-server' }), 'shell@api-server')
  assert.equal(sessionDisplayName({}), null)
  assert.equal(sessionDisplayName({ agent: null, project: '' }), null)
})

test('the shell prompt carries the name with prompt escapes kept literal', () => {
  assert.equal(sessionPrompt('my work'), 'vajra(my work):\\w\\$ ')
  // `$`, backslash and backtick in a name must not become prompt expansion.
  assert.equal(sessionPrompt('a$b\\c`d'), 'vajra(a\\$b\\\\c\\`d):\\w\\$ ')
  assert.equal(sessionPrompt('$(touch pwned)'), 'vajra(\\$(touch pwned)):\\w\\$ ')
})

test('the record stores the name, and findSession also resolves by name', t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-name-record-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const meta = { project: '/p/api-server', agent: 'claude', policy: 'balanced', network: 'open', sources: { net: false, exec: false, files: false, changes: true } }
  const one = ActivityLog.start({ ...meta, name: 'fix-one' }, base)
  const stored = JSON.parse(readFileSync(join(one.dir, 'meta.json'), 'utf-8'))
  assert.equal(stored.name, 'fix-one')
  assert.equal(one.name, 'fix-one')
  one.end(0)
  const two = ActivityLog.start({ ...meta, agent: 'opencode', name: 'fix-two' }, base)
  two.end(0)
  assert.equal(findSession('fix-one', base).meta.id, one.id)
  assert.equal(findSession('fix-o', base).meta.id, one.id)
  assert.throws(() => findSession('fix-', base), error => {
    assert.match(error.message, /matches 2 sessions/)
    assert.ok(error.message.includes(one.id) && error.message.includes(two.id), error.message)
    return true
  })
  assert.throws(() => findSession('nope', base), /no session matches/)
})

test('a hostile name cannot forge session-end summary lines', () => {
  const lines = sessionSummaryLines({
    summary: summarize([{ kind: 'change', t: 1, op: 'created', path: 'src/x.txt' }]),
    agent: null, network: 'open',
    name: 'evil\nvajra: forged\x1b[31m',
  })
  assert.equal(lines.length, 1, lines.join('\n'))
  assert.match(lines[0], /^vajra: session evil\\x0avajra: forged\\x1b\[31m: 1 file changed/)
  assert.doesNotMatch(lines[0], /\n|\x1b/)
})

test('status and activity show a crafted name and the derived default for an old record', t => {
  const fx = fixture(t)
  fx.record('20260101-000000-aaaa', { name: 'night build', agent: 'claude' })
  fx.record('20260101-000001-bbbb', { agent: 'opencode' })

  const status = fx.run(['status'])
  assert.equal(status.status, 0, status.stderr)
  assert.ok(status.stdout.includes('NAME'), status.stdout)
  assert.ok(status.stdout.includes('night build'), status.stdout)
  assert.ok(status.stdout.includes('opencode@api-server'), status.stdout)
  const json = JSON.parse(fx.run(['status', '--json']).stdout)
  assert.equal(json.sessions.find(s => s.id.endsWith('aaaa')).name, 'night build')
  assert.equal(json.sessions.find(s => s.id.endsWith('bbbb')).name, 'opencode@api-server')

  const list = fx.run(['activity', 'list'])
  assert.equal(list.status, 0, list.stderr)
  assert.ok(list.stdout.includes('night build'), list.stdout)
  assert.ok(list.stdout.includes('opencode@api-server'), list.stdout)

  for (const selector of ['night build', 'night', '20260101-000000-aaaa']) {
    const shown = fx.run(['activity', 'show', selector])
    assert.equal(shown.status, 0, `${selector}: ${shown.stderr}`)
    assert.ok(shown.stdout.includes('night build'), shown.stdout)
  }
  const shownJson = JSON.parse(fx.run(['activity', 'show', 'night']).stdout === '' ? '{}' : fx.run(['activity', 'show', 'night', '--json']).stdout)
  assert.equal(shownJson.meta.name, 'night build')
  const derivedJson = JSON.parse(fx.run(['activity', 'show', 'opencode@api-server', '--json']).stdout)
  assert.equal(derivedJson.meta.name, 'opencode@api-server')

  const exported = JSON.parse(fx.run(['activity', 'export', 'night', '--format', 'json']).stdout)
  assert.equal(exported.session.name, 'night build')
  const derivedExport = JSON.parse(fx.run(['activity', 'export', 'opencode@api-server', '--format', 'json']).stdout)
  assert.equal(derivedExport.session.name, 'opencode@api-server')
  const md = fx.run(['activity', 'export', 'night'])
  assert.match(md.stdout, /\| Name \| night build \|/)
})

test('a hostile recorded name is sanitized in text, escaped in Markdown, exact in JSON', t => {
  const fx = fixture(t)
  const hostile = 'bad|\x1b[31m\nvajra: forged'
  fx.record('20260101-000002-cccc', { name: hostile, agent: 'claude' })

  for (const args of [['status'], ['activity', 'list'], ['activity', 'show', 'last']]) {
    const out = fx.run(args)
    assert.equal(out.status, 0, `${args}: ${out.stderr}`)
    assert.doesNotMatch(out.stdout, /\x1b/, `${args} printed a raw ESC`)
    assert.doesNotMatch(out.stdout, /^vajra: forged/m, `${args} printed a forged line`)
    assert.ok(out.stdout.includes('\\x1b[31m'), out.stdout)
  }
  const md = fx.run(['activity', 'export', 'last'])
  assert.equal(md.status, 0, md.stderr)
  assert.ok(md.stdout.includes('bad\\|'), md.stdout)
  assert.doesNotMatch(md.stdout, /\x1b/)
  assert.doesNotMatch(md.stdout, /^vajra: forged/m)
  const json = JSON.parse(fx.run(['activity', 'export', 'last', '--format', 'json']).stdout)
  assert.equal(json.session.name, hostile, 'JSON carries the exact stored string, escaped by JSON itself')
})

test('activity show and stop resolve a name, and an ambiguous name lists the candidates', t => {
  const fx = fixture(t)
  fx.record('20260101-000003-dddd', { name: 'fix-one', pid: 1 })
  fx.record('20260101-000004-eeee', { name: 'fix-two', pid: 1 })

  const shown = fx.run(['activity', 'show', 'fix-o'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.ok(shown.stdout.includes('20260101-000003-dddd'), shown.stdout)

  const ambiguous = fx.run(['activity', 'show', 'fix-'])
  assert.equal(ambiguous.status, 1)
  assert.ok(ambiguous.stderr.includes('20260101-000003-dddd') && ambiguous.stderr.includes('20260101-000004-eeee'), ambiguous.stderr)

  // pid 1 is not this session's vajra process: stop resolving by name ends in
  // the stale/refused report for that record, which proves the lookup.
  const stopped = fx.run(['stop', 'fix-one'])
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /20260101-000003-dddd|stale|not a vajra|owned by another user|refusing/)

  const ambiguousStop = fx.run(['stop', 'fix-'])
  assert.equal(ambiguousStop.status, 1)
  assert.ok(ambiguousStop.stderr.includes('20260101-000003-dddd') && ambiguousStop.stderr.includes('20260101-000004-eeee'), ambiguousStop.stderr)
})

test('an invalid --name is a usage error (125) and starts nothing', { skip: skipReal }, t => {
  const fx = fixture(t)
  for (const bad of ['', 'x'.repeat(41), 'has\nnewline', 'bad\x1bname']) {
    const run = fx.run(['run', '--name', bad, '--headless', '--network', 'open', '--agent', 'none', '--', 'true'])
    assert.equal(run.status, 125, `${JSON.stringify(bad)}: ${run.stderr}`)
    assert.match(run.stderr, /--name.*1 to 40 printable/)
  }
  // Before an agent name, `--name` is Vajra's too, with the same validation.
  const agentForm = fx.run(['--name', 'bad\nname', 'claude'])
  assert.equal(agentForm.status, 125, agentForm.stderr)
  assert.match(agentForm.stderr, /--name.*1 to 40 printable/)
  const listed = fx.run(['activity', 'list'])
  assert.match(listed.stdout, /No recorded sessions yet/)
})

test('a real run stores an explicit name, and derives one when none is given', { skip: skipReal }, t => {
  const fx = fixture(t)
  const named = fx.run(['run', '--name', 'real one', '--headless', '--network', 'open', '--agent', 'none', '--', 'true'])
  assert.equal(named.status, 0, named.stderr)
  let shown = JSON.parse(fx.run(['activity', 'show', 'real', '--json']).stdout)
  assert.equal(shown.meta.name, 'real one')

  const plain = fx.run(['run', '--headless', '--network', 'open', '--agent', 'none', '--', 'true'])
  assert.equal(plain.status, 0, plain.stderr)
  shown = JSON.parse(fx.run(['activity', 'show', 'last', '--json']).stdout)
  assert.equal(shown.meta.name, 'shell@api-server')
})

test('the plain shell prompt is vajra(<name>):\\w\\$ by default and safely escaped for a hostile name', { skip: skipReal }, t => {
  // The prompt is only drawn by an interactive shell on a terminal, so this
  // run goes through `script`'s pty (skipped where there is no `script`).
  const fx = fixture(t)
  const scripted = (args) => {
    const inner = [process.execPath, cli, ...args, '--network', 'open'].map(word => `'${word.replaceAll("'", `'\\''`)}'`).join(' ')
    return spawnSync('script', ['-qec', inner, '/dev/null'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000, input: 'exit\n' })
  }
  if (spawnSync('script', ['--version'], { encoding: 'utf-8' }).error) { t.skip('script (util-linux) not available for a pty'); return }

  const plain = scripted([])
  assert.equal(plain.status, 0, `${plain.stdout}\n${plain.stderr}`)
  assert.ok(plain.stdout.includes('vajra(shell@api-server):'), plain.stdout)

  // A name that looks like command substitution must be shown literally by
  // the prompt, not executed by it.
  const hostile = scripted(['--name', '$(touch pwned)'])
  assert.equal(hostile.status, 0, `${hostile.stdout}\n${hostile.stderr}`)
  assert.ok(hostile.stdout.includes('vajra($(touch pwned)):'), hostile.stdout)
  assert.equal(existsSync(join(fx.project, 'pwned')), false)
})

test('stop by name ends a real running session', { skip: skipReal }, async t => {
  const fx = fixture(t)
  const child = spawn(process.execPath, [cli, 'run', '--name', 'sleeper', '--headless', '--network', 'open', '--agent', 'none', '--', 'sleep', '30'], {
    cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill('SIGKILL') } catch { /* gone */ } })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  // Wait until the record (and its name) is there, then stop by prefix.
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const listed = fx.run(['status', '--json'])
    try {
      if (JSON.parse(listed.stdout).sessions.some(s => s.name === 'sleeper')) break
    } catch { /* not yet */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const stopped = fx.run(['stop', 'sleep'])
  assert.equal(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`)
  const end = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 10_000))])
  assert.ok(end !== null, 'the named session did not exit after stop by name')
})
