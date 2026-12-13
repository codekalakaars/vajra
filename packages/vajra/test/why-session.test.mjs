import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const bwrap = probeBubblewrap()
const skipRealSession = bwrap.works ? false : `bubblewrap cannot build the view here: ${bwrap.detail}`

const projectPolicyText = `${JSON.stringify({
  version: 1,
  default: { read: true, write: false, delete: false },
  paths: {
    'src/': { write: true },
    'gone/': { write: true, delete: true },
    '.env': { read: false },
  },
}, null, 2)}\n`

function procStartTime(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-why-session-'))
  const home = join(root, 'home')
  const project = join(root, 'project')
  const state = join(root, 'state')
  const xdg = join(root, 'xdg')
  for (const dir of [
    join(home, '.claude'),
    join(project, 'src'),
    join(project, 'gone'),
    join(state, 'vajra', 'activity'),
    join(xdg, 'vajra'),
  ]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(project, '.vajra.json'), projectPolicyText)
  writeFileSync(join(project, 'src', 'app.ts'), 'x\n')
  writeFileSync(join(project, 'notes.txt'), 'x\n')
  writeFileSync(join(project, '.env'), 'TOKEN=1\n')
  writeFileSync(join(project, 'gone', 'old.txt'), 'x\n')
  writeFileSync(join(home, '.claude', 'state.txt'), 'state\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: xdg, PATH: '/usr/local/bin:/usr/bin:/bin' }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) delete env[name]
  const why = (args, cwd = project) => spawnSync(process.execPath, [cli, 'why', ...args], { cwd, encoding: 'utf-8', env, timeout: 60_000 })
  const spawned = []
  const track = child => { spawned.push(child); return child }
  t.after(() => {
    for (const child of spawned) { try { child.kill('SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true })
  })
  const policyHashNow = () => createHash('sha256').update(readFileSync(join(project, '.vajra.json'), 'utf-8')).digest('hex')
  // A recorded session on a sleeper pid: running by the same pid + start-time check `vajra status` uses.
  const record = (id, meta = {}) => {
    const sleeper = spawned.length > 0 ? spawned[0] : track(spawn('sleep', ['60'], { env: { PATH: process.env.PATH } }))
    const dir = join(state, 'vajra', 'activity', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      version: 1,
      id,
      pid: sleeper.pid,
      procStartTime: procStartTime(sleeper.pid),
      startedAt: Date.now() - 60_000,
      project,
      agent: 'claude',
      policy: '.vajra.json',
      network: 'restricted',
      sources: { net: true, exec: true, files: true, changes: true },
      command: ['claude'],
      policyHash: policyHashNow(),
      ...meta,
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    return dir
  }
  return { root, home, project, state, env, why, track, record, policyHashNow }
}

test('--op write on a read-only path is refused with the deciding rule and the fix', t => {
  const fx = fixture(t)
  const result = fx.why(['--op', 'write', 'notes.txt'])
  assert.equal(result.status, 1, result.stderr)
  assert.equal(fx.why(['--operation', 'write', 'notes.txt']).status, 1, 'the long spelling is the same option')
  assert.match(result.stdout, /notes\.txt: write refused \(visible, readable\)/)
  assert.match(result.stdout, /no entry in \.vajra\.json names "notes\.txt", so the file's default gives readable/)
  assert.match(result.stdout, /fix: add a "notes\.txt": \{ "write": true \} entry in \.vajra\.json; check: vajra why --op write notes\.txt/)

  const answer = JSON.parse(fx.why(['--json', '--op', 'write', 'notes.txt']).stdout)
  assert.deepEqual(Object.keys(answer), ['kind', 'target', 'path', 'project', 'agent', 'visible', 'readable', 'writable', 'creatable', 'hidden', 'masked', 'allowed', 'rule', 'source', 'operation', 'deletable', 'fix'])
  assert.equal(answer.operation, 'write')
  assert.equal(answer.allowed, false)
  assert.equal(answer.deletable, false)
  assert.match(answer.fix, /add a "notes\.txt": \{ "write": true \}/)

  // Without --op the answer keeps its original meaning and keys: readable means allowed.
  const plain = JSON.parse(fx.why(['--json', 'notes.txt']).stdout)
  assert.deepEqual(Object.keys(plain), ['kind', 'target', 'path', 'project', 'agent', 'visible', 'readable', 'writable', 'creatable', 'hidden', 'masked', 'allowed', 'rule', 'source'])
  assert.equal(plain.allowed, true)
})

test('--op write, delete and create follow their own rights, not readability', t => {
  const fx = fixture(t)
  const writeOk = fx.why(['--op', 'write', 'src/app.ts'])
  assert.equal(writeOk.status, 0, writeOk.stderr)
  assert.match(writeOk.stdout, /src\/app\.ts: write allowed/)
  assert.equal(JSON.parse(fx.why(['--json', '--op', 'write', 'src/app.ts']).stdout).fix, null)

  const deleteRefused = fx.why(['--json', '--op', 'delete', 'src/app.ts'])
  assert.equal(deleteRefused.status, 1)
  const deleteAnswer = JSON.parse(deleteRefused.stdout)
  assert.equal(deleteAnswer.allowed, false)
  assert.equal(deleteAnswer.deletable, false)
  assert.match(deleteAnswer.fix, /allow "delete": true for "src\/" in \.vajra\.json/)

  const deleteOk = fx.why(['--json', '--op', 'delete', 'gone/old.txt'])
  assert.equal(deleteOk.status, 0, deleteOk.stderr)
  assert.equal(JSON.parse(deleteOk.stdout).deletable, true)
  const deleteFolder = fx.why(['--op', 'delete', 'gone'])
  assert.equal(deleteFolder.status, 1)
  assert.match(deleteFolder.stdout, /project root does not grant deletion/)

  assert.equal(fx.why(['--op', 'create', 'src/new.ts']).status, 0)
  const createRefused = fx.why(['--op', 'create', 'new.txt'])
  assert.equal(createRefused.status, 1)
  assert.match(createRefused.stdout, /"create": true in the \.vajra\.json default/)
  assert.match(fx.why(['--op', 'write', 'new.txt']).stdout, /"create": true in the \.vajra\.json default/)
})

test('--op read and execute on a hidden secret are refused, with leaving it hidden as the fix', t => {
  const fx = fixture(t)
  for (const op of ['read', 'execute']) {
    const result = fx.why(['--op', op, '.env'])
    assert.equal(result.status, 1, `${op}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stdout, /secret/)
    assert.match(result.stdout, /fix: leave it hidden unless the agent really needs it/)
  }
  assert.equal(fx.why(['--op', 'execute', 'notes.txt']).status, 0)
})

test('--op connect is the host operation; file operations on a host and connect on a path are usage errors', t => {
  const fx = fixture(t)
  const refused = fx.why(['--json', '--op', 'connect', 'refused.example.com:443'])
  assert.equal(refused.status, 1)
  const answer = JSON.parse(refused.stdout)
  assert.equal(answer.operation, 'connect')
  assert.equal(answer.allowed, false)
  assert.match(answer.fix, /vajra config set .* network\.allow refused\.example\.com:443/)
  assert.match(answer.fix, /check: vajra why --op connect refused\.example\.com:443/)

  for (const args of [['--op', 'write', 'example.com:443'], ['--op', 'connect', 'notes.txt'], ['--op', 'bogus', 'notes.txt']]) {
    const result = fx.why(args)
    assert.equal(result.status, 125, `${JSON.stringify(args)}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /Usage: vajra why/)
  }
})

test('--project answers offline for another directory, with relative targets read in that project', t => {
  const fx = fixture(t)
  const result = fx.why(['--project', fx.project, '--op', 'write', 'notes.txt'], fx.root)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /notes\.txt: write refused/)
  assert.match(result.stdout, new RegExp(`check: vajra why --project ${fx.project.replace(/\//g, '\\/')} --op write notes\\.txt`))
  assert.equal(JSON.parse(fx.why(['--json', '--project', fx.project, 'src/app.ts'], fx.root).stdout).project, fx.project)

  for (const args of [['--project', join(fx.root, 'no-such-dir'), 'notes.txt'], ['--project', '', 'notes.txt'], ['--project']]) {
    const bad = fx.why(args, fx.root)
    assert.equal(bad.status, 125, `${JSON.stringify(args)}: ${bad.stdout} ${bad.stderr}`)
  }
})

test('--session answers for the named running session from anywhere, with its recorded facts', t => {
  const fx = fixture(t)
  const id = '20260101-000000-aaaa'
  fx.record(id)
  const refused = fx.why(['--session', id, '--op', 'write', 'notes.txt'], fx.root)
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stdout, /unknown for this session/)
  assert.match(refused.stdout, /does not contain the full applied policy/)
  assert.match(refused.stdout, new RegExp(`session: ${id} \\(claude@project\\) running, pid \\d+; project ${fx.project.replace(/\//g, '\\/')}; agent claude; network restricted; rules file unchanged`))

  const answer = JSON.parse(fx.why(['--json', '--session', id, 'src/app.ts'], fx.root).stdout)
  assert.equal(answer.session.id, id)
  assert.equal(answer.session.state, 'running')
  assert.equal(answer.session.agent, 'claude')
  assert.equal(answer.session.agentCertain, true)
  assert.equal(answer.session.network, 'restricted')
  assert.equal(answer.session.policyLabel, '.vajra.json')
  assert.equal(answer.session.rulesChanged, false)
  assert.match(answer.session.notes.join('\n'), /estimates from current settings/)
  assert.equal('operation' in answer, false, 'a session answer without --op gains no operation keys')
  assert.equal(answer.uncertain, true)

  // The same project named explicitly alongside its session is accepted.
  assert.equal(fx.why(['--session', id, '--project', fx.project, 'notes.txt'], fx.root).status, 1)
})

test('--session says when the rules on disk changed since the session started, and when that cannot be checked', t => {
  const fx = fixture(t)
  const id = '20260101-000001-bbbb'
  fx.record(id)
  writeFileSync(join(fx.project, '.vajra.json'), projectPolicyText.replace('"write": true', '"write": false'))
  const drifted = fx.why(['--session', id, '--op', 'write', 'src/app.ts'], fx.root)
  assert.equal(drifted.status, 1)
  assert.match(drifted.stdout, /rules changed on disk/)
  assert.match(drifted.stdout, /has changed since this session started/)
  const driftAnswer = JSON.parse(fx.why(['--json', '--session', id, 'src/app.ts'], fx.root).stdout)
  assert.equal(driftAnswer.session.rulesChanged, true)

  const noHashId = '20260101-000002-cccc'
  fx.record(noHashId, { policyHash: undefined })
  const noHash = JSON.parse(fx.why(['--json', '--session', noHashId, 'src/app.ts'], fx.root).stdout)
  assert.equal(noHash.session.rulesChanged, null)
  assert.match(noHash.session.notes.join('\n'), /no policy hash/)
})

test('--session reports a verdict that depends on an unrecorded agent grant as unknown, not as allowed or refused', t => {
  const fx = fixture(t)
  const id = '20260101-000003-dddd'
  fx.record(id, { agent: null, command: ['make'] })

  const pathAnswer = JSON.parse(fx.why(['--json', '--session', id, join(fx.home, '.claude', 'state.txt')], fx.root).stdout)
  assert.equal(pathAnswer.uncertain, true)
  assert.equal(pathAnswer.allowed, false)
  assert.equal(pathAnswer.source, 'agent-profile')
  assert.match(pathAnswer.fix, /does not contain the full applied policy/)
  assert.equal(pathAnswer.session.agent, null)
  assert.equal(pathAnswer.session.agentCertain, false)

  const text = fx.why(['--session', id, join(fx.home, '.claude', 'state.txt')], fx.root)
  assert.equal(text.status, 1)
  assert.match(text.stdout, /unknown for this session/)

  const host = fx.why(['--session', id, 'api.anthropic.com:443'], fx.root)
  assert.equal(host.status, 1)
  assert.match(host.stdout, /unknown for this session/)

  // The session record does not capture the applied project policy either.
  const inside = JSON.parse(fx.why(['--json', '--session', id, '--op', 'write', 'notes.txt'], fx.root).stdout)
  assert.equal(inside.allowed, false)
  assert.equal(inside.uncertain, true)
  assert.match(inside.fix, /does not contain the full applied policy/)
})

test('--session reports an unrecorded allowlist as unknown, and a learning session allows only 443', t => {
  const fx = fixture(t)
  const claudeId = '20260101-000004-eeee'
  fx.record(claudeId)
  const host = fx.why(['--json', '--session', claudeId, 'api.anthropic.com:443'], fx.root)
  assert.equal(host.status, 1, host.stderr)
  const hostAnswer = JSON.parse(host.stdout)
  assert.equal(hostAnswer.allowed, false)
  assert.equal(hostAnswer.source, 'agent-preset')
  assert.equal(hostAnswer.uncertain, true)

  const learnId = '20260101-000005-ffff'
  fx.record(learnId, { network: 'learning', headless: true })
  assert.equal(fx.why(['--session', learnId, 'anything.example:443'], fx.root).status, 0)
  const refused = fx.why(['--session', learnId, '--op', 'connect', 'anything.example:8443'], fx.root)
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /learning run/)
  assert.match(refused.stdout, /headless, so vajra restart cannot/)
  assert.match(refused.stdout, /stop it and start it again/)
  assert.doesNotMatch(refused.stdout, new RegExp(`vajra restart ${learnId}`))
})

test('--session accepts a running session whose project is the home directory', t => {
  const fx = fixture(t)
  const id = '20260101-000006-abcd'
  fx.record(id, { project: fx.home, policyHash: 'none' })
  const result = fx.why(['--session', id, '--project', fx.home, '--json', '.claude/state.txt'], fx.root)
  assert.equal(result.status, 1, result.stderr)
  const answer = JSON.parse(result.stdout)
  assert.equal(answer.session.project, fx.home)
  assert.equal(answer.uncertain, true)
})

test('--session refuses ended, stale and unknown sessions instead of inventing an answer', t => {
  const fx = fixture(t)
  const endedId = '20260101-000006-aaaa'
  fx.record(endedId, { endedAt: Date.now() })
  const ended = fx.why(['--session', endedId, 'notes.txt'], fx.root)
  assert.equal(ended.status, 1)
  assert.equal(ended.stdout, '')
  assert.match(ended.stderr, /has ended/)
  assert.match(ended.stderr, /--project <dir>/)

  const gone = spawnSync('true', [], { env: { PATH: process.env.PATH } })
  const staleId = '20260101-000007-bbbb'
  fx.record(staleId, { pid: gone.pid, procStartTime: '1' })
  const stale = fx.why(['--session', staleId, 'notes.txt'], fx.root)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /stale/)

  const unknown = fx.why(['--session', 'no-such-session', 'notes.txt'], fx.root)
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /no session matches/)
})

test('--session cannot be combined with --agent or --network, and its --project must be its own', t => {
  const fx = fixture(t)
  const id = '20260101-000008-cccc'
  fx.record(id)
  const otherProject = join(fx.root, 'other-project')
  mkdirSync(otherProject, { recursive: true })
  for (const [args, pattern] of [
    [['--session', id, '--agent', 'claude', 'notes.txt'], /--agent cannot be combined with --session/],
    [['--session', id, '--network', 'open', 'notes.txt'], /--network cannot be combined with --session/],
    [['--session', '', 'notes.txt'], /--session needs/],
    [['--session', id, '--project', otherProject, 'notes.txt'], /does not match session/],
  ]) {
    const result = fx.why(args, fx.root)
    assert.equal(result.status, 125, `${JSON.stringify(args)}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, pattern)
  }
})

test('--session answers for a real running session (headless run)', { skip: skipRealSession }, async t => {
  const fx = fixture(t)
  const child = fx.track(spawn(process.execPath, [cli, 'run', '--headless', '--no-browser', '--network', 'open', '--agent', 'none', '--', 'sleep', '30'], {
    cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'],
  }))
  const activityDir = join(fx.state, 'vajra', 'activity')
  let meta = null
  for (let waited = 0; waited < 15_000 && meta === null; waited += 100) {
    if (existsSync(activityDir)) {
      for (const name of readdirSync(activityDir)) {
        try {
          const parsed = JSON.parse(readFileSync(join(activityDir, name, 'meta.json'), 'utf-8'))
          if (parsed.pid === child.pid && typeof parsed.policyHash === 'string') meta = parsed
        } catch {}
      }
    }
    if (meta === null) await delay(100)
  }
  assert.ok(meta !== null, 'the real session never recorded its policy hash')
  assert.equal(meta.network, 'open')
  assert.equal(meta.agent, null)

  const refused = fx.why(['--session', meta.id, '--op', 'write', 'notes.txt'], fx.root)
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stdout, /headless, so vajra restart cannot/)
  const answer = JSON.parse(fx.why(['--json', '--session', meta.id, '--op', 'read', 'notes.txt'], fx.root).stdout)
  assert.equal(answer.allowed, false)
  assert.equal(answer.session.network, 'open')
  assert.equal(answer.session.rulesChanged, false)
  assert.equal(answer.uncertain, true)
})
