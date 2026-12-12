import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

/**
 * Rewriting a file that was created during the shell's own session, through the full stack:
 * bubblewrap's view, Landlock and seccomp.
 *
 * A file that exists when the shell starts gets a rule of its own. A file made during the
 * session does not; it only inherits the rule of the folder around it. So the folder's rule
 * has to allow both writing and truncating a child, or `> new.txt` works once and the second
 * `> new.txt` (or a build tool's second write) is refused.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'

/** One shell word, so a multi-line program reaches python as it was written. */
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`

const python = (() => {
  const found = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() === '1' : false
})()

function fixture(t, policy, dirs = [], files = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-write-forms-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true })
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, ...policy }))
  return root
}

test('a writable folder lets a file be created, appended to and truncated again in one session', { skip }, t => {
  const root = fixture(t, { paths: { 'src/': { write: true } } }, ['src'])
  // The exact sequence that failed: create with `>`, append with `>>`, then `>` empties it.
  const result = runInView(root, 'echo a > src/n.txt && echo a >> src/n.txt && echo b > src/n.txt && cat src/n.txt', bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'b\n')
  assert.equal(readFileSync(join(root, 'src', 'n.txt'), 'utf-8'), 'b\n')
})

test('a writable folder lets Node write the same new file twice', { skip }, t => {
  const root = fixture(t, { paths: { 'src/': { write: true } } }, ['src'])
  const program = [
    "const fs = require('node:fs')",
    "fs.writeFileSync('src/n.txt', 'one\\n')",
    "fs.writeFileSync('src/n.txt', 'two\\n')",
  ].join(';')
  const result = runInView(root, `${shellQuote(process.execPath)} -e ${shellQuote(program)}`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'n.txt'), 'utf-8'), 'two\n')
})

test('a writable folder lets python open the same new file for writing twice', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const root = fixture(t, { paths: { 'src/': { write: true } } }, ['src'])
  const program = [
    "open('src/n.txt', 'w').write('one\\n')",
    "open('src/n.txt', 'w').write('two\\n')",
  ].join('\n')
  const result = runInView(root, `python3 -c ${shellQuote(program)}`, bwrap)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(join(root, 'src', 'n.txt'), 'utf-8'), 'two\n')
})

test('a read-only folder refuses to create the file in the first place', { skip }, t => {
  const root = fixture(t, { paths: { 'src/': { write: true } } }, ['src', 'ro'])
  const result = runInView(root, 'echo a > ro/n.txt && echo b > ro/n.txt', bwrap)
  assert.notEqual(result.status, 0, 'a read-only folder must not take a new file')
  assert.equal(existsSync(join(root, 'ro', 'n.txt')), false)
})

test('a create folder still pins the files that existed, and its new files can be rewritten', { skip }, t => {
  const root = fixture(t, { paths: { 'drop/': { create: true } } }, ['drop'], { 'drop/old.txt': 'old\n' })

  // The view binds every name that exists read-only, so create never changes an old file.
  const existing = runInView(root, 'echo x > drop/old.txt', bwrap)
  assert.notEqual(existing.status, 0, 'an existing file in a create folder must stay read-only')
  assert.equal(readFileSync(join(root, 'drop', 'old.txt'), 'utf-8'), 'old\n')

  // A file made during this session has no mount of its own; the folder rule is all it has.
  const made = runInView(root, 'echo a > drop/new.txt && echo b > drop/new.txt && echo c >> drop/new.txt && echo d > drop/new.txt', bwrap)
  assert.equal(made.status, 0, made.stderr)
  assert.equal(readFileSync(join(root, 'drop', 'new.txt'), 'utf-8'), 'd\n')
})

// An editor or agent saves by writing a temporary file and renaming it over the name it means (Claude Code's
// Write tool does this). In a create folder that rename needs the right to remove a name, which create alone
// did not give, so a save of a new file failed and left the temporary file behind. A create folder now also
// lets the command remove and rename what it made, because every name that existed at launch is its own
// read-only mount in the view: the kernel refuses to unlink or rename over a mount point (EBUSY), and the
// files inside an existing folder are on a read-only mount (EROFS).
test('a create folder lets a new file be saved by rename and removed, and still pins what existed', { skip }, t => {
  const root = fixture(t, { paths: { 'drop/': { create: true } } }, ['drop', 'drop/sub'], { 'drop/old.txt': 'old\n', 'drop/sub/inner.txt': 'inner\n' })

  const saved = runInView(root, 'echo a > drop/.n.tmp.1 && mv drop/.n.tmp.1 drop/n.txt && echo b > drop/.n.tmp.2 && mv -f drop/.n.tmp.2 drop/n.txt && echo gone > drop/x && rm drop/x && mkdir drop/made && echo m > drop/made/f && rm -r drop/made', bwrap)
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(readFileSync(join(root, 'drop', 'n.txt'), 'utf-8'), 'b\n')
  assert.equal(existsSync(join(root, 'drop', 'x')), false)
  assert.equal(existsSync(join(root, 'drop', 'made')), false)

  for (const command of ['rm -f drop/old.txt', 'mv drop/old.txt drop/moved', 'echo y > drop/n2 && mv -f drop/n2 drop/old.txt', 'rm -rf drop/sub', 'rm -f drop/sub/inner.txt', 'mv drop/sub drop/sub2']) {
    const refused = runInView(root, command, bwrap)
    assert.notEqual(refused.status, 0, `${command} must be refused`)
  }
  assert.equal(readFileSync(join(root, 'drop', 'old.txt'), 'utf-8'), 'old\n')
  assert.equal(readFileSync(join(root, 'drop', 'sub', 'inner.txt'), 'utf-8'), 'inner\n')
})

test('a create root lets a new file be saved by rename, and the policy file and existing names stay', { skip }, t => {
  const root = fixture(t, { default: { create: true } }, ['docs'], { 'README.md': 'readme\n', 'docs/a.md': 'a\n' })
  const policy = readFileSync(join(root, '.vajra.json'), 'utf-8')

  const saved = runInView(root, 'echo a > .notes.md.tmp && mv .notes.md.tmp notes.md', bwrap)
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf-8'), 'a\n')

  for (const command of ['rm -f .vajra.json', 'echo {} > p.json && mv -f p.json .vajra.json', 'rm -f README.md', 'echo x > r && mv -f r README.md', 'rm -f docs/a.md', 'rm -rf docs']) {
    const refused = runInView(root, command, bwrap)
    assert.notEqual(refused.status, 0, `${command} must be refused`)
  }
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), policy)
  assert.equal(readFileSync(join(root, 'README.md'), 'utf-8'), 'readme\n')
  assert.equal(readFileSync(join(root, 'docs', 'a.md'), 'utf-8'), 'a\n')
})

// Landlock rights add up, so delete on a create folder would also reach into every folder beneath it. A writable
// folder there that was given no delete must keep its files, so then the create folder gets no delete either.
// A link that existed at launch cannot be pinned by a mount, so a create folder holding one gets no delete.
test('a create folder gets no delete when a writable folder beneath it has none, or when it holds a link', { skip }, t => {
  const root = fixture(t, { default: { create: true }, paths: { 'src/': { write: true } } }, ['src'], { 'src/keep.js': 'keep\n' })
  const refused = runInView(root, 'rm -f src/keep.js', bwrap)
  assert.notEqual(refused.status, 0, 'a writable folder without delete must keep its files')
  assert.equal(readFileSync(join(root, 'src', 'keep.js'), 'utf-8'), 'keep\n')

  const linked = fixture(t, { paths: { 'drop/': { create: true } } }, ['drop'], { 'target.txt': 't\n' })
  spawnSync('ln', ['-s', '../target.txt', join(linked, 'drop', 'link')])
  const unlink = runInView(linked, 'rm -f drop/link', bwrap)
  assert.notEqual(unlink.status, 0, 'an existing link in a create folder must stay')
  assert.equal(existsSync(join(linked, 'drop', 'link')), true)
})

// ---- Attacks on a create folder's removal right ----------------------------------------------------------------
// The safety claim is that only names made in this session can go. Each test below runs the attack through the full
// view, Landlock and seccomp, and then checks that every name that existed at launch is the same inode with the same
// text, so a refusal that happened to leave the tree alone for another reason cannot hide a swap.

const exists = path => { try { lstatSync(path); return true } catch { return false } }

/** Name -> kind, inode and text, for every path under `root`. A swapped name changes its inode even if the text matches. */
function snapshot(root) {
  const out = {}
  const walk = rel => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const at = rel === '' ? name : `${rel}/${name}`
      const info = lstatSync(join(root, at))
      if (info.isDirectory()) { out[at] = `dir:${info.ino}`; walk(at) }
      else if (info.isSymbolicLink()) out[at] = `link:${info.ino}:${readlinkSync(join(root, at))}`
      else if (info.isFile()) out[at] = `file:${info.ino}:${readFileSync(join(root, at), 'utf-8')}`
      else out[at] = `special:${info.mode}`
    }
  }
  walk('')
  return out
}

/** The names in `before` that are missing from `after` or are different there. New names are allowed. */
function disturbed(before, after) {
  return Object.keys(before).filter(name => after[name] !== before[name])
}

/** renameat2 with a flag, which no shell command offers. Placed in the project, so it exists at launch and is read-only. */
const RENAME2 = [
  'import ctypes, os, platform, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  "number = {'x86_64': 316, 'aarch64': 276}[platform.machine()]",
  "flag = {'noreplace': 1, 'exchange': 2, 'whiteout': 4}[sys.argv[1]]",
  'result = libc.syscall(number, -100, sys.argv[2].encode(), -100, sys.argv[3].encode(), flag)',
  'code = ctypes.get_errno()',
  "print('renameat2', sys.argv[1], result, os.strerror(code) if code else 'ok')",
  'sys.exit(0 if result == 0 else 1)',
  '',
].join('\n')
const rename2 = (flag, from, to) => `python3 .rename2.py ${flag} ${from} ${to}`

const LAYOUT_DIRS = ['docs/deep/deeper', 'empty', 'sub']
const LAYOUT_FILES = { '.rename2.py': RENAME2, 'README.md': 'readme\n', 'docs/a.md': 'a\n', 'docs/deep/deeper/z.txt': 'z\n', 'sub/s.txt': 's\n' }

test('a create root keeps every name that existed at launch, at any depth, against remove, rename, replace, link and exchange', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const root = fixture(t, { default: { create: true } }, LAYOUT_DIRS, LAYOUT_FILES)
  const before = snapshot(root)
  const attacks = [
    'rm -rf docs', 'rm -rf docs/deep', 'rm -f docs/deep/deeper/z.txt', 'mv docs/deep/deeper/z.txt docs/deep/q', 'mv docs/deep docs/d2', 'mv docs/a.md docs/b.md',
    'rm -f README.md', 'unlink README.md', 'rm -f .vajra.json', 'rmdir empty', 'mv empty moved', 'rm -rf sub', 'mv sub sub2',
    'echo x > t && mv -f t docs/deep/deeper/z.txt', 'echo x > t && mv -f t README.md', 'echo x > t && mv -f t .vajra.json', 'echo {} > t && mv -f t .vajra.json',
    // A directory over a directory, a file over a directory, a directory over a file, and the session's own directory over an existing one.
    'mkdir m && mv -T m empty', 'mkdir m && mv -T m docs', 'touch f && mv -T f docs', 'touch f && mv -T f empty', 'mv -T docs empty', 'mkdir m && mv -T README.md m',
    'mv README.md docs/', 'echo x > docs/new',
    // A hard link needs both names on one mount, and every existing name is its own mount.
    'echo x > t && ln README.md hl', 'echo x > t && ln -f t README.md', 'ln -f README.md t', 'echo x > t && ln -f t .vajra.json', 'ln -f docs/a.md docs/hl',
    'echo x > t; ' + rename2('exchange', 't', 'README.md'), 'mkdir d; ' + rename2('exchange', 'd', 'docs'), 'mkdir d; ' + rename2('exchange', 'd', 'empty'), 'echo x > t; ' + rename2('exchange', 't', '.vajra.json'),
    'echo x > t; ' + rename2('exchange', 't', 'docs/a.md'), 'echo x > t; ' + rename2('whiteout', 't', 'README.md'), 'echo x > t; ' + rename2('noreplace', 't', 'README.md'),
    'truncate -s0 README.md', 'echo x >> README.md',
  ]
  for (const command of attacks) {
    runInView(root, command, bwrap)
    assert.deepEqual(disturbed(before, snapshot(root)), [], `${command} must leave every launch name as it was`)
    for (const name of readdirSync(root)) if (!(name in before)) rmSync(join(root, name), { recursive: true, force: true })
  }
})

// Landlock rights add up down the tree, so delete on the root reaches a nested create folder, which is a writable
// mount of its own. A link in it is not a mount (a link cannot be bind-mounted over), so it was left removable.
test('a create folder gets no delete when a create folder beneath it holds a link', { skip }, t => {
  const root = fixture(t, { default: { create: true }, paths: { 'docs/': { create: true } } }, ['docs'], { 'docs/a.md': 'a\n' })
  symlinkSync('../README.md', join(root, 'docs', 'link'))
  const before = snapshot(root)
  for (const command of ['rm -f docs/link', 'ln -sfn /etc/passwd docs/link', 'echo x > t && mv -f t docs/link', 'mv docs/link docs/moved']) {
    runInView(root, command, bwrap)
    assert.deepEqual(disturbed(before, snapshot(root)), [], `${command} must leave the link as it was`)
    for (const name of readdirSync(root)) if (!(name in before)) rmSync(join(root, name), { recursive: true, force: true })
  }
  // The folder still takes new files, and the ones made here can be saved by rename in the folder that has no link.
  const made = runInView(root, 'echo a > docs/n.txt', bwrap)
  assert.equal(made.status, 0, made.stderr)
})

test('a nested create folder with no link lets its new names go, and keeps its old ones', { skip }, t => {
  const root = fixture(t, { default: { create: true }, paths: { 'docs/': { create: true } } }, ['docs'], { 'docs/a.md': 'a\n' })
  const ok = runInView(root, 'echo a > docs/.t && mv docs/.t docs/n.md && rm docs/n.md', bwrap)
  assert.equal(ok.status, 0, ok.stderr)
  const refused = runInView(root, 'rm -f docs/a.md', bwrap)
  assert.notEqual(refused.status, 0)
  assert.equal(readFileSync(join(root, 'docs', 'a.md'), 'utf-8'), 'a\n')
})

// A writable folder rule beneath is on its own mount with its own rights. With delete it keeps them, and the files
// beside it in the create folder stay pinned; without delete the create folder gets none, so the folder is unchanged.
test('a writable folder beneath a create folder keeps exactly its own rights, with or without delete', { skip }, t => {
  const without = fixture(t, { paths: { 'drop/': { create: true }, 'drop/w/': { write: true } } }, ['drop/w'], { 'drop/w/k': 'k\n', 'drop/o': 'o\n' })
  const beforeWithout = snapshot(without)
  for (const command of ['rm -f drop/w/k', 'mv drop/w/k drop/w/m', 'echo x > t && mv -f t drop/w/k', 'rm -rf drop/w', 'rm -f drop/o']) {
    runInView(without, command, bwrap)
    assert.deepEqual(disturbed(beforeWithout, snapshot(without)), [], `${command} (no delete beneath)`)
    for (const name of readdirSync(join(without, 'drop'))) if (!(name in { w: 1, o: 1 })) rmSync(join(without, 'drop', name), { recursive: true, force: true })
  }

  const withDelete = fixture(t, { paths: { 'drop/': { create: true }, 'drop/w/': { write: true, delete: true } } }, ['drop/w'], { 'drop/w/k': 'k\n', 'drop/o': 'o\n' })
  const own = runInView(withDelete, 'rm -f drop/w/k && echo n > drop/w/n && mv drop/w/n drop/w/m', bwrap)
  assert.equal(own.status, 0, own.stderr)
  for (const command of ['rm -f drop/o', 'rm -rf drop/w', 'mv drop/w drop/w2', 'echo x > t && mv -f t drop/o']) {
    const refused = runInView(withDelete, command, bwrap)
    assert.notEqual(refused.status, 0, `${command} must be refused`)
  }
  assert.equal(readFileSync(join(withDelete, 'drop', 'o'), 'utf-8'), 'o\n')
  assert.equal(existsSync(join(withDelete, 'drop', 'w')), true)
})

// node_modules/ and target/ take one rule on the folder, at any depth, and it applies to everything beneath. A rule
// with write and no delete must still keep its files when the root is a create folder.
test('a create root keeps node_modules and target files that were given no delete, at any depth', { skip }, t => {
  const policy = { default: { create: true }, paths: { 'node_modules/': { write: true }, 'pkg/node_modules/': { write: true } } }
  const root = fixture(t, policy, ['node_modules', 'pkg/node_modules', 'target'], { 'node_modules/k': 'k\n', 'pkg/node_modules/k': 'k\n', 'target/t': 't\n' })
  const before = snapshot(root)
  for (const command of ['rm -f node_modules/k', 'rm -f pkg/node_modules/k', 'mv node_modules/k node_modules/m', 'rm -rf node_modules', 'rm -rf pkg/node_modules', 'rm -f target/t', 'rm -rf target']) {
    runInView(root, command, bwrap)
    assert.deepEqual(disturbed(before, snapshot(root)), [], `${command} must leave the tree as it was`)
  }
  // With delete on the folder rule, removal is the rule's own and stays in that folder.
  const open = fixture(t, { default: { create: true }, paths: { 'target/': { write: true, delete: true } } }, ['target'], { 'target/t': 't\n', 'README.md': 'r\n' })
  const done = runInView(open, 'rm -f target/t', bwrap)
  assert.equal(done.status, 0, done.stderr)
  const kept = runInView(open, 'rm -f README.md', bwrap)
  assert.notEqual(kept.status, 0)
  assert.equal(readFileSync(join(open, 'README.md'), 'utf-8'), 'r\n')
})

// A hidden path under a create folder makes its parent a rebuilt, read-only tmpfs with every sibling bound back in.
// That parent is itself a mount point inside the create folder, so it cannot be removed, replaced or written.
test('a hidden path\'s rebuilt parent beneath a create folder cannot be removed, replaced or written', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const root = fixture(t, { paths: { 'drop/': { create: true }, 'drop/sub/secret': { read: false } } }, ['drop/sub'], { '.rename2.py': RENAME2, 'drop/sub/secret': 's\n', 'drop/sub/open': 'o\n', 'drop/keep': 'k\n' })
  const before = snapshot(root)
  for (const command of ['rm -rf drop/sub', 'mv drop/sub drop/moved', 'mkdir m && mv -T m drop/sub', 'echo x > drop/sub/new', 'rm -f drop/sub/open', 'echo x > t && mv -f t drop/sub/open', 'mkdir m; ' + rename2('exchange', 'm', 'drop/sub'), 'rm -f drop/keep']) {
    runInView(root, command, bwrap)
    assert.deepEqual(disturbed(before, snapshot(root)), [], `${command} must leave the tree as it was`)
    for (const name of readdirSync(join(root, 'drop'))) if (!(name in { sub: 1, keep: 1 })) rmSync(join(root, 'drop', name), { recursive: true, force: true })
  }
  assert.equal(runInView(root, 'ls drop/sub', bwrap).stdout.includes('secret'), false, 'the hidden name is still not listed')
})

// Commit mode binds `.git/` read-write and pins its config, hooks, attributes and alternates read-only on top. The
// root's removal right must not undo any of those pins, and the `.git` folder itself is a mount point.
test('a create root in commit mode keeps the pinned git control files and the .git folder', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const root = fixture(t, { default: { create: true }, git: 'commit' }, [], { '.rename2.py': RENAME2 })
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']]) {
    assert.equal(spawnSync('git', args, { cwd: root }).status, 0)
  }
  const before = snapshot(root)
  const pinned = ['.git/config', '.git/hooks', '.git/info/attributes', '.git/objects/info/alternates', '.git/worktrees']
  for (const command of [
    'rm -f .git/config', 'rm -f .git/info/attributes', 'rm -rf .git/hooks', 'mv .git/hooks h && mkdir .git/hooks', 'mv .git g2', 'rm -rf .git',
    'echo [core] > c && mv -f c .git/config', 'mkdir hk; ' + rename2('exchange', 'hk', '.git/hooks'), 'echo x > t; ' + rename2('exchange', 't', '.git/config'),
  ]) {
    runInView(root, command, bwrap)
    const after = snapshot(root)
    assert.deepEqual(disturbed(Object.fromEntries(Object.entries(before).filter(([name]) => name === '.git' || pinned.some(path => name === path || name.startsWith(`${path}/`)))), after), [], `${command} must leave the pinned git paths as they were`)
    for (const name of readdirSync(root)) if (!(name in before)) rmSync(join(root, name), { recursive: true, force: true })
  }
})

// A name the developer's own tools make after launch has no mount in the view, so it is a name made "in this session"
// as far as the kernel can tell: the command may change, rename and remove it, as it could already change it.
test('a name made on the host after launch is in the create folder\'s reach, like any new name', { skip }, async t => {
  const root = fixture(t, { paths: { 'drop/': { create: true } } }, ['drop'])
  // The in-view command announces it has started waiting (a marker in the
  // create folder, visible on the host through the bind mount), and the
  // host writes host.txt only then. The old fixed 1500 ms timer raced the
  // launch: on a loaded machine it could fire before the view existed, so
  // the file was a pre-launch file and the test passed without testing the
  // after-launch case.
  const wait = 'touch drop/started-waiting; i=0; while [ ! -e drop/host.txt ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; echo seen; mv drop/host.txt drop/renamed.txt && rm drop/renamed.txt && echo gone'
  const { runInViewAsync } = await import('./support/run-in-view.mjs')
  const writing = (async () => {
    const deadline = Date.now() + 60_000
    while (!existsSync(join(root, 'drop', 'started-waiting')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    writeFileSync(join(root, 'drop', 'host.txt'), 'host\n')
  })()
  const result = await runInViewAsync(root, wait, bwrap, { networkMode: 'open' })
  await writing
  assert.match(result.stdout, /gone/, result.stderr)
})

// A whiteout made by a rename is a character device (0, 0) in the project. No policy gives a command device nodes, and
// the rename passes every path rule, so seccomp refuses the flag (see `seccomp.rs`).
test('a create folder cannot be made to hold a whiteout device node by a rename', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const root = fixture(t, { default: { create: true } }, ['drop'], { '.rename2.py': RENAME2 })
  const result = runInView(root, `echo x > t; ${rename2('whiteout', 't', 'tt')}; echo x > drop-t; ${rename2('whiteout', 'drop-t', 'drop-tt')}; true`, bwrap)
  assert.match(result.stdout, /renameat2 whiteout -1 Operation not permitted/, 'the flag is refused')
  assert.equal(exists(join(root, 'tt')), false)
  assert.equal(readFileSync(join(root, 't'), 'utf-8'), 'x\n', 'and nothing was left at the old name')
  assert.equal(lstatSync(join(root, 'drop-t')).isFile(), true)
})

// `vajra init` proposes a create root, a write and delete rule for each output folder it finds, and a write rule for
// each manifest. Every output folder of every ecosystem exists here at once, and the root keeps everything else.
test('the policy vajra init proposes lets output folders be replaced and keeps the rest of the project pinned', { skip }, async t => {
  const { ECOSYSTEMS } = await import(pathToFileURL(join(dist, 'ecosystems', 'index.js')).href)
  const { detectProject } = await import(pathToFileURL(join(dist, 'cli', 'init-proposal.js')).href)
  const root = fixture(t, {}, [], {})
  rmSync(join(root, '.vajra.json'))
  const outputs = new Set()
  for (const ecosystem of ECOSYSTEMS) {
    writeFileSync(join(root, ecosystem.detect[0].replaceAll('*', 'x')), '{}\n')
    for (const output of ecosystem.outputs) if (!output.includes('*')) outputs.add(output.replace(/\/$/, ''))
  }
  for (const output of outputs) { mkdirSync(join(root, output), { recursive: true }); writeFileSync(join(root, output, 'out.txt'), 'out\n') }
  writeFileSync(join(root, 'README.md'), 'readme\n')
  mkdirSync(join(root, 'misc')); writeFileSync(join(root, 'misc', 'a.md'), 'a\n')
  const proposal = detectProject(root, { agentPresets: [] })
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(proposal.policy))
  assert.equal(proposal.policy.default.create, true)

  const before = snapshot(root)
  // The pinned names: what the policy gives no rule, and the manifests, which are writable but not removable.
  const pinned = ['rm -f README.md', 'rm -rf misc', 'mv misc misc2', 'rm -f misc/a.md', 'rm -f .vajra.json', 'echo x > t && mv -f t README.md', 'echo x > t && mv -f t package.json', 'rm -f package.json', 'rm -f Cargo.toml']
  for (const command of pinned) {
    runInView(root, command, bwrap, { networkMode: 'open' })
    assert.deepEqual(disturbed(before, snapshot(root)), [], `${command} must leave the project as it was`)
    for (const name of readdirSync(root)) if (!(name in before)) rmSync(join(root, name), { recursive: true, force: true })
  }
  // Each output folder is the developer's to rebuild: remove a file in it, and replace one by rename.
  // All of them run in one session (one marker segment per folder, each still its own
  // rm/rename/cat sequence) instead of one launch per folder; the host restores each folder
  // afterwards exactly as the per-folder loop did.
  const batched = [...outputs].filter(output => (output in proposal.policy.paths) || (`${output}/` in proposal.policy.paths))
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  const script = batched.map((output, i) => `printf '@@OUT ${i}@@\\n'; rm -f ${quote(`${output}/out.txt`)} && echo n > ${quote(`${output}/.tmp`)} && mv ${quote(`${output}/.tmp`)} ${quote(`${output}/new.txt`)} && cat ${quote(`${output}/new.txt`)}; printf '@@END ${i} %s@@\\n' "$?"`).join('\n')
  const result = runInView(root, script, bwrap, { networkMode: 'open' })
  const segments = new Map()
  for (const match of result.stdout.matchAll(/@@OUT (\d+)@@\n([\s\S]*?)@@END \1 (\d+)@@/g)) segments.set(Number(match[1]), { body: match[2], status: Number(match[3]) })
  for (const [i, output] of batched.entries()) {
    const segment = segments.get(i)
    assert.ok(segment !== undefined, `${output}: no segment in the batched run\n${result.stdout}\n${result.stderr}`)
    assert.equal(segment.status, 0, `${output}: ${result.stderr}`)
    assert.equal(segment.body, 'n\n', `${output}: ${result.stderr}`)
    writeFileSync(join(root, output, 'out.txt'), 'out\n')
    rmSync(join(root, output, 'new.txt'), { force: true })
  }
})

// Beneath a create folder that grants removal, Landlock gives that removal to every rule below anyway, so the kernel
// rules say so too; otherwise each rule looked narrower than its folder and the sandbox warned on every default run.
test('a create root that grants removal gives no false narrowing warning for the rules beneath it', async t => {
  const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
  const root = fixture(t, { default: { create: true }, paths: { 'package.json': { write: true }, 'src/': { write: true, delete: true }, 'docs/': { read: true } } }, ['src', 'docs'], { 'package.json': '{}\n' })
  const policy = loadProjectPolicy(root)
  assert.equal(policy.kernel.default.delete, true)
  for (const [key, perms] of Object.entries(policy.kernel.files)) assert.equal(perms.delete, true, `${key} must not look narrower than the create root`)
  // The file itself still says what it says: package.json has no delete of its own.
  assert.equal(policy.config.files['package.json'].delete, false)
})
