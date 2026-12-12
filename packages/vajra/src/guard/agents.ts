import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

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
}

export type AgentName = 'claude' | 'opencode' | 'codex'

export interface AgentEnv {
  home: string
  env: Readonly<Record<string, string | undefined>>
}

function overridden(e: AgentEnv, variable: string): string | null {
  const value = e.env[variable]
  return value && value.startsWith('/') ? value : null
}

function xdg(e: AgentEnv, variable: string, fallback: string): string {
  return overridden(e, variable) ?? join(e.home, fallback)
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
  note('codex', 'CODEX_HOME', '~/.codex')
  return notes
}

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
      join(xdg(e, 'XDG_STATE_HOME', '.local/state'), 'opencode'),
      join(xdg(e, 'XDG_CACHE_HOME', '.cache'), 'opencode'),
    ],
    read: e => [join(xdg(e, 'XDG_CONFIG_HOME', '.config'), 'opencode')],
    readDirs: e => [join(xdg(e, 'XDG_CONFIG_HOME', '.config'), 'opencode')],
    env: ['OPENCODE_*', 'XDG_*'],
    note: 'its config directory is read-only: an agent that could edit it could change its own permissions or add plugins',
  },
  {
    name: 'codex',
    networkPresets: ['openai', 'chatgpt'],
    commands: ['codex'],
    write: e => [overridden(e, 'CODEX_HOME') ?? join(e.home, '.codex')],
    read: () => [],
    env: ['OPENAI_*', 'CODEX_*'],
    note: 'it also applies a sandbox of its own, which stacks inside this one',
  },
]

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
    } catch {   }
  }
  return out
}

export function pathInsideDir(path: string, root: string): boolean {
  const inside = (candidate: string): boolean => candidate === root || candidate.startsWith(`${root}/`)
  if (inside(path)) return true
  try { return inside(realpathSync(path)) } catch { return false }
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
    } catch {   }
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
