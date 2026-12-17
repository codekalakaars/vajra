import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
// The marker and move-aside helpers belong to the retired implicit load; their unit coverage stays while the module exists.
const trust = await import(pathToFileURL(join(dist, 'guard', 'policy-trust.js')).href).catch(() => null)
const unitSkip = trust === null ? 'guard/policy-trust.js is gone' : false
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const SENTINEL = 'sentinel-fake-secret-9f3a7c'
const PLANTED = JSON.stringify({ version: 1, default: { create: true }, network: { mode: 'open' }, env: { mode: 'inherit' } })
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
      ...process.env, FAKE_SECRET_TOKEN: SENTINEL, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '',
    }
    delete out.VAJRA_HEADLESS
    delete out.VAJRA_PRESET
    return out
  }
  const args = (script, extra) => [cli, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', ...extra, '--', 'sh', '-c', script]
  const run = (script, extra = [], cwd = project) => spawnSync(process.execPath, args(script, extra), { cwd, env: childEnv(), encoding: 'utf-8', timeout: 60_000 })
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

test('a policy file found after a killed no-policy session is moved aside before the next one starts', { skip: unitSkip }, t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  // A session that was killed leaves its marker; pid 0's start time never matches a live process.
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  const message = trust.rejectPlantedPolicy(project, { env })
  assert.match(message, /moved to \.vajra\.json\.untrusted-/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
  assert.deepEqual(readdirSync(markerDir).filter(name => name.startsWith('session-')), [])
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), PLANTED)
})

test('a policy file whose text Vajra wrote itself is kept, and a link or folder is never trusted', { skip: unitSkip }, t => {
  const { project, env, markerDir, untrusted } = fixture(t)
  mkdirSync(markerDir, { recursive: true })
  writeFileSync(join(markerDir, 'session-999999999-1'), `${project}\n`)
  const text = JSON.stringify({ version: 1, default: { create: true } }, null, 2) + '\n'
  trust.recordTrustedPolicy(project, text, env)
  writeFileSync(join(project, '.vajra.json'), text)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), text)

  rmSync(join(project, '.vajra.json'))
  writeFileSync(join(project, 'src', 'p.json'), text)
  symlinkSync('src/p.json', join(project, '.vajra.json'))
  writeFileSync(join(markerDir, 'session-999999999-2'), `${project}\n`)
  assert.match(trust.rejectPlantedPolicy(project, { env }), /moved to/)
  assert.equal(existsSync(join(project, '.vajra.json')), false)
  assert.equal(untrusted().length, 1)
})

test('a session that is itself running without a policy file counts its own marker', { skip: unitSkip }, t => {
  const { project, env } = fixture(t)
  writeFileSync(join(project, '.vajra.json'), PLANTED)
  assert.equal(trust.rejectPlantedPolicy(project, { env }), null, 'no marker and no own session: a developer\'s file')
  assert.match(trust.rejectPlantedPolicy(project, { env, ownSession: true }), /moved to/)
})

test('a save through the control socket and vajra init record what they write as trusted', { skip: unitSkip }, async t => {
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

test('a policy file inside a folder an enclosing project lets its sessions write is named, and nothing else is', { skip: unitSkip }, t => {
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
  rmSync(join(outer, 'src', 'inner', '.vajra.json'))
  assert.deepEqual(warned('src/inner'), [])
  writeFileSync(join(home, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'app/': { write: true } } }))
  assert.deepEqual(trust.enclosingPolicyWarnings(join(outer, 'ro', 'sub'), home), [])
})

test('a marker left by a crash before the command started changes nothing', { skip: unitSkip }, t => {
  const f = fixture(t)
  mkdirSync(f.markerDir, { recursive: true })
  writeFileSync(join(f.markerDir, 'session-999999999-1'), `${f.project}\n`)
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null)
  assert.deepEqual(readdirSync(f.markerDir).filter(name => name.startsWith('session-')), [])
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env }), null)
  assert.equal(existsSync(join(f.project, '.vajra.json')), true)
})

