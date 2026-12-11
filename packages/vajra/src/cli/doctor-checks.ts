import { spawnSync } from 'node:child_process'
import { cpus } from 'node:os'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse as parsePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, defaultShellAgents, detectInstalledAgents, executablesOnPath, pathInsideDir, type AgentProfile } from '../guard/agents.js'
import { controlDir } from '../session/control.js'
import { DEFAULT_LIMITS } from '../session/overload.js'
import { effectiveUserSettings, loadUserConfig, userConfigPath } from '../guard/user-config.js'
import { formatOverloadSize } from '../guard/overload-policy.js'
import { resolveEffectiveLimits } from '../guard/limits-policy.js'
import { freeDiskBytes } from '../session/guardrails.js'
import { formatSize } from '../activity/retention.js'
import { BWRAP_ENV, BWRAP_REFUSAL_FIX, bwrapRefusalMessage, resolveBubblewrap, verifyBwrapExecutable } from '../view/bwrap-resolution.js'
import { activityRoot, listSessions, uncreatableAncestor } from '../activity/log.js'
import { resolveProject } from './project-root.js'
import { startNetworkSession, type NetworkSession } from '../network/session.js'
import { AUTO_CGROUP_FIX, defaultProcessCapTasks, probeCgroup, type CgroupProbe } from '../session/cgroup.js'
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

/** True when the path is inside the project (see `pathInsideDir` in guard/agents.ts, shared with the shell's installed-agent detection). */
function insideProject(path: string, projectRoot: string | null): boolean {
  return projectRoot !== null && pathInsideDir(path, projectRoot)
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

// ------------------------------------------------------------- shell agents

export interface ShellAgentsCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  /** The project whose own executables must not count as installed, as in `checkAgents`; `null` means none. */
  projectRoot?: string | null
  /** Injectable for tests; the default is `detectInstalledAgents` with doctor's detection context. */
  detect?: (detection: { env: Readonly<Record<string, string | undefined>>; home: string; projectRoot: string | null }) => AgentProfile[]
}

/**
 * One summary line after the per-agent rows: what the plain `vajra` shell
 * grants by default, which is the installed agents (a binary on PATH outside
 * the project, or state that already exists), or every agent when none is
 * detected — the fallback `defaultShellAgents` gives a first login somewhere
 * with no agent set up yet. Display names are the commands a person types;
 * `data` keeps profile names.
 */
