import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isMaskedName } from '@codekalakaars/vajra-sandbox'
import { isSecretProjectRel } from '../cli/learn.js'
import { describeValue } from '../guard/policy-error.js'
import { removeTree } from '../session/remove-tree.js'
import { DelegateError, covers, isHidden, safeComponent } from './ceiling.js'
import { git, storeCommit, type StoredFile } from './git.js'
import { readRegular } from './read-file.js'

// The helper's own copy of the project: the files of one commit it may read, and nothing else. What is left out is absent, not merely forbidden, and the copy's Git history starts at this one commit, so nothing left out can be recovered from it.

const MAX_FILES = 50_000
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const BATCH_BYTES = 32 * 1024 * 1024

export const BASE_REF = 'refs/vajra/base'

export interface Omitted {
  path: string
  why: 'hidden' | 'not-requested' | 'secret' | 'link' | 'submodule' | 'name'
}

export interface HelperCopy {
  // The project folder of the helper's session.
  work: string
  // Vajra's own record of what was put there, a bare repository the helper's session never gets.
  record: string
  commit: string
  omitted: readonly Omitted[]
}

interface TreeEntry { path: string; mode: string; oid: string; size: number }

async function listTree(project: string, commit: string): Promise<TreeEntry[]> {
  // Without --full-tree the listing is of the project folder, also when that is only part of the repository.
  const out = await git(project, ['ls-tree', '-r', '-l', '-z', commit], { maxBytes: 64 * 1024 * 1024 })
  const entries: TreeEntry[] = []
  for (const row of out.toString('utf-8').split('\0')) {
    if (row === '') continue
    const match = /^(\d{6}) \w+ ([0-9a-f]{40,64}) +(\d+|-)\t([^]*)$/.exec(row)
    if (match === null) throw new DelegateError('the commit\'s file list could not be read')
    entries.push({ mode: match[1] as string, oid: match[2] as string, size: match[3] === '-' ? 0 : Number(match[3]), path: match[4] as string })
  }
  return entries
}

async function readBlobs(project: string, entries: readonly TreeEntry[]): Promise<Buffer[]> {
  const total = entries.reduce((sum, entry) => sum + entry.size, 0)
  const out = await git(project, ['cat-file', '--batch'], { input: [entries.map(entry => `${entry.oid}\n`).join('')], maxBytes: total + entries.length * 200 + 1024 })
  const blobs: Buffer[] = []
  let at = 0
  for (const entry of entries) {
    const end = out.indexOf(0x0a, at)
    if (end < 0 || out.toString('latin1', at, end) !== `${entry.oid} blob ${entry.size}`) throw new DelegateError(`${describeValue(entry.path)} could not be read from the commit`)
    blobs.push(out.subarray(end + 1, end + 1 + entry.size))
    at = end + 1 + entry.size + 1
  }
  return blobs
}

function whyOmitted(entry: TreeEntry, hide: readonly string[]): Omitted['why'] | null {
  if (isHidden(hide, entry.path)) return 'hidden'
  if (entry.mode === '120000') return 'link'
  if (entry.mode === '160000') return 'submodule'
  if (isSecretProjectRel(entry.path) || isMaskedName(entry.path.split('/').at(-1) ?? '')) return 'secret'
  return null
}

function mustExist(entries: readonly TreeEntry[], wanted: readonly string[]): void {
  for (const path of wanted) {
    const found = entries.some(entry => path.endsWith('/') ? entry.path.startsWith(path) : entry.path === path && entry.mode.startsWith('100'))
    if (!found) throw new DelegateError(`${describeValue(path)} is not a ${path.endsWith('/') ? 'folder' : 'file'} in the last commit`)
  }
}

export async function lastCommit(project: string): Promise<string> {
  return (await git(project, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], { maxBytes: 1024 })).toString('utf-8').trim()
}

// The project's folder inside its repository, ending in /, or nothing when it is the top.
export async function projectPrefix(project: string): Promise<string> {
  return (await git(project, ['rev-parse', '--show-prefix'], { maxBytes: 16 * 1024 })).toString('utf-8').replace(/\n$/, '')
}

// `commit` is the one lastCommit gave when the request arrived, so what is copied is what was asked about even if the project has moved on.
// `dir` must not exist yet and must be outside anything a session can reach. It is removed again if any step fails.
export async function makeCopy(options: { project: string; commit: string; dir: string; read: readonly string[]; write: readonly string[]; hide: readonly string[] }): Promise<HelperCopy> {
  const { project, commit, dir, read, write, hide } = options
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new DelegateError('the commit to copy is not a full commit id')
  const tree = await listTree(project, commit)
  mustExist(tree, [...read, ...write])

  const omitted: Omitted[] = []
  const chosen: TreeEntry[] = []
  for (const entry of tree) {
    // A crafted tree can hold names such as "..", which must never reach the disk.
    const plain = entry.path.split('/').every(safeComponent)
    if (!plain) {
      omitted.push({ path: entry.path, why: 'name' })
      continue
    }
    const why = whyOmitted(entry, hide)
    if (why !== null) omitted.push({ path: entry.path, why })
    else if (read.some(have => covers(have, entry.path))) chosen.push(entry)
    else omitted.push({ path: entry.path, why: 'not-requested' })
  }
  if (chosen.length > MAX_FILES) throw new DelegateError(`the request covers ${chosen.length} files; the most a helper can be given is ${MAX_FILES}`)
  if (chosen.reduce((sum, entry) => sum + entry.size, 0) > MAX_TOTAL_BYTES) throw new DelegateError(`the request covers more than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB of files`)

  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
  mkdirSync(dir, { mode: 0o700 })
  try {
    const work = join(dir, 'work')
    const record = join(dir, 'record.git')
    mkdirSync(work, { mode: 0o700 })
    for (const folder of write) mkdirSync(join(work, folder), { recursive: true, mode: 0o700 })
    for (let start = 0; start < chosen.length;) {
      let end = start
      let bytes = 0
      while (end < chosen.length && (end === start || bytes + (chosen[end] as TreeEntry).size <= BATCH_BYTES)) bytes += (chosen[end++] as TreeEntry).size
      const batch = chosen.slice(start, end)
      const blobs = await readBlobs(project, batch)
      batch.forEach((entry, index) => putFile(work, entry, blobs[index] as Buffer))
      start = end
    }
    // An empty template: the machine's own template folder may hold hooks.
    await git(dir, ['init', '--quiet', '--bare', '--template=', record], { maxBytes: 4096 })
    await storeCommit(record, BASE_REF, walk(work))
    await git(dir, ['init', '--quiet', '--template=', '--initial-branch=main', work], { maxBytes: 4096 })
    await storeCommit(work, 'refs/heads/main', walk(work))
    await git(work, ['read-tree', 'HEAD'], { maxBytes: 4096 })
    return { work, record, commit, omitted }
  } catch (error) {
    removeTree(dir)
    throw error
  }
}

function putFile(work: string, entry: TreeEntry, bytes: Buffer): void {
  const target = join(work, entry.path)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    writeFileSync(fd, bytes)
    fchmodSync(fd, entry.mode === '100755' ? 0o700 : 0o600)
  } finally {
    closeSync(fd)
  }
}

function * walk(root: string, rel = ''): Generator<StoredFile> {
  for (const name of readdirSync(join(root, rel)).sort()) {
    if (rel === '' && name === '.git') continue
    const path = rel === '' ? name : `${rel}/${name}`
    if (lstatSync(join(root, path)).isDirectory()) yield * walk(root, path)
    else yield { path, ...readRegular(join(root, path)) }
  }
}