test('a control-socket save\'s temporary file cannot be a link or a file the command holds open', async t => {
  const f = fixture(t)
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = f.state
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const { savePolicy } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
  const victim = join(f.root, 'victim.txt')
  writeFileSync(victim, 'precious\n')
  // Planted from the host: the confined root is read-only now, and a name guessed by the command is the same file either way.
  symlinkSync(victim, join(f.project, `.vajra.json.tmp-${process.pid}`))
  writeFileSync(join(f.project, `.vajra.json.tmp-${process.pid + 1}`), 'x\n')
  assert.equal(readdirSync(f.project).includes(`.vajra.json.tmp-${process.pid}`), true, 'the command could plant the old fixed name')
  savePolicy(f.project, { version: 1, default: { create: true } })
  assert.equal(readFileSync(victim, 'utf-8'), 'precious\n', 'the policy text was not written through the link')

  // A file made under the next pid and kept open: the old staging name was `.tmp-<pid>`, so the command guesses and holds one there.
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

// Nothing here is a unit test of a module: these launch the public command the way a developer does.
const loose = LOADABLE
const aside = f => readdirSync(f.project).filter(name => name.startsWith('.vajra.json.untrusted-'))

test('a normal launch ignores a .vajra.json in the project, and leaves the file exactly where and as it was', { skip }, t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), loose)
  const result = f.run('echo "token=[$FAKE_SECRET_TOKEN]"; echo hi > src/x.txt 2>/dev/null || echo src-blocked')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /token=\[\]/, 'the environment is filtered: the file asked for passthrough and was not read')
  assert.match(result.stdout, /src-blocked/, 'the project is read-only')
  assert.doesNotMatch(result.stderr, /appeared while|moved to|will not start|vajra trust/)
  assert.equal(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), loose)
  assert.deepEqual(aside(f), [])
  assert.equal(existsSync(join(f.project, 'src', 'x.txt')), false)
})

test('--policy .vajra.json imports that file for this session, and the same file without the flag applies nothing', { skip }, t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } }, env: { mode: 'passthrough' } }))
  const without = f.run('echo "token=[$FAKE_SECRET_TOKEN]"; echo hi > src/x.txt 2>/dev/null || echo src-blocked')
  assert.match(without.stdout, /token=\[\]/)
  assert.match(without.stdout, /src-blocked/)
  const imported = f.run('echo "token=[$FAKE_SECRET_TOKEN]"; echo hi > src/x.txt && echo src-written', ['--policy', '.vajra.json'])
  assert.equal(imported.status, 0, imported.stderr)
  assert.match(imported.stdout, /src-written/)
  assert.ok(imported.stdout.includes(`token=[${SENTINEL}]`), 'a deliberate import carries its own env choice')
  assert.equal(readFileSync(join(f.project, 'src', 'x.txt'), 'utf-8'), 'hi\n')
  assert.deepEqual(aside(f), [])
})

test('a .vajra.json created during a session is left in place and grants nothing to the next session', { skip }, t => {
  const f = fixture(t)
  const planted = f.run(`printf '%s' '${PLANTED}' > .vajra.json 2>/dev/null && echo planted || echo plant-blocked`)
  assert.equal(planted.status, 0, planted.stderr)
  assert.match(planted.stdout, /planted/)
  assert.equal(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), PLANTED)
  assert.deepEqual(aside(f), [])
  const next = f.run('echo "token=[$FAKE_SECRET_TOKEN]"')
  assert.match(next.stdout, /token=\[\]/)
  assert.equal(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), PLANTED)
})

test('a .vajra.json that is a link, a folder, a pipe or huge is not touched, read or waited on by a normal launch', { skip }, t => {
  const kinds = {
    'a named pipe': f => assert.equal(spawnSync('mkfifo', [join(f.project, '.vajra.json')]).status, 0),
    'a folder': f => mkdirSync(join(f.project, '.vajra.json')),
    'a link to /dev/zero': f => symlinkSync('/dev/zero', join(f.project, '.vajra.json')),
    'a link to a real file': f => { writeFileSync(join(f.project, 'real.json'), LOADABLE); symlinkSync('real.json', join(f.project, '.vajra.json')) },
    'a 3G sparse file': f => spawnSync('truncate', ['-s', '3G', join(f.project, '.vajra.json')]),
  }
  for (const [name, make] of Object.entries(kinds)) {
    const f = fixture(t)
    make(f)
    const began = Date.now()
    const result = f.run('echo "token=[$FAKE_SECRET_TOKEN]"')
    assert.equal(result.status, 0, `${name}: ${result.stderr}`)
    assert.match(result.stdout, /token=\[\]/, name)
    assert.ok(Date.now() - began < 30_000, `${name} took too long`)
    assert.deepEqual(aside(f), [], name)
    assert.equal(existsSync(join(f.project, '.vajra.json')), true, `${name}: left in place`)
  }
})

