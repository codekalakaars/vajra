import { Command } from 'commander'
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse as parsePath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomFillSync } from 'node:crypto'
import { AGENTS } from '../guard/agents.js'
import { briefSafe } from './display.js'
import { usageError } from './session-program.js'

/**
 * `vajra wrappers`: small scripts T3 Code can use as a provider's binary path,
 * so every agent T3 starts for a thread runs confined to that thread's
 * worktree. This command only ever creates, checks and removes files under
 * its own --dir; it never reads or changes any T3 settings file.
 *
 * The wrapper is the shape measured in docs/t3-antigravity.md section 6 and
 * docs/t3-integration.md section 6: `--headless` keeps stdout pure and
 * disables the restart loop (a restart would relaunch the agent with the
 * wrong arguments), and `--no-notice` keeps the agent's argv exactly as T3
 * passed it.
 */

export const WRAPPER_MARKER = '# vajra-wrapper v1'

const WRAPPER_SHEBANG = '#!/bin/sh'

export interface WrapperAgentDef {
  /** Directory under --dir, and the --agent value baked into the script. */
  id: string
  /** File name T3 expects the executable to have. */
  exeName: string
  /** Name looked up on PATH at install time. */
  binaryName: string
  /** Display name for the T3 settings step. */
  display: string
  /** T3 settings step, e.g. "Settings → Providers → Claude → Binary path". */
  settingsStep: string
}

/**
 * The agents a wrapper can confine per thread, because T3 starts one process
 * per thread with its working directory in the thread's worktree.
 * Antigravity's executable must be named exactly `agy`: T3 rejects a custom
 * Antigravity binary path whose basename is not `agy`/`antigravity`.
 */
export const WRAPPER_AGENTS: readonly WrapperAgentDef[] = [
  { id: 'claude', exeName: 'claude', binaryName: 'claude', display: 'Claude', settingsStep: 'Settings → Providers → Claude → Binary path' },
  { id: 'antigravity', exeName: 'agy', binaryName: 'agy', display: 'Antigravity', settingsStep: 'Settings → Antigravity → Binary path' },
]

/**
 * Why Codex and OpenCode get no wrapper, in the words of
 * docs/t3-integration.md: T3 runs one shared server per provider instance in
 * its own working directory and hands the thread's directory to it later, so
 * a sandbox built around the server process is the wrong project for every
 * thread. Generating a wrapper anyway would look confined and not be.
 */
export const REFUSED_WRAPPER_AGENTS: Readonly<Record<string, string>> = {
  codex:
    'Codex is not confined by a wrapper. T3 Code runs one shared Codex app-server per provider instance, started in the T3 server\'s own working directory, and gives threads their directories later over JSON-RPC. A sandbox around that shared server would be built around the wrong project for every thread, so no misleading wrapper is generated for it.',
  opencode:
    'OpenCode is not confined by a wrapper. T3 Code runs one shared OpenCode server per provider instance (`opencode serve`), started in the T3 server\'s own working directory, and creates sessions with the thread\'s directory later over HTTP. A sandbox around that shared server would be built around the wrong project for every thread, so no misleading wrapper is generated for it.',
}

/**
 * Whether this build knows `--agent antigravity`. Feature-detected against
 * the profiles in guard/agents.ts, so `wrappers install --agent antigravity`
 * starts working by itself when the Antigravity profile lands, and refuses
 * cleanly before that: without the profile a session cannot start in the
 * sandbox (docs/t3-antigravity.md section 6.1), so a wrapper would be a lie.
 */
export function antigravityAvailable(agents: readonly { name: string; commands?: readonly string[] }[] = AGENTS): boolean {
  return agents.some(agent => agent.name === 'antigravity' || (agent.commands?.includes('agy') ?? false))
}

/** The default wrapper directory: $XDG_DATA_HOME/vajra/wrappers, else ~/.local/share/vajra/wrappers. */
export function defaultWrappersDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env.XDG_DATA_HOME
  // A relative XDG_DATA_HOME is ignored by the XDG rules; resolving it against
  // whatever directory the command happens to run in would scatter wrappers.
  if (xdg && xdg.startsWith('/')) return join(xdg, 'vajra', 'wrappers')
  const home = env.HOME && env.HOME.startsWith('/') ? env.HOME : homedir()
  return join(home, '.local', 'share', 'vajra', 'wrappers')
}

/** The wrapper directory for one command: --dir made absolute, else the default. */
export function resolveWrappersDir(dir: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env, cwd: string = process.cwd()): string {
  return dir === undefined ? defaultWrappersDir(env) : resolve(cwd, dir)
}

