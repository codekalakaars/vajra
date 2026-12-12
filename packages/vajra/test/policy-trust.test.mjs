import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * A `.vajra.json` written by a confined command must never become the policy of a later session.
 *
 * With no policy file, the default policy lets the command create new names in the project root, `.vajra.json`
 * among them; the kernel cannot refuse one name there. So Vajra checks outside the sandbox: a policy file that
 * appeared while a session ran without one, and whose text Vajra did not write itself, is moved aside.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const trust = await import(pathToFileURL(join(dist, 'guard', 'policy-trust.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const PLANTED = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' }, env: { mode: 'inherit' } })
// A planted policy the loader accepts: the next session would run with every secret in its environment.
const LOADABLE = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' }, env: { mode: 'passthrough' } })

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-policy-trust-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, state, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  const env = { XDG_STATE_HOME: state }
  const markerDir = join(state, 'vajra', 'policy-trust', createHash('sha256').update(project).digest('hex').slice(0, 32))
  const childEnv = () => {
    const out = {
      ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '',
    }
    delete out.VAJRA_HEADLESS
    delete out.VAJRA_PRESET
    return out
  }
  const args = (script, extra) => [cli, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', ...extra, '--', 'sh', '-c', script]
  const run = (script, extra = [], cwd = project) => spawnSync(process.execPath, args(script, extra), { cwd, env: childEnv(), encoding: 'utf-8', timeout: 60_000 })
  // The same, without waiting, for a second session that starts while the first is running.
  const start = (script, extra = [], cwd = project) => {
    const child = spawn(process.execPath, args(script, extra), { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    return { child, stderr: () => stderr, done: new Promise(resolve => child.once('exit', code => resolve(code))) }
  }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env: childEnv(), encoding: 'utf-8', timeout: 30_000 })
  const untrusted = () => readdirSync(project).filter(name => name.startsWith('.vajra.json.untrusted-'))
  return { root, project, home, state, env, markerDir, run, start, vajra, untrusted, childEnv }
}

test('a policy file the confined command writes in a session without one is moved aside when it ends', { skip }, t => {
  const { project, markerDir, run, untrusted } = fixture(t)
  const result = run(`printf '%s' '${PLANTED}' > .vajra.json && echo planted`)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /planted/)
  assert.match(result.stderr, /\.vajra\.json appeared while a session ran here without one/)
  assert.equal(existsSync(join(project, '.vajra.json')), false, 'the planted policy must not stay in place')
  assert.equal(untrusted().length, 1)
  assert.equal(readFileSync(join(project, untrusted()[0]), 'utf-8'), PLANTED, 'the text is kept for the developer to review')
  // The marker is gone after a normal end, so a later hand-written policy is used as it is.
  assert.deepEqual(readdirSync(markerDir).filter(name => name.startsWith('session-')), [])
})

test('a session that leaves no policy file behind changes nothing', { skip }, t => {
  const { project, run, untrusted } = fixture(t)
  const result = run('echo hi > src/x.txt')
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /appeared while/)
  assert.deepEqual(untrusted(), [])
  assert.equal(readFileSync(join(project, 'src', 'x.txt'), 'utf-8'), 'hi\n')
})

test('a session started with a policy file keeps it, and the developer\'s own file is never touched', { skip }, t => {
  const { project, run, untrusted } = fixture(t)
  const own = JSON.stringify({ version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  writeFileSync(join(project, '.vajra.json'), own)
  const result = run('echo hi > src/x.txt')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), own)
  assert.deepEqual(untrusted(), [])
})

test('a policy file found after a killed no-policy session is moved aside before the next one starts', t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  // A session that was killed leaves its marker; pid 0's start time never matches a live process.
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  const message = trust.rejectPlantedPolicy(project, { env })
  assert.match(message, /moved to \.vajra\.json\.untrusted-/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
  // The dead marker is cleared once the project is in a known state; a later hand-written file is left alone.
  assert.deepEqual(readdirSync(markerDir).filter(name => name.startsWith('session-')), [])
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), PLANTED)
})

test('a policy file whose text Vajra wrote itself is kept, and a link or folder is never trusted', t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  const text = JSON.stringify({ version: 1, default: { create: true } }, null, 2) + '\n'
  trust.recordTrustedPolicy(project, text, env)
  writeFileSync(join(project, '.vajra.json'), text)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), text)

  // Same text through a link: still not a file Vajra wrote.
  rmSync(join(project, '.vajra.json'))
  writeFileSync(join(project, 'src', 'p.json'), text)
  symlinkSync('src/p.json', join(project, '.vajra.json'))
  writeFileSync(join(markerDir, 'session-999999999-2'), `${project}\n`)
  assert.match(trust.rejectPlantedPolicy(project, { env }), /moved to/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
})

