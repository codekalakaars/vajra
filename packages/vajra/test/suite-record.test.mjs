import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { removeTree } from './support/remove-tree.mjs'
import { begin, difference, readRecord, recordPath, save, snapshot } from '../scripts/suite-record.mjs'

const scripts = join(import.meta.dirname, '..', 'scripts')

// A small repository laid out like this one, with the real scripts, so that whole runs of it can pass, fail and be stopped. staging lacks the work on src/two.ts.
function repository(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-record-')))
  const children = []
  t.after(async () => {
    for (const child of children) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    await removeTree(root)
  })
  const repo = join(root, 'repo')
  const dir = join(repo, 'packages', 'vajra')
  const env = { ...process.env, HOME: root, VAJRA_TEST_LOCK: join(root, 'suite.lock'), VAJRA_SUITE_WATCHDOG_POLL_SECONDS: '0.1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  // Set by the runner this file runs under: a runner inside it would report there instead of printing.
  delete env.NODE_TEST_CONTEXT
  for (const name of ['VAJRA_SUITE_COMMAND', 'VAJRA_TEST_CONCURRENCY']) delete env[name]
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf-8', env })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const put = (name, text) => writeFileSync(join(dir, name), text)
  const build = () => {
    for (const name of ['vajra', 'sandbox']) for (const folder of ['dist', 'src']) mkdirSync(join(repo, 'packages', name, folder), { recursive: true })
    mkdirSync(join(repo, 'packages', 'native', 'src'), { recursive: true })
    for (const name of ['vajra/dist/one.js', 'vajra/dist/two.js', 'sandbox/dist/index.js', 'native/vajra-native.node']) writeFileSync(join(repo, 'packages', name), `// ${Date.now()}\n`)
  }
  build()
  for (const name of ['scripts', 'test']) mkdirSync(join(dir, name))
  for (const name of ['run-suite.sh', 'suite-record.mjs', 'affected-tests.mjs']) { copyFileSync(join(scripts, name), join(dir, 'scripts', name)); chmodSync(join(dir, 'scripts', name), 0o755) }
  writeFileSync(join(repo, '.gitignore'), 'dist/\n*.node\n')
  for (const name of ['one', 'two']) {
    put(`src/${name}.ts`, `// ${name}\n`)
    put(`test/${name}.test.mjs`, `import { test } from 'node:test'\nimport { join } from 'node:path'\nexport const subject = join('dist', '${name}.js')\ntest('${name}', () => {})\n`)
  }
  writeFileSync(join(repo, 'packages', 'native', 'src', 'lib.rs'), '// native\n')
  git('init', '-q')
  git('add', '-A')
  git('commit', '-qm', 'first')
  git('update-ref', 'refs/remotes/origin/staging', 'HEAD')
  put('src/two.ts', '// two, changed on this branch\n')
  git('commit', '-qam', 'second')
  build()
  const start = (...args) => {
    const child = spawn(join(dir, 'scripts', 'run-suite.sh'), args, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
    child.done = new Promise(resolve => child.once('close', code => resolve({ code, output })))
    return child
  }
  const run = (...args) => start(...args).done
  const picked = (...args) => {
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'affected-tests.mjs'), ...args], { cwd: dir, env, encoding: 'utf-8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.split('\n').filter(Boolean)
  }
  return { root, repo, dir, env, git, put, build, start, run, picked }
}

const both = ['test/one.test.mjs', 'test/two.test.mjs']

test('after the whole suite passed, --changed picks the tests for what changed since then', async t => {
  const { dir, put, build, run, picked } = repository(t)
  assert.deepEqual(picked(), ['test/two.test.mjs'], 'without a record: everything since staging')
  const full = await run()
  assert.equal(full.code, 0, full.output)
  assert.match(full.output, /remembered this run/)
  assert.ok(readRecord(dir))
  assert.deepEqual(picked(), [], 'nothing changed since')
  put('src/one.ts', '// one, edited\n')
  assert.deepEqual(picked(), ['test/one.test.mjs'])
  assert.deepEqual(picked('origin/staging'), both, 'a base that is named wins over the record')
  build()
  const quick = await run('--changed')
  assert.equal(quick.code, 0, quick.output)
  assert.match(quick.output, /since the full run that passed at/)
  assert.deepEqual(picked(), ['test/one.test.mjs'], 'a few files are not the whole suite, so they leave the record alone')
})

test('a run that fails, is stopped or is a stand-in leaves no record behind', async t => {
  const { dir, env, put, run, start } = repository(t)
  const recorded = () => existsSync(recordPath(dir))
  assert.equal((await run()).code, 0)
  assert.equal(recorded(), true)
  put('test/one.test.mjs', "import { test } from 'node:test'\ntest('one', () => { throw new Error('no') })\n")
  assert.equal((await run()).code, 1)
  assert.equal(recorded(), false, 'after a failure')

  writeFileSync(recordPath(dir), 'an older record')
  put('test/one.test.mjs', `import { test } from 'node:test'\nimport { writeFileSync } from 'node:fs'\ntest('one', () => { writeFileSync(${JSON.stringify(join(dir, 'dist', 'started'))}, ''); return new Promise(resolve => setTimeout(resolve, 60_000)) })\n`)
  const stopped = start()
  for (const deadline = Date.now() + 30_000; !existsSync(join(dir, 'dist', 'started'));) { assert.ok(Date.now() < deadline, 'the run did not begin'); await delay(25) }
  stopped.kill('SIGTERM')
  assert.equal((await stopped.done).code, 143)
  assert.equal(recorded(), false, 'after a stop')

  env.VAJRA_SUITE_COMMAND = 'true'
  assert.equal((await run()).code, 0)
  assert.equal(recorded(), false, 'after a stand-in')
  // The watchdog's tests use stand-ins in the real checkout, where the record of a real run has to survive them.
  writeFileSync(recordPath(dir), 'an older record')
  assert.equal((await run()).code, 0)
  assert.equal(readFileSync(recordPath(dir), 'utf-8'), 'an older record')
})

test('a run on an older build, or one during which a file changed, is not remembered', async t => {
  const { dir, put, build, run } = repository(t)
  put('src/one.ts', '// newer than the build\n')
  const later = new Date(Date.now() + 5000)
  utimesSync(join(dir, 'src', 'one.ts'), later, later)
  const old = await run()
  assert.equal(old.code, 0, old.output)
  assert.match(old.output, /older than the sources/)
  assert.equal(existsSync(recordPath(dir)), false)

  const earlier = new Date(Date.now() - 5000)
  utimesSync(join(dir, 'src', 'one.ts'), earlier, earlier)
  build()
  put('test/one.test.mjs', `import { test } from 'node:test'\nimport { writeFileSync } from 'node:fs'\ntest('one', () => writeFileSync(${JSON.stringify(join(dir, 'src', 'one.ts'))}, '// edited meanwhile'))\n`)
  const edited = await run()
  assert.equal(edited.code, 0, edited.output)
  assert.match(edited.output, /files changed while it ran/)
  assert.equal(existsSync(recordPath(dir)), false)
})

test('each built file is held against its own source, and any write during the run is noticed', async t => {
  const { root, repo, dir, put } = repository(t)
  const note = join(root, 'note')
  const old = new Date(Date.now() - 86_400_000)
  const age = path => utimesSync(path, old, old)
  const addon = join(repo, 'packages', 'native', 'vajra-native.node')
  for (const path of [join(dir, 'dist', 'one.js'), addon]) {
    age(path)
    assert.match(begin(note, dir), /older than the sources/, 'newer files beside it do not hide an old one')
    writeFileSync(path, '// built again\n')
    assert.equal(begin(note, dir), null)
  }
  // Each write is put back or dated as before, so only the time of the write itself gives it away.
  const text = readFileSync(join(dir, 'test', 'one.test.mjs'), 'utf-8')
  for (const [name, why, write] of [
    ['an addon', /build changed/, () => { const { mtime } = statSync(addon); writeFileSync(addon, '// other\n'); utimesSync(addon, mtime, mtime) }],
    ['a built file', /build changed/, () => { const path = join(dir, 'dist', 'two.js'); const { mtime } = statSync(path); writeFileSync(path, '// other\n'); utimesSync(path, mtime, mtime) }],
    ['a test put back', /written while it ran/, () => { put('test/one.test.mjs', '// other\n'); put('test/one.test.mjs', text) }],
  ]) {
    assert.equal(begin(note, dir), null, name)
    await delay(20) // the clock behind these times moves every few milliseconds
    write()
    assert.match(save(note, dir), why, name)
    assert.equal(readRecord(dir), null, name)
  }
})

test('a snapshot sees every kind of change, whatever the file is called', t => {
  const { repo, git } = repository(t)
  const at = name => join(repo, name)
  const changes = change => { const before = JSON.parse(JSON.stringify(snapshot(repo))); change(); return difference(before, snapshot(repo)) }
  const odd = ['a b', 'quote"d', 'line\nbreak', 'ünï', 'constructor', '__proto__', '-n']
  assert.deepEqual(changes(() => { for (const name of odd) writeFileSync(at(name), name) }), [...odd].sort(), 'untracked')
  assert.deepEqual(changes(() => { git('add', '-A'); git('commit', '-qm', 'odd') }), [], 'a commit changes no content')
  assert.deepEqual(changes(() => writeFileSync(at('a b'), 'other')), ['a b'], 'not staged')
  assert.deepEqual(changes(() => { writeFileSync(at('ünï'), 'other'); git('add', '-A') }), ['ünï'], 'staged')
  assert.deepEqual(changes(() => chmodSync(at('-n'), 0o755)), ['-n'], 'made a program')
  assert.deepEqual(changes(() => unlinkSync(at('constructor'))), ['constructor'], 'deleted')
  assert.deepEqual(changes(() => renameSync(at('a b'), at('c'))), ['a b', 'c'], 'renamed')
  assert.deepEqual(changes(() => { rmSync(at('c')); symlinkSync('nowhere', at('c')) }), ['c'], 'a file made a link')
  assert.deepEqual(changes(() => { rmSync(at('c')); symlinkSync('elsewhere', at('c')) }), ['c'], 'a link pointed elsewhere')
  assert.deepEqual(changes(() => mkdirSync(at('packages/vajra/dist/more'))), [], 'ignored files do not count')
})

test('a record is not used when it is damaged, from another Node or kernel, or from another worktree', t => {
  const { root, repo, dir, git } = repository(t)
  const note = join(root, 'note')
  assert.equal(begin(note, dir), null)
  assert.equal(save(note, dir), null)
  const path = recordPath(dir)
  const good = readFileSync(path, 'utf-8')
  assert.ok(readRecord(dir))
  const record = JSON.parse(good)
  for (const bad of ['', '{', 'null', '[]', JSON.stringify({ ...record, version: 2 }), JSON.stringify({ ...record, files: null }), JSON.stringify({ ...record, files: {} }), JSON.stringify({ ...record, machine: 'v0.0.0 x64 1' })]) {
    writeFileSync(path, bad)
    assert.equal(readRecord(dir), null, bad.slice(0, 60))
  }
  writeFileSync(path, good)
  git('worktree', 'add', '-q', join(root, 'other'))
  assert.equal(readRecord(join(root, 'other', 'packages', 'vajra')), null)
  assert.ok(readRecord(dir))
  rmSync(join(repo, '.git'), { recursive: true })
  assert.equal(readRecord(dir), null)
  assert.match(begin(note, dir), /not a Git checkout/)
})
