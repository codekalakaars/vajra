import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = path => import(pathToFileURL(join(import.meta.dirname, '..', 'dist', path)).href)
const { makeCopy, lastCommit } = await load('delegate/copy.js')
const { collectResult, ResultRefused, runsLater } = await load('delegate/result.js')
const { DelegateError } = await load('delegate/ceiling.js')

const cleanEnv = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, args, input) => execFileSync('git', args, { cwd, env: cleanEnv, input, stdio: ['pipe', 'pipe', 'pipe'] })
const put = (root, path, data) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), data) }

// A project whose history once held OLD-SECRET, with files of every kind.
function project(t, extra = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'vajra-delegate-'))
  t.after(() => { spawnSync('chmod', ['-R', 'u+rwx', base]); rmSync(base, { recursive: true, force: true }) })
  const root = join(base, 'project')
  mkdirSync(root)
  git(root, ['init', '-q', '-b', 'main'])
  put(root, 'src/auth/login.ts', 'OLD-SECRET\n')
  git(root, ['add', '-A']); git(root, ['commit', '-qm', 'one'])
  put(root, 'src/auth/login.ts', 'one\ntwo\nthree\n')
  put(root, 'src/auth/gone.ts', 'bye\n')
  put(root, 'src/auth/tool.sh', '#!/bin/sh\n'); chmodSync(join(root, 'src/auth/tool.sh'), 0o755)
  put(root, 'src/auth/data.bin', Buffer.from([0, 1, 2, 255, 0, 10, 13]))
  put(root, 'src/keys/a.txt', 'HIDDEN-TEXT\n')
  put(root, 'src/auth/.env', 'TOKEN=ENV-SECRET\n')
  put(root, 'src/auth/server.pem', 'PEM-SECRET\n')
  put(root, 'src/auth-old/x.ts', 'NOT-REQUESTED\n')
  put(root, 'package.json', '{}\n')
  symlinkSync('/etc/passwd', join(root, 'src/auth/link'))
  git(root, ['add', '-A', '-f']); git(root, ['commit', '-qm', 'two'])
  extra(root, base)
  return { base, root }
}
const rights = { read: ['src/', 'package.json'], write: ['src/auth/'], hide: ['src/keys/'] }
const copyOf = async ({ base, root }, over = {}) => makeCopy({ project: root, commit: await lastCommit(root), dir: join(base, 'copy'), ...rights, ...over })
const files = (root, rel = '') => readdirSync(join(root, rel), { withFileTypes: true }).flatMap(entry => {
  const path = rel === '' ? entry.name : `${rel}/${entry.name}`
  return path === '.git' ? [] : entry.isDirectory() ? files(root, path) : [path]
}).sort()
const allObjects = repo => git(repo, ['cat-file', '--batch-all-objects', '--batch']).toString('latin1')

test('the copy holds the committed readable files and lists what it left out', async t => {
  const p = project(t)
  put(p.root, 'src/auth/login.ts', 'UNCOMMITTED\n')
  put(p.root, 'src/auth/new.ts', 'UNTRACKED\n')
  put(p.root, 'src/auth/staged.ts', 'STAGED\n'); git(p.root, ['add', 'src/auth/staged.ts'])
  const before = git(p.root, ['status', '--porcelain']).toString()
  const copy = await copyOf(p, { read: ['src/auth/', 'package.json'] })
  assert.deepEqual(files(copy.work), ['package.json', 'src/auth/data.bin', 'src/auth/gone.ts', 'src/auth/login.ts', 'src/auth/tool.sh'])
  assert.equal(readFileSync(join(copy.work, 'src/auth/login.ts'), 'utf-8'), 'one\ntwo\nthree\n')
  assert.deepEqual(readFileSync(join(copy.work, 'src/auth/data.bin')), Buffer.from([0, 1, 2, 255, 0, 10, 13]))
  assert.ok(lstatSync(join(copy.work, 'src/auth/tool.sh')).mode & 0o100)
  assert.deepEqual(Object.fromEntries(copy.omitted.map(entry => [entry.path, entry.why])), {
    'src/auth/.env': 'secret', 'src/auth/server.pem': 'secret', 'src/auth/link': 'link', 'src/auth-old/x.ts': 'not-requested', 'src/keys/a.txt': 'hidden',
  })
  assert.equal(git(p.root, ['status', '--porcelain']).toString(), before, 'the project is untouched')
})