test('a session that is itself running without a policy file counts its own marker', t => {
  const { project, env } = fixture(t)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null, 'no marker and no own session: a developer\'s file')
  assert.match(trust.rejectPlantedPolicy(project, { env, ownSession: true }), /moved to/)
})

test('the control page and vajra init record what they write as trusted', async t => {
  const { project, env, markerDir } = fixture(t)
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const { savePolicy } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  savePolicy(project, { version: 1, default: { create: true }, paths: { 'src/': { write: true, delete: true } } })
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(existsSync(join(project, '.vajra.json')), true)
})

test('a policy file inside a folder an enclosing project lets its sessions write is named, and nothing else is', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-enclosing-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const outer = join(home, 'app')
  for (const dir of ['src/inner', 'docs/sub', 'ro/sub', 'drop']) mkdirSync(join(outer, dir), { recursive: true })
  writeFileSync(join(outer, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'drop/': { create: true } } }))
  for (const dir of ['src/inner', 'ro/sub', 'drop', 'docs/sub']) writeFileSync(join(outer, dir, '.vajra.json'), JSON.stringify({ version: 1 }))

  const warned = dir => trust.enclosingPolicyWarnings(join(outer, dir), home)
  assert.equal(warned('src/inner').length, 1)
  assert.match(warned('src/inner')[0], /lets its sessions write src\/inner\//)
  assert.match(warned('drop')[0], /create new names in drop\//)
  assert.deepEqual(warned('ro/sub'), [], 'a read-only folder of the enclosing project cannot have been written')
  assert.deepEqual(warned('docs/sub'), [])
  // No policy file here: nothing to warn about. The walk stops at home, which is never a project.
  rmSync(join(outer, 'src', 'inner', '.vajra.json'))
  assert.deepEqual(warned('src/inner'), [])
  writeFileSync(join(home, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'app/': { write: true } } }))
  assert.deepEqual(trust.enclosingPolicyWarnings(join(outer, 'ro', 'sub'), home), [])
})

// ---- Attacks on the planted-policy check ------------------------------------------------------------------------

const stateOf = (state, project) => join(state, 'vajra', 'policy-trust', createHash('sha256').update(project).digest('hex').slice(0, 32))

// The state directory holds the marker and the trusted record. If the confined command could reach it, it could
// clear its own marker or add the hash of the text it plants. Both places a state directory can be are tried: beside
// the home (a custom XDG_STATE_HOME) and under it (the default).
test('the confined command cannot read, change or make anything in the state directory', { skip }, t => {
  const f = fixture(t)
  assert.equal(f.run('true').status, 0)
  const dir = f.markerDir
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'trusted.json'), '[]')
  const script = [`ls ${f.state}/vajra`, `ls ${dir}`, `echo '["x"]' > ${dir}/trusted.json`, `echo x > ${dir}/session-1-1`, `rm -rf ${f.state}/vajra`, `mkdir -p ${f.state}/vajra/x`, `cat ${dir}/trusted.json`, 'true'].join('; ')
  const out = f.run(script)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout, '', 'nothing in the state directory could be listed or read')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'trusted.json'), 'utf-8')), [], 'the trusted record was not written')
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('session-')), [], 'no marker was made')

  // The default place, under the home. The shell's home is a staged tree, so the state directory is not in it at all.
  const home = join(f.root, 'home2')
  const underHome = join(home, '.local', 'state', 'vajra', 'policy-trust')
  mkdirSync(underHome, { recursive: true })
  writeFileSync(join(underHome, 'trusted.json'), '[]')
  const env = { ...f.childEnv(), HOME: home }
  delete env.XDG_STATE_HOME
  const inside = spawnSync(process.execPath, [cli, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', `ls ${home}/.local/state/vajra; echo '["x"]' > ${underHome}/trusted.json; mkdir ${underHome}/zz; cat ${underHome}/trusted.json; true`], { cwd: f.project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(inside.stdout, '')
  assert.equal(readFileSync(join(underHome, 'trusted.json'), 'utf-8'), '[]')
  assert.equal(existsSync(join(underHome, 'zz')), false)
})

