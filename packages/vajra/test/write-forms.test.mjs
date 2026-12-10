import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
