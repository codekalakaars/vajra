import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { DelegateError } from './ceiling.js'

const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/local/bin']

function insideAny(path: string, folders: readonly string[]): boolean {
  return folders.some(folder => path === folder || path.startsWith(`${folder}/`))
}

const real = (path: string): string => { try { return realpathSync(path) } catch { return path } }

// The folders where a `git` to run may be. This Git runs outside the sandbox, so one the agent could have put on PATH, in the project or a folder it can write, is never used: the system's own come first, then the rest of PATH without those folders.
export function gitFolders(pathValue: string, avoid: readonly string[]): string[] {
  const kept = avoid.map(real)
  return [...new Set([...SYSTEM_DIRS, ...pathValue.split(delimiter)])].filter(dir => {
    if (!isAbsolute(dir) || insideAny(real(dir), kept)) return false
    const file = join(dir, 'git')
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile() && !insideAny(real(file), kept)
    } catch {
      return false
    }
  })
}

// One session a process, and its folders are known before the first call.
let avoided: readonly string[] = []
export function keepGitOutOf(folders: readonly string[]): void {
  avoided = folders
}

// Git run by Vajra itself, outside the sandbox, for a delegation. The environment is built from nothing: no user or system configuration (which can name commands), no inherited GIT_ variable, no replaced objects, and no fetching of missing objects over any protocol (which could run an ssh command).
function gitEnv(folders: readonly string[]): NodeJS.ProcessEnv {
  return {
    PATH: [...new Set([...folders, ...SYSTEM_DIRS])].join(delimiter),
    HOME: '/nonexistent',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
  }
}

const TIMEOUT_MS = 120_000

// Asynchronous on purpose: the process that runs this also serves the session's network proxy.
export function git(cwd: string, args: readonly string[], options: { input?: Iterable<Buffer | string>; maxBytes: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const folders = gitFolders(process.env.PATH ?? '', [cwd, ...avoided])
    if (folders.length === 0) return reject(new DelegateError('git was not found in a system folder, or in a PATH folder the agent cannot write'))
    const child = spawn(join(folders[0] as string, 'git'), ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, env: gitEnv(folders), stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    let size = 0
    let errors = ''
    let failure: unknown = null
    const stop = (error: unknown): void => {
      failure ??= error
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => stop(new DelegateError(`git ${args[0]} took too long`)), TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > options.maxBytes) return stop(new TooLarge(`git ${args[0]} gave more than ${options.maxBytes} bytes`))
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { if (errors.length < 4096) errors += chunk.toString('utf-8') })
    child.on('error', error => { clearTimeout(timer); reject(new DelegateError(`git could not run: ${error.message}`)) })
    child.on('close', code => {
      clearTimeout(timer)
      if (failure !== null) return reject(failure)
      if (code !== 0) return reject(new DelegateError(`git ${args[0]} failed: ${errors.trim().slice(0, 1000)}`))
      resolve(Buffer.concat(out))
    })
    // Git closing its input early is reported by its exit status.
    child.stdin.on('error', () => {})
    let resume = (): void => {}
    child.stdin.on('drain', () => resume())
    child.stdin.on('close', () => resume())
    void (async () => {
      for (const part of options.input ?? []) {
        if (child.stdin.destroyed) return
        if (!child.stdin.write(part)) await new Promise<void>(done => { resume = done })
      }
      child.stdin.end()
    })().catch(stop)
  })
}

export class TooLarge extends DelegateError {}

export interface StoredFile {
  path: string
  executable: boolean
  bytes: Buffer
}

// Paths given here hold no control characters (safeComponent), so only the quote and the backslash need escaping.
function quoted(path: string): string {
  return `"${path.replace(/[\\"]/g, '\\$&')}"`
}

// Stores files as one commit with no parent, straight from their bytes. Git never sees a working folder, so no attribute, filter or nested repository in one can have any effect.
export async function storeCommit(repo: string, ref: string, files: Iterable<StoredFile>): Promise<void> {
  function * stream(): Generator<Buffer | string> {
    yield `commit ${ref}\ncommitter Vajra <vajra@localhost> 0 +0000\ndata 5\nstart\ndeleteall\n`
    for (const file of files) {
      yield `M ${file.executable ? '100755' : '100644'} inline ${quoted(file.path)}\ndata ${file.bytes.length}\n`
      yield file.bytes
      yield '\n'
    }
    yield 'done\n'
  }
  await git(repo, ['fast-import', '--quiet', '--done', '--force'], { input: stream(), maxBytes: 1024 * 1024 })
}