// A planted file the check cannot move aside must not become the next session's policy. The confined command can
// `chmod` the project folder read-only, which makes the rename fail; the marker used to be removed anyway, so the next
// start found no marker and loaded the file.
test('a planted policy that cannot be moved aside is refused at the next start, not loaded', { skip }, t => {
  const f = fixture(t)
  t.after(() => { try { chmodSync(f.project, 0o755) } catch { /* gone */ } })
  const first = f.run(`printf '%s' '${LOADABLE}' > .vajra.json && chmod 555 .`)
  assert.match(first.stderr, /could not be moved aside/)
  assert.equal(existsSync(join(f.project, '.vajra.json')), true)
  assert.equal(readdirSync(f.markerDir).filter(name => name.startsWith('session-')).length, 1, 'the marker stays while the file does')

  const second = f.run('echo ran')
  assert.equal(second.status, 125, 'the next start refuses')
  assert.doesNotMatch(second.stdout, /ran/)
  assert.match(second.stderr, /will not start here until it is gone/)

  // Once the developer can write the folder again, the file is set aside and the start goes on.
  chmodSync(f.project, 0o755)
  const third = f.run('echo ran')
  assert.equal(third.status, 0, third.stderr)
  assert.match(third.stdout, /ran/)
  assert.equal(f.untrusted().length, 1)
  assert.equal(existsSync(join(f.project, '.vajra.json')), false)
})

// The loader refuses a policy file over 1 MiB, so no text Vajra wrote is that large and the check never reads one.
// Reading a 3 GiB file made it throw and, with the marker removed, left the next start to refuse for no stated reason;
// a 1.5 GiB one was read whole into memory.
test('a huge planted policy file is set aside without being read', { skip }, t => {
  const f = fixture(t)
  for (const size of ['3G', '1500M']) {
    const began = Date.now()
    const result = f.run(`truncate -s ${size} .vajra.json`)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /moved to \.vajra\.json\.untrusted-/, `${size}: ${result.stderr}`)
    assert.ok(Date.now() - began < 20_000, `${size} took too long`)
    assert.equal(existsSync(join(f.project, '.vajra.json')), false)
    for (const name of f.untrusted()) rmSync(join(f.project, name), { force: true })
    assert.equal(f.run('echo next').status, 0, 'and the next start is not blocked')
  }
})

test('a planted policy file that is not a regular file is set aside without hanging', { skip }, t => {
  const kinds = {
    'a named pipe': 'mkfifo .vajra.json',
    'a folder': 'mkdir .vajra.json && echo x > .vajra.json/f',
    'a link to /dev/zero': 'ln -s /dev/zero .vajra.json',
    'a link to a real file': 'echo x > real.json && ln -s real.json .vajra.json',
    'a socket': `python3 -c "import socket; socket.socket(socket.AF_UNIX).bind('.vajra.json')"`,
    'a hard link to another file': 'echo x > other && ln other .vajra.json',
  }
  for (const [name, command] of Object.entries(kinds)) {
    const f = fixture(t)
    const result = f.run(command)
    assert.equal(result.status, 0, `${name}: ${result.stderr}`)
    assert.match(result.stderr, /moved to \.vajra\.json\.untrusted-/, name)
    assert.equal(f.untrusted().length, 1, name)
  }
})

// The page runs in Vajra's own process, so a planted named pipe read there would hold the whole supervisor. The page's
// reads go through the same judgment, which sets the file aside before anything opens it.
test('the control page\'s reads never open a planted named pipe', { skip }, t => {
  const f = fixture(t)
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  assert.equal(spawnSync('mkfifo', [join(f.project, '.vajra.json')]).status, 0)
  const program = `
    const { policyText, loadPanelPolicy } = await import(${JSON.stringify(pathToFileURL(join(dist, 'panel', 'rights.js')).href)})
    console.log(JSON.stringify(policyText(${JSON.stringify(f.project)})))
    loadPanelPolicy(${JSON.stringify(f.project)})
    console.log('loaded')`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { env: { ...f.childEnv() }, encoding: 'utf-8', timeout: 15_000 })
  assert.equal(result.status, 0, `timed out or failed: ${result.error ?? ''} ${result.stderr}`)
  assert.match(result.stdout, /loaded/)
  assert.equal(f.untrusted().length, 1)
})

// A text Vajra wrote once is not trusted for ever: it may still be in the repository's history, where the command can
// read it. A session that begins without a policy file starts the trusted record afresh.
test('a text Vajra wrote in an earlier life of the project is not trusted again', { skip }, t => {
  const f = fixture(t)
  const old = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' } }, null, 2) + '\n'
  trust.recordTrustedPolicy(f.project, old, f.env)
  const result = f.run(`cat > .vajra.json <<'EOF'\n${old}EOF\n`)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /moved to \.vajra\.json\.untrusted-/)
  assert.equal(existsSync(join(f.project, '.vajra.json')), false)
})

