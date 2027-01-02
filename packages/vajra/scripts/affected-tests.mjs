#!/usr/bin/env node
// Name the test files a change is most likely to break, so a developer can run those while working: run-suite.sh --changed uses it.
//   node scripts/affected-tests.mjs           changes since the last successful run of the whole suite in this worktree (suite-record.mjs); without one, as with origin/staging
//   node scripts/affected-tests.mjs <base>    changes since the merge base with base, plus uncommitted and untracked files
// It is a shortcut and not a proof. A test that starts the CLI can reach any source, so the full suite still decides before a change is done.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { difference, readRecord, snapshot } from './suite-record.mjs'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** What a source or test file loads: import statements, dynamic imports, and the join('…', 'x.js') paths the tests build. */
export function references(source) {
  const found = new Set()
  // Most tests load view/launch.js only to ask whether bubblewrap works here, which makes them no test of it. One that takes anything else from it still counts.
  const text = source.replace(/\{\s*probe\w+(?:\s*,\s*probe\w+)*\s*\}\s*(?:=|from)[^\n;{]*?(?<![\w-])launch\.js\b/g, '')
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) found.add(match[1])
  for (const match of text.matchAll(/\bjoin\(([^()]*)\)/g)) {
    const parts = [...match[1].matchAll(/['"]([^'"]*)['"]/g)].map(part => part[1])
    const path = parts.join('/')
    if (/\.(m?js|cjs|ts|py|sh|md|json|ya?ml)$/.test(path)) found.add(path)
  }
  // Tests also name a built module through a small helper, as in load('guard/policy.js').
  for (const match of text.matchAll(/['"]((?:[\w-]+\/)+[\w.-]+\.js)['"]/g)) found.add(match[1])
  return [...found]
}

function walk(dir, keep) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path, keep) : keep(entry.name) ? [path] : []
  })
}

/** For every test file, the files it loads directly and the sources those load in turn. */
export function buildGraph(root = packageDir) {
  const sources = new Set(walk(join(root, 'src'), name => name.endsWith('.ts')).map(path => relative(root, path)))
  const helpers = [...walk(join(root, 'test'), name => /\.(mjs|py)$/.test(name)), ...walk(join(root, 'evals'), name => name.endsWith('.mjs')), ...walk(join(root, 'scripts'), name => /\.(mjs|sh)$/.test(name))].map(path => relative(root, path))
  const known = new Set([...sources, ...helpers])
  const locate = (from, reference) => {
    const near = relative(root, resolve(root, dirname(from), reference))
    const bare = reference.replace(/^(\.\.?\/)+/, '').replace(/^dist\//, '')
    const candidates = [near, near.replace(/\.js$/, '.ts'), join('src', bare).replace(/\.js$/, '.ts'), bare, join('test', bare)]
    return candidates.find(path => known.has(path)) ?? null
  }
  const edges = new Map()
  for (const file of known) {
    edges.set(file, new Set(references(readFileSync(join(root, file), 'utf-8')).map(reference => locate(file, reference)).filter(path => path !== null && path !== file)))
  }
  return { edges, tests: helpers.filter(path => path.endsWith('.test.mjs')).sort() }
}

const CLI = 'src/cli/index.ts'

/** The files a test reaches, with the number of steps to each. The CLI is not followed: everything is behind it. */
function reach(test, edges) {
  const seen = new Map([[test, 0]])
  const queue = [test]
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    if (at === CLI) continue
    for (const next of edges.get(at) ?? []) if (!seen.has(next)) { seen.set(next, seen.get(at) + 1); queue.push(next) }
  }
  return seen
}

/**
 * For each changed file: the test itself, the tests that load it directly and those named after it, or else the nearest tests that reach it.
 * Following every import would name most of the suite for almost any change.
 */
export function affected(changed, { edges, tests }) {
  const reached = new Map(tests.map(test => [test, reach(test, edges)]))
  const picked = new Set()
  const alone = []
  for (const file of changed) {
    const stem = basename(file).replace(/\.[^.]+$/, '')
    const named = /^(src|scripts|evals)\//.test(file) && stem.length > 3 && stem !== 'index'
    // src/guard/policy.ts also picks guard.test.mjs, which reaches it only by running the CLI.
    const area = /^src\/(?:.*\/)?([^/]+)\/[^/]+$/.exec(file)?.[1]
    const steps = tests.map(test => [test, (named && basename(test).startsWith(stem)) || basename(test) === `${area}.test.mjs` ? 1 : reached.get(test).get(file) ?? Infinity])
    const nearest = Math.min(...steps.map(([, count]) => count))
    if (nearest === Infinity) { alone.push(file); continue }
    for (const [test, count] of steps) if (count <= Math.max(1, nearest)) picked.add(test)
  }
  return { tests: [...picked].sort(), alone }
}

function git(args) {
  const result = spawnSync('git', ['-C', packageDir, ...args], { encoding: 'utf-8' })
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : null
}

/** Changed files, named from this package's folder: committed since the merge base, uncommitted and untracked. */
export function changedFiles(base) {
  const from = git(['merge-base', base, 'HEAD'])
  const top = git(['rev-parse', '--show-toplevel'])
  if (from === null || top === null) return null
  const edited = git(['diff', '--name-only', from[0]])
  const added = git(['ls-files', '--others', '--exclude-standard', '--full-name', top[0]])
  if (edited === null || added === null) return null
  return [...new Set([...edited, ...added])].map(name => relative(packageDir, join(top[0], name)))
}

/** The same names, for what differs from the content that run tested. */
export function changedSince(record) {
  const now = snapshot(packageDir)
  const top = git(['rev-parse', '--show-toplevel'])
  return now === null || top === null ? null : difference(record.files, now).map(name => relative(packageDir, join(top[0], name)))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = process.argv[2] ? null : readRecord()
  const base = process.argv[2] ?? 'origin/staging'
  const changed = record ? changedSince(record) : changedFiles(base)
  if (changed === null) { console.error(`affected-tests: Git cannot compare with ${record ? 'the last full run' : base}`); process.exit(2) }
  const { tests, alone } = affected(changed, buildGraph())
  const docs = alone.filter(file => file.endsWith('.md'))
  if (docs.length > 0 && !tests.includes('test/docs-check.test.mjs')) tests.push('test/docs-check.test.mjs')
  const other = [...new Set(alone.map(file => /^\.\.\/(sandbox|native)\//.exec(file)?.[1]).filter(Boolean))]
  console.error(`affected-tests: ${changed.length} changed file(s) since ${record ? `the full run that passed at ${record.date}` : base}, ${tests.length} test file(s) picked`)
  for (const name of other) console.error(`affected-tests: packages/${name} changed too: run its own tests (pnpm --filter @codekalakaars/vajra-${name} test) and the full suite here`)
  const unseen = alone.filter(file => !docs.includes(file) && !/^\.\.\/(sandbox|native)\//.test(file))
  if (unseen.length > 0) console.error(`affected-tests: no test file loads: ${unseen.slice(0, 8).join(', ')}${unseen.length > 8 ? ` and ${unseen.length - 8} more` : ''}`)
  for (const file of tests) console.log(file)
}
