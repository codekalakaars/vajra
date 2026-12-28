import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { activityRoot } from '../activity/log.js'

// Each profile names only the agent's own state, never a shared parent: ~/.local, ~/.config and ~/.cache hold other programs' secrets.
export interface AgentProfile {
  name: AgentName
  commands: readonly string[]
  networkPresets: readonly string[]
  write: (env: AgentEnv) => string[]
  writeFiles?: (env: AgentEnv) => string[]
  read: (env: AgentEnv) => string[]
  readDirs?: (env: AgentEnv) => string[]
  env: readonly string[]
  note?: string
  setEnv?: Readonly<Record<string, string>>
  // Files inside a granted folder that must not exist in the shell at all: the view rebuilds the folder without them, whatever appears there during the session.
  concealed?: (env: AgentEnv) => readonly ConcealedFiles[]
  // Service directories covered by empty, writable mounts in the session view.
  privateServiceDirs?: (env: AgentEnv) => readonly string[]
  helperLoginHosts?: readonly string[]
  // `apart` is for a helper of the main agent's own kind: that agent can write these folders, so the helper gets nothing of them but a login that was checked. Undefined when a helper simply uses the folders as they are.
  helperSettings?: (env: AgentEnv, apart?: boolean) => HelperSettings | undefined
}

export interface HelperSettings {
  home: string
  // More folders the agent writes, empty and temporary like the first.
  extraHomes?: readonly string[]
  // The agent's own variable for that folder, if it has one. A helper always gets it, with the folder's real path.
  homeVariable?: string
  // Set when the folders the agent only reads stay: the main agent cannot write them either.
  keepsReads?: true
  // Variables the agent takes a login from before it looks in the file, which is then not needed.
  loginEnv?: readonly string[]
  // Variables a helper does not get.
  withoutEnv?: readonly string[]
  // Not one of `files`: whoever starts the helper reads it once and passes on a copy without what renews it (delegate/login.ts). Without one, a helper runs only with a login from `loginEnv`.
  login?: string
  loginFormat?: LoginFormat
  files: readonly string[]
  existingFile?: (name: string) => boolean
  directories: readonly string[]
  serviceDirs: readonly string[]
}

export interface ConcealedFiles {
  dir: string
  writable: boolean
  hide: (name: string) => boolean
  // A writable folder the view binds this Vajra-owned persistent folder at instead of rebuilding the host
  // folder on a tmpfs: the folder in the shell stays a real folder (safe-save renames work, new names
  // persist across sessions), and the host folder is not mounted at all, so nothing written on this
  // machine during the session can appear there. The host folder is read once, to seed the owned copy.
  redirectSource?: (env: AgentEnv) => string
}

export type AgentName = 'claude' | 'opencode' | 'codex'
export type LoginFormat = 'codex' | 'opencode'

// Whether a helper is given anything of the user's own folder for that agent.
export function sharesSettings(settings: HelperSettings): boolean {
  return settings.login !== undefined || settings.files.length > 0 || settings.directories.length > 0 || settings.existingFile !== undefined
}

export interface AgentEnv {
  home: string
  env: Readonly<Record<string, string | undefined>>
}

function overridden(e: AgentEnv, variable: string): string | null {
  const value = e.env[variable]
  return value && value.startsWith('/') ? value : null
}

function claudeHome(e: AgentEnv): string {
  return overridden(e, 'CLAUDE_CONFIG_DIR') ?? join(e.home, '.claude')
}

function codexHome(e: AgentEnv): string {
  return overridden(e, 'CODEX_HOME') ?? join(e.home, '.codex')
}

function xdg(e: AgentEnv, variable: string, fallback: string): string {
  return overridden(e, variable) ?? join(e.home, fallback)
}

// OpenCode's own override for its config folder, which holds its background-service settings.
function opencodeConfigDir(e: AgentEnv): string {
  return overridden(e, 'OPENCODE_CONFIG_DIR') ?? join(xdg(e, 'XDG_CONFIG_HOME', '.config'), 'opencode')
}

// OpenCode's state folder as it exists on this machine: the sandbox never mounts it (see the profile's
// redirectSource), but the guard without the view still has to refuse over the registration files in it.
export function opencodeStateDir(e: AgentEnv): string {
  return join(xdg(e, 'XDG_STATE_HOME', '.local/state'), 'opencode')
}

// The background service (OpenCode 2.5.1) keeps its port and password in the config folder's service.json and its
// running server's address, pid and password in the state folder's service.json, with a service-<channel>.json
// spelling on other channels, a legacy service-<hash>.json beside them, and a service.json.pty-handoff ticket
// file next to the registration. Any of them would let the sandboxed client (or the agent by hand) attach to the
// server outside, whose commands then run outside the sandbox, so none of them may exist in the shell.
export const OPENCODE_SERVICE_FILE = /^service(?:-[^/]+)?\.json(?:\.pty-handoff(?:\.[^/]+)?)?$/

export function isOpenCodeServiceFile(name: string): boolean {
  return OPENCODE_SERVICE_FILE.test(name)
}