export function checkShellAgents(options: ShellAgentsCheckOptions = {}): DoctorRow {
  const env = options.env ?? process.env
  const home = options.home ?? (env.HOME !== undefined && env.HOME.startsWith('/') ? env.HOME : homedir())
  const projectRoot = options.projectRoot !== undefined ? options.projectRoot : currentProjectRoot()
  const detection = { env, home, projectRoot }
  const installed = options.detect !== undefined ? options.detect(detection) : detectInstalledAgents(detection)
  const fallback = installed.length === 0
  const granted = fallback ? defaultShellAgents(detection) : installed
  const display = (profile: AgentProfile): string => profile.commands[0] ?? profile.name
  const grantedNames = AGENTS.filter(agent => granted.some(profile => profile.name === agent.name)).map(agent => agent.name)
  const installedNames = AGENTS.filter(agent => installed.some(profile => profile.name === agent.name)).map(agent => agent.name)
  const notInstalled = AGENTS.filter(agent => !installedNames.includes(agent.name))
  const grantedText = grantedNames.map(name => display(AGENTS.find(agent => agent.name === name) as AgentProfile)).join(', ')
  const data = { granted: grantedNames, installed: installedNames, notInstalled: notInstalled.map(agent => agent.name), fallback }
  if (fallback) {
    return row({
      id: 'agents.shell',
      name: 'Plain shell',
      status: 'info',
      text: `the plain \`vajra\` shell grants: ${grantedText} (none detected as installed, so all are granted)`,
      fix: 'install an agent only if you use it; scope the shell yourself with --agent <list>',
      data,
    })
  }
  const tail = notInstalled.length > 0 ? ` (not installed: ${notInstalled.map(display).join(', ')})` : ''
  return row({
    id: 'agents.shell',
    name: 'Plain shell',
    status: 'ok',
    text: `the plain \`vajra\` shell grants: ${grantedText}${tail}`,
    data,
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
    const ancestor = uncreatableAncestor(root)
    if (ancestor !== null) {
      return row({
        id: 'activity',
        name: 'Activity',
        status: 'problem',
        text: `${root}: cannot be created (${ancestor} is not a writable directory)`,
        detail: 'the first session would fail to create the activity directory here, so sessions would run unrecorded',
        fix: `point XDG_STATE_HOME at a writable directory (or make ${ancestor} writable), then run \`vajra doctor\` again`,
        data: { path: root, exists: false, mode: null, symlink: false, sessions: 0, creatable: false, ancestor },
      })
    }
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

// ------------------------------------------------------- dashboard directory

export interface DashboardDirCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** The directory to judge; defaults to the control directory under the state directory. */
  dir?: string
  /** Injectable for tests; the default is this user. */
  uid?: number
  /** The pid whose socket path length is judged; defaults to this process. */
  pid?: number
}

/** The Unix socket limit the control directory is judged against, as `session/control.ts` applies it. */
const SOCKET_PATH_LIMIT = 100

/**
 * The dashboard directory (`$XDG_STATE_HOME/vajra/control`, beside the
 * activity record): a session makes it mode 0700 for its control socket, the
 * dashboard's only way to act on that session, and the socket authority is
 * that directory's permissions. Doctor only reads it, like the activity
 * directory: missing is fine (the first session creates it 0700), a link,
 * another user's directory or a looser mode is a problem with the exact fix,
 * and a path too long for a Unix socket is only `info` — the session still
 * runs, it just cannot be controlled from the dashboard.
 */
export function checkDashboardDir(options: DashboardDirCheckOptions = {}): DoctorRow {
  const env = options.env ?? process.env
  const dir = options.dir ?? controlDir(env as NodeJS.ProcessEnv)
  const pid = options.pid ?? process.pid
  const socketPath = join(dir, `${Math.trunc(pid)}.sock`)
  const socketPathBytes = Buffer.byteLength(socketPath)
  const fits = socketPathBytes <= SOCKET_PATH_LIMIT
  const base = { path: dir, dir, socketPath, socketPathBytes, socketLimitBytes: SOCKET_PATH_LIMIT, fits }
  const tooLong = (mode: string | null = null): DoctorRow => row({
    id: 'dashboard-dir',
    name: 'Dashboard',
    status: 'info',
    text: `${dir}: socket path too long (${socketPathBytes} bytes, limit about ${SOCKET_PATH_LIMIT}); the dashboard cannot control sessions here; shorten XDG_STATE_HOME`,
    fix: 'shorten XDG_STATE_HOME so a session control socket path fits about 100 bytes',
    data: { ...base, exists: true, mode, symlink: false },
  })
  let info: ReturnType<typeof lstatSync> | null = null
  try {
    info = lstatSync(dir)
  } catch {
    info = null
  }
  if (info === null) {
    const ancestor = uncreatableAncestor(dir)
    if (ancestor !== null) {
      return row({
        id: 'dashboard-dir',
        name: 'Dashboard',
        status: 'problem',
        text: `${dir}: cannot be created (${ancestor} is not a writable directory)`,
        detail: 'a session would fail to create its control socket directory here, so the dashboard could not control sessions',
        fix: `point XDG_STATE_HOME at a writable directory (or make ${ancestor} writable), then run \`vajra doctor\` again`,
        data: { ...base, exists: false, mode: null, symlink: false, creatable: false, ancestor },
      })
    }
    if (!fits) {
      const tooLongRow = tooLong()
      return { ...tooLongRow, data: { ...tooLongRow.data, exists: false } }
    }
    return row({
      id: 'dashboard-dir',
      name: 'Dashboard',
      status: 'ok',
      text: `${dir}: not present yet (will be created mode 0700 on first session); socket path fits (${socketPathBytes} of about ${SOCKET_PATH_LIMIT} bytes)`,
      data: { ...base, exists: false, mode: null, symlink: false },
    })
  }
  if (info.isSymbolicLink()) {
    return row({
      id: 'dashboard-dir',
      name: 'Dashboard',
      status: 'problem',
      text: `${dir}: is a symbolic link`,
      detail: 'the control directory is a symbolic link; a session refuses to put its control socket through a link',
      fix: `remove the link yourself (\`unlink ${dir}\`) and let Vajra create a real mode-0700 directory, or point XDG_STATE_HOME at another directory`,
      data: { ...base, exists: true, mode: null, symlink: true },
    })
  }
  if (!info.isDirectory()) {
    return row({
      id: 'dashboard-dir',
      name: 'Dashboard',
      status: 'problem',
      text: `${dir}: is not a directory`,
      detail: 'the control path exists but is not a directory, so no session can put a control socket there',
      fix: `move ${dir} aside yourself and let Vajra create a real mode-0700 directory, or point XDG_STATE_HOME at another directory`,
      data: { ...base, exists: true, mode: null, symlink: false },
    })
  }
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null)
  const mode = info.mode & 0o777
  const modeText = mode.toString(8).padStart(3, '0')
  if (uid !== null && info.uid !== uid) {
    return row({
      id: 'dashboard-dir',
      name: 'Dashboard',
      status: 'problem',
      text: `${dir}: is not owned by this user`,
      detail: 'the control directory belongs to another user; a session will not make a private socket directory it does not own',
      fix: `remove ${dir} yourself and let Vajra create a real mode-0700 directory, or point XDG_STATE_HOME at another directory`,
      data: { ...base, exists: true, mode: modeText, symlink: false },
    })
  }
  if (mode !== 0o700) {
    return row({
      id: 'dashboard-dir',
      name: 'Dashboard',
      status: 'problem',
      text: `${dir}: mode ${modeText} (expected 0700)`,
      detail: `the control directory is mode ${modeText}; group or other users could reach a session's control socket${fits ? '' : `, and its socket path is also too long (${socketPathBytes} bytes, limit about ${SOCKET_PATH_LIMIT})`}`,
      fix: `chmod 700 ${dir}`,
      data: { ...base, exists: true, mode: modeText, symlink: false },
    })
  }
  if (!fits) return tooLong(modeText)
  return row({
    id: 'dashboard-dir',
    name: 'Dashboard',
    status: 'ok',
    text: `${dir} (mode 0700); socket path fits (${socketPathBytes} of about ${SOCKET_PATH_LIMIT} bytes)`,
    data: { ...base, exists: true, mode: modeText, symlink: false },
  })
}

// ---------------------------------------------------------------------- user

export interface UserCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** The uid to judge; defaults to this process's. Injectable so a test can describe a root machine. */
  uid?: number | null
}

