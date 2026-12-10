import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse as parsePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS } from '../guard/agents.js'
import { findExecutable } from '../guard/launch.js'
import { activityRoot, listSessions } from '../activity/log.js'
import { resolveProject } from './project-root.js'
import { startNetworkSession, type NetworkSession } from '../network/session.js'
import {
  WRAPPER_AGENTS,
  defaultWrappersDir,
  hasWrapperMarker,
  parseWrapper,
  resolveVajraLauncher,
} from './wrappers.js'

/**
 * The extra rows `vajra doctor` builds below the kernel/bubblewrap floor:
 * a real restricted run, the known agents, the T3 wrappers, the activity
 * record and the Landlock features above ABI 3. Every probe here takes its
 * environment and its process starters as options, so a test can describe
 * any machine with fake agent scripts and a throwaway HOME/XDG tree instead
 * of needing the real agents installed.
 */

export type DoctorRowStatus = 'ok' | 'problem' | 'info'

export interface DoctorRow {
  /** Stable machine-readable id, e.g. `restricted-network`, `agents.claude`. */
  id: string
  /** Short human label for the checklist column. */
  name: string
  status: DoctorRowStatus
  /** One line: what was found. Never a stack trace. */
  text: string
  /** The cause when this is a problem, else null. One line. */
  detail: string | null
  /** The exact fix when this is a problem (or how to install something absent), else null. One line. */
  fix: string | null
  /** Structured extras for `--json` consumers; always an object, possibly empty. */
  data: Record<string, unknown>
}

function row(partial: Omit<DoctorRow, 'detail' | 'fix' | 'data'> & Partial<Pick<DoctorRow, 'detail' | 'fix' | 'data'>>): DoctorRow {
  // Keys in this order so --json rows read id-first for scripts and humans alike.
  return {
    id: partial.id,
    name: partial.name,
    status: partial.status,
    text: partial.text,
    detail: partial.detail ?? null,
    fix: partial.fix ?? null,
    data: partial.data ?? {},
  }
}

/**
 * One line of untrusted-ish output made safe for a terminal and for JSON:
 * ANSI escapes and control characters removed, whitespace collapsed, length
 * capped. A `--version` line or a child's stderr first line reaches this
 * function, so nothing it carries can forge a second doctor line.
 */
