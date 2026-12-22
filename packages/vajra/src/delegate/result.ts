import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describeValue } from '../guard/policy-error.js'
import { DelegateError, covers, isHidden, safeComponent } from './ceiling.js'
import { BASE_REF, type HelperCopy } from './copy.js'
import { TooLarge, git, storeCommit, type StoredFile } from './git.js'
import { readRegular } from './read-file.js'

// What the helper changed, as a patch for the developer to apply. The helper controlled every name and byte in its writable folders, so Git is never run on them: Vajra reads the files itself and gives Git only their contents, in a repository the helper never had.

export const MAX_PATCH_BYTES = 5 * 1024 * 1024
const MAX_FILES = 50_000
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_DEPTH = 100
const MAX_PATH = 1024
const RESULT_REF = 'refs/vajra/result'

// The helper's work cannot be handed on; the message says which path and why.
export class ResultRefused extends DelegateError {}

export interface Change {
  path: string
  kind: 'added' | 'changed' | 'deleted'
  // Can be run now and could not before.
  newlyExecutable: boolean
  // A tool, an editor, a coding agent or CI may act on this file later without being asked.
  runsLater: boolean
}

export interface HelperResult {
  patch: Buffer
  changes: readonly Change[]
}

const RUNS_LATER_NAMES = new Set([
  'package.json', '.npmrc', '.pnpmfile.cjs', 'makefile', 'gnumakefile', 'justfile', 'build.rs', 'setup.py', 'conftest.py', '.envrc',
  '.gitlab-ci.yml', 'jenkinsfile', '.pre-commit-config.yaml', '.gitattributes', '.gitmodules', 'dockerfile', 'agents.md', 'claude.md', '.mcp.json', 'opencode.json',
])
const RUNS_LATER_FOLDERS = new Set(['.github', '.circleci', '.husky', '.vscode', '.idea', '.devcontainer', '.cargo', '.claude', '.codex', '.opencode'])

// A help for the reader, not a check: a file that is not named here can still be run by something.
export function runsLater(path: string): boolean {
  const parts = path.toLowerCase().split('/')
  return RUNS_LATER_NAMES.has(parts.at(-1) as string) || parts.slice(0, -1).some(part => RUNS_LATER_FOLDERS.has(part))
}

// Call this only when every process of the helper's session has ended.
export async function collectResult(copy: HelperCopy, options: { write: readonly string[]; hide: readonly string[]; maxPatchBytes?: number }): Promise<HelperResult> {
  const { record, work } = copy
  await storeCommit(record, RESULT_REF, readWork(work))
  const raw = (await git(record, ['diff-tree', '-r', '-z', '--raw', '--no-renames', BASE_REF, RESULT_REF], { maxBytes: 64 * 1024 * 1024 })).toString('utf-8').split('\0')
  const changes: Change[] = []
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [before, after, , , status] = (raw[index] as string).slice(1).split(' ')
    const path = raw[index + 1] as string
    changes.push({
      path,
      kind: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'changed',
      newlyExecutable: after === '100755' && before !== '100755',
      runsLater: runsLater(path),
    })
  }
  // Looked up by name, never compared pair by pair: the helper chooses how many files there are, and this process serves the session meanwhile.
  const absent = new Set(copy.omitted.map(entry => entry.path))
  const aboveAbsent = new Set(copy.omitted.flatMap(entry => foldersAbove(entry.path)))
  for (const { path } of changes) {
    if (!options.write.some(have => covers(have, path))) refuse(path, 'was changed, and is outside what the helper may write')
    if (isHidden(options.hide, path)) refuse(path, 'was made where a hidden path is')
    // The helper was not given this file, so what it made there was made without knowing it, and would not apply.
    if (absent.has(path) || aboveAbsent.has(path) || foldersAbove(path).some(folder => absent.has(folder))) refuse(path, 'was made where the project has something the helper was not given')
  }
  const limit = options.maxPatchBytes ?? MAX_PATCH_BYTES
  try {
    const patch = await git(record, ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', BASE_REF, RESULT_REF], { maxBytes: limit })
    return { patch, changes }
  } catch (error) {
    if (error instanceof TooLarge) throw new ResultRefused(`the patch is larger than ${limit} bytes`)
    throw error
  }
}

function foldersAbove(path: string): string[] {
  const parts = path.split('/')
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

function refuse(path: string, why: string): never {
  throw new ResultRefused(`${describeValue(path)} ${why}`)
}

function * readWork(work: string): Generator<StoredFile> {
  let files = 0
  let bytes = 0
  function * folder(rel: string, depth: number): Generator<StoredFile> {
    for (const name of names(join(work, rel), rel)) {
      // Vajra made this one, and no writable folder can hold it.
      if (rel === '' && name === '.git') continue
      const path = rel === '' ? name : `${rel}/${name}`
      if (name.toLowerCase() === '.git') refuse(path, 'is a Git folder or file the helper made')
      if (!safeComponent(name) || path.length > MAX_PATH || depth > MAX_DEPTH) refuse(path, 'has a name or depth that cannot be handed on safely')
      let info
      try { info = lstatSync(join(work, path)) } catch { refuse(path, 'could not be read') }
      if (info.isSymbolicLink()) refuse(path, 'is a link')
      if (info.isDirectory()) {
        yield * folder(path, depth + 1)
        continue
      }
      if (!info.isFile()) refuse(path, 'is not a plain file')
      if (++files > MAX_FILES) throw new ResultRefused(`the helper left more than ${MAX_FILES} files`)
      let file
      try {
        file = readRegular(join(work, path), MAX_TOTAL_BYTES - bytes)
      } catch (error) {
        refuse(path, error instanceof DelegateError ? error.message : 'could not be read')
      }
      bytes += file.bytes.length
      yield { path, ...file }
    }
  }
  yield * folder('', 0)
}

function names(path: string, rel: string): string[] {
  try {
    return readdirSync(path).sort()
  } catch {
    return refuse(rel, 'could not be read')
  }
}