/**
 * The user row, present only when this process runs as root (uid 0): a session
 * refuses to start as root (see `guard/enforcement.ts` `rootVerdict`), so
 * doctor says so here, where the one fix is visible before anyone tries. With
 * `VAJRA_ALLOW_ROOT=1` the row is `info` (the opt-in is named, never silent);
 * for a normal user there is no row at all.
 */
export function checkUser(options: UserCheckOptions = {}): DoctorRow | null {
  const env = options.env ?? process.env
  const uid = options.uid !== undefined ? options.uid : (typeof process.getuid === 'function' ? process.getuid() : null)
  if (uid !== 0) return null
  if (env.VAJRA_ALLOW_ROOT === '1') {
    return row({
      id: 'user', name: 'User', status: 'info',
      text: 'running as root (uid 0) with VAJRA_ALLOW_ROOT=1; sessions will start as root',
      fix: 'unset VAJRA_ALLOW_ROOT and run as your normal user to keep Vajra state owned by you',
      data: { uid, allowRoot: true },
    })
  }
  return row({
    id: 'user', name: 'User', status: 'problem',
    text: 'running as root (uid 0); a session will refuse to start',
    detail: 'Vajra state (activity record, control sockets, caches) created as root would be root-owned, and an escaped agent would start from uid 0',
    fix: 'run Vajra as your normal user instead; in a disposable container that is root by design, set VAJRA_ALLOW_ROOT=1',
    data: { uid, allowRoot: false },
  })
}