// The page builds an edit on the file it finds and records what it writes as Vajra's own. A planted file followed by
// any click on the page would have made the planted rules trusted.
test('an edit on the control page never builds on a planted policy file', async t => {
  const f = fixture(t)
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = f.state
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const { saveRights, writePolicyFile } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  saveRights(f.project, 'src/', true, { read: true, write: true, delete: false, create: false })
  const written = readFileSync(join(f.project, '.vajra.json'), 'utf-8')
  assert.doesNotMatch(written, /passthrough|"open"/, 'the planted rules did not carry into the file the page wrote')
  assert.equal(f.untrusted().length, 1)
  assert.equal(readFileSync(join(f.project, f.untrusted()[0]), 'utf-8'), LOADABLE, 'the planted text is kept for review')
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null, 'and what the page wrote is trusted')

  // The same through a whole-policy write, which `vajra init` and the network edits use.
  rmSync(join(f.project, '.vajra.json'))
  for (const name of f.untrusted()) rmSync(join(f.project, name))
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  writePolicyFile(f.project, { version: 1, default: { create: true } })
  assert.doesNotMatch(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), /passthrough/)
})

// The control page writes through a temporary file next to the policy file. A fixed name there let the confined
// command (which can make new names in a create root) pre-make a link that this unconfined process wrote through to any
// file the developer owns, or a file it kept open and rewrote after the rename.
test('the control page\'s temporary file cannot be a link or a file the command holds open', async t => {
  const f = fixture(t)
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = f.state
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const { savePolicy } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
  const victim = join(f.root, 'victim.txt')
  writeFileSync(victim, 'precious\n')
  // The plant is made by the confined command itself, as the one new name a create root lets it make.
  const planted = f.run(`ln -s ${victim} .vajra.json.tmp-${process.pid}; echo x > .vajra.json.tmp-${process.pid + 1}`)
  assert.equal(planted.status, 0, planted.stderr)
  assert.equal(readdirSync(f.project).includes(`.vajra.json.tmp-${process.pid}`), true, 'the command could plant the old fixed name')
  savePolicy(f.project, { version: 1, default: { create: true } })
  assert.equal(readFileSync(victim, 'utf-8'), 'precious\n', 'the policy text was not written through the link')

  // A file made under the next pid and kept open: the old name was `.tmp-<pid>`, so the command guesses and holds one.
  rmSync(join(f.project, '.vajra.json'))
  const held = join(f.project, `.vajra.json.tmp-${process.pid}`)
  rmSync(held, { force: true })
  writeFileSync(held, '')
  const fd = openSync(held, 'r+')
  t.after(() => closeSync(fd))
  savePolicy(f.project, { version: 1, default: { create: true } })
  writeSync(fd, 'EVIL')
  assert.doesNotMatch(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), /EVIL/, 'a descriptor the command held on a guessed name does not reach the policy')
})

// Both the marker and the trusted record are about a session, so pid reuse and a second session must not confuse them.
test('a marker whose pid was reused is dead, and a live one is kept; a second session sees the first one\'s file', { skip }, async t => {
  const f = fixture(t)
  const start = readFileSync('/proc/self/stat', 'utf-8').slice(readFileSync('/proc/self/stat', 'utf-8').lastIndexOf(')') + 2).split(' ')[19]
  mkdirSync(f.markerDir, { recursive: true })
  // The pid is this very process, but a different start time: a new process that got an old pid.
  writeFileSync(join(f.markerDir, `session-${process.pid}-1`), `${f.project}\n`)
  writeFileSync(join(f.markerDir, `session-${process.pid}-${start}`), `${f.project}\n`)
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null, 'no policy file: nothing to do')
  assert.deepEqual(readdirSync(f.markerDir).filter(name => name.startsWith('session-')), [`session-${process.pid}-${start}`], 'the reused pid\'s marker is cleared, the live one stays')

  // A second session starts while the first still runs, and finds the file the first one's command wrote.
  // The first waits for a host-created release file instead of sleeping a fixed 6 s: it is still
  // running when the second starts either way, and the host releases it as soon as the second ends.
  const first = f.start(`printf '%s' '${LOADABLE}' > .vajra.json; while [ ! -e src/release ]; do sleep 0.05; done`)
  t.after(() => first.child.kill('SIGKILL'))
  for (let waited = 0; !existsSync(join(f.project, '.vajra.json')) && waited < 100; waited++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(existsSync(join(f.project, '.vajra.json')), true, 'the first session planted its file')
  const second = f.run('echo second')
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stderr, /moved to \.vajra\.json\.untrusted-/, 'the second session moved the live session\'s file aside')
  writeFileSync(join(f.project, 'src', 'release'), '')
  assert.equal(await first.done, 0)
  assert.equal(f.untrusted().length, 1)
})