test('nothing left out can be recovered from either repository beside the copy', async t => {
  const copy = await copyOf(project(t))
  for (const repo of [copy.work, copy.record]) {
    const everything = allObjects(repo)
    for (const text of ['OLD-SECRET', 'HIDDEN-TEXT', 'ENV-SECRET', 'PEM-SECRET', 'a.txt', 'server.pem']) assert.ok(!everything.includes(text), `${text} in ${repo}`)
    assert.ok(everything.includes('three'))
  }
  assert.equal(git(copy.work, ['rev-list', '--count', '--all']).toString().trim(), '1')
  assert.equal(git(copy.work, ['status', '--porcelain']).toString(), '', 'the copy starts clean')
  assert.equal(git(copy.work, ['remote']).toString(), '')
  assert.ok(!existsSync(join(copy.work, '.git/objects/info/alternates')))
  assert.ok(!existsSync(join(copy.work, '.git/hooks')), 'nothing comes from the machine\'s template folder')
})

test('no command named by the project, by configuration or by the environment runs', async t => {
  const p = project(t, (root, base) => {
    const trap = join(base, 'trap.sh')
    writeFileSync(trap, `#!/bin/sh\ntouch '${base}/fired'\n`); chmodSync(trap, 0o755)
    put(root, '.gitattributes', '* filter=evil diff=evil\n')
    put(root, 'src/.gitattributes', '* filter=evil diff=evil\n')
    git(root, ['add', '-A', '-f']); git(root, ['commit', '-qm', 'attributes'])
    for (const dir of ['hooks', 'template/hooks']) {
      for (const hook of ['post-checkout', 'post-index-change', 'reference-transaction', 'pre-commit', 'post-commit']) { put(base, `${dir}/${hook}`, readFileSync(trap)); chmodSync(join(base, dir, hook), 0o755) }
    }
    const evil = `[filter "evil"]\n\tsmudge = ${trap}\n\tclean = ${trap}\n\trequired = true\n[diff "evil"]\n\tcommand = ${trap}\n\ttextconv = ${trap}\n[core]\n\tfsmonitor = ${trap}\n\thooksPath = ${base}/hooks\n[init]\n\ttemplateDir = ${base}/template\n`
    writeFileSync(join(base, 'evil.conf'), evil)
    writeFileSync(join(root, '.git/config'), readFileSync(join(root, '.git/config'), 'utf-8') + evil)
  })
  const hostile = { GIT_CONFIG_GLOBAL: join(p.base, 'evil.conf'), GIT_DIR: '/nonexistent', GIT_EXTERNAL_DIFF: join(p.base, 'trap.sh'), GIT_TEMPLATE_DIR: join(p.base, 'template') }
  const saved = Object.fromEntries(Object.keys(hostile).map(key => [key, process.env[key]]))
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  Object.assign(process.env, hostile)
  const copy = await copyOf(p)
  put(copy.work, 'src/auth/login.ts', 'changed\n')
  put(copy.work, 'src/auth/.gitattributes', '* filter=evil diff=evil -text\n')
  await collectResult(copy, rights)
  assert.ok(!existsSync(join(p.base, 'fired')))
  assert.equal(readFileSync(join(copy.work, 'src/auth/gone.ts'), 'utf-8'), 'bye\n')
  // The trap works when Git is run the ordinary way, so its silence above means something.
  spawnSync('git', ['status'], { cwd: p.root, env: cleanEnv })
  assert.ok(existsSync(join(p.base, 'fired')))
})

test('a crafted tree cannot write outside the copy', async t => {
  const p = project(t)
  const id = text => Buffer.from(text.toString().trim(), 'hex')
  const blob = id(git(p.root, ['hash-object', '-w', '--stdin'], 'ESCAPED\n'))
  const tree = entries => id(git(p.root, ['hash-object', '-w', '-t', 'tree', '--literally', '--stdin'], Buffer.concat(entries.flatMap(([mode, name, oid]) => [Buffer.from(`${mode} ${name}\0`), oid]))))
  const inner = tree([['100644', 'escaped.txt', blob]])
  const src = tree([['40000', '..', tree([['40000', '..', inner]])], ['40000', '.git', inner], ['100644', 'ok.ts', blob]])
  const commit = git(p.root, ['commit-tree', tree([['40000', 'src', src]]).toString('hex'), '-m', 'evil']).toString().trim()
  git(p.root, ['update-ref', 'refs/heads/main', commit])
  const copy = await copyOf(p, { read: ['src/'], write: [] })
  assert.deepEqual(files(copy.work), ['src/ok.ts'])
  assert.ok(!existsSync(join(p.base, 'escaped.txt')) && !existsSync(join(p.base, 'copy/escaped.txt')))
  assert.equal(copy.omitted.filter(entry => entry.why === 'name').length, 2)
})