// ------------------------------------------------------------------ project file

/**
 * The project file row: present only when this project's `.vajra.json` has keys that are being ignored because they are
 * looser than the defaults (or than the developer's configuration) and the developer has not trusted this exact file
 * (`vajra trust`). It is `info`, never a problem: the session works, with the stricter protections.
 */
export function projectFileRow(ignored: { project: string; keys: string[] }): DoctorRow {
  return row({
    id: 'project-file', name: 'Project file', status: 'info',
    text: `.vajra.json keys ignored until you trust this file: ${ignored.keys.join(', ')}`,
    fix: 'review them and apply them for this project with: vajra trust',
    data: { project: ignored.project, ignoredKeys: ignored.keys },
  })
}

// ------------------------------------------------------------------ overload

export interface OverloadCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  /**
   * The directory whose filesystem the built-in disk cap is sized from;
   * defaults to the current project, else the current directory.
   */
  projectRoot?: string | null
  /** Bytes free at doctor time, standing in for reading the machine; a test seam like the host sampler. */
  freeBytes?: number
  /** Alias for `freeBytes`, for callers that name the sampled value by what it sizes. */
  diskFreeBytes?: number
  /** Injectable free-space sampler (path in, bytes free out); the default is `statfs` on the project. */
  freeDiskSampler?: (path: string) => number
  /** Alias for `freeDiskSampler`. */
  diskFreeSampler?: (path: string) => number
  /**
   * Flag-equivalent limits to resolve over the configuration, naming the
   * `flag` source. `vajra doctor` itself takes no such flags; this seam is
   * for tests and for a caller that already resolved a run's flags.
   */
  flagLimits?: { maxDiskBytes?: number; maxProcesses?: number }
  /** Alias for `flagLimits`. */
  limits?: { maxDiskBytes?: number; maxProcesses?: number }
}

/**
 * The overload guard row: whether it runs, and the effective thresholds a
 * session starts with — the built-in defaults, with the user configuration's
 * `default.overload` over them (doctor has no one agent, so the `default`
 * section is the standing setting every launch inherits; a per-agent section
 * overrides it for that agent's sessions). Turning the guard off in the
 * configuration is the developer's own choice, so it is `info`, never a
 * failure; a configuration that cannot be read is already the Config row's
 * problem, repeated here so this row never looks quietly default.
 *
 * The row also names the session `limits`: the effective disk growth cap —
 * a flag's, the user configuration's, or the built-in default computed from
 * the free space now present (half of it, at least 1 GiB; `0` in a file or
 * flag turns it off, and is named `disabled`) — and the session process
 * limit, which has no default. Like the overload thresholds, these are the
 * `default` section's standing settings, not one project's floored result.
 */