/**
 * Quote one path for POSIX sh inside double quotes. Escaping `\`, `"`, `$`
 * and the backtick is enough to make the path inert in double quotes: spaces,
 * single quotes and anything else stay literal, and a `$` or backtick in a
 * directory name can never start a substitution when T3 execs the wrapper.
 */
export function shellQuote(value: string): string {
  return `"${value.replace(/(["$`\\])/g, '\\$1')}"`
}

/** Whether this file content carries the Vajra wrapper marker line. */
export function hasWrapperMarker(content: string): boolean {
  return content.split(/\r?\n/).some(line => line.trim() === WRAPPER_MARKER)
}

/** The first bytes of a file, for marker checks; a wrapper script is small. */
function readHead(path: string, limit = 65536): string {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const read = readSync(fd, buffer, 0, limit, 0)
    return buffer.subarray(0, read).toString('utf-8')
  } finally {
    closeSync(fd)
  }
}

function hasMarkerAt(path: string): boolean {
  try {
    return hasWrapperMarker(readHead(path))
  } catch {
    return false
  }
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isFile() && (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** A path with symlinks resolved where possible, so comparisons are not fooled by a linked directory. */
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Split a PATH-shaped string into candidate directories. An empty entry
 * means the current directory, as in POSIX PATH handling.
 */
function pathDirs(pathEnv: string, cwd: string): string[] {
  if (pathEnv === '') return []
  return pathEnv.split(':').map(entry => (entry === '' ? cwd : resolve(cwd, entry)))
}

/**
 * Find the real agent binary on PATH at install time.
 *
 * Any directory this command generated under --dir is skipped: a wrapper
 * that called itself would recurse forever, and --dir is commonly put on
 * PATH (or its parent is) when T3 software is trimmed down. A candidate
 * carrying the wrapper marker is skipped wherever it sits, for the same
 * reason. The path returned is the PATH entry itself, absolute but not
 * symlink-resolved, so a versioned symlink such as ~/.local/bin/claude
 * keeps pointing at the installed version when the agent updates.
 */
export function findRealBinary(
  binaryName: string,
  wrappersDir: string,
  targetPath: string,
  pathEnv: string = process.env.PATH ?? '',
  cwd: string = process.cwd(),
): string | null {
  const wrapperRoot = canonical(resolve(cwd, wrappersDir))
  const targetDir = canonical(dirname(resolve(cwd, targetPath)))
  for (const dir of pathDirs(pathEnv, cwd)) {
    const candidate = join(dir, binaryName)
    const candidateDir = canonical(dir)
    // Skip the wrapper's own directory, the wrappers root, and any generated
    // agent directory directly under the root.
    if (candidateDir === targetDir) continue
    if (candidateDir === wrapperRoot) continue
    if (dirname(candidateDir) === wrapperRoot) continue
    if (canonical(candidate) === canonical(resolve(cwd, targetPath))) continue
    if (!isExecutableFile(candidate)) continue
    if (hasMarkerAt(candidate)) continue
    return candidate
  }
  return null
}

/**
 * The `vajra` launcher a generated wrapper should exec, as command tokens.
 *
 * Preference order, so the wrapper runs this build when it can be found:
 * 1. how this process was itself started (`process.argv[1]`, realpath),
 *    when that is an executable launcher rather than the dist entry point;
 * 2. a `vajra` on PATH (the `command -v vajra` lookup install-global.sh
 *    uses) whose launcher text names this build's dist/cli/index.js;
 * 3. the first `vajra` on PATH that looks like a Vajra launcher;
 * 4. this build's entry point run with this node, which also works when
 *    there is no launcher on PATH at all (running from a checkout build).
 */
export function resolveVajraLauncher(
  pathEnv: string = process.env.PATH ?? '',
  cwd: string = process.cwd(),
  argv1: string | undefined = process.argv[1],
  execPath: string = process.execPath,
): string[] {
  const thisIndex = canonical(join(dirname(fileURLToPath(import.meta.url)), 'index.js'))
  const startedAs = argv1 === undefined || argv1 === '' ? null : canonical(resolve(cwd, argv1))
  // An npm-installed `vajra` is a symlink (in .bin, or <prefix>/bin for a
  // global install) straight to this build's dist/cli/index.js, so the
  // canonical path above ends in index.js and the check below skips it.
  // The un-resolved argv[1] still names that symlink, and exec'ing it runs
  // this build through its shebang — the stable, install-location-relative
  // handle a generated wrapper wants, wherever the package was installed.
  const startedRaw = argv1 === undefined || argv1 === '' ? null : resolve(cwd, argv1)
  if (startedRaw !== null && basename(startedRaw) === 'vajra' && isExecutableFile(startedRaw)) {
    return [startedRaw]
  }
  if (startedAs !== null && basename(startedAs) !== 'index.js' && isExecutableFile(startedAs)) {
    return [startedAs]
  }

  const candidates: { path: string; text: string }[] = []
  for (const dir of pathDirs(pathEnv, cwd)) {
    const candidate = join(dir, 'vajra')
    if (!isExecutableFile(candidate)) continue
    // Same npm shape reached through PATH instead of argv[1]: a `vajra`
    // whose real path is this build's entry point is this build, however
    // its entry text reads (the entry point never names itself).
    if (canonical(candidate) === thisIndex) return [candidate]
    let text = ''
    try {
      const stat = statSync(candidate)
      if (stat.size <= 262144) text = readFileSync(candidate, 'utf-8')
    } catch { /* an unreadable candidate simply does not match below */ }
    candidates.push({ path: candidate, text })
    if (candidate === startedAs) continue
    // A launcher made by scripts/install-global.sh execs node on this
    // build's index.js; any script naming that same file is this build too.
    if (text.includes(thisIndex)) return [candidate]
    for (const match of text.matchAll(/exec\s+node\s+"([^"]+)"/g)) {
      if (canonical(resolve(cwd, match[1])) === thisIndex) return [candidate]
    }
  }
  for (const candidate of candidates) {
    if (candidate.text.includes('# vajra-launcher') || candidate.text.includes('dist/cli/index.js') || candidate.text.includes('/dist/cli/index.js')) {
      return [candidate.path]
    }
  }
  void startedAs
  return [execPath, thisIndex]
}

/** The wrapper script for one agent. The shebang must be the first line to exec; the marker is the first comment after it. */
export function wrapperScriptContent(launcherTokens: readonly string[], def: WrapperAgentDef, realBinary: string): string {
  const launcher = launcherTokens.map(shellQuote).join(' ')
  return `${WRAPPER_SHEBANG}\n${WRAPPER_MARKER}\nexec ${launcher} run --headless --no-notice --allow-parent-loopback --agent ${def.id} -- ${shellQuote(realBinary)} "$@"\n`
}

export interface ParsedWrapper {
  /** Tokens before `run`: the launcher (one path, or node + index.js). */
  launcherTokens: string[]
  agent: string | null
  realBinary: string
  /** Every token after `run`, so check can require the exact confined form install writes. */
  rest: string[]
}

/** Tokenize the exec line of a generated wrapper, honouring sh quoting. */
function tokenizeExec(content: string): string[] | null {
  const match = /(^|\n)[ \t]*exec[ \t]+/.exec(content)
  if (!match) return null
  let i = match.index + match[0].length
  const tokens: string[] = []
  let current = ''
  let started = false
  const push = (): void => {
    if (!started) return
    tokens.push(current)
    current = ''
    started = false
  }
  while (i < content.length) {
    const ch = content[i]
    if (ch === '\n' || ch === ';') break
    if (ch === ' ' || ch === '\t' || ch === '\r') { push(); i += 1; continue }
    if (ch === '#') break
    if (ch === "'") {
      started = true
      i += 1
      while (i < content.length && content[i] !== "'") { current += content[i]; i += 1 }
      if (i >= content.length) return null
      i += 1
      continue
    }
    if (ch === '"') {
      started = true
      i += 1
      let closed = false
      while (i < content.length) {
        const c = content[i]
        if (c === '"') { closed = true; i += 1; break }
        if (c === '\\' && i + 1 < content.length && '"$`\\'.includes(content[i + 1])) { current += content[i + 1]; i += 2; continue }
        if (c === '\\' && content[i + 1] === '\n') { i += 2; continue }
        current += c
        i += 1
      }
      if (!closed) return null
      continue
    }
    if (ch === '\\') {
      started = true
      if (i + 1 >= content.length) return null
      if (content[i + 1] !== '\n') current += content[i + 1]
      i += 2
      continue
    }
    started = true
    current += ch
    i += 1
  }
  push()
  return tokens
}

/**
 * Read back the launcher, agent and real binary embedded in a wrapper.
 * `check` relies on this to confirm the embedded paths still exist and to
 * run the real binary's --version for comparison.
 */
export function parseWrapper(content: string): ParsedWrapper | null {
  const tokens = tokenizeExec(content)
  if (!tokens || tokens.length < 4) return null
  const runIndex = tokens.indexOf('run')
  if (runIndex <= 0) return null
  const rest = tokens.slice(runIndex + 1)
  const agentIndex = rest.indexOf('--agent')
  const agent = agentIndex >= 0 && rest[agentIndex + 1] !== undefined ? rest[agentIndex + 1] : null
  const separator = rest.indexOf('--')
  if (separator < 0 || rest[separator + 1] === undefined) return null
  return { launcherTokens: tokens.slice(0, runIndex), agent, realBinary: rest[separator + 1], rest }
}

/** Whether a path exists at all (dangling symlinks count as not existing for check's purposes is wrong: they exist as links). */
function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function randomSuffix(): string {
  const bytes = Buffer.alloc(6)
  randomFillSync(bytes)
  return bytes.toString('hex')
}

/**
 * Write a wrapper atomically: a temp file in the same directory, made
 * executable, then renamed over the target. A reader never sees a half
 * written script, and the rename replaces the file itself rather than
 * following anything at the target path.
 */
function writeWrapperAtomic(target: string, content: string): void {
  const dir = dirname(target)
  mkdirSync(dir, { recursive: true })
  let tmp = ''
  let fd = -1
  for (let attempt = 0; attempt < 20 && fd < 0; attempt += 1) {
    tmp = join(dir, `.${basename(target)}.tmp-${process.pid}-${randomSuffix()}`)
    try {
      fd = openSync(tmp, 'wx', 0o755)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  if (fd < 0) throw new Error(`could not create a temporary file in ${dir}`)
  try {
    writeSync(fd, content)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    try { unlinkSync(tmp) } catch { /* already gone */ }
    throw error
  }
  closeSync(fd)
  chmodSync(tmp, 0o755)
  renameSync(tmp, target)
}

interface DiscoveredWrapper {
  path: string
  hint: string
}

/** Files at <dir> and <dir>/<entry>/, the only depths this command creates. */
function scanDepthTwo(dir: string): DiscoveredWrapper[] {
  if (!pathExists(dir)) return []
  const found: DiscoveredWrapper[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir).sort()
  } catch {
    return []
  }
  for (const entry of entries) {
    const full = join(dir, entry)
    let stat
    try {
      stat = lstatSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      let subEntries: string[] = []
      try {
        subEntries = readdirSync(full).sort()
      } catch {
        continue
      }
      for (const sub of subEntries) {
        const subPath = join(full, sub)
        try {
          if (!lstatSync(subPath).isDirectory()) found.push({ path: subPath, hint: entry })
        } catch { /* raced away */ }
      }
    } else {
      found.push({ path: full, hint: basename(full) })
    }
  }
  return found
}

/** The wrappers `check` should judge: the known install paths, plus any marked file it generated at either depth. */
function discoverForCheck(dir: string): DiscoveredWrapper[] {
  const byPath = new Map<string, DiscoveredWrapper>()
  for (const def of WRAPPER_AGENTS) {
    const path = join(dir, def.id, def.exeName)
    if (pathExists(path)) byPath.set(path, { path, hint: def.id })
  }
  for (const candidate of scanDepthTwo(dir)) {
    if (byPath.has(candidate.path)) continue
    try {
      if (lstatSync(candidate.path).isFile() && hasMarkerAt(candidate.path)) byPath.set(candidate.path, candidate)
    } catch { /* raced away */ }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/** The T3 steps printed by `print` and after `install`. Paths only; no T3 file is read or written. */
export function wrapperPrintLines(dir: string): string[] {
  const antigravityNote = antigravityAvailable()
    ? ''
    : ' (not yet: the Antigravity profile is not available in this build, so this wrapper cannot be installed yet)'
  return [
    '',
    'To use these wrappers in T3 Code:',
    `  Claude: ${WRAPPER_AGENTS[0].settingsStep} = ${join(dir, WRAPPER_AGENTS[0].id, WRAPPER_AGENTS[0].exeName)}`,
    `  Antigravity: ${WRAPPER_AGENTS[1].settingsStep} = ${join(dir, WRAPPER_AGENTS[1].id, WRAPPER_AGENTS[1].exeName)}${antigravityNote}`,
    '  Then start a NEW thread for each provider you change; existing sessions keep the old process.',
    '',
    'Good to know:',
    '  - Codex and OpenCode are not confined by this. T3 Code runs one shared Codex app-server and one shared OpenCode serve process per provider instance in its own working directory, and gives threads their directories later over RPC/HTTP, so a wrapper cannot confine them per thread.',
    '  - The project is the thread\'s worktree: a wrapped Claude or Antigravity process starts in the thread worktree, which is the directory Vajra confines it to.',
    '  - For a project with no .vajra.json, the balanced default applies in memory and nothing is written; the headless status line goes to stderr, so stdout stays the agent\'s own output.',
    '  `vajra wrappers` only creates files under its --dir. It does not read or change T3 Code\'s settings; set the binary paths above yourself.',
  ]
}

function printLines(lines: readonly string[]): void {
  for (const line of lines) console.log(line)
}

function errLine(message: string): void {
  process.stderr.write(`vajra: wrappers: ${briefSafe(message, 1000)}\n`)
}

/** The `--dir` to act on, or null after refusing it. An empty value is a usage error (125):
 * `resolve(cwd, '')` would silently make the current directory the wrapper directory. */
function dirOption(raw: string | undefined): string | null {
  if (raw === '') {
    process.stderr.write('vajra: wrappers: --dir needs a directory path, not an empty string\n')
    process.exitCode = 125
    return null
  }
  return resolveWrappersDir(raw)
}

/** True (after refusing at 1) when an existing `--dir` is not a directory, so install/check/
 * remove name that instead of a raw ENOTDIR from a mkdir underneath it. */
function refuseFileDir(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) {
      errLine(`--dir ${dir}: not a directory; choose a directory, or omit --dir for the default directory`)
      process.exitCode = 1
      return true
    }
  } catch { /* absent: the callers already handle a missing directory */ }
  return false
}

interface InstallOptions { dir?: string; agent?: string[]; force?: boolean }
interface DirOptions { dir?: string }

interface PlannedWrapper { def: WrapperAgentDef; target: string; realBinary: string }

function runInstall(options: InstallOptions): void {
  const dir = dirOption(options.dir)
  if (dir === null || refuseFileDir(dir)) return
  // With no --agent, every supported agent that is installed gets a wrapper; naming one asks for exactly it.
  const explicit = options.agent !== undefined && options.agent.length > 0
  const requested = [...new Set(explicit ? options.agent : WRAPPER_AGENTS.filter(candidate => candidate.id !== 'antigravity' || antigravityAvailable()).map(candidate => candidate.id))]
  const problems: string[] = []
  // A name that is no agent at all is a usage error (125); a known agent a wrapper cannot
  // serve (codex, opencode, an unavailable profile) stays the documented refusal (1).
  let sawUnknownAgent = false
  const defs: WrapperAgentDef[] = []
  for (const name of requested) {
    const refused = REFUSED_WRAPPER_AGENTS[name]
    if (refused !== undefined) {
      problems.push(refused)
      continue
    }
    const def = WRAPPER_AGENTS.find(candidate => candidate.id === name)
    if (def === undefined) {
      sawUnknownAgent = true
      problems.push(`unknown agent '${name}' (expected ${WRAPPER_AGENTS.map(candidate => candidate.id).join(' or ')}, or agy for antigravity)`)
      continue
    }
    if (def.id === 'antigravity' && !antigravityAvailable()) {
      problems.push('the Antigravity profile is not available in this build, so no Antigravity wrapper is generated. It needs a Vajra antigravity profile (granting the profile directory T3 passes as GEMINI_HOME and its launch environment) before a session can start in the sandbox; see docs/t3-antigravity.md section 6.1.')
      continue
    }
    defs.push(def)
  }
  if (problems.length > 0) {
    for (const problem of problems) errLine(problem)
    process.exitCode = sawUnknownAgent ? 125 : 1
    return
  }

  // Resolve every real binary and check every target before writing
  // anything, so a failed install leaves no half-installed set behind.
  const planned: PlannedWrapper[] = []
  for (const def of defs) {
    const target = join(dir, def.id, def.exeName)
    const realBinary = findRealBinary(def.binaryName, dir, target)
    if (realBinary === null && !explicit) {
      console.log(`vajra wrappers: skipped ${def.display}: '${def.binaryName}' is not on PATH.`)
      continue
    }
    if (realBinary === null) {
      problems.push(`could not find '${def.binaryName}' on PATH, so no ${def.display} wrapper was written. Install ${def.binaryName}, or put a directory containing it on PATH, and run this again.`)
      continue
    }
    planned.push({ def, target, realBinary })
  }
  if (planned.length === 0 && problems.length === 0) problems.push(`found none of ${defs.map(def => `'${def.binaryName}'`).join(', ')} on PATH, so no wrapper was written. Install an agent, or put its directory on PATH, and run this again.`)
  for (const item of planned) {
    let stat
    try {
      stat = lstatSync(item.target)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) {
      problems.push(`refusing to write ${item.target}: it is a symbolic link. A wrapper is never written through or over a link; remove the link yourself, or choose a different --dir.`)
      continue
    }
    if (!stat.isFile()) {
      problems.push(`refusing to write ${item.target}: it exists and is not a regular file.`)
      continue
    }
    if (!options.force && !hasMarkerAt(item.target)) {
      problems.push(`refusing to overwrite ${item.target}: it exists and is not a Vajra wrapper (no '${WRAPPER_MARKER}' marker line). Remove it yourself, or run with --force to replace it.`)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) errLine(problem)
    process.exitCode = 1
    return
  }

  const launcherTokens = resolveVajraLauncher()
  try {
    for (const item of planned) {
      writeWrapperAtomic(item.target, wrapperScriptContent(launcherTokens, item.def, item.realBinary))
    }
  } catch (error) {
    errLine(`could not write wrappers under ${dir}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  for (const item of planned) {
    console.log(`vajra wrappers: installed ${item.def.display} wrapper at ${item.target}`)
    console.log(`  vajra launcher: ${launcherTokens.join(' ')}`)
    console.log(`  real ${item.def.binaryName}: ${item.realBinary}`)
  }
  printLines(wrapperPrintLines(dir))
}

interface VersionProbe {
  status: number | null
  stdout: Buffer
  stderr: string
  error: string | null
}

function runVersionProbe(command: string, cwd: string): VersionProbe {
  const result = spawnSync(command, ['--version'], { cwd, input: '', timeout: 20_000, maxBuffer: 10 * 1024 * 1024 })
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '')
  const stderr = result.stderr === undefined ? '' : Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf-8') : String(result.stderr)
  let error: string | null = null
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    error = code === 'ETIMEDOUT'
      ? `${command} did not answer --version within 20 seconds`
      : `${command} could not be run: ${result.error.message}`
  }
  return { status: result.status, stdout, stderr, error }
}

function reportStderr(stderr: string): void {
  const lines = stderr.replace(/\n$/, '').split('\n').filter(line => line !== '')
  for (const line of lines.slice(0, 10)) console.log(`  stderr: ${line}`)
  if (lines.length > 10) console.log(`  stderr: ... (${lines.length - 10} more lines)`)
}

function runCheck(options: DirOptions): void {
  const dir = dirOption(options.dir)
  if (dir === null || refuseFileDir(dir)) return
  const wrappers = discoverForCheck(dir)
  if (wrappers.length === 0) {
    errLine(`no wrappers found in ${dir}. Run 'vajra wrappers install' first.`)
    process.exitCode = 1
    return
  }
  // The version probes run in a scratch directory, not the caller's: the
  // wrapper's project is its working directory, and a caller standing in
  // $HOME (a refused project) or in an unrelated project would otherwise
  // make a fine wrapper look broken. --version output must not depend on
  // the project, and the scratch project gets the balanced default.
  const scratch = join(tmpdir(), `vajra-wrappers-check-${process.pid}-${randomSuffix()}`)
  mkdirSync(scratch, { recursive: true })
  // The launcher this build resolves right now. A wrapper whose embedded
  // launcher is anything else was not written by this build (or Vajra has
  // moved since install), and comparing --version output against the
  // wrapper's own embedded binary would happily agree with a spoof.
  const expectedLauncher = resolveVajraLauncher()
  let failures = 0
  try {
    for (const wrapper of wrappers) {
      const reasons: string[] = []
      let stat
      try {
        stat = lstatSync(wrapper.path)
      } catch {
        reasons.push('the wrapper no longer exists')
        stat = null
      }
      let parsed: ParsedWrapper | null = null
      if (stat !== null) {
        if (stat.isSymbolicLink()) reasons.push('the wrapper is a symbolic link, not a generated regular file')
        if (!stat.isFile()) reasons.push('the wrapper is not a regular file')
        else if ((stat.mode & 0o111) === 0) reasons.push('the wrapper is not executable')
        if (stat.isFile()) {
          const content = readHead(wrapper.path)
          if (!hasWrapperMarker(content)) reasons.push(`the wrapper has no '${WRAPPER_MARKER}' marker line`)
          parsed = parseWrapper(content)
          if (parsed === null) reasons.push('could not read the launcher and real binary paths embedded in the wrapper')
        }
      }
      let realBinary = ''
      if (parsed !== null) {
        realBinary = parsed.realBinary
        for (const embedded of [...parsed.launcherTokens, parsed.realBinary]) {
          if (!parsePath(embedded).root || !pathExists(embedded)) {
            reasons.push(`embedded path does not exist: ${embedded}`)
          }
        }
        // A generated wrapper always embeds the binary it resolved by the
        // agent's own name; a different name means the wrapper was retargeted
        // at some other program, whose version output proves nothing about
        // the agent T3 would actually start.
        const def = WRAPPER_AGENTS.find(candidate => candidate.id === wrapper.hint)
        const namedAgent = WRAPPER_AGENTS.find(candidate => candidate.id === parsed.agent)
        const checkDef = def ?? namedAgent
        if (checkDef !== undefined && basename(parsed.realBinary) !== checkDef.binaryName) {
          reasons.push(`embedded real binary is named '${basename(parsed.realBinary)}', not '${checkDef.binaryName}' as a generated ${checkDef.id} wrapper embeds`)
        }
        // The whole exec form is pinned, not just the binary's basename: a
        // wrapper edited to exec a look-alike launcher that ignores the
        // `run` arguments (or to drop --headless/--no-notice and confine
        // nothing) must fail here even when its --version output matches
        // the binary it embedded, because that comparison is self-made.
        if (def !== undefined && parsed.agent !== def.id) {
          reasons.push(`embedded --agent is '${parsed.agent ?? 'missing'}', not '${def.id}' as a generated ${def.id} wrapper embeds`)
        }
        if (checkDef === undefined) {
          reasons.push(`embedded --agent '${parsed.agent ?? 'missing'}' is not a wrapper agent`)
        }
        const expectedRest = ['--headless', '--no-notice', '--allow-parent-loopback', '--agent', parsed.agent ?? '', '--', parsed.realBinary, '$@']
        if (JSON.stringify(parsed.rest) !== JSON.stringify(expectedRest)) {
          reasons.push('the embedded command is not the confined form a generated wrapper writes (vajra run --headless --no-notice --allow-parent-loopback --agent <agent> -- <binary> "$@")')
        }
        if (JSON.stringify(parsed.launcherTokens) !== JSON.stringify(expectedLauncher)) {
          reasons.push(`embedded vajra launcher '${parsed.launcherTokens.join(' ')}' is not this build's launcher; reinstall the wrapper`)
        }
      }
      let wrapperProbe: VersionProbe | null = null
      let realProbe: VersionProbe | null = null
      if (reasons.length === 0 && parsed !== null) {
        realProbe = runVersionProbe(realBinary, scratch)
        wrapperProbe = runVersionProbe(wrapper.path, scratch)
        if (realProbe.error !== null) reasons.push(realProbe.error)
        else if (realProbe.status !== 0) reasons.push(`the real binary's --version exited ${realProbe.status ?? 'with an error'}`)
        if (wrapperProbe.error !== null) reasons.push(wrapperProbe.error)
        else if (wrapperProbe.status !== 0) reasons.push(`the wrapper's --version exited ${wrapperProbe.status ?? 'with an error'}`)
        if (realProbe.error === null && wrapperProbe.error === null && !wrapperProbe.stdout.equals(realProbe.stdout)) {
          reasons.push('the wrapper\'s --version stdout differs from the real binary\'s: stdout must be exactly the real binary\'s output and nothing else')
        }
      }
      if (reasons.length === 0) {
        const version = (wrapperProbe?.stdout.toString('utf-8') ?? '').trim().split('\n')[0] ?? ''
        console.log(`ok: ${wrapper.path}: --version output matches ${realBinary}${version === '' ? '' : ` (${version})`}`)
      } else {
        failures += 1
        console.log(`FAIL: ${wrapper.path}: ${reasons[0]}`)
        for (const reason of reasons.slice(1)) console.log(`  ${reason}`)
      }
      if (wrapperProbe !== null && wrapperProbe.stderr.trim() !== '') reportStderr(wrapperProbe.stderr)
      else if (realProbe !== null && realProbe.stderr.trim() !== '') reportStderr(realProbe.stderr)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  if (failures > 0) {
    console.log(`vajra wrappers: ${wrappers.length - failures} ok, ${failures} failed`)
    process.exitCode = 1
  } else {
    console.log(`vajra wrappers: all ${wrappers.length} wrapper(s) ok`)
  }
}

function runRemove(options: DirOptions): void {
  const dir = dirOption(options.dir)
  if (dir === null || refuseFileDir(dir)) return
  if (!pathExists(dir)) {
    console.log(`vajra wrappers: nothing to remove in ${dir} (no such directory)`)
    return
  }
  const touchedDirs = new Set<string>()
  for (const candidate of scanDepthTwo(dir)) {
    let stat
    try {
      stat = lstatSync(candidate.path)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) {
      console.log(`kept ${candidate.path} (a symbolic link; wrappers are never followed or removed through a link)`)
      continue
    }
    if (!stat.isFile() || !hasMarkerAt(candidate.path)) {
      console.log(`kept ${candidate.path} (not a Vajra wrapper)`)
      continue
    }
    rmSync(candidate.path)
    console.log(`removed ${candidate.path}`)
    touchedDirs.add(dirname(candidate.path))
  }
  // Only directories this command created are candidates for removal, and
  // only while empty: rmdir refuses a non-empty directory on its own. The
  // known agent directories are included even when this run removed no file
  // from them, so a second run still clears an emptied install.
  for (const def of WRAPPER_AGENTS) touchedDirs.add(join(dir, def.id))
  for (const touched of touchedDirs) {
    if (touched !== dir) {
      try { rmdirSync(touched) } catch { /* not empty, or already gone */ }
    }
  }
  try { rmdirSync(dir) } catch { /* not empty, not ours to force */ }
}

function runPrint(options: DirOptions): void {
  const dir = dirOption(options.dir)
  if (dir === null) return
  printLines(wrapperPrintLines(dir))
}

/** Make one command reject what it does not understand the way cli/index.ts does. */
function strict(command: Command): Command {
  return command.exitOverride().configureOutput({ writeErr: () => {} }).allowExcessArguments(false)
}

function collectAgent(value: string, previous: string[]): string[] {
  // `agy` is the antigravity binary's name, accepted as its alias everywhere else
  // `--agent` is read (and in the completions), so it is one here too. An empty part is
  // kept, not filtered: `--agent ''` used to collect to no agent at all and install every
  // wrapper, silently ignoring the empty value.
  return [...previous, ...value.split(',').map(part => { const trimmed = part.trim(); return trimmed === 'agy' ? 'antigravity' : trimmed })]
}

const WRAPPERS_USAGE = 'Usage: vajra wrappers <install|check|remove|print> [options]'

/**
 * `vajra wrappers`: generate, check and remove the wrapper scripts T3 Code
 * can be pointed at. Exits 0 on success and 1 on a refusal or a failed
 * check; unknown options are usage errors (125) like the rest of the CLI.
 */
export function wrappersCommand(): Command {
  const command = strict(new Command('wrappers'))
    .description('Generate, check and remove wrapper scripts that confine the agents T3 Code starts (Claude and Antigravity; OpenCode goes through opencode-broker)')
    .addHelpText('after', `\n${WRAPPERS_USAGE}\n\nCodex and OpenCode get no wrapper: T3 Code runs one shared server per provider instance in its own working directory and hands threads their directories later, so a wrapper cannot confine them per thread.\n`)
    .action((_options: unknown, self: Command) => {
      if (self.args.length > 0) usageError(`unknown command '${self.args[0]}'`, WRAPPERS_USAGE)
      else usageError('a subcommand is required: install, check, remove or print', WRAPPERS_USAGE)
    })
  command.addCommand(strict(new Command('install')
    .description('Write wrapper scripts under --dir for T3 Code\'s Claude (and Antigravity, when this build has its profile) provider')
    .option('--dir <path>', 'Directory to write wrappers under (default: $XDG_DATA_HOME/vajra/wrappers, else ~/.local/share/vajra/wrappers)')
    .option('--agent <name>', 'Agent to generate a wrapper for (repeatable; default: every supported agent found on PATH)', collectAgent, [] as string[])
    .option('--force', 'Replace an existing file at the wrapper path even if it is not a Vajra wrapper (a symbolic link is still refused)')
    .action((options: InstallOptions) => { runInstall(options) })))
  command.addCommand(strict(new Command('check')
    .description("Run each wrapper with --version and compare its stdout with the real binary's")
    .option('--dir <path>', 'Directory holding the wrappers (default: $XDG_DATA_HOME/vajra/wrappers, else ~/.local/share/vajra/wrappers)')
    .action((options: DirOptions) => { runCheck(options) })))
  command.addCommand(strict(new Command('remove')
    .description('Remove only Vajra wrapper files under --dir, and the empty directories created for them')
    .option('--dir <path>', 'Directory holding the wrappers (default: $XDG_DATA_HOME/vajra/wrappers, else ~/.local/share/vajra/wrappers)')
    .action((options: DirOptions) => { runRemove(options) })))
  command.addCommand(strict(new Command('print')
    .description('Print the exact T3 Code settings steps for using the wrappers')
    .option('--dir <path>', 'Directory the wrapper paths should name (default: $XDG_DATA_HOME/vajra/wrappers, else ~/.local/share/vajra/wrappers)')
    .action((options: DirOptions) => { runPrint(options) })))
  return command
}
