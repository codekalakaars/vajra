#!/usr/bin/env node
// Remember what the last successful run of the whole suite tested, so that run-suite.sh --changed can pick the tests for what changed since then.
// Comparing with origin/staging instead names most of the suite on a branch that holds many commits.
//   node scripts/suite-record.mjs begin <file>    forget the last record, and note in file what is about to be tested
//   node scripts/suite-record.mjs save <file>     the run passed: keep the note, if the checkout is still the same
// A run that fails, hangs or is stopped never saves, so nothing is remembered after it. A stand-in runner (VAJRA_SUITE_COMMAND) tests nothing and changes nothing here. The record lives in this worktree's own Git directory, holds hashes and no content, and is never a reason to skip the full suite.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** What a result depends on besides the files. */
const machine = () => `${process.version} ${process.arch} ${release()}`

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
  return result.status === 0 ? result.stdout : null
}

export function recordPath(dir = packageDir) {
  const path = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'vajra-suite-record.json'])
  return path === null ? null : path.replace(/\n$/, '')
}

/** Every file Git tracks or would track, with its kind and a hash of its content. Untracked files count, ignored ones (the build) do not. Null when Git cannot say. */
export function snapshot(dir = packageDir) {
  const top = git(dir, ['rev-parse', '--show-toplevel'])?.replace(/\n$/, '')
  const names = top ? git(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']) : null
  if (names === null) return null
  const files = Object.create(null)
  for (const name of new Set(names.split('\0').filter(Boolean))) {
    try {
      const path = join(top, name)
      const stat = lstatSync(path)
      if (!stat.isFile() && !stat.isSymbolicLink()) continue
      const kind = stat.isSymbolicLink() ? 'link' : stat.mode & 0o111 ? 'program' : 'file'
      files[name] = `${kind}:${createHash('sha256').update(kind === 'link' ? readlinkSync(path) : readFileSync(path)).digest('hex')}`
    } catch (error) {
      if (error.code !== 'ENOENT') throw error // deleted, but still in the index
    }
  }
  return files
}

/** The names that differ between two snapshots: changed, added or removed. */
export function difference(before, after) {
  const [old, now] = [new Map(Object.entries(before)), new Map(Object.entries(after))] // a file may be called "constructor"
  return [...new Set([...old.keys(), ...now.keys()])].filter(name => old.get(name) !== now.get(name)).sort()
}

/** The built files the tests load, or null when one is missing or older than its source: then a run says nothing about the sources. */
export function builtFiles(dir = packageDir) {
  const list = (folder, keep) => readdirSync(folder, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile() && keep(entry.name)).map(entry => join(entry.parentPath, entry.name))
  const time = path => statSync(path).mtimeMs
  try {
    const built = []
    for (const folder of [dir, join(dir, '..', 'sandbox')]) {
      const [src, dist] = [join(folder, 'src'), join(folder, 'dist')]
      for (const source of list(src, name => name.endsWith('.ts') && !name.endsWith('.d.ts'))) {
        if (time(source) > time(join(dist, relative(src, source).replace(/\.ts$/, '.js')))) return null
      }
      built.push(...list(dist, () => true))
    }
    const native = join(dir, '..', 'native')
    const addons = readdirSync(native).filter(name => name.endsWith('.node')).map(name => join(native, name))
    const rust = [...list(join(native, 'src'), name => name.endsWith('.rs')), ...['Cargo.toml', 'Cargo.lock', 'build.rs'].map(name => join(native, name)).filter(path => existsSync(path))]
    if (addons.length === 0 || addons.some(addon => rust.some(source => time(source) > time(addon)))) return null
    return [...built, ...addons].sort()
  } catch { return null }
}

/** Changes whenever one of these files is written, even when its old content is put back: unlike the modification time, nobody can set this one. */
function writes(paths) {
  const hash = createHash('sha256')
  for (const path of paths) { try { hash.update(`${path}\0${lstatSync(path, { bigint: true }).ctimeNs}\0`) } catch { hash.update(`${path}\0gone\0`) } }
  return hash.digest('hex')
}

const sources = (dir, files) => { const top = git(dir, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''); return Object.keys(files).map(name => join(top, name)) }

/** Returns why nothing will be remembered, or null. */
export function begin(notePath, dir = packageDir) {
  const path = recordPath(dir)
  if (path === null) return 'this is not a Git checkout'
  rmSync(path, { force: true })
  const built = builtFiles(dir)
  if (built === null) return 'the build is missing or older than the sources, so this run tests old code'
  const files = snapshot(dir)
  if (files === null) return 'Git cannot list the files'
  writeFileSync(notePath, JSON.stringify({ version: 1, machine: machine(), files, built: writes(built), written: writes(sources(dir, files)) }))
  return null
}

/** Returns why the run is not remembered, or null. */
export function save(notePath, dir = packageDir) {
  const note = JSON.parse(readFileSync(notePath, 'utf-8'))
  const files = snapshot(dir)
  if (files === null || difference(note.files, files).length > 0) return 'files changed while it ran'
  const built = builtFiles(dir)
  if (built === null || writes(built) !== note.built) return 'the build changed while it ran'
  if (writes(sources(dir, files)) !== note.written) return 'a file was written while it ran'
  const path = recordPath(dir)
  const staging = `${path}.${process.pid}`
  try {
    writeFileSync(staging, JSON.stringify({ ...note, date: new Date().toISOString() }), { mode: 0o600 })
    renameSync(staging, path)
  } finally { rmSync(staging, { force: true }) }
  return null
}

/** The last record, or null when there is none to trust: unreadable, or made with another Node or kernel. */
export function readRecord(dir = packageDir) {
  try {
    const record = JSON.parse(readFileSync(recordPath(dir), 'utf-8'))
    const sound = record.version === 1 && record.machine === machine() && typeof record.date === 'string' && record.files !== null && typeof record.files === 'object' && Object.keys(record.files).length > 0
    return sound ? record : null
  } catch { return null }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, note] = process.argv.slice(2)
  if (!['begin', 'save'].includes(action) || !note) { console.error('usage: suite-record.mjs begin|save <file>'); process.exit(2) }
  const refusal = action === 'begin' ? begin(note) : save(note)
  if (refusal !== null) { console.error(`run-suite.sh: --changed will not build on this run: ${refusal}`); process.exit(1) }
  if (action === 'save') console.error('run-suite.sh: remembered this run; --changed now picks the tests for what changes from here')
}
