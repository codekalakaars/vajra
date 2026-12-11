import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { projectCacheDir } = await import(pathToFileURL(join(dist, 'session', 'caches.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const bwrap = view.path ?? 'bwrap'
const base = existsSync('/var/tmp') ? '/var/tmp' : '/tmp'

const python = (() => {
  const found = spawnSync('python3', ['-c', 'print(1)'], { encoding: 'utf-8' })
  return found.status === 0 ? found.stdout.trim() === '1' : false
})()

function fixture(t, paths, files = {}) {
  const root = realpathSync(mkdtempSync(join(base, 'vajra-refer-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(join(project, 'src', 'a'), { recursive: true })
  mkdirSync(join(project, 'src', 'b'), { recursive: true })
  mkdirSync(join(project, 'src', 'out'), { recursive: true })
  mkdirSync(home)
  for (const [path, content] of Object.entries(files)) {
    const full = join(project, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths }))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, project, home }
}

test('a writable and deletable folder can move and hard-link files between its subfolders', { skip }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, {
    'src/a/move-me': 'move\n',
    'src/a/link-me': 'link\n',
  })
  const result = runInView(project, 'mv src/a/move-me src/b/moved && ln src/a/link-me src/b/linked', bwrap, { home })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(project, 'src', 'a', 'move-me')), false)
  assert.equal(readFileSync(join(project, 'src', 'b', 'moved'), 'utf-8'), 'move\n')
  assert.equal(readFileSync(join(project, 'src', 'b', 'linked'), 'utf-8'), 'link\n')
})

test('a writable folder cannot hard-link a file from read-only project or agent config paths', { skip }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, { 'ro/project-secret': 'project\n' })
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true })
  writeFileSync(join(home, '.config', 'opencode', 'read-only-config'), 'agent\n')

  const projectLink = runInView(project, 'ln ro/project-secret src/out/project-link', bwrap, { home })
  assert.notEqual(projectLink.status, 0, 'a read-only project file must not be linked into a writable folder')
  assert.equal(existsSync(join(project, 'src', 'out', 'project-link')), false)

  const agentPath = join(home, '.config', 'opencode', 'read-only-config')
  const agentLink = runInView(project, `ln ${agentPath} src/out/agent-link`, bwrap, { home })
  assert.notEqual(agentLink.status, 0, 'read-only agent config must not be linked into a writable folder')
  assert.equal(existsSync(join(project, 'src', 'out', 'agent-link')), false)
})

test('a writable folder cannot move a file out of a read-only project folder', { skip }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, { 'ro/keep': 'keep\n' })
  const result = runInView(project, 'mv ro/keep src/out/moved', bwrap, { home })
  assert.notEqual(result.status, 0)
  assert.equal(readFileSync(join(project, 'ro', 'keep'), 'utf-8'), 'keep\n')
  // mv may copy across the view mount before its final removal fails; the source must remain.
})

test('move and hard-link from a writable folder into a read-only folder both fail', { skip }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, {
    'src/a/move-me': 'move\n',
    'src/a/link-me': 'link\n',
  })
  const move = runInView(project, 'mv src/a/move-me ro/moved', bwrap, { home })
  assert.notEqual(move.status, 0)
  assert.equal(existsSync(join(project, 'src', 'a', 'move-me')), true)
  assert.equal(existsSync(join(project, 'ro', 'moved')), false)

  const link = runInView(project, 'ln src/a/link-me ro/linked', bwrap, { home })
  assert.notEqual(link.status, 0)
  assert.equal(existsSync(join(project, 'ro', 'linked')), false)
})

test('a create folder cannot move out or replace a file that existed at launch', { skip }, t => {
  const { project, home } = fixture(t, {
    'src/': { write: true, delete: true },
    'drop/': { create: true },
  }, {
    'drop/existing': 'pinned\n',
    'src/out/replacement': 'replacement\n',
  })
  const moveOut = runInView(project, 'mv drop/existing src/out/moved', bwrap, { home })
  assert.notEqual(moveOut.status, 0)
  assert.equal(readFileSync(join(project, 'drop', 'existing'), 'utf-8'), 'pinned\n')

  const replace = runInView(project, 'mv src/out/replacement drop/existing', bwrap, { home })
  assert.notEqual(replace.status, 0)
  assert.equal(readFileSync(join(project, 'drop', 'existing'), 'utf-8'), 'pinned\n')
  assert.equal(existsSync(join(project, 'src', 'out', 'replacement')), true)
})

