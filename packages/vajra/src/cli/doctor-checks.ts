import { hostEnvironment } from '../guard/host-program.js'
import { spawnSync } from 'node:child_process'
import { cpus } from 'node:os'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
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

export type DoctorRowStatus = 'ok' | 'problem' | 'info'

export interface DoctorRow {
  id: string
  name: string
  status: DoctorRowStatus
  text: string
  detail: string | null
  fix: string | null
  data: Record<string, unknown>
}

function row(partial: Omit<DoctorRow, 'detail' | 'fix' | 'data'> & Partial<Pick<DoctorRow, 'detail' | 'fix' | 'data'>>): DoctorRow {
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

export function doctorOneLine(value: string, max = 200): string {
  const cleaned = value
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    // eslint-disable-next-line no-control-regex -- stripping control bytes is the point
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`
}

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

function causeFromStderr(stderr: string): string {
  const lines = stderr.split('\n').map(line => line.trim()).filter(line => line !== '')
  const named = lines.find(line => /^vajra[:\s]/.test(line) || /refusing|failed|cannot|could not|denied|permission/i.test(line))
  return doctorOneLine(named ?? lines[0] ?? '')
}

export interface LandlockFeature {
  abi: number
  feature: string
  used: boolean
  note: string
}

// Levels above 6 are listed as not used so a newer kernel never looks more confined than it is (only ABI 6 abstract-socket scoping above the floor is turned on).
export const LANDLOCK_FEATURES: readonly Omit<LandlockFeature, 'used'>[] = [
  { abi: 4, feature: 'tcp-port-rules', note: 'TCP connect/bind port rules; not used — the network namespace and egress proxy restrict TCP instead' },
  { abi: 5, feature: 'device-ioctl', note: 'device ioctl restriction; not used — Vajra grants no device nodes' },
  { abi: 6, feature: 'abstract-unix-socket-scoping', note: 'blocks connecting to host abstract unix sockets (X11, D-Bus) made outside the sandbox; used when present (Linux 6.12+)' },
  { abi: 6, feature: 'signal-scoping', note: 'signal scoping; not used' },
  { abi: 7, feature: 'audit-log-control', note: 'Landlock audit-log control; not used' },
  { abi: 8, feature: 'pathname-unix-socket-scoping', note: 'pathname unix socket scoping / restrict-self tsync; not used' },
]

const USED_FEATURES = new Set(['abstract-unix-socket-scoping'])

export function landlockFeatures(abi: number | undefined): LandlockFeature[] {
  if (abi === undefined) return []
  return LANDLOCK_FEATURES
    .filter(feature => feature.abi <= abi)
    .map(feature => ({ ...feature, used: USED_FEATURES.has(feature.feature) && feature.abi <= abi }))
}

export function landlockFeatureSummary(abi: number | undefined): string {
  const features = landlockFeatures(abi)
  if (features.length === 0) return ''
  return `above ABI 3: ${features.map(feature => `ABI ${feature.abi} ${feature.feature}: ${feature.used ? 'used' : 'not used'}`).join('; ')}`
}

export interface VersionRun {
  status: number | null
  stdout: string
  error: string | null
}

export interface AgentCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  timeoutMs?: number
  home?: string
  cwd?: string
  projectRoot?: string | null
  runVersion?: (binary: string, env: NodeJS.ProcessEnv) => VersionRun
}

function currentProjectRoot(): string | null {
  try {
    const resolved = resolveProject()
    return resolved.allowedHomeProject ? null : resolved.projectRoot
  } catch {
    return null
  }
}

function insideProject(path: string, projectRoot: string | null): boolean {
  return projectRoot !== null && pathInsideDir(path, projectRoot)
}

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
      // SIGKILL, not the default SIGTERM: a program that ignores SIGTERM would otherwise keep vajra doctor waiting as long as it likes, and a program on PATH is not trusted to leave when asked.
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

export interface ShellAgentsCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  projectRoot?: string | null
  detect?: (detection: { env: Readonly<Record<string, string | undefined>>; home: string; projectRoot: string | null }) => AgentProfile[]
}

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

export interface ActivityCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  root?: string
  countSessions?: (root: string) => number
}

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

export interface DashboardDirCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  dir?: string
  uid?: number
  pid?: number
}

const SOCKET_PATH_LIMIT = 100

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

export interface UserCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  uid?: number | null
}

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

export function projectFileRow(ignored: { project: string; keys: string[] }): DoctorRow {
  return row({
    id: 'project-file', name: 'Project file', status: 'info',
    text: `a checkout .vajra.json here would loosen ${ignored.keys.join(', ')}; it is not read at launch, so it changes no session (vajra trust only manages the legacy record for such a file)`,
    fix: 'to use a policy file for one run, pass --policy <path> when starting the session; review the file first, since passing it is your consent for that run',
    data: { project: ignored.project, ignoredKeys: ignored.keys },
  })
}

export interface OverloadCheckOptions {
  env?: Readonly<Record<string, string | undefined>>
  projectRoot?: string | null
  freeBytes?: number
  diskFreeBytes?: number
  freeDiskSampler?: (path: string) => number
  diskFreeSampler?: (path: string) => number
  flagLimits?: { maxDiskBytes?: number; maxProcesses?: number }
  limits?: { maxDiskBytes?: number; maxProcesses?: number }
}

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
    diskFreeBytes: freeBytes,
  }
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

export interface CgroupCheckOptions {
  probe?: CgroupProbe
}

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

export interface RestrictedRunResult {
  status: number | null
  stdout: string
  stderr: string
  error: string | null
}

export interface RestrictedProbeOptions {
  env?: Readonly<Record<string, string | undefined>>
  bwrapPath?: string | null
  bwrapRejection?: string | null
  projectRoot?: string | null
  systemPaths?: readonly string[]
  netns?: { works: boolean; detail: string; reason: string | null }
  probeNamespace?: (bwrapPath: string) => { works: boolean; detail: string; reason: string | null }
  startProxySession?: (options: { runtimeBase?: string }) => Promise<NetworkSession>
  runtimeBase?: string
  run?: (input: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => RestrictedRunResult
  timeoutMs?: number
  tmpRoot?: string
  indexJs?: string
}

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
    env: hostEnvironment(env),
    input: '',
  })
  if (tried.status === 0) return { works: true, detail: 'works: bubblewrap can create a private network namespace', reason: null }
  const reason = ((typeof tried.stderr === 'string' ? tried.stderr : '') || tried.error?.message || `exit status ${tried.status}`).trim()
  return { works: false, detail: `cannot create a network namespace: ${reason}`, reason }
}

function restrictedFix(cause: string, socketPathTooLong = false): string {
  const text = cause.toLowerCase()
  if (/no trusted bubblewrap|was refused/.test(text)) return BWRAP_REFUSAL_FIX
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
      } catch {}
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
      ...pinnedBwrapEnv(bwrapPath),
    }
    const run = options.run ?? (({ project: proj, env: runEnvironment, timeoutMs: limit }: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }): RestrictedRunResult => {
      const indexJs = options.indexJs ?? join(dirname(fileURLToPath(import.meta.url)), 'index.js')
      const result = spawnSync(process.execPath, [indexJs, 'run', '--headless', '--network', 'restricted', '--project', proj, '--', 'true'], {
        cwd: proj,
        env: runEnvironment,
        timeout: limit,
        // SIGKILL: a run that does not leave when asked must not keep doctor waiting; bubblewrap's --die-with-parent takes the sandbox with it.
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
    } catch {}
  }
}

export interface CommandRecordingProbeOptions {
  env?: Readonly<Record<string, string | undefined>>
  bwrapPath?: string | null
  bwrapRejection?: string | null
  projectRoot?: string | null
  systemPaths?: readonly string[]
  run?: (input: { project: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => RestrictedRunResult
  timeoutMs?: number
  tmpRoot?: string
  indexJs?: string
}

const RECORDING_PROBE = 'vajra run --headless --trace-exec --network open -- true (throwaway project)'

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
    } catch {}
  }
}