test('a missing path, a file asked for as a folder and a failed copy are refused and leave nothing', async t => {
  const p = project(t)
  for (const read of ['nope/', 'nope.ts', 'package.json/', 'src', 'src/auth/link']) {
    await assert.rejects(copyOf(p, { read: [read], write: [] }), DelegateError, read)
    assert.ok(!existsSync(join(p.base, 'copy')))
  }
  mkdirSync(join(p.base, 'copy')); put(p.base, 'copy/mine', 'x')
  await assert.rejects(copyOf(p, { read: ['package.json'], write: [] }))
  assert.ok(existsSync(join(p.base, 'copy/mine')), 'a folder that was already there is not removed')
  rmSync(join(p.base, 'copy'), { recursive: true })
  const oid = git(p.root, ['rev-parse', 'HEAD:src/auth/gone.ts']).toString().trim()
  const object = join(p.root, '.git/objects', oid.slice(0, 2), oid.slice(2))
  chmodSync(object, 0o600); writeFileSync(object, 'broken')
  await assert.rejects(copyOf(p))
  assert.ok(!existsSync(join(p.base, 'copy')))
})

test('the copy is of the commit that was asked about, not of a later one', async t => {
  const p = project(t)
  const commit = await lastCommit(p.root)
  put(p.root, 'src/auth/login.ts', 'LATER\n')
  git(p.root, ['commit', '-qam', 'later'])
  const copy = await copyOf(p, { commit })
  assert.equal(readFileSync(join(copy.work, 'src/auth/login.ts'), 'utf-8'), 'one\ntwo\nthree\n')
  await assert.rejects(copyOf({ ...p, base: join(p.base, 'other') }, { commit: 'HEAD' }), DelegateError)
})

test('a project that is a folder inside a repository gets only that folder', async t => {
  const p = project(t)
  const copy = await makeCopy({ project: join(p.root, 'src'), commit: await lastCommit(p.root), dir: join(p.base, 'copy'), read: ['auth/'], write: ['auth/'], hide: [] })
  assert.deepEqual(files(copy.work), ['auth/data.bin', 'auth/gone.ts', 'auth/login.ts', 'auth/tool.sh'])
})

test('the patch gives the project exactly what the helper left', async t => {
  const p = project(t)
  const copy = await copyOf(p)
  put(copy.work, 'src/auth/login.ts', 'one\n2\nthree\n')
  put(copy.work, 'src/auth/data.bin', Buffer.from([9, 0, 9, 255]))
  put(copy.work, 'src/auth/new dir/\u00e9 "q" -x.ts', 'odd\n')
  put(copy.work, 'src/auth/empty', '')
  put(copy.work, 'src/auth/package.json', '{"scripts":{}}')
  put(copy.work, 'src/auth/run', '#!/bin/sh\n'); chmodSync(join(copy.work, 'src/auth/run'), 0o755)
  chmodSync(join(copy.work, 'src/auth/tool.sh'), 0o644)
  rmSync(join(copy.work, 'src/auth/gone.ts'))
  const head = git(p.root, ['rev-parse', 'HEAD']).toString()
  const { patch, changes } = await collectResult(copy, rights)
  assert.equal(git(p.root, ['status', '--porcelain']).toString(), '', 'collecting does not touch the project')
  assert.equal(git(p.root, ['rev-parse', 'HEAD']).toString(), head)
  git(p.root, ['apply', '-'], patch)
  for (const path of files(copy.work)) {
    assert.deepEqual(readFileSync(join(p.root, path)), readFileSync(join(copy.work, path)), path)
    assert.equal(lstatSync(join(p.root, path)).mode & 0o100, lstatSync(join(copy.work, path)).mode & 0o100, path)
  }
  assert.ok(!existsSync(join(p.root, 'src/auth/gone.ts')))
  const by = Object.fromEntries(changes.map(change => [change.path, change]))
  assert.equal(by['src/auth/gone.ts'].kind, 'deleted')
  assert.equal(by['src/auth/login.ts'].kind, 'changed')
  assert.equal(by['src/auth/empty'].kind, 'added')
  assert.deepEqual(changes.filter(change => change.newlyExecutable).map(change => change.path), ['src/auth/run'])
  assert.deepEqual(changes.filter(change => change.runsLater).map(change => change.path), ['src/auth/package.json'])
})