// The per-project tool caches, the private TMPDIR and agent state directories are granted
// read-write as whole paths, not through a project's own folder rules, and they need the
// same move between subfolders a writable project folder has: tools stage a download
// beside its destination and rename it into a subfolder (measured: cabal downloads a
// package tarball to a temporary name in its CABAL_DIR cache root and renames it to
// <package>/<version>/<package>.tar.gz, and without the move right that rename failed
// with EXDEV, so cabal fell through to its plain-HTTP mirrors). `mv` alone cannot prove
// the right, because it falls back to copy-and-remove when rename is refused; a raw
// rename (and a hard link, which has no fallback) is the operation under test.
test('a tool cache or TMPDIR can move and hard-link between its subfolders, but not in or out of a read-only folder', { skip: skip || (python ? false : 'python3 is not installed') }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, {
    'ro/keep': 'keep\n',
    'rename.py': 'import os, sys\nos.rename(sys.argv[1], sys.argv[2])\n',
  })
  const cabalDir = join(projectCacheDir(project, home), 'cabal')
  const moved = runInView(project, [
    'mkdir -p "$CABAL_DIR/sub" "$TMPDIR/sub"',
    'echo cache > "$CABAL_DIR/staged.txt"',
    'python3 rename.py "$CABAL_DIR/staged.txt" "$CABAL_DIR/sub/moved.txt"',
    'ln "$CABAL_DIR/sub/moved.txt" "$CABAL_DIR/linked.txt"',
    'echo tmp > "$TMPDIR/staged.txt"',
    'python3 rename.py "$TMPDIR/staged.txt" "$TMPDIR/sub/moved.txt"',
    'cat "$CABAL_DIR/sub/moved.txt" "$CABAL_DIR/linked.txt" "$TMPDIR/sub/moved.txt"',
  ].join(' && '), bwrap, { home })
  assert.equal(moved.status, 0, moved.stderr)
  assert.equal(moved.stdout, 'cache\ncache\ntmp\n')
  assert.equal(existsSync(join(cabalDir, 'staged.txt')), false)
  assert.equal(readFileSync(join(cabalDir, 'sub', 'moved.txt'), 'utf-8'), 'cache\n')

  const out = runInView(project, 'python3 rename.py "$CABAL_DIR/sub/moved.txt" ro/stolen.txt', bwrap, { home })
  assert.notEqual(out.status, 0, 'a cache file must not move into a read-only folder')
  assert.equal(existsSync(join(cabalDir, 'sub', 'moved.txt')), true)
  assert.equal(existsSync(join(project, 'ro', 'stolen.txt')), false)

  const into = runInView(project, 'python3 rename.py ro/keep "$CABAL_DIR/sub/kept.txt"', bwrap, { home })
  assert.notEqual(into.status, 0, 'a read-only project file must not move into the cache')
  assert.equal(readFileSync(join(project, 'ro', 'keep'), 'utf-8'), 'keep\n')
  assert.equal(existsSync(join(cabalDir, 'sub', 'kept.txt')), false)
})

test('the policy file cannot be moved, linked, or replaced', { skip }, t => {
  const { project, home } = fixture(t, { 'src/': { write: true, delete: true } }, {
    'src/out/policy-replacement': 'not policy\n',
  })
  const policy = readFileSync(join(project, '.vajra.json'), 'utf-8')
  const move = runInView(project, 'mv .vajra.json src/out/moved-policy', bwrap, { home })
  assert.notEqual(move.status, 0)
  const link = runInView(project, 'ln .vajra.json src/out/linked-policy', bwrap, { home })
  assert.notEqual(link.status, 0)
  const replace = runInView(project, 'mv src/out/policy-replacement .vajra.json', bwrap, { home })
  assert.notEqual(replace.status, 0)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), policy)
  assert.equal(existsSync(join(project, 'src', 'out', 'linked-policy')), false)
  assert.equal(existsSync(join(project, 'src', 'out', 'policy-replacement')), true)
})