export function doctorOneLine(value: string, max = 200): string {
  const cleaned = value
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    // eslint-disable-next-line no-control-regex -- stripping control bytes is the point
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    // Text that reorders or hides what is printed around it: bidirectional overrides and isolates, zero-width characters,
    // line and paragraph separators, the byte order mark (as cli/display.ts does for names shown elsewhere). A 8-bit CSI
    // (U+009B) is a C1 control a terminal in UTF-8 mode may still act on, so it goes with them.
    .replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`
}

/** The environment for any process doctor starts: display variables are always removed, so a headless probe can never open a window or inherit a session bus by accident. */
export function sanitizedEnv(env: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (key === 'DISPLAY' || key === 'WAYLAND_DISPLAY' || key === 'XAUTHORITY') continue
    if (value !== undefined) out[key] = value
  }
  return out
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/** A short, readable cause from a child's stderr: its first `vajra:`/refusal line if there is one, else its first non-empty line. Never a stack trace. */
function causeFromStderr(stderr: string): string {
  const lines = stderr.split('\n').map(line => line.trim()).filter(line => line !== '')
  const named = lines.find(line => /^vajra[:\s]/.test(line) || /refusing|failed|cannot|could not|denied|permission/i.test(line))
  return doctorOneLine(named ?? lines[0] ?? '')
}

// ---------------------------------------------------------------- Landlock

export interface LandlockFeature {
  abi: number
  feature: string
  used: boolean
  note: string
}

/**
 * What each Landlock level above the ABI 3 floor adds, and whether Vajra
 * uses it. This is the user-facing explanation behind the Sockets row:
 * ABI 4 TCP port rules and ABI 5 device-ioctl rules exist on the kernel but
 * Vajra does not ask for them (`handled_access_net` stays 0 in the native
 * ruleset, and no device nodes are granted); ABI 6 abstract-socket scoping
 * is the one above-floor feature Vajra turns on when present. Levels above
 * 6 are listed as not used so a newer kernel never looks more confined
 * than it is.
 */
export const LANDLOCK_FEATURES: readonly Omit<LandlockFeature, 'used'>[] = [
  { abi: 4, feature: 'tcp-port-rules', note: 'TCP connect/bind port rules; not used — the network namespace and egress proxy restrict TCP instead' },
  { abi: 5, feature: 'device-ioctl', note: 'device ioctl restriction; not used — Vajra grants no device nodes' },
  { abi: 6, feature: 'abstract-unix-socket-scoping', note: 'blocks connecting to host abstract unix sockets (X11, D-Bus) made outside the sandbox; used when present (Linux 6.12+)' },
  { abi: 6, feature: 'signal-scoping', note: 'signal scoping; not used' },
  { abi: 7, feature: 'audit-log-control', note: 'Landlock audit-log control; not used' },
  { abi: 8, feature: 'pathname-unix-socket-scoping', note: 'pathname unix socket scoping / restrict-self tsync; not used' },
]

const USED_FEATURES = new Set(['abstract-unix-socket-scoping'])

/** The features present at `abi` (empty when the ABI is unknown). */
export function landlockFeatures(abi: number | undefined): LandlockFeature[] {
  if (abi === undefined) return []
  return LANDLOCK_FEATURES
    .filter(feature => feature.abi <= abi)
    .map(feature => ({ ...feature, used: USED_FEATURES.has(feature.feature) && feature.abi <= abi }))
}

/** One-line summary for the Sockets row continuation: `ABI 4 tcp-port-rules: not used; ABI 6 abstract-unix-socket-scoping: used`. */
export function landlockFeatureSummary(abi: number | undefined): string {
  const features = landlockFeatures(abi)
  if (features.length === 0) return ''
  return `above ABI 3: ${features.map(feature => `ABI ${feature.abi} ${feature.feature}: ${feature.used ? 'used' : 'not used'}`).join('; ')}`
}

// ------------------------------------------------------------------- agents

export interface VersionRun {
  status: number | null
  stdout: string
  error: string | null
}

export interface AgentCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** Short timeout for each `--version`; a hung agent must not hang doctor. */
  timeoutMs?: number
  home?: string
  cwd?: string
  /**
   * The project the developer is standing in, whose executables are not theirs to run: a program inside it comes with the
   * repository (`node_modules/.bin`, a direnv `PATH_add bin`). Defaults to the current directory when that is an ordinary
   * project directory (not the home directory, a parent of it or a system directory); `null` means none.
   */
  projectRoot?: string | null
  /** Injectable for tests; the default runs `<binary> --version` with display variables removed and stdout only. */
  runVersion?: (binary: string, env: NodeJS.ProcessEnv) => VersionRun
}

/** The current directory when it is an ordinary project directory, else null: home, its parents and system directories are not projects. */
function currentProjectRoot(): string | null {
  try {
    const resolved = resolveProject()
    return resolved.allowedHomeProject ? null : resolved.projectRoot
  } catch {
    return null
  }
}

/** Every executable file the name leads to on PATH, in order (absolute entries only: an empty or relative entry would mean the current directory). */
function executablesOnPath(name: string, pathValue: string): string[] {
  const out: string[] = []
  for (const dir of pathValue.split(':')) {
    if (!dir.startsWith('/')) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate) && !out.includes(candidate)) out.push(candidate)
  }
  return out
}

/** True when the path, or the file it finally leads to, is inside the project: a symbolic link out of a PATH directory into the repository counts. */
function insideProject(path: string, projectRoot: string | null): boolean {
  if (projectRoot === null) return false
  const inside = (candidate: string): boolean => candidate === projectRoot || candidate.startsWith(`${projectRoot}/`)
  if (inside(path)) return true
  try { return inside(realpathSync(path)) } catch { return false }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * One row per known agent: installed or not, its `--version` first stdout
 * line, and whether its primary state directory exists. Not installed is
 * information, not a failure — Vajra runs a confined shell with no agent at
 * all. Only `--version` is ever run, never a model call, and stderr is never
 * shown (its text is untrusted and not needed to name the failure).
 */
export function checkAgents(options: AgentCheckOptions = {}): DoctorRow[] {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 5_000
  const home = options.home ?? (env.HOME !== undefined && env.HOME.startsWith('/') ? env.HOME : homedir())
  const cwd = options.cwd ?? tmpdir()
  const pathValue = env.PATH ?? ''
  const projectRoot = options.projectRoot !== undefined ? options.projectRoot : currentProjectRoot()
  const runVersion: (binary: string, runEnv: NodeJS.ProcessEnv) => VersionRun = options.runVersion ?? ((binary, runEnv) => {
    const result = spawnSync(binary, ['--version'], {
      cwd,
      env: runEnv,
      input: '',
      timeout: timeoutMs,
      // SIGKILL, not the default SIGTERM: a program that ignores SIGTERM would otherwise keep `vajra doctor` waiting for as long
      // as it likes. It is a program on PATH and is not trusted to leave when asked.
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      encoding: 'utf-8',
    })
    const timedOut = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
    return {
      status: result.status,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      error: timedOut
        ? `${basename(binary)} did not answer --version within ${Math.round(timeoutMs / 1000)}s`
        : result.error !== undefined
          ? `${basename(binary)} could not be run: ${doctorOneLine(result.error.message)}`
          : null,
    }
  })

  return AGENTS.map(profile => {
    const agentEnv = { home, env }
    let stateDir: string | null = null
    try {
      stateDir = profile.write(agentEnv)[0] ?? null
    } catch {
      stateDir = null
    }
    const stateExists = stateDir !== null && existsSync(stateDir)
    const candidates = profile.commands.flatMap(command => executablesOnPath(command, pathValue))
    const inProject = candidates.filter(candidate => insideProject(candidate, projectRoot))
    const found = candidates.find(candidate => !inProject.includes(candidate))
    const base = { agent: profile.name, binary: profile.commands[0], stateDir, stateExists }
    if (found === undefined && inProject.length > 0) {
      // Found only inside the project: `<binary> --version` is never run on it, because nothing about it is the developer's.
      return row({
        id: `agents.${profile.name}`,
        name: profile.name,
        status: 'problem',
        text: `${inProject[0]} is inside the current project (${projectRoot}), so it was not run`,
        detail: 'an executable that comes with a repository (node_modules/.bin, a direnv PATH entry) is the repository\'s, and doctor would run it outside the sandbox',
        fix: `run \`vajra doctor\` from outside the project, or put ${profile.commands[0]} on PATH from a directory that is not in a project`,
        data: { ...base, installed: true, path: inProject[0] ?? null, version: null, skipped: 'inside the current project' },
      })
    }
    if (found === undefined) {
      return row({
        id: `agents.${profile.name}`,
        name: profile.name,
        status: 'info',
        text: `not installed (no ${profile.commands.join(' or ')} on PATH)${stateDir !== null ? `; state ${stateDir} ${stateExists ? 'present' : 'missing'}` : ''}`,
        fix: `install ${profile.commands[0]} only if you use it; a confined shell needs no agent`,
        data: { ...base, installed: false, path: null, version: null },
      })
    }
    const probe = runVersion(found, sanitizedEnv(env))
    if (probe.error !== null || probe.status !== 0) {
      const cause = probe.error ?? `${basename(found)} --version exited ${probe.status ?? 'with an error'}`
      return row({
        id: `agents.${profile.name}`,
        name: profile.name,
        status: 'problem',
        text: `${found} found, but --version failed${stateDir !== null ? `; state ${stateDir} ${stateExists ? 'present' : 'missing'}` : ''}`,
        detail: doctorOneLine(cause),
        fix: `check \`${found} --version\` yourself; reinstall or update ${profile.commands[0]}, then run \`vajra doctor\` again`,
        data: { ...base, installed: true, path: found, version: null },
      })
    }
    const version = doctorOneLine(firstLine(probe.stdout), 120)
    return row({
      id: `agents.${profile.name}`,
      name: profile.name,
      status: 'ok',
      text: `${version === '' ? 'installed' : version} (${found})${stateDir !== null ? `; state ${stateExists ? 'present' : 'missing (created on first direct run)'}: ${stateDir}` : ''}`,
      data: { ...base, installed: true, path: found, version: version === '' ? null : version },
    })
  })
}