export function checkOverload(options: OverloadCheckOptions = {}): DoctorRow {
  const env = options.env ?? process.env
  const base = {
    graceSeconds: DEFAULT_LIMITS.graceMs / 1000,
    graceMs: DEFAULT_LIMITS.graceMs,
    loadWarnPerCore: DEFAULT_LIMITS.loadWarn,
    loadHardPerCore: DEFAULT_LIMITS.loadHard,
    memoryWarnFreeFraction: DEFAULT_LIMITS.memoryWarnFree,
    memoryHardFreeFraction: DEFAULT_LIMITS.memoryHardFree,
    processesWarn: DEFAULT_LIMITS.processesWarn,
    processesHard: DEFAULT_LIMITS.processesHard,
  }
  let overload: ReturnType<typeof effectiveUserSettings>['overload']
  let sources: ReturnType<typeof effectiveUserSettings>['overloadSources']
  let limits: ReturnType<typeof effectiveUserSettings>['limits']
  try {
    const config = loadUserConfig(userConfigPath(env), env)
    const effective = config === null ? null : effectiveUserSettings(config, null)
    overload = effective?.overload
    sources = effective?.overloadSources
    limits = effective?.limits
  } catch (error) {
    return row({
      id: 'overload-guard',
      name: 'Overload guard',
      status: 'problem',
      text: 'the user configuration could not be read, so its overload limits cannot be known',
      detail: doctorOneLine(error instanceof Error ? error.message : String(error)),
      fix: 'fix the configuration (`vajra config validate` names the file and key), then run `vajra doctor` again',
      data: {
        enabled: null, ...base, maxMemory: null, maxMemoryBytes: null, maxCpuCores: null, source: 'user config',
        maxDisk: null, maxDiskBytes: null, maxDiskSource: null, maxDiskOrigin: null, maxDiskDisabled: null,
        maxProcesses: null, maxProcessesSource: null, maxProcessesDisabled: null,
        limits: { maxDiskBytes: null, maxDisk: null, maxDiskSource: null, maxDiskOrigin: null, maxDiskDisabled: null, maxProcesses: null, maxProcessesSource: null, maxProcessesDisabled: null, diskFreeBytes: null },
      },
    })
  }
  // The effective session limits: a flag (the seam above; doctor itself has none) over the user
  // configuration's `default.limits`, over the built-in defaults — the disk cap sized from the
  // free space present now, on the current project's filesystem.
  const doctorPath = options.projectRoot ?? currentProjectRoot() ?? process.cwd()
  const sampler = options.freeDiskSampler ?? options.diskFreeSampler ?? freeDiskBytes
  const freeBytes = options.freeBytes ?? options.diskFreeBytes ?? sampler(doctorPath)
  const flagLimits = options.flagLimits ?? options.limits
  const resolvedLimits = resolveEffectiveLimits({
    ...(flagLimits !== undefined ? { flag: flagLimits } : {}),
    ...(limits !== undefined ? { configured: limits, configuredSource: 'user config' as const } : {}),
    freeBytes,
  })
  const maxDiskSource = resolvedLimits.maxDiskDisabled ? 'disabled' : resolvedLimits.maxDiskSource
  const limitsData = {
    maxDiskBytes: resolvedLimits.maxDiskBytes,
    maxDisk: resolvedLimits.maxDisk,
    maxDiskSource,
    maxDiskOrigin: resolvedLimits.maxDiskSource,
    maxDiskDisabled: resolvedLimits.maxDiskDisabled,
    maxProcesses: resolvedLimits.maxProcesses,
    maxProcessesSource: resolvedLimits.maxProcessesSource,
    maxProcessesDisabled: resolvedLimits.maxProcessesDisabled,
    /** The free space measured in this check, which the built-in default cap is half of. */
    diskFreeBytes: freeBytes,
  }
  // The built-in phrase names what was measured — the free space now present that the cap is half
  // of (floored at 1 GiB) — so the number can be checked against the disk, not just taken on trust.
  const diskPhrase = resolvedLimits.maxDiskDisabled
    ? `disk growth limit disabled (source: disabled; origin: ${resolvedLimits.maxDiskSource})`
    : resolvedLimits.maxDiskSource === 'built-in defaults'
      ? `disk growth limit ${formatSize(resolvedLimits.maxDiskBytes as number)} (source: built-in defaults; half of ${formatSize(freeBytes)} free, floored at 1 GiB)`
      : `disk growth limit ${formatSize(resolvedLimits.maxDiskBytes as number)} (source: ${resolvedLimits.maxDiskSource})`
  const processesPhrase = resolvedLimits.maxProcessesDisabled
    ? `session processes no limit (source: ${resolvedLimits.maxProcessesSource}; 0 disables)`
    : `session processes ${resolvedLimits.maxProcesses ?? 'no limit'} (source: ${resolvedLimits.maxProcessesSource})`
  const fromConfig = sources !== undefined && Object.values(sources).some(value => value !== undefined)
  const sourceName = fromConfig ? 'user config' : 'built-in defaults'
  const fieldSource = (value: string | undefined): string => value !== undefined ? 'user config' : 'built-in defaults'
  const graceSeconds = overload?.graceSeconds ?? base.graceSeconds
  const maxMemory = overload?.maxMemory ?? (overload?.maxMemoryBytes !== undefined ? formatOverloadSize(overload.maxMemoryBytes) : null)
  const data = {
    enabled: overload?.enabled ?? true,
    ...base,
    graceSeconds,
    maxMemory,
    maxMemoryBytes: overload?.maxMemoryBytes ?? null,
    maxCpuCores: overload?.maxCpuCores ?? null,
    source: sourceName,
    ...limitsData,
    limits: { ...limitsData },
    sources: {
      enabled: fieldSource(sources?.enabled),
      maxMemory: fieldSource(sources?.maxMemory),
      maxCpu: fieldSource(sources?.maxCpu),
      graceSeconds: fieldSource(sources?.graceSeconds),
      maxDisk: maxDiskSource,
      maxProcesses: resolvedLimits.maxProcessesSource,
    },
  }
  if (overload?.enabled === false) {
    return row({
      id: 'overload-guard',
      name: 'Overload guard',
      status: 'info',
      text: `off in your configuration (the default section); sessions run without overload protection unless a flag or a project file turns it back on; ${diskPhrase}; ${processesPhrase}`,
      fix: 'to turn it back on, run `vajra config unset default overload.enabled`',
      data,
    })
  }
  const thresholds = `grace ${graceSeconds}s (source: ${fieldSource(sources?.graceSeconds)}); load warns at ${DEFAULT_LIMITS.loadWarn}/core, acts at ${DEFAULT_LIMITS.loadHard}/core; memory warns under ${DEFAULT_LIMITS.memoryWarnFree * 100}% available, acts under ${DEFAULT_LIMITS.memoryHardFree * 100}%; processes warn ${DEFAULT_LIMITS.processesWarn}, act ${DEFAULT_LIMITS.processesHard}; session memory ${maxMemory ?? 'no limit'} (source: ${fieldSource(sources?.maxMemory)}), session cpu ${overload?.maxCpuCores ?? 'no limit'} cores (source: ${fieldSource(sources?.maxCpu)}); ${diskPhrase}, ${processesPhrase}`
  return row({
    id: 'overload-guard',
    name: 'Overload guard',
    status: 'ok',
    text: `on (${sourceName}): ${thresholds}`,
    data,
  })
}