test('an unchanged copy gives an empty patch', async t => {
  const { patch, changes } = await collectResult(await copyOf(project(t)), rights)
  assert.equal(patch.length, 0)
  assert.deepEqual(changes, [])
})

const refusals = {
  'a nested Git folder with a command in its settings': work => { put(work, 'src/auth/sub/.git/config', '[core]\n\tfsmonitor = /bin/false\n'); put(work, 'src/auth/sub/.git/HEAD', 'ref: refs/heads/main\n') },
  'a .git file': work => put(work, 'src/auth/.git', 'gitdir: /tmp\n'),
  'a .GIT folder': work => put(work, 'src/auth/.GIT/x', ''),
  'a new link': work => symlinkSync('/etc/passwd', join(work, 'src/auth/l')),
  'a link in place of a file': work => { rmSync(join(work, 'src/auth/login.ts')); symlinkSync('/etc/passwd', join(work, 'src/auth/login.ts')) },
  'a link in place of the writable folder': work => { rmSync(join(work, 'src/auth'), { recursive: true }); symlinkSync('/etc', join(work, 'src/auth')) },
  'a pipe': work => execFileSync('mkfifo', [join(work, 'src/auth/pipe')]),
  'a hard link': work => linkSync(join(work, 'src/auth/login.ts'), join(work, 'src/auth/hard')),
  'a control character in a name': work => put(work, 'src/auth/a\nb', ''),
  'a name that is not UTF-8': work => writeFileSync(Buffer.concat([Buffer.from(`${work}/src/auth/`), Buffer.from([0xff, 0xfe])]), ''),
  'a file that cannot be read': work => { put(work, 'src/auth/closed', ''); chmodSync(join(work, 'src/auth/closed'), 0) },
  'an edit outside the writable folder': work => writeFileSync(join(work, 'package.json'), '{"x":1}'),
  'a new file beside it with the same start': work => put(work, 'src/auth2/x', ''),
  'a deletion outside it': work => rmSync(join(work, 'package.json')),
  'a move across the boundary': work => renameSync(join(work, 'package.json'), join(work, 'src/auth/package.json')),
  'only the executable bit outside it': work => chmodSync(join(work, 'package.json'), 0o755),
  'a file where a secret was left out': work => put(work, 'src/auth/.env', 'x'),
  'a folder where a link was left out': work => put(work, 'src/auth/link/x', 'x'),
}
for (const [name, change] of Object.entries(refusals)) {
  test(`the result is refused for ${name}`, { timeout: 30_000 }, async t => {
    const copy = await copyOf(project(t))
    change(copy.work)
    await assert.rejects(collectResult(copy, rights), ResultRefused)
  })
}

test('a huge sparse file is refused by its size, without being read', async t => {
  const copy = await copyOf(project(t))
  execFileSync('truncate', ['-s', '600M', join(copy.work, 'src/auth/huge')])
  await assert.rejects(collectResult(copy, rights), /too large/)
})

test('the developer\'s own Git configuration is not read, even when it is broken', async t => {
  const p = project(t)
  const saved = process.env.GIT_CONFIG_GLOBAL
  t.after(() => { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved })
  writeFileSync(join(p.base, 'broken.conf'), '[not closed\n')
  process.env.GIT_CONFIG_GLOBAL = join(p.base, 'broken.conf')
  await collectResult(await copyOf(p), rights)
})

test('a file made at a hidden path inside a writable folder is refused', async t => {
  const copy = await copyOf(project(t), { write: ['src/'] })
  put(copy.work, 'src/keys/planted.txt', 'x')
  await assert.rejects(collectResult(copy, { write: ['src/'], hide: rights.hide }), /hidden/)
})

test('a patch at the limit passes and one byte over is refused', async t => {
  const copy = await copyOf(project(t))
  put(copy.work, 'src/auth/login.ts', 'changed\n')
  const { patch } = await collectResult(copy, rights)
  assert.equal((await collectResult(copy, { ...rights, maxPatchBytes: patch.length })).patch.length, patch.length)
  await assert.rejects(collectResult(copy, { ...rights, maxPatchBytes: patch.length - 1 }), ResultRefused)
})

test('files that other tools act on are pointed out', () => {
  for (const path of ['package.json', 'a/package.json', '.github/workflows/ci.yml', 'Makefile', 'x/.vscode/tasks.json', 'CLAUDE.md']) assert.ok(runsLater(path), path)
  for (const path of ['src/a.ts', 'github/x', 'packages.json']) assert.ok(!runsLater(path), path)
})