// ----------------------------------------------------------------- activity

export interface ActivityCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  root?: string
  /** Injectable session counter for tests; the default is the real record listing. */
  countSessions?: (root: string) => number
}

/**
 * The activity record: it must be a real directory with mode 0700 (or not
 * exist yet, in which case the first session creates it that way), never a
 * symbolic link — a link would let the record be planted or followed
 * somewhere the confined view does not hide. Doctor only reads it; fixing a
 * mode is a `chmod` the developer runs (shown as the fix), never done here.
 */
export function checkActivity(options: ActivityCheckOptions = {}): DoctorRow {
  const env = options.env ?? process.env
  const root = options.root ?? activityRoot(env)
  const count = options.countSessions ?? ((dir: string) => listSessions(dir).length)
  let info: ReturnType<typeof lstatSync> | null = null
  try {
    info = lstatSync(root)
  } catch {
    info = null
  }
  if (info === null) {
    return row({
      id: 'activity',
      name: 'Activity',
      status: 'ok',
      text: `${root}: not present yet (will be created mode 0700 on first session); 0 sessions recorded`,
      data: { path: root, exists: false, mode: null, symlink: false, sessions: 0 },
    })
  }
  if (info.isSymbolicLink()) {
    return row({
      id: 'activity',
      name: 'Activity',
      status: 'problem',
      text: `${root}: is a symbolic link`,
      detail: 'the activity directory is a symbolic link; Vajra refuses to write session records through a link',
      fix: `remove the link yourself (\`unlink ${root}\`) and let Vajra create a real mode-0700 directory, or point XDG_STATE_HOME at another directory`,
      data: { path: root, exists: true, mode: null, symlink: true, sessions: 0 },
    })
  }
  if (!info.isDirectory()) {
    return row({
      id: 'activity',
      name: 'Activity',
      status: 'problem',
      text: `${root}: is not a directory`,
      detail: 'the activity path exists but is not a directory, so no session can be recorded there',
      fix: `move ${root} aside yourself and let Vajra create a real mode-0700 directory, or point XDG_STATE_HOME at another directory`,
      data: { path: root, exists: true, mode: null, symlink: false, sessions: 0 },
    })
  }
  const mode = info.mode & 0o777
  const sessions = count(root)
  const modeText = mode.toString(8).padStart(3, '0')
  const data = { path: root, exists: true, mode: modeText, symlink: false, sessions }
  if (mode !== 0o700) {
    return row({
      id: 'activity',
      name: 'Activity',
      status: 'problem',
      text: `${root}: mode ${modeText} (expected 0700); ${sessions} session${sessions === 1 ? '' : 's'} recorded`,
      detail: `the activity directory is mode ${modeText}; group or other users could list or reach the session records`,
      fix: `chmod 700 ${root}`,
      data,
    })
  }
  return row({
    id: 'activity',
    name: 'Activity',
    status: 'ok',
    text: `${root} (mode 0700); ${sessions} session${sessions === 1 ? '' : 's'} recorded`,
    data,
  })
}

