#!/usr/bin/env node
// Test-only: the table behind `write-matrix.test.mjs` and `scripts/rights-matrix.mjs`.
//
// One throwaway project per folder kind. Each kind gets its own policy, an existing `old.txt`,
// a `sub/` with an existing file, and a read-only `ro/` next to it for the cross-folder cases.
// Every operation runs in the same shell (one bubblewrap/Landlock/seccomp launch per kind) and
// prints a small marker with its exit status, so the tests can assert one cell at a time.
//
// This file only describes cases and runs them. It does not decide what should happen; that is
// `expectedFor()` below, taken from the table in docs/project-policy.md.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInView } from './run-in-view.mjs'

/** Kinds come from the task that added this matrix. The policy is the only difference between them. */
export const KINDS = [
  { id: 'A', label: 'default read-only folder', target: 'box' },
  { id: 'B', label: 'write-only folder', target: 'box' },
  { id: 'C', label: 'write+delete folder', target: 'box' },
  { id: 'D', label: 'create folder', target: 'box' },
  { id: 'E', label: 'node_modules/ with write+delete', target: 'box/node_modules' },
  { id: 'F', label: 'target/ with write+delete', target: 'box/target' },
  { id: 'G', label: 'hidden folder (read: false)', target: 'box' },
  { id: 'H', label: 'project root with default create', target: '.' },
  { id: 'I', label: '.git without commit mode', target: '.git', repo: true },
  { id: 'J', label: '.git with git: commit', target: '.git', repo: true },
]

const POLICIES = {
  A: { version: 1 },
  B: { version: 1, paths: { 'box/': { write: true } } },
  C: { version: 1, paths: { 'box/': { write: true, delete: true } } },
  D: { version: 1, paths: { 'box/': { create: true } } },
  E: { version: 1, paths: { 'box/node_modules/': { write: true, delete: true } } },
  F: { version: 1, paths: { 'box/target/': { write: true, delete: true } } },
  G: { version: 1, paths: { 'box/': { read: false } } },
  H: { version: 1, default: { read: true, create: true } },
  I: { version: 1 },
  J: { version: 1, git: 'commit' },
}

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const nodeBinary = shellQuote(process.execPath)

/**
 * The files every kind starts with. Names are unique per operation so one case cannot break
 * another when the whole batch runs in one shell.
 */
const FIXTURE_FILES = {
  'old.txt': 'old\n',
  'existing-overwrite.txt': 'old\n',
  'existing-append.txt': 'old\n',
  'existing-truncate.txt': 'old\n',
  'existing-chmod.txt': 'old\n',
  'existing-utimes.txt': 'old\n',
  'existing-sed.txt': 'old\n',
  'existing-atomic.txt': 'old\n',
  'existing-delete.txt': 'delete\n',
  'existing-rename.txt': 'rename\n',
  'existing-into-sub.txt': 'into\n',
  'existing-hardlink.txt': 'hard\n',
  'existing-move-out.txt': 'move\n',
  'sub/inner.txt': 'inner\n',
  'sub/inner-out.txt': 'out\n',
}

function git(root, ...args) {
  const home = join(root, 'host-home')
  mkdirSync(home, { recursive: true })
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  })
}