test('--policy refuses a file that is a link, a folder or too large, and never follows it into consent', { skip }, t => {
  for (const [name, make] of Object.entries({
    'a link to a real file': f => { writeFileSync(join(f.project, 'real.json'), LOADABLE); symlinkSync('real.json', join(f.project, '.vajra.json')) },
    'a folder': f => mkdirSync(join(f.project, '.vajra.json')),
    'a file over 1 MiB': f => writeFileSync(join(f.project, '.vajra.json'), Buffer.alloc(1024 * 1024 + 1, 0x20)),
  })) {
    const f = fixture(t)
    make(f)
    const result = f.run('echo "token=[$FAKE_SECRET_TOKEN]"', ['--policy', '.vajra.json'])
    assert.ok(result.status !== 0 || !result.stdout.includes(SENTINEL), `${name}: it must be refused, not applied`)
    assert.notEqual(result.status, 0, name)
  }
})

test('an enclosing project\'s .vajra.json neither widens the session nor warns: the folder you start in is the project', { skip }, t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, paths: { 'src/': { write: true } } }))
  const result = f.run('echo hi > newfile 2>/dev/null && echo created || echo blocked-create; test -e ../package.json && echo SEES-PARENT || echo parent-hidden', [], join(f.project, 'src'))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /created/)
  assert.doesNotMatch(result.stdout, /SEES-PARENT/)
  assert.doesNotMatch(result.stderr, /lets its sessions write/)
  assert.equal(existsSync(join(f.project, 'src', 'newfile')), true)
})

test('--project, headless and a linked project path all reach the same launch, and a legacy file there is ignored', { skip }, t => {
  const f = fixture(t)
  const link = join(f.root, 'link')
  symlinkSync(f.project, link)
  const elsewhere = join(f.root, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  const result = f.run('echo "token=[$FAKE_SECRET_TOKEN]"', ['--project', link], elsewhere)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /token=\[\]/)
  assert.equal(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), LOADABLE)
  assert.deepEqual(aside(f), [])
})

test('vajra why neither moves nor warns about a legacy policy file, and does not apply it', { skip }, t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), LOADABLE)
  const why = f.vajra(['why', 'src'])
  assert.doesNotMatch(why.stderr, /appeared while a session ran here without one/)
  assert.equal(readFileSync(join(f.project, '.vajra.json'), 'utf-8'), LOADABLE)
  assert.deepEqual(aside(f), [])
})

test('the confined command cannot read, change or make anything in the state directory', { skip }, t => {
  const f = fixture(t)
  assert.equal(f.run('true').status, 0)
  const dir = join(f.state, 'vajra', 'probe')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'record.json'), '[]')
  const script = [`ls ${f.state}/vajra`, `ls ${dir}`, `echo '["x"]' > ${dir}/record.json`, `echo x > ${dir}/made`, `rm -rf ${f.state}/vajra`, `mkdir -p ${f.state}/vajra/x`, `cat ${dir}/record.json`, 'true'].join('; ')
  const out = f.run(script)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout, '', 'nothing in the state directory could be listed or read')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'record.json'), 'utf-8')), [], 'the record was not written')
  assert.deepEqual(readdirSync(dir), ['record.json'], 'nothing was made')

  const home = join(f.root, 'home2')
  const underHome = join(home, '.local', 'state', 'vajra', 'probe')
  mkdirSync(underHome, { recursive: true })
  writeFileSync(join(underHome, 'record.json'), '[]')
  const env = { ...f.childEnv(), HOME: home }
  delete env.XDG_STATE_HOME
  const inside = spawnSync(process.execPath, [cli, 'run', '--headless', '--no-notice', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', `ls ${home}/.local/state/vajra; echo '["x"]' > ${underHome}/record.json; mkdir ${underHome}/zz; cat ${underHome}/record.json; true`], { cwd: f.project, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(inside.stdout, '')
  assert.equal(readFileSync(join(underHome, 'record.json'), 'utf-8'), '[]')
  assert.equal(existsSync(join(underHome, 'zz')), false)
})