export interface IgnoredOverride {
  agent: AgentName
  variable: string
  message: string
}

export function relativeOverrideNotes(env: Readonly<Record<string, string | undefined>>): IgnoredOverride[] {
  const notes: IgnoredOverride[] = []
  const note = (agent: AgentName, variable: string, fallback: string): void => {
    const value = env[variable]
    if (!value || value.startsWith('/')) return
    notes.push({ agent, variable, message: `vajra: ignoring relative ${variable}; using ${fallback}` })
  }
  note('claude', 'CLAUDE_CONFIG_DIR', '~/.claude')
  note('opencode', 'XDG_DATA_HOME', '~/.local/share/opencode')
  note('opencode', 'XDG_STATE_HOME', '~/.local/state/opencode')
  note('opencode', 'XDG_CACHE_HOME', '~/.cache/opencode')
  note('opencode', 'XDG_CONFIG_HOME', '~/.config/opencode')
  note('opencode', 'OPENCODE_CONFIG_DIR', '~/.config/opencode')
  note('codex', 'CODEX_HOME', '~/.codex')
  return notes
}

const CODEX_SERVICE_DIRS = ['app-server-control', 'app-server-daemon']

export const AGENTS: readonly AgentProfile[] = [
  {
    name: 'claude',
    networkPresets: ['anthropic'],
    commands: ['claude'],
    write: e => {
      const dir = overridden(e, 'CLAUDE_CONFIG_DIR')
      return dir
        ? [dir, join(e.home, '.cache', 'claude-cli-nodejs')]
        : [join(e.home, '.claude'), join(e.home, '.claude.json'), join(e.home, '.cache', 'claude-cli-nodejs')]
    },
    writeFiles: e => (overridden(e, 'CLAUDE_CONFIG_DIR') ? [] : [join(e.home, '.claude.json')]),
    helperLoginHosts: ['platform.claude.com:443'],
    // Nothing of the folder: the main agent can be Claude too, and write it, so a setting, hook or instruction from it would let that agent change what a helper does after the user approved its task.
    helperSettings: e => ({
      home: claudeHome(e),
      // Without it .claude.json is kept beside the folder, not in it.
      homeVariable: 'CLAUDE_CONFIG_DIR',
      loginEnv: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
      withoutEnv: ['CLAUDE_CODE_OAUTH_REFRESH_TOKEN'],
      files: [],
      directories: [],
      serviceDirs: [],
    }),
    read: () => [],
    env: ['ANTHROPIC_*', 'CLAUDE_*'],
    note: 'its install directory stays read-only, so it cannot rewrite itself. ~/.claude.json is updated in place, without the lock and temp file Claude would put in your home directory, which stays closed: run one session at a time',
  },
  {
    name: 'opencode',
    networkPresets: ['opencode-go'],
    commands: ['opencode'],
    write: e => [
      join(xdg(e, 'XDG_DATA_HOME', '.local/share'), 'opencode'),
      opencodeStateDir(e),
      join(xdg(e, 'XDG_CACHE_HOME', '.cache'), 'opencode'),
    ],
    // Its database holds the sign-ins and the conversations, and its cache the plugins it runs. The settings are read-only for the main agent too.
    helperSettings: (e, apart = false) => (!apart ? undefined : {
      home: join(xdg(e, 'XDG_DATA_HOME', '.local/share'), 'opencode'),
      extraHomes: [opencodeStateDir(e), join(xdg(e, 'XDG_CACHE_HOME', '.cache'), 'opencode')],
      keepsReads: true,
      login: 'auth.json',
      loginFormat: 'opencode',
      files: [],
      directories: [],
      serviceDirs: [],
    }),
    read: e => [opencodeConfigDir(e)],
    readDirs: e => [opencodeConfigDir(e)],
    env: ['OPENCODE_*', 'XDG_*'],
    note: 'its config directory is read-only: an agent that could edit it could change its own permissions or add plugins. It always runs with its own private server inside the sandbox, and its background-service registration files are hidden',
    concealed: e => [
      { dir: opencodeConfigDir(e), writable: false, hide: isOpenCodeServiceFile },
      // The state folder is writable, and a tmpfs rebuild of it would make it a session-only snapshot:
      // safe-save renames over the bound-back files fail, and new files vanish at the end. So the shell
      // gets Vajra's own persistent copy at this path instead (session/opencode-state.ts), seeded once
      // from the host folder without the registration files. The grant above names this same path, which
      // is where Landlock sees the copy (view and kernel agree, as with the scrubbed git configs).
      {
        dir: opencodeStateDir(e),
        writable: true,
        hide: isOpenCodeServiceFile,
        redirectSource: guest => join(dirname(activityRoot({ HOME: guest.home, XDG_STATE_HOME: guest.env.XDG_STATE_HOME } as NodeJS.ProcessEnv)), 'opencode-state'),
      },
    ],
  },
  {
    name: 'codex',
    networkPresets: ['openai', 'chatgpt'],
    commands: ['codex'],
    write: e => [codexHome(e)],
    privateServiceDirs: e => CODEX_SERVICE_DIRS.map(name => join(codexHome(e), name)),
    helperLoginHosts: ['auth.openai.com:443'],
    helperSettings: (e, apart = false) => ({
      home: codexHome(e),
      homeVariable: 'CODEX_HOME',
      login: 'auth.json',
      loginFormat: 'codex',
      // Without .env, which is there to hold keys.
      files: apart ? [] : ['config.toml', 'managed_config.toml', 'hooks.json', 'environments.toml', 'AGENTS.md', 'AGENTS.override.md'],
      ...(apart ? {} : { existingFile: (name: string) => name.endsWith('.config.toml') }),
      // Its own installer puts the program in there, and then no session can change that part (programPins). Otherwise it is a folder like the others.
      directories: apart ? (programInside('codex', join(codexHome(e), 'packages'), e.env.PATH ?? '') ? ['packages'] : []) : ['agents', 'agent-plugins', 'hooks', 'packages', 'plugins', 'prompts', 'rules', 'skills'],
      serviceDirs: CODEX_SERVICE_DIRS,
    }),
    // With CODEX_HOME set to another folder, Codex's own installer still has the program in the usual one.
    read: e => { const usual = join(e.home, '.codex', 'packages'); return codexHome(e) !== join(e.home, '.codex') && programInside('codex', usual, e.env.PATH ?? '') ? [usual] : [] },
    env: ['OPENAI_*', 'CODEX_*'],
    note: 'its own command sandbox cannot start inside this one (seen with 0.180.0); --sandbox danger-full-access turns it off, and this one still applies',
  },
]