/** Build one throwaway project. The caller removes `root`. */
export function createFixture(kindId) {
  const kind = KINDS.find(entry => entry.id === kindId)
  if (!kind) throw new Error(`unknown folder kind ${kindId}`)
  const root = realpathSync(mkdtempSync(join(tmpdir(), `vajra-rights-${kindId}-`)))
  const target = kind.target

  if (kind.repo) {
    const init = git(root, 'init', '-q')
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`)
    const name = git(root, 'config', 'user.name', 'Vajra Matrix')
    const email = git(root, 'config', 'user.email', 'matrix@example.invalid')
    if (name.status !== 0 || email.status !== 0) throw new Error('git config failed')
    writeFileSync(join(root, 'tracked.txt'), 'tracked\n')
  }

  const targetRoot = target === '.' ? root : join(root, target)
  mkdirSync(targetRoot, { recursive: true })
  for (const [path, content] of Object.entries(FIXTURE_FILES)) {
    const full = join(targetRoot, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  // A read-only neighbour, used by the move-out, move-in and hard-link cases.
  mkdirSync(join(root, 'ro'), { recursive: true })
  writeFileSync(join(root, 'ro', 'keep.txt'), 'keep\n')

  writeFileSync(join(root, '.vajra.json'), `${JSON.stringify(POLICIES[kindId], null, 2)}\n`)
  return { kindId, root, target }
}

/**
 * The right each operation needs, as docs/project-policy.md defines it:
 *   write  = create names and change existing files (and rewrite what the session created)
 *   delete = remove and rename (a rename removes the old name)
 *   create = new names only; what exists stays read-only and cannot be removed or renamed
 * `unspecified` is used where the document does not decide the outcome, so no test asserts it.
 */
export function expectedFor(kindId, operationId) {
  // Commit mode is for the operations Git itself does. Generic file operations inside `.git`
  // have no documented intent here, so they are not asserted.
  if (kindId === 'J' && !['git-add', 'git-commit', 'git-branch'].includes(operationId)) return 'unspecified'

  const canCreate = ['B', 'C', 'D', 'E', 'F', 'H'].includes(kindId)
  const canChangeExisting = ['B', 'C', 'E', 'F'].includes(kindId)
  const canChangeNew = ['B', 'C', 'D', 'E', 'F', 'H'].includes(kindId)
  const canDelete = ['C', 'E', 'F'].includes(kindId)
  const canRename = ['C', 'E', 'F'].includes(kindId)
  const canCreateOnly = ['D', 'H'].includes(kindId)

  switch (operationId) {
    case 'create-redirect':
    case 'append-new':
    case 'touch-new':
    case 'excl-new':
    case 'mkdir':
    case 'mkdir-deep':
    case 'symlink':
    case 'fifo':
    case 'socket':
      return canCreate ? 'ok' : 'denied'
    case 'rewrite-session':
    case 'truncate-new':
    case 'node-write-twice':
    case 'python-write-twice':
      return canChangeNew ? 'ok' : 'denied'
    case 'overwrite-existing':
    case 'append-existing':
    case 'truncate-existing':
    case 'chmod-existing':
    case 'utimes-existing':
      return canChangeExisting ? 'ok' : 'denied'
    case 'delete-existing':
      return canDelete ? 'ok' : 'denied'
    // A create folder also removes and renames the names made in this session (that is how a new file is saved by
    // rename); what existed at launch is pinned by the view, which `write-forms.test.mjs` attacks.
    case 'delete-new':
    case 'rmdir':
    case 'rm-rf-subtree':
      return canDelete || canCreateOnly ? 'ok' : 'denied'
    case 'rename-new-within':
      return canRename || canCreateOnly ? 'ok' : 'denied'
    case 'rename-existing-within':
    case 'rename-into-sub':
    case 'rename-out-of-sub':
    case 'rename-new-into-sub':
    case 'sed-existing':
    case 'atomic-existing':
      return canRename ? 'ok' : 'denied'
    case 'hardlink-within':
      // A hard link is a new name, so write/create covers it. In a create folder the source is
      // an existing name pinned read-only in the view; the documented rights do not say whether
      // linking that name is still "new only", so the cell is left undecided.
      if (kindId === 'D' || kindId === 'H') return 'unspecified'
      return canCreate ? 'ok' : 'denied'
    case 'mv-out-to-readonly':
    case 'mv-in-from-readonly':
    case 'hardlink-from-readonly':
      return 'denied'
    case 'git-add':
    case 'git-commit':
    case 'git-branch':
      if (kindId === 'I') return 'denied'
      if (kindId === 'J') return 'ok'
      return 'unspecified'
    default:
      throw new Error(`unknown operation ${operationId}`)
  }
}

const q = shellQuote
const T = target => (target === '.' ? '.' : target)

/**
 * One line per operation. The target is a project-relative folder (`box`, `box/node_modules`,
 * `.git`, or `.` for the project root); `ro` is always the read-only neighbour at the root.
 */
export const OPERATIONS = [
  { id: 'create-redirect', label: 'create new file with >', generic: true, command: t => `printf 'x\\n' > ${T(t)}/new-redirect.txt` },
  { id: 'append-new', label: 'create new file with >>', generic: true, command: t => `printf 'x\\n' >> ${T(t)}/new-append.txt` },
  { id: 'touch-new', label: 'create new file with touch', generic: true, command: t => `touch ${T(t)}/new-touch.txt` },
  { id: 'excl-new', label: 'create new file with O_EXCL (python)', generic: true, command: t => `python3 -c ${q(`import os; fd=os.open('${T(t)}/new-excl.txt', os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o644); os.close(fd)`)}` },
  { id: 'mkdir', label: 'mkdir', generic: true, command: t => `mkdir ${T(t)}/new-dir` },
  { id: 'mkdir-deep', label: 'mkdir -p deep tree', generic: true, command: t => `mkdir -p ${T(t)}/new-deep/a/b/c` },
  { id: 'symlink', label: 'create symlink', generic: true, command: t => `ln -s old.txt ${T(t)}/new-link` },
  { id: 'fifo', label: 'create fifo (mkfifo)', generic: true, command: t => `mkfifo ${T(t)}/new-fifo` },
  { id: 'socket', label: 'bind unix socket (python)', generic: true, command: t => `python3 -c ${q(`import socket; s=socket.socket(socket.AF_UNIX); s.bind('${T(t)}/new-sock'); s.close()`)}` },
  { id: 'hardlink-within', label: 'hard link within folder', generic: true, command: t => `ln ${T(t)}/existing-hardlink.txt ${T(t)}/new-hard.txt` },
  { id: 'rewrite-session', label: 'rewrite a file created in this run', generic: true, command: t => `printf 'a\\n' > ${T(t)}/new-rewrite.txt && printf 'b\\n' > ${T(t)}/new-rewrite.txt` },
  { id: 'truncate-new', label: 'truncate a file created in this run', generic: true, command: t => `printf 'abc\\n' > ${T(t)}/new-trunc.txt && truncate -s 0 ${T(t)}/new-trunc.txt` },
  { id: 'node-write-twice', label: 'Node writeFileSync twice', generic: true, command: t => `${nodeBinary} -e ${q(`const fs=require('node:fs');fs.writeFileSync('${T(t)}/new-node.txt','one\\n');fs.writeFileSync('${T(t)}/new-node.txt','two\\n')`)}` },
  { id: 'python-write-twice', label: 'python open(w) twice', generic: true, command: t => `python3 -c ${q(`open('${T(t)}/new-py.txt','w').write('one\\n');open('${T(t)}/new-py.txt','w').write('two\\n')`)}` },
  { id: 'overwrite-existing', label: 'overwrite an existing file', generic: true, command: t => `printf 'x\\n' > ${T(t)}/existing-overwrite.txt` },
  { id: 'append-existing', label: 'append to an existing file', generic: true, command: t => `printf 'x\\n' >> ${T(t)}/existing-append.txt` },
  { id: 'truncate-existing', label: 'truncate an existing file', generic: true, command: t => `truncate -s 0 ${T(t)}/existing-truncate.txt` },
  { id: 'chmod-existing', label: 'chmod an existing file', generic: true, command: t => `chmod 600 ${T(t)}/existing-chmod.txt` },
  { id: 'utimes-existing', label: 'touch -d (utimes) an existing file', generic: true, command: t => `touch -d '2020-01-01T00:00:00Z' ${T(t)}/existing-utimes.txt` },
  { id: 'sed-existing', label: 'sed -i existing (temp + rename)', generic: true, command: t => `sed -i 's/old/new/' ${T(t)}/existing-sed.txt` },
  { id: 'atomic-existing', label: 'atomic save (write tmp, rename over)', generic: true, command: t => `printf 'tmp\\n' > ${T(t)}/existing-atomic.tmp && mv ${T(t)}/existing-atomic.tmp ${T(t)}/existing-atomic.txt` },
  { id: 'delete-existing', label: 'delete an existing file', generic: true, command: t => `rm ${T(t)}/existing-delete.txt` },
  { id: 'delete-new', label: 'delete a file created in this run', generic: true, command: t => `printf 'x\\n' > ${T(t)}/new-delete.txt && rm ${T(t)}/new-delete.txt` },
  { id: 'rmdir', label: 'rmdir a created folder', generic: true, command: t => `mkdir ${T(t)}/new-rmdir && rmdir ${T(t)}/new-rmdir` },
  { id: 'rm-rf-subtree', label: 'rm -rf a created subtree', generic: true, command: t => `mkdir -p ${T(t)}/new-tree/a/b && printf 'x\\n' > ${T(t)}/new-tree/a/b/f && rm -rf ${T(t)}/new-tree` },
  { id: 'rename-existing-within', label: 'rename existing within folder', generic: true, command: t => `mv ${T(t)}/existing-rename.txt ${T(t)}/renamed-within.txt` },
  { id: 'rename-new-within', label: 'rename new within folder', generic: true, command: t => `printf 'x\\n' > ${T(t)}/new-rename.txt && mv ${T(t)}/new-rename.txt ${T(t)}/new-rename-2.txt` },
  { id: 'rename-into-sub', label: 'rename into sub/ (cross-directory)', generic: true, command: t => `mv ${T(t)}/existing-into-sub.txt ${T(t)}/sub/moved-in.txt` },
  { id: 'rename-out-of-sub', label: 'rename out of sub/ (cross-directory)', generic: true, command: t => `mv ${T(t)}/sub/inner-out.txt ${T(t)}/moved-out.txt` },
  { id: 'rename-new-into-sub', label: 'rename new file into sub/', generic: true, command: t => `printf 'x\\n' > ${T(t)}/new-cross.txt && mv ${T(t)}/new-cross.txt ${T(t)}/sub/new-cross.txt` },
  { id: 'mv-out-to-readonly', label: 'mv out to read-only folder (must fail)', generic: true, command: t => `mv ${T(t)}/existing-move-out.txt ro/moved-out.txt` },
  { id: 'mv-in-from-readonly', label: 'mv in from read-only folder (must fail)', generic: true, command: t => `mv ro/keep.txt ${T(t)}/moved-in.txt` },
  { id: 'hardlink-from-readonly', label: 'hard link from read-only file (must fail)', generic: true, command: t => `ln ro/keep.txt ${T(t)}/linked-from-ro.txt` },
  { id: 'git-add', label: 'git add tracked file', generic: false, command: () => 'git add tracked.txt' },
  { id: 'git-commit', label: 'git add + commit', generic: false, command: () => 'git add tracked.txt && git commit -q -m matrix' },
  { id: 'git-branch', label: 'git branch', generic: false, command: () => 'git branch matrix-branch' },
]

export function operationsFor(kindId) {
  if (kindId === 'J') return OPERATIONS.filter(operation => !operation.generic)
  if (kindId === 'I') return OPERATIONS
  return OPERATIONS.filter(operation => operation.generic)
}

function batchScript(fixture) {
  const lines = []
  for (const operation of operationsFor(fixture.kindId)) {
    lines.push(`printf '@@CASE ${operation.id}@@\\n'`)
    lines.push(`{ ${operation.command(fixture.target)} ; } 2>&1`)
    lines.push('__vajra_status=$?')
    lines.push(`printf '@@END ${operation.id} %s@@\\n' "$__vajra_status"`)
  }
  return lines.join('\n')
}

function parseBatch(stdout) {
  const results = new Map()
  let current = null
  let output = []
  for (const line of stdout.split('\n')) {
    const start = line.match(/^@@CASE (.+)@@$/)
    if (start) {
      current = start[1]
      output = []
      continue
    }
    const end = line.match(/^@@END (.+) (-?\d+)@@$/)
    if (end && current === end[1]) {
      results.set(current, { status: Number(end[2]), output: output.join('\n').trim() })
      current = null
      output = []
      continue
    }
    if (current !== null) output.push(line)
  }
  return results
}

/** Run every selected operation for one fixture in one shell. */
export function runKind(fixture, bwrap) {
  const result = runInView(fixture.root, batchScript(fixture), bwrap)
  return parseBatch(result.stdout)
}

/** The first line of an error worth putting in a `todo` reason. */
export function describeFailure(result) {
  if (!result) return 'no result'
  const lines = result.output.split('\n').map(part => part.trim()).filter(part => part.length > 0)
  const error = [...lines].reverse().find(part => /(?:Error|error|denied|Permission|Read-only|No such|fatal:|cannot|failed|not permitted)/.test(part))
  return error ? `exit ${result.status}: ${error}` : lines[0] ? `exit ${result.status}: ${lines[0]}` : `exit ${result.status}`
}