// ------------------------------------------------------------------ cgroup

export interface CgroupCheckOptions {
  /** A probe result standing in for reading this machine; the default probes it. */
  probe?: CgroupProbe
}

/**
 * The cgroup2 row, in the automatic mode's terms: whether a session started here with no cgroup
 * flag gets kernel limits — a cgroup2 mount and a delegated, writable, user-owned parent (this
 * process's own cgroup, then its ancestors, judged in `session/cgroup.ts`) enabling the pids
 * controller for a child cgroup there. That is the controller the built-in default cap needs;
 * a session that also sets a memory or CPU limit needs that controller enabled too, and degrades
 * to the polling guards (recording why) when it is not — the launches still verify each limit
 * they apply. Unavailable is `info`, never a problem: the polling overload guard and guardrails
 * run either way, and nothing about a session's confinement changes.
 */
export function checkCgroup(options: CgroupCheckOptions = {}): DoctorRow {
  const probe = options.probe ?? probeCgroup({ neededControllers: ['pids'], requireUserOwned: true })
  const defaultMaxProcesses = defaultProcessCapTasks(cpus().length)
  const data = {
    available: probe.available,
    mode: 'auto',
    active: probe.available,
    mountPath: probe.mountPath,
    parentDir: probe.parentDir,
    ownCgroupDir: probe.ownCgroupDir,
    controllers: probe.controllers,
    subtreeControllers: probe.subtreeControllers,
    missingControllers: probe.missingControllers,
    neededControllers: probe.neededControllers ?? ['pids'],
    defaultMaxProcesses,
  }
  if (probe.available) {
    return row({
      id: 'cgroup',
      name: 'Cgroups',
      status: 'ok',
      text: `auto: active (${probe.parentDir}); cgroup2 at ${probe.mountPath} enables pids for a child cgroup there (built-in kernel process cap pids.max ${defaultMaxProcesses}; a memory or CPU limit you set applies too when its controller is enabled; --cgroup-dir <path> forces a named parent, --no-cgroup turns auto off)`,
      data,
    })
  }
  return row({
    id: 'cgroup',
    name: 'Cgroups',
    status: 'info',
    text: `auto: unavailable (${doctorOneLine(probe.reason ?? 'cgroup2 cannot be used here')}; fix: ${AUTO_CGROUP_FIX})`,
    fix: `${AUTO_CGROUP_FIX}; without it the polling overload guard still applies`,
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
  /** Bubblewrap path already resolved by the caller; null means none resolved. Unset means resolve it here, safely (see view/bwrap-resolution.ts). */
  bwrapPath?: string | null
  /** The shared refusal text when resolution found candidates but refused every one; shown instead of "not installed". */
  bwrapRejection?: string | null
  /** The project whose own `bwrap` must not be run when resolving here; defaults to the current project (see `checkAgents`). */
  projectRoot?: string | null
  /** Test seam: the system candidate paths resolution tries before `PATH`. */
  systemPaths?: readonly string[]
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

/**
 * The bubblewrap a probe will use: the caller's resolved path when given,
 * else a fresh safe resolution against the project (so a repository's own
 * `bwrap` first on PATH is refused or skipped here exactly as at a launch).
 * `rejection` is the shared refusal text when candidates were found but
 * every one was refused, so the row can say that instead of "not installed".
 */
function resolveProbeBwrap(options: RestrictedProbeOptions | CommandRecordingProbeOptions): { bwrapPath: string | null; rejection: string | null } {
  if (options.bwrapPath !== undefined) {
    return { bwrapPath: options.bwrapPath, rejection: options.bwrapRejection ?? null }
  }
  const env = options.env ?? process.env
  const resolution = resolveBubblewrap({
    env,
    projectRoot: options.projectRoot !== undefined ? options.projectRoot : currentProjectRoot(),
    ...(options.systemPaths !== undefined ? { systemPaths: options.systemPaths } : {}),
  })
  return {
    bwrapPath: resolution.path,
    rejection: resolution.path === null && resolution.rejected.length > 0 ? bwrapRefusalMessage(resolution) : null,
  }
}

/** Pin the resolved absolute path into a throwaway subprocess's environment, so it execs the file judged here and never re-resolves through PATH (where the current project's `bwrap` would no longer be "inside" its throwaway project). */
function pinnedBwrapEnv(bwrapPath: string | null): Record<string, string> {
  return bwrapPath !== null && isAbsolute(bwrapPath) ? { [BWRAP_ENV]: bwrapPath } : {}
}

function probeNamespaceDefault(bwrapPath: string, env: NodeJS.ProcessEnv): { works: boolean; detail: string; reason: string | null } {
  // Same arguments as view/launch.ts probeNetworkNamespace, spawned here so
  // the display variables rule applies to this process too. The path is the
  // caller's resolved absolute one; re-verify that exact file (`fstat`)
  // before exec'ing it, as the launch probe does.
  let path = bwrapPath
  if (isAbsolute(bwrapPath)) {
    try {
      path = verifyBwrapExecutable(bwrapPath, { env }).path
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
    }
  }
  const tried = spawnSync(path, ['--ro-bind', '/', '/', '--unshare-net', '--dev', '/dev', '--proc', '/proc', 'true'], {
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
  if (/no trusted bubblewrap|was refused/.test(text)) return BWRAP_REFUSAL_FIX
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

  const { bwrapPath, rejection } = resolveProbeBwrap(options)
  if (bwrapPath === null) {
    return fail(rejection ?? 'bubblewrap (bwrap) is not installed, so no network namespace can be created')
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
      // Pin the resolved bubblewrap for the throwaway run (see pinnedBwrapEnv).
      ...pinnedBwrapEnv(bwrapPath),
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

// ------------------------------------------------------- command recording

export interface CommandRecordingProbeOptions {
  env?: Readonly<Record<string, string | undefined>>
  /** Bubblewrap path already resolved by the caller; null means none resolved. Unset means resolve it here, safely (see view/bwrap-resolution.ts). */
  bwrapPath?: string | null
  /** The shared refusal text when resolution found candidates but refused every one; shown instead of "not installed". */
  bwrapRejection?: string | null
  /** The project whose own `bwrap` must not be run when resolving here; defaults to the current project (see `checkAgents`). */
  projectRoot?: string | null
  /** Test seam: the system candidate paths resolution tries before `PATH`. */
  systemPaths?: readonly string[]
  /** Injectable traced-run starter for tests; the default spawns this build's `vajra run` in a throwaway project. */
  run?: (input: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => RestrictedRunResult
  timeoutMs?: number
  /** Parent directory for the throwaway project tree. Defaults to the OS temporary directory. */
  tmpRoot?: string
  /** The CLI entry point the default runner spawns; defaults to the index.js beside this file. */
  indexJs?: string
}

const RECORDING_PROBE = 'vajra run --headless --trace-exec --network open -- true (throwaway project)'

/**
 * Command recording, probed the way a session would meet it: one tiny
 * confined `true` with exec tracing on, in a throwaway project with its own
 * HOME/XDG tree, killed at a short deadline. The network is open for this
 * probe only, so the row measures tracing and not the proxy the Restricted
 * row already covers. A tracer that cannot start is not a problem: the
 * session runs untraced and says so on stderr (`tracing could not start`),
 * confinement unchanged, so this row is `info` naming that outcome and the
 * cause, never a doctor failure. Success is a clean exit with no such line:
 * `true` itself may exec before the filter is up, so no event is owed.
 */
export async function probeCommandRecording(options: CommandRecordingProbeOptions = {}): Promise<DoctorRow> {
  const env = options.env ?? process.env
  const cleanEnv = sanitizedEnv(env)
  const timeoutMs = options.timeoutMs ?? 30_000
  const unavailable = (cause: string): DoctorRow => row({
    id: 'command-recording',
    name: 'Recording',
    status: 'info',
    text: 'exec tracing cannot start here; sessions will run without recording commands',
    detail: doctorOneLine(cause),
    fix: 'confinement is unchanged; start sessions with --no-trace to turn the note off',
    data: { probe: RECORDING_PROBE, tracingAvailable: false },
  })
  const { bwrapPath, rejection } = resolveProbeBwrap(options)
  if (bwrapPath === null) {
    return unavailable(rejection ?? 'bubblewrap (bwrap) is not installed, so no confined run can start tracing')
  }
  const parent = options.tmpRoot ?? tmpdir()
  let root: string
  try {
    root = mkdtempSync(join(parent, 'vajra-doctor-'))
  } catch (error) {
    return unavailable(`cannot make a throwaway project under ${parent}: ${doctorOneLine(error instanceof Error ? error.message : String(error))}`)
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
      // Pin the resolved bubblewrap for the throwaway run (see pinnedBwrapEnv).
      ...pinnedBwrapEnv(bwrapPath),
    }
    const run = options.run ?? (({ project: proj, env: runEnvironment, timeoutMs: limit }: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }): RestrictedRunResult => {
      const indexJs = options.indexJs ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js')
      const result = spawnSync(process.execPath, [indexJs, 'run', '--headless', '--trace-exec', '--network', 'open', '--project', proj, '--', 'true'], {
        cwd: proj,
        env: runEnvironment,
        timeout: limit,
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
            ? `the traced run did not finish within ${Math.round(limit / 1000)}s`
            : doctorOneLine(result.error.message)
          : null,
      }
    })
    const result = run({ project, env: runEnv, timeoutMs })
    if (result.error !== null) return unavailable(result.error)
    if (result.status !== 0) {
      const cause = causeFromStderr(result.stderr)
      return unavailable(cause === '' ? `the traced run of true exited ${result.status ?? 'with an error'}` : cause)
    }
    // A session whose tracer failed still exits 0 and runs untraced; the
    // one stderr line naming that is the difference between recorded and not.
    const traceLine = result.stderr.split('\n').map(line => line.trim()).find(line => line.includes('tracing could not start'))
    if (traceLine !== undefined) return unavailable(traceLine)
    return row({
      id: 'command-recording',
      name: 'Recording',
      status: 'ok',
      text: 'exec tracing of true: works (a throwaway confined true with exec tracing on)',
      data: { probe: RECORDING_PROBE, tracingAvailable: true },
    })
  } finally {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* best effort: the tree holds only the probe's own files */ }
  }
}