function programInside(name: string, folder: string, pathValue: string): boolean {
  const program = executablesOnPath(name, pathValue)[0]
  return program !== undefined && pathInsideDir(program, folder)
}

export class UnknownAgentError extends Error {}

// Absolute PATH entries only: an empty or relative entry would mean the current directory (a project's own binary).
export function executablesOnPath(name: string, pathValue: string): string[] {
  const out: string[] = []
  for (const dir of pathValue.split(':')) {
    if (!dir.startsWith('/')) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile() && !out.includes(candidate)) out.push(candidate)
    } catch {}
  }
  return out
}

export function pathInsideDir(path: string, root: string): boolean {
  const inside = (candidate: string, folder: string): boolean => candidate === folder || candidate.startsWith(`${folder}/`)
  if (inside(path, root)) return true
  try { return inside(realpathSync(path), root) || inside(realpathSync(path), realpathSync(root)) } catch { return false }
}

export interface InstalledDetection {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  projectRoot?: string | null
}

export function detectInstalledAgents(detection: InstalledDetection = {}): AgentProfile[] {
  const env = detection.env ?? process.env
  const home = detection.home ?? (env.HOME !== undefined && env.HOME.startsWith('/') ? env.HOME : homedir())
  const projectRoot = detection.projectRoot ?? null
  const pathValue = env.PATH ?? ''
  return AGENTS.filter(profile => {
    let stateDir: string | null = null
    try {
      stateDir = profile.write({ home, env })[0] ?? null
    } catch {}
    if (stateDir !== null && existsSync(stateDir)) return true
    return profile.commands
      .flatMap(command => executablesOnPath(command, pathValue))
      .some(candidate => projectRoot === null || !pathInsideDir(candidate, projectRoot))
  })
}

// When nothing is detected, keep the all-agents scope rather than granting no agent at all: a machine with no agent set up yet is exactly where a first login inside Vajra happens.
export function defaultShellAgents(detection: InstalledDetection = {}): AgentProfile[] {
  const installed = detectInstalledAgents(detection)
  return installed.length > 0 ? installed : [...AGENTS]
}

export function agentScopeLine(profiles: readonly AgentProfile[]): string {
  const granted = AGENTS.filter(agent => profiles.some(profile => profile.name === agent.name)).map(agent => agent.name)
  const notGranted = AGENTS.map(agent => agent.name).filter(name => !granted.includes(name))
  const names = granted.length > 0 ? granted.join(', ') : 'none'
  const tail = notGranted.length > 0 ? ` (not granted: ${notGranted.join(', ')})` : ' (all known agents)'
  return `agents: ${names}${tail}; change with --agent <list|all|none>`
}

export function resolveAgents(command: readonly string[], choice: string | undefined, interactive: boolean, detection?: InstalledDetection): AgentProfile[] {
  if (choice !== undefined) {
    const expected = `${AGENTS.map(a => a.name).join(', ')}, all or none`
    const tokens = choice.split(',')
    if (tokens.some(token => token === '')) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
    if (tokens.includes('all') || tokens.includes('none')) {
      if (tokens.length > 1) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
      return tokens[0] === 'all' ? [...AGENTS] : []
    }
    if (tokens.some(name => !AGENTS.some(agent => agent.name === name))) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
    return AGENTS.filter(agent => tokens.includes(agent.name))
  }
  if (interactive) return detection === undefined ? [...AGENTS] : defaultShellAgents(detection)
  const typed = command[0] ? basename(command[0]) : ''
  return AGENTS.filter(agent => agent.commands.includes(typed))
}