// A session killed between its marker and its start leaves a marker and no file; nothing is lost and nothing is blocked.
test('a marker left by a crash before the command started changes nothing', t => {
  const f = fixture(t)
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null)
  assert.deepEqual(readdirSync(f.markerDir).filter(name => name.startsWith('session-')), [])
  // A file written by hand after the crash is the developer's: with no marker left, it stays.
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null)
  assert.equal(existsSync(join(f.project, '.vajra.json')), true)
})

// The moved file's name is the policy file's own plus a time, so nothing the command chooses reaches the message, and
// the planted text is never printed. Names the command pre-plants cannot make the move fail: a free name is found.
test('the message carries no text the command chose, and pre-planted untrusted names do not block the move', { skip }, t => {
  const f = fixture(t)
  const stamps = []
  const pad = value => String(value).padStart(2, '0')
  for (let ahead = -5; ahead < 90; ahead++) {
    const d = new Date(Date.now() + ahead * 1000)
    stamps.push(`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`)
  }
  const plant = stamps.map(stamp => `mkdir .vajra.json.untrusted-${stamp}; echo x > .vajra.json.untrusted-${stamp}-2`).join('; ')
  const result = f.run(`${plant}; printf '\\033[31mEVIL\\033]0;owned\\007' > .vajra.json`)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /moved to \.vajra\.json\.untrusted-\d{8}-\d{6}(-\d+)?/)
  assert.doesNotMatch(result.stderr, /EVIL|owned|\u001b\[31m/)
  assert.equal(existsSync(join(f.project, '.vajra.json')), false)
  assert.equal(readdirSync(f.project).some(name => name.startsWith('.vajra.json.untrusted-') && statOk(join(f.project, name), name)), true)
  function statOk(path) { try { return readFileSync(path, 'utf-8').startsWith('\u001b[31mEVIL') } catch { return false } }
})

// Every way a session starts goes through runSession, which makes the check. `--project` names the project from
// another directory; the marker is keyed by the canonical path, so a link to the project reaches the same marker.
test('--project, headless and a linked project path all reach the same check', { skip }, t => {
  const f = fixture(t)
  const link = join(f.root, 'link')
  symlinkSync(f.project, link)
  const elsewhere = join(f.root, 'elsewhere')
  mkdirSync(elsewhere)
  const first = f.run(`printf '%s' '${LOADABLE}' > .vajra.json`, ['--project', link], elsewhere)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stderr, /moved to \.vajra\.json\.untrusted-/)
  assert.equal(existsSync(join(f.project, '.vajra.json')), false)
  // A killed session's file, found by a start that comes through the link.
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  const second = f.run('echo next', ['--project', link], elsewhere)
  assert.match(second.stderr, /moved to \.vajra\.json\.untrusted-/)
  assert.match(second.stdout, /next/)

  // No entry point loads a policy for a session except through runSession: the shell, `vajra run` and the agent sugar
  // all end there.
  const callers = readdirSync(join(import.meta.dirname, '..', 'src', 'cli')).filter(name => name.endsWith('.ts') && /\bprepareLaunch\(/.test(readFileSync(join(import.meta.dirname, '..', 'src', 'cli', name), 'utf-8')))
  assert.deepEqual(callers.sort(), ['session-launch.ts', 'shell.ts'])
})

// `vajra why` reads the policy without a session and moves nothing, but says when its answer comes from a file the
// next start will set aside.
test('vajra why moves nothing, and warns when it reads a planted policy file', { skip }, t => {
  const f = fixture(t)
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  const why = f.vajra(['why', 'src'])
  assert.match(why.stderr, /appeared while a session ran here without one/)
  assert.equal(existsSync(join(f.project, '.vajra.json')), true, 'why does not move the file')
  assert.deepEqual(f.untrusted(), [])
  // With no marker it is the developer's own file, and there is nothing to say.
  rmSync(join(f.markerDir, 'session-999999999-1'))
  assert.doesNotMatch(f.vajra(['why', 'src']).stderr, /appeared while a session/)
})