// ----------------------------------------------------------------- wrappers

export interface WrapperVersionRun {
  status: number | null
  stdout: Buffer
  error: string | null
}

export interface WrappersCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  dir?: string
  /** The launcher this build resolves right now; a wrapper embedding any other was not written by this build. Injectable for tests. */
  expectedLauncher?: readonly string[]
  /** Per-probe timeout, matching `vajra wrappers check` (20s). */
  timeoutMs?: number
  /** Injectable for tests; the default runs `<path> --version` in a scratch directory with display variables removed. */
  runVersion?: (path: string, cwd: string, env: NodeJS.ProcessEnv) => WrapperVersionRun
}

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

interface FoundWrapper {
  path: string
  hint: string
}

/** The wrappers to judge: the known install paths, plus any marked file at the depths `vajra wrappers install` writes — the same discovery `wrappers check` uses. */
function discoverWrappers(dir: string): FoundWrapper[] {
  const byPath = new Map<string, FoundWrapper>()
  const exists = (path: string): boolean => {
    try {
      lstatSync(path)
      return true
    } catch {
      return false
    }
  }
  for (const def of WRAPPER_AGENTS) {
    const path = join(dir, def.id, def.exeName)
    if (exists(path)) byPath.set(path, { path, hint: def.id })
  }
  let entries: string[] = []
  try {
    entries = readdirSync(dir).sort()
  } catch {
    entries = []
  }
  const consider = (path: string, hint: string): void => {
    if (byPath.has(path)) return
    try {
      if (lstatSync(path).isFile() && hasWrapperMarker(readHead(path))) byPath.set(path, { path, hint })
    } catch { /* raced away */ }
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
      let sub: string[] = []
      try {
        sub = readdirSync(full).sort()
      } catch {
        sub = []
      }
      for (const name of sub) {
        const subPath = join(full, name)
        try {
          if (!lstatSync(subPath).isDirectory()) consider(subPath, entry)
        } catch { /* raced away */ }
      }
    } else {
      consider(full, basename(full))
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * The T3 wrappers, verified the same way `vajra wrappers check` verifies
 * them (marker, exact confined exec form, this build's launcher, and a
 * `--version` stdout comparison against the real binary) — reimplemented
 * here over the exported parsing helpers because doctor must report one
 * row per wrapper with the launcher identity of the doctor process itself,
 * which a spawned `wrappers check` subprocess could not reproduce. When no
 * wrapper exists this is one informational line, never a failure.
 */
export function checkWrappers(options: WrappersCheckOptions = {}): DoctorRow[] {
  const env = options.env ?? process.env
  const dir = options.dir ?? defaultWrappersDir(env)
  const expectedLauncher = options.expectedLauncher ?? resolveVajraLauncher(env.PATH ?? '')
  const timeoutMs = options.timeoutMs ?? 20_000
  const wrappers = discoverWrappers(dir)
  if (wrappers.length === 0) {
    return [row({
      id: 'wrappers',
      name: 'T3 wrappers',
      status: 'info',
      text: `none in ${dir}`,
      fix: `run \`vajra wrappers install\` to create wrappers T3 Code can use as a provider binary path`,
      data: { dir, wrappers: [] },
    })]
  }
  const runVersion: (path: string, cwd: string, runEnv: NodeJS.ProcessEnv) => WrapperVersionRun = options.runVersion ?? ((path, cwd, runEnv) => {
    const result = spawnSync(path, ['--version'], { cwd, env: runEnv, input: '', timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 })
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '')
    let error: string | null = null
    if (result.error !== undefined) {
      error = (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
        ? `${path} did not answer --version within ${Math.round(timeoutMs / 1000)} seconds`
        : `${path} could not be run: ${doctorOneLine(result.error.message)}`
    }
    return { status: result.status, stdout, error }
  })
  const runEnv = sanitizedEnv(env)
  // Probes run in a scratch directory, as in `wrappers check`: the caller's
  // project must not decide whether a wrapper's --version looks broken.
  const scratch = mkdtempSync(join(tmpdir(), 'vajra-doctor-wrappers-'))
  const rows: DoctorRow[] = []
  try {
    for (const wrapper of wrappers) {
      const reasons: string[] = []
      let parsed: ReturnType<typeof parseWrapper> = null
      let stat: ReturnType<typeof lstatSync> | null = null
      try {
        stat = lstatSync(wrapper.path)
      } catch {
        reasons.push('the wrapper no longer exists')
      }
      if (stat !== null) {
        if (stat.isSymbolicLink()) reasons.push('the wrapper is a symbolic link, not a generated regular file')
        if (!stat.isFile()) reasons.push('the wrapper is not a regular file')
        else if ((stat.mode & 0o111) === 0) reasons.push('the wrapper is not executable')
        if (stat.isFile()) {
          const content = readHead(wrapper.path)
          if (!hasWrapperMarker(content)) reasons.push('the wrapper has no vajra-wrapper marker line')
          parsed = parseWrapper(content)
          if (parsed === null) reasons.push('could not read the launcher and real binary paths embedded in the wrapper')
        }
      }
      let realBinary = ''
      let wrapperProbe: WrapperVersionRun | null = null
      if (parsed !== null) {
        realBinary = parsed.realBinary
        for (const embedded of [...parsed.launcherTokens, parsed.realBinary]) {
          if (!parsePath(embedded).root || !existsSync(embedded)) reasons.push(`embedded path does not exist: ${embedded}`)
        }
        const def = WRAPPER_AGENTS.find(candidate => candidate.id === wrapper.hint)
        const namedAgent = WRAPPER_AGENTS.find(candidate => candidate.id === parsed.agent)
        const checkDef = def ?? namedAgent
        if (checkDef !== undefined && basename(parsed.realBinary) !== checkDef.binaryName) {
          reasons.push(`embedded real binary is named '${basename(parsed.realBinary)}', not '${checkDef.binaryName}'`)
        }
        if (def !== undefined && parsed.agent !== def.id) {
          reasons.push(`embedded --agent is '${parsed.agent ?? 'missing'}', not '${def.id}'`)
        }
        if (checkDef === undefined) reasons.push(`embedded --agent '${parsed.agent ?? 'missing'}' is not a wrapper agent`)
        const expectedRest = ['--headless', '--no-notice', '--allow-parent-loopback', '--agent', parsed.agent ?? '', '--', parsed.realBinary, '$@']
        if (JSON.stringify(parsed.rest) !== JSON.stringify(expectedRest)) {
          reasons.push('the embedded command is not the confined form a generated wrapper writes (vajra run --headless --no-notice --allow-parent-loopback --agent <agent> -- <binary> "$@")')
        }
        if (JSON.stringify(parsed.launcherTokens) !== JSON.stringify(expectedLauncher)) {
          reasons.push(`embedded vajra launcher '${parsed.launcherTokens.join(' ')}' is not this build's launcher`)
        }
      }
      if (reasons.length === 0 && parsed !== null) {
        const realProbe = runVersion(realBinary, scratch, runEnv)
        wrapperProbe = runVersion(wrapper.path, scratch, runEnv)
        if (realProbe.error !== null) reasons.push(realProbe.error)
        else if (realProbe.status !== 0) reasons.push(`the real binary's --version exited ${realProbe.status ?? 'with an error'}`)
        if (wrapperProbe.error !== null) reasons.push(wrapperProbe.error)
        else if (wrapperProbe.status !== 0) reasons.push(`the wrapper's --version exited ${wrapperProbe.status ?? 'with an error'}`)
        if (realProbe.error === null && wrapperProbe.error === null && !wrapperProbe.stdout.equals(realProbe.stdout)) {
          reasons.push("the wrapper's --version stdout differs from the real binary's")
        }
      }
      const label = wrapper.hint
      if (reasons.length === 0) {
        const version = doctorOneLine(firstLine((wrapperProbe?.stdout.toString('utf-8') ?? '')), 120)
        rows.push(row({
          id: `wrappers.${label}`,
          name: `T3 ${label}`,
          status: 'ok',
          text: `${wrapper.path}: --version matches ${realBinary}${version === '' ? '' : ` (${version})`}`,
          data: { dir, path: wrapper.path, agent: parsed?.agent ?? label, realBinary },
        }))
      } else {
        rows.push(row({
          id: `wrappers.${label}`,
          name: `T3 ${label}`,
          status: 'problem',
          text: `${wrapper.path}: ${doctorOneLine(reasons[0] ?? 'check failed')}`,
          detail: reasons.length > 1 ? doctorOneLine(reasons.slice(1).join('; ')) : doctorOneLine(reasons[0] ?? 'check failed'),
          fix: `run \`vajra wrappers check\` for the full list, then \`vajra wrappers install\` to regenerate this wrapper (remove a non-wrapper file at that path yourself first if it has no marker)`,
          data: { dir, path: wrapper.path, agent: parsed?.agent ?? label, realBinary: realBinary === '' ? null : realBinary },
        }))
      }
    }
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch { /* best effort */ }
  }
  return rows
}

//------------------------------------------------------- restricted network

export interface RestrictedRunResult {
  status: number | null
  stdout: string
  stderr: string
  error: string | null
}

export interface RestrictedProbeOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** Bubblewrap path already found by the caller; null means not installed. Unset means look it up. */
  bwrapPath?: string | null
  /** Namespace result already probed by the caller; unset means probe it here. */
  netns?: { works: boolean; detail: string; reason: string | null }
  /** Injectable namespace probe for tests. */
  probeNamespace?: (bwrapPath: string) => { works: boolean; detail: string; reason: string | null }
  /** Injectable proxy starter for tests; the default is the real egress-proxy session. */
  startProxySession?: (options: { runtimeBase?: string }) => Promise<NetworkSession>
  /** Explicit runtime base for the proxy starter (a test seam: a too-long base makes the socket bind fail). */
  runtimeBase?: string
  /** Injectable restricted-run starter for tests; the default spawns this build's `vajra run` in a throwaway project. */
  run?: (input: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => RestrictedRunResult
  timeoutMs?: number
  /** Parent directory for the throwaway project tree. Defaults to the OS temporary directory. */
  tmpRoot?: string
  /** The CLI entry point the default runner spawns; defaults to the index.js beside this file. */
  indexJs?: string
}

function probeNamespaceDefault(bwrapPath: string, env: NodeJS.ProcessEnv): { works: boolean; detail: string; reason: string | null } {
  // Same arguments as view/launch.ts probeNetworkNamespace, spawned here so
  // the display variables rule applies to this process too.
  const tried = spawnSync(bwrapPath, ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true'], {
    encoding: 'utf-8',
    timeout: 10_000,
    env,
    input: '',
  })
  if (tried.status === 0) return { works: true, detail: 'works: bubblewrap can create a private network namespace', reason: null }
  const reason = ((typeof tried.stderr === 'string' ? tried.stderr : '') || tried.error?.message || `exit status ${tried.status}`).trim()
  return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
}

function restrictedFix(cause: string, socketPathTooLong = false): string {
  const text = cause.toLowerCase()
  // A too-long Unix socket path surfaces as EINVAL from bind on Linux, not
  // as a "name too long" message, so the length itself is evidence too.
  if (socketPathTooLong || /socket path|enametoolong|name too long|file name too long|too long/.test(text)) {
    return 'shorten the runtime path: point TMPDIR (and XDG_RUNTIME_DIR, when set) at a short private directory — the proxy socket path must stay under about 100 bytes — then run `vajra doctor` again'
  }
  if (/network namespace|user namespace|apparmor|unshare|permission denied/.test(text) && !/proxy/.test(text)) {
    return 'fix bubblewrap from the Bubblewrap row above (`vajra doctor --fix` offers the AppArmor/sysctl repairs), then run `vajra doctor` again'
  }
  if (/proxy|egress|bind|relay|socket/.test(text)) {
    return 'the egress proxy or relay could not start; check that a short private TMPDIR is available (see above), then reproduce with `vajra run --network restricted -- true` in a scratch project and fix the step it names'
  }
  if (/landlock|abi/.test(text)) {
    return 'upgrade the kernel to Linux 6.2 or later (Landlock ABI 3), or set VAJRA_ALLOW_DEGRADED=1 knowing the sandbox is weaker; then run `vajra doctor` again'
  }
  return 'reproduce in a scratch project with `vajra run --network restricted -- true`, fix the step it names (namespace, proxy socket path or relay bind), then run `vajra doctor` again'
}

/**
 * Restricted networking, end to end: the namespace probe, a real egress
 * proxy start (closed again at once), and a throwaway restricted
 * `vajra run ... -- true` in a temporary project — the same path every
 * restricted session takes, so a machine where the default would fail to
 * start says so here first. The throwaway run gets its own HOME and XDG
 * directories under the temp tree, so doctor changes no real state and the
 * run makes no connection (nothing is allowlisted and `true` dials nothing);
 * the only sockets involved are this machine's loopback and the proxy's
 * private Unix socket. A failure is one cause line and one exact fix.
 */
export async function probeRestrictedNetwork(options: RestrictedProbeOptions = {}): Promise<DoctorRow> {
  const env = options.env ?? process.env
  const cleanEnv = sanitizedEnv(env)
  const timeoutMs = options.timeoutMs ?? 30_000
  const fail = (cause: string, socketPathTooLong = false): DoctorRow => row({
    id: 'restricted-network',
    name: 'Restricted',
    status: 'problem',
    text: 'restricted run of true: failed',
    detail: doctorOneLine(cause),
    fix: restrictedFix(cause, socketPathTooLong),
    data: { probe: 'vajra run --network restricted -- true (throwaway project)' },
  })

  const bwrapPath = options.bwrapPath !== undefined
    ? options.bwrapPath
    : findExecutable('bwrap', env.PATH ?? '')
  if (bwrapPath === null) {
    return fail('bubblewrap (bwrap) is not installed, so no network namespace can be created')
  }
  const netns = options.netns
    ?? (options.probeNamespace !== undefined
      ? options.probeNamespace(bwrapPath)
      : probeNamespaceDefault(bwrapPath, cleanEnv))
  if (!netns.works) {
    return fail(netns.detail)
  }

  const startProxySession = options.startProxySession ?? (async ({ runtimeBase }: { runtimeBase?: string }) =>
    startNetworkSession({ allow: [], ...(runtimeBase !== undefined ? { runtimeBase } : {}) }))
  let session: NetworkSession | null = null
  try {
    session = await startProxySession({ ...(options.runtimeBase !== undefined ? { runtimeBase: options.runtimeBase } : {}) })
  } catch (error) {
    const tooLong = options.runtimeBase !== undefined
      && Buffer.byteLength(join(options.runtimeBase, 'vajra-net-XXXXXX', 'egress.sock')) > 108
    return fail(`the egress proxy could not start: ${doctorOneLine(error instanceof Error ? error.message : String(error))}`, tooLong)
  } finally {
    if (session !== null) {
      try {
        await session.close()
      } catch { /* the probe already has its answer */ }
    }
  }

  const parent = options.tmpRoot ?? tmpdir()
  let root: string
  try {
    root = mkdtempSync(join(parent, 'vajra-doctor-'))
  } catch (error) {
    return fail(`cannot make a throwaway project under ${parent}: ${doctorOneLine(error instanceof Error ? error.message : String(error))}`)
  }
  try {
    const project = join(root, 'project')
    const home = join(root, 'home')
    const runtime = join(root, 'runtime')
    mkdirSync(project, { recursive: true })
    mkdirSync(home, { recursive: true, mode: 0o700 })
    mkdirSync(runtime, { recursive: true, mode: 0o700 })
    const runEnv: NodeJS.ProcessEnv = {
      ...cleanEnv,
      HOME: home,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_STATE_HOME: join(root, 'state'),
      XDG_RUNTIME_DIR: runtime,
      TMPDIR: root,
    }
    const run = options.run ?? (({ project: proj, env: runEnvironment, timeoutMs: limit }: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }): RestrictedRunResult => {
      const indexJs = options.indexJs ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js')
      const result = spawnSync(process.execPath, [indexJs, 'run', '--headless', '--network', 'restricted', '--project', proj, '--', 'true'], {
        cwd: proj,
        env: runEnvironment,
        timeout: limit,
        // SIGKILL: a run that does not leave when asked must not keep doctor waiting. bubblewrap's --die-with-parent takes the
        // sandbox with it, and the proxy's runtime directory is under the throwaway TMPDIR removed below.
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        encoding: 'utf-8',
        input: '',
      })
      return {
        status: result.status,
        stdout: typeof result.stdout === 'string' ? result.stdout : '',
        stderr: typeof result.stderr === 'string' ? result.stderr : '',
        error: result.error !== undefined
          ? (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
            ? `the restricted run did not finish within ${Math.round(limit / 1000)}s`
            : doctorOneLine(result.error.message)
          : null,
      }
    })
    const result = run({ project, env: runEnv, timeoutMs })
    if (result.error !== null) return fail(result.error)
    if (result.status !== 0) {
      const cause = causeFromStderr(result.stderr)
      return fail(cause === '' ? `vajra run --network restricted -- true exited ${result.status ?? 'with an error'}` : cause)
    }
    return row({
      id: 'restricted-network',
      name: 'Restricted',
      status: 'ok',
      text: 'restricted run of true: works (proxy, namespace and relay started in a throwaway project)',
      data: { probe: 'vajra run --network restricted -- true (throwaway project)' },
    })
  } finally {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* best effort: the tree holds only the probe's own files */ }
  }
}
