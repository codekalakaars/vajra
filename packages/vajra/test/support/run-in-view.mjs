#!/usr/bin/env node
// Test-only full-stack launch (bubblewrap builds the view, shell-inner applies Landlock and seccomp): the guard-only helper is not enough for a workflow test, because the view is what makes a path read-only before Landlock is asked.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', '..', 'dist')
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { auditGitState, formatGitAudit } = await import(pathToFileURL(join(dist, 'session', 'git-audit.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { startNetworkSession } = await import(pathToFileURL(join(dist, 'network', 'session.js')).href)
const { trustPolicyFile } = await import('./trust.mjs')

// These harnesses run a policy to test what it enforces, not consent: the developer's consent is recorded for the file as-is the way `vajra trust --yes` records it; `options.trust: false` leaves it out for a test about consent itself.
function enterStateDir(home, projectRoot, options) {
  const saved = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(home, '.local', 'state')
  if (options.trust !== false && projectRoot !== undefined && existsSync(join(projectRoot, '.vajra.json'))) {
    try { trustPolicyFile(projectRoot, process.env) } catch {   }
  }
  return saved
}

function restoreStateDir(saved) {
  if (saved === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = saved
}

function applyOptionEnv(options) {
  const previous = {}
  for (const [name, value] of Object.entries(options.env ?? {})) {
    previous[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = String(value)
  }
  return previous
}

function restoreOptionEnv(previous) {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function launchOptions(options, networkSession, projectRoot) {
  const out = {}
  if (!networkSession && options.networkMode === undefined) {
    let namesNetwork = false
    try { namesNetwork = readFileSync(join(projectRoot ?? '', '.vajra.json'), 'utf-8').includes('"network"') } catch {   }
    if (!namesNetwork) out.networkMode = 'open'
  }
  if (options.networkMode !== undefined) out.networkMode = options.networkMode
  if (networkSession) out.network = networkSession
  if (options.allowUnscrubbedGitConfig) out.allowUnscrubbedGitConfig = true
  if (options.agent !== undefined || options.directCommand !== undefined) {
    out.command = options.directCommand ?? ['env']
    if (options.agent !== undefined) out.agent = options.agent
  }
  if (options.preset !== undefined) out.preset = options.preset
  if (options.verbose !== undefined) out.verbose = options.verbose
  if (options.headless !== undefined) out.headless = options.headless
  if (options.noNotice !== undefined) out.noNotice = options.noNotice
  if (options.workingDir !== undefined) out.workingDir = options.workingDir
  if (options.cwd !== undefined) out.workingDir = options.cwd
  return out
}

export function runInView(projectRoot, command, bwrapPath = 'bwrap', options = {}) {
  const temporary = options.home === undefined
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'vajra-home-'))
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  let launch
  let optionPrevious = {}
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = options.gitConfigGlobal ?? '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  optionPrevious = applyOptionEnv(options)
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = options.gitConfigGlobal ?? '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  const savedState = enterStateDir(home, projectRoot, options)
  try {
    launch = prepareLaunch(projectRoot, bwrapPath, null, launchOptions(options, undefined, projectRoot))
    // Tests must not consult the developer's Git configuration.
    launch.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
    launch.env.GIT_CONFIG_SYSTEM = process.env.GIT_CONFIG_SYSTEM
    launch.env.VAJRA_TEST_COMMAND = command
    const result = spawnSync(launch.command, launch.args, { encoding: 'utf-8', env: launch.env })
    const endAudit = launch.gitAudit ? formatGitAudit(auditGitState(projectRoot, launch.gitAudit)).join('') : ''
    const startup = options.printLaunchMessages ? launch.messages.join('') : ''
    return { status: result.status, stdout: result.stdout ?? '', stderr: `${startup}${result.stderr ?? ''}${endAudit}` }
  } finally {
    restoreStateDir(savedState)
    restoreOptionEnv(optionPrevious)
    if (previous.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previous.HOME
    if (previous.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous.GIT_CONFIG_GLOBAL
    if (previous.GIT_CONFIG_SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = previous.GIT_CONFIG_SYSTEM
    launch?.cleanup()
    if (temporary) rmSync(home, { recursive: true, force: true })
  }
}

export async function runInViewAsync(projectRoot, command, bwrapPath = 'bwrap', options = {}) {
  const temporary = options.home === undefined
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'vajra-home-'))
  const previous = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM }
  const networkLog = []
  let session = null
  let launch = null
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = options.gitConfigGlobal ?? '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  const optionPrevious = applyOptionEnv(options)
  process.env.HOME = home
  process.env.GIT_CONFIG_GLOBAL = options.gitConfigGlobal ?? '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  const savedState = enterStateDir(home, projectRoot, options)
  try {
    const policy = loadProjectPolicy(projectRoot)
    if (policy.network.mode === 'restricted') {
      session = await startNetworkSession({
        allow: policy.network.effective,
        ...(options.resolver ? { resolver: options.resolver } : {}),
        ...(options.connector ? { connector: options.connector } : {}),
        ...(options.startProxy ? { startProxy: options.startProxy } : {}),
        write: options.networkWrite ?? (line => networkLog.push(line)),
      })
    }
    launch = prepareLaunch(projectRoot, bwrapPath, null, launchOptions(options, session))
    launch.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
    launch.env.GIT_CONFIG_SYSTEM = process.env.GIT_CONFIG_SYSTEM
    launch.env.VAJRA_TEST_COMMAND = command
    const result = await new Promise(resolve => {
      const child = spawn(launch.command, launch.args, { env: launch.env })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.once('error', error => resolve({ status: 1, stdout, stderr: `${stderr}${error.message}` }))
      child.once('exit', (code, signal) => resolve({ status: code ?? (signal ? 128 : 1), stdout, stderr }))
    })
    const endAudit = launch.gitAudit ? formatGitAudit(auditGitState(projectRoot, launch.gitAudit)).join('') : ''
    const startup = options.printLaunchMessages ? launch.messages.join('') : ''
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: `${startup}${result.stderr}${endAudit}`,
      denials: session === null ? [] : [...session.denials],
      networkLog,
      socketPath: session?.socketPath ?? null,
      runtimeDirectory: session === null ? null : dirname(session.socketPath),
    }
  } finally {
    restoreStateDir(savedState)
    restoreOptionEnv(optionPrevious)
    if (previous.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previous.HOME
    if (previous.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous.GIT_CONFIG_GLOBAL
    if (previous.GIT_CONFIG_SYSTEM === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = previous.GIT_CONFIG_SYSTEM
    if (session !== null) await session.close()
    launch?.cleanup()
    if (temporary) rmSync(home, { recursive: true, force: true })
  }
}
