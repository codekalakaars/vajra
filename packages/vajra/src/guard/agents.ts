import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/**
 * What a known coding agent needs beyond the project, so `vajra guard claude` works
 * without a list of flags. Each profile names only the agent's own state: never a
 * shared parent such as `~/.local`, `~/.config` or `~/.cache`, which hold other
 * programs' secrets.
 *
 * Paths that do not exist on this machine are skipped by the policy, so a profile
 * can list a location the agent only creates after it has been used.
 */
export interface AgentProfile {
  name: AgentName
  /** What a person types to start it. */
  commands: readonly string[]
  /**
   * The network presets (see guard/network-policy.ts) holding the hosts this agent needs, so a restricted
   * network lets its model API through and nothing else. Only measured hosts are in a preset.
   */
  networkPresets: readonly string[]
  /** Where it keeps config, login and history, which it must be able to change. */
  write: (env: AgentEnv) => string[]
  /**
   * The entries in `write` that are files, not directories. A direct run makes the missing
   * state directories so the agent can start on a fresh home; an entry here must be left
   * alone, because an empty directory in place of the agent's file would break it.
   */
  writeFiles?: (env: AgentEnv) => string[]
  /** Where it reads its configuration but has no reason to change it. */
  read: (env: AgentEnv) => string[]
  /**
   * The entries in `read` that are directories the agent runs `mkdir -p` on at every start, even
   * when it has no config to read. The sandbox home is read-only, so on a home where the directory
   * is missing that mkdir fails and the agent dies before doing anything. A direct run makes the
   * missing directory empty and keeps it read-only, so nothing is granted that was not already.
   */
  readDirs?: (env: AgentEnv) => string[]
  /**
   * This agent's own environment variables, as names optionally ending in `*`.
   * In filtered env mode only the chosen agent's variables are kept, so `vajra claude`
   * keeps `ANTHROPIC_API_KEY` but not `OPENAI_API_KEY`.
   */
  env: readonly string[]
  /** Said in the policy summary, for what a person should know about this profile. */
  note?: string
  /**
   * Variables Vajra sets for this agent because the sandbox changes what the agent can rely on. Vajra's own
   * values: the developer's environment and the env filter cannot remove or replace them.
   */
  setEnv?: Readonly<Record<string, string>>
}

export type AgentName = 'claude' | 'opencode' | 'codex' | 'antigravity'

export interface AgentEnv {
  home: string
  env: Readonly<Record<string, string | undefined>>
}

/**
 * An override only when it is absolute. A relative value would resolve against whatever
 * directory the agent happens to start in, so it is ignored and the default is used.
 */
function overridden(e: AgentEnv, variable: string): string | null {
  const value = e.env[variable]
  return value && value.startsWith('/') ? value : null
}

/** An XDG directory: the variable when it is set to an absolute path, else the default under home. */
function xdg(e: AgentEnv, variable: string, fallback: string): string {
  return overridden(e, variable) ?? join(e.home, fallback)
}

/** One override that was ignored because its value is relative, and what is used instead. */
export interface IgnoredOverride {
  agent: AgentName
  variable: string
  message: string
}

/**
 * The notes for every relative override this session ignores. A person who exports a relative
 * path (often by accident) is told which variable was dropped and which default took its place,
 * rather than silently getting a different directory than the one they named.
 *
 * The values are only checked here; the profiles above use the same absolute-path rule. Callers
 * filter the list to the agents this session resolved, so `--agent none` prints nothing.
 */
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
  note('antigravity', 'GEMINI_HOME', '~/.gemini/antigravity-cli')
  return notes
}

export const AGENTS: readonly AgentProfile[] = [
  {
    name: 'claude',
    networkPresets: ['anthropic'],
    commands: ['claude'],
    // CLAUDE_CONFIG_DIR moves everything, including the `.claude.json` that otherwise sits in home.
    write: e => {
      const dir = overridden(e, 'CLAUDE_CONFIG_DIR')
      return dir
        ? [dir, join(e.home, '.cache', 'claude-cli-nodejs')]
        : [join(e.home, '.claude'), join(e.home, '.claude.json'), join(e.home, '.cache', 'claude-cli-nodejs')]
    },
    // With CLAUDE_CONFIG_DIR the file lives inside that directory; otherwise it is a file directly in home.
    writeFiles: e => (overridden(e, 'CLAUDE_CONFIG_DIR') ? [] : [join(e.home, '.claude.json')]),
    read: () => [],
    env: ['ANTHROPIC_*', 'CLAUDE_*'],
    note: 'its install directory stays read-only, so it cannot rewrite itself. ~/.claude.json is updated in place, without the lock and temp file Claude would put in your home directory, which stays closed: run one session at a time',
  },
  {
    name: 'opencode',
    networkPresets: ['opencode-go'],
    commands: ['opencode'],
    // `opencode debug paths` lists these: data (login, sessions), state, cache, and config.
    write: e => [
      join(xdg(e, 'XDG_DATA_HOME', '.local/share'), 'opencode'),
      join(xdg(e, 'XDG_STATE_HOME', '.local/state'), 'opencode'),
      join(xdg(e, 'XDG_CACHE_HOME', '.cache'), 'opencode'),
    ],
    read: e => [join(xdg(e, 'XDG_CONFIG_HOME', '.config'), 'opencode')],
    // Measured on a fresh home (T3 Code's OpenCode through the broker): `opencode serve` died with EROFS on `mkdir ~/.config`.
    readDirs: e => [join(xdg(e, 'XDG_CONFIG_HOME', '.config'), 'opencode')],
    env: ['OPENCODE_*', 'XDG_*'],
    note: 'its config directory is read-only: an agent that could edit it could change its own permissions or add plugins',
  },
  {
    name: 'codex',
    // Codex signs in with an API key (the OpenAI API) or with ChatGPT (ChatGPT's backend); both are its own hosts.
    networkPresets: ['openai', 'chatgpt'],
    commands: ['codex'],
    write: e => [overridden(e, 'CODEX_HOME') ?? join(e.home, '.codex')],
    read: () => [],
    env: ['OPENAI_*', 'CODEX_*'],
    note: 'it also applies a sandbox of its own, which stacks inside this one',
  },
  {
    name: 'antigravity',
    networkPresets: ['antigravity'],
    // agy keeps its sign-in in the desktop keyring when it can, which it reaches over the session bus, and the
    // sandbox hides the bus on purpose (it would expose every service on the desktop). Forced file storage keeps
    // the token in agy's own granted state directory instead, so a sign-in made inside Vajra (agy prints a URL
    // and takes the code pasted back) lasts. Found in the installed binary (1.5.28) and checked: with it set,
    // agy asks for a fresh sign-in by URL and pasted code instead of reading the keyring.
    setEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
    // The binary people run is `agy`; `antigravity` is also listed so a link or wrapper
    // named that way is recognised by its basename the same way.
    commands: ['agy', 'antigravity'],
    // Measured with strace on `agy -p ...` (see docs/agents.md): the agent's own state
    // directory is ~/.gemini/antigravity-cli, where it writes conversations, brain,
    // cache, logs and its updater state, including tmp-file-plus-rename writes at that
    // directory's own root, so the directory itself needs the write grant. It reads its
    // shared config under ~/.gemini/config and writes only its per-project files under
    // config/projects. ~/.gemini itself is never granted: no run opened the files at
    // its root (oauth_creds.json and the like), so granting the parent would expose
    // other Google tools' state for no measured need.
    //
    // GEMINI_HOME moves that state, the way CLAUDE_CONFIG_DIR moves Claude's: a
    // launcher such as T3 Code sets it per instance to a profile directory it creates
    // (mode 0700) and passes the same directory as --gemini-dir, so granting it is
    // what lets `agy acp` start at all. With the override the standalone directories
    // are not granted, just as ~/.claude is not granted under CLAUDE_CONFIG_DIR.
    write: e => {
      const dir = overridden(e, 'GEMINI_HOME')
      return dir
        ? [dir]
        : [join(e.home, '.gemini', 'antigravity-cli'), join(e.home, '.gemini', 'config', 'projects')]
    },
    // Without the override the whole config directory is read-only, which covers the
    // config files it reads. With it, only the named user files are granted: the ones
    // a T3 profile symlinks to, plus the instruction files at ~/.gemini itself that a
    // standalone run also reads. The skill directories follow the same rule, including
    // ~/.agents/skills, which the find-skills link under ~/.gemini/skills points into
    // (measured by strace); skill files are instructions, not credentials.
    read: e => overridden(e, 'GEMINI_HOME')
      ? [
          join(e.home, '.gemini', 'AGENTS.md'),
          join(e.home, '.gemini', 'GEMINI.md'),
          join(e.home, '.gemini', 'config', 'skills.json'),
          join(e.home, '.gemini', 'config', 'mcp_config.json'),
          join(e.home, '.gemini', 'skills'),
          join(e.home, '.gemini', 'antigravity', 'global_skills'),
          join(e.home, '.agents', 'skills'),
        ]
      : [join(e.home, '.gemini', 'config'), join(e.home, '.gemini', 'AGENTS.md'), join(e.home, '.gemini', 'GEMINI.md'), join(e.home, '.agents', 'skills')],
    // Its own namespaces from the binary's strings (ANTIGRAVITY_*, AGY_*, GEMINI_*),
    // then the variables its launchers set: GEMINI_HOME is covered by GEMINI_*, and
    // GOOGLE_* is kept because T3 injects GOOGLE_API_KEY there for the API-key auth
    // methods. BROWSER, the SSL_CERT_* pair, PYTHONUNBUFFERED, ELECTRON_RUN_AS_NODE
    // and SSH_CONNECTION are set by T3's Antigravity driver for every session, so
    // dropping them would break the launch before agy starts; T3CODE_THREAD_ID and
    // T3_ACP_MCP_* are its per-thread variables.
    env: ['ANTIGRAVITY_*', 'AGY_*', 'GEMINI_*', 'GOOGLE_*', 'BROWSER', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PYTHONUNBUFFERED', 'ELECTRON_RUN_AS_NODE', 'SSH_CONNECTION', 'T3CODE_THREAD_ID', 'T3_ACP_MCP_*'],
    note: 'its self-updater cannot replace the agy binary inside the sandbox, because the install directory is read-only; update agy outside Vajra',
  },
]

export class UnknownAgentError extends Error {}

/** Every executable file `name` leads to on PATH, in order (absolute entries only: an empty or relative entry would mean the current directory). Shared with `vajra doctor`, which judges the same paths. */
export function executablesOnPath(name: string, pathValue: string): string[] {
  const out: string[] = []
  for (const dir of pathValue.split(':')) {
    if (!dir.startsWith('/')) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile() && !out.includes(candidate)) out.push(candidate)
    } catch { /* not here */ }
  }
  return out
}

/** True when the path, or the file it finally leads to, is inside `root`: a symbolic link out of a PATH directory into a project counts as inside it. Shared with `vajra doctor`. */
export function pathInsideDir(path: string, root: string): boolean {
  const inside = (candidate: string): boolean => candidate === root || candidate.startsWith(`${root}/`)
  if (inside(path)) return true
  try { return inside(realpathSync(path)) } catch { return false }
}

/** What installed-agent detection looks at: the environment (for PATH and the agents' own directory overrides), the home directory, and the project a binary found inside must not count for. */
export interface InstalledDetection {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  projectRoot?: string | null
}

/**
 * The agents installed on this machine, the way `vajra doctor` reports them: a binary on PATH
 * (never one supplied by the project itself, which doctor will not run either), or a primary
 * state directory that already exists. Only existence is checked — doctor's `--version` probe
 * is a diagnosis, and deciding a shell's scope must not run an agent to find out.
 */
export function detectInstalledAgents(detection: InstalledDetection = {}): AgentProfile[] {
  const env = detection.env ?? process.env
  const home = detection.home ?? (env.HOME !== undefined && env.HOME.startsWith('/') ? env.HOME : homedir())
  const projectRoot = detection.projectRoot ?? null
  const pathValue = env.PATH ?? ''
  return AGENTS.filter(profile => {
    let stateDir: string | null = null
    try {
      stateDir = profile.write({ home, env })[0] ?? null
    } catch { /* a profile that cannot name its state cannot be detected by it */ }
    if (stateDir !== null && existsSync(stateDir)) return true
    return profile.commands
      .flatMap(command => executablesOnPath(command, pathValue))
      .some(candidate => projectRoot === null || !pathInsideDir(candidate, projectRoot))
  })
}

/**
 * The agents a plain shell gets when nobody chose: the installed ones, so Claude cannot read
 * Codex's login on a machine where Codex was never installed. When nothing is detected the
 * shell keeps its old all-agents scope rather than silently granting no agent at all: a
 * machine with no agent set up yet is exactly where a first login inside Vajra happens.
 */
export function defaultShellAgents(detection: InstalledDetection = {}): AgentProfile[] {
  const installed = detectInstalledAgents(detection)
  return installed.length > 0 ? installed : [...AGENTS]
}

/**
 * The one line naming a session's agent scope the way a person changes it: what is granted,
 * what is not, and the flag that changes it. Shared by the startup lines and `vajra why`, so
 * the two cannot describe the same session differently.
 */
export function agentScopeLine(profiles: readonly AgentProfile[]): string {
  const granted = AGENTS.filter(agent => profiles.some(profile => profile.name === agent.name)).map(agent => agent.name)
  const notGranted = AGENTS.map(agent => agent.name).filter(name => !granted.includes(name))
  const names = granted.length > 0 ? granted.join(', ') : 'none'
  const tail = notGranted.length > 0 ? ` (not granted: ${notGranted.join(', ')})` : ' (all known agents)'
  return `agents: ${names}${tail}; change with --agent <list|all|none>`
}

/**
 * Which profiles apply. `choice` is the `--agent` value: one name forces that profile, a
 * comma-separated list forces exactly those (duplicates collapse, `agy` names antigravity),
 * `all` forces every profile, and `none` turns profiles off. `all` and `none` stand alone: a
 * list mixing either with a name is refused rather than guessed at.
 *
 * Without a choice, an interactive shell (the plain `vajra`) gets the installed agents when
 * the caller supplies detection context (see `defaultShellAgents`), and every profile when it
 * does not — there is no machine to detect from then. A direct command (`vajra run`) gets only
 * the profile named by its own basename; a shell or any other program gets none. A shell
 * command is a plain command there: starting `sh -c 'make test'` must not hand it every
 * agent's login or create every agent's state directories.
 */
export function resolveAgents(command: readonly string[], choice: string | undefined, interactive: boolean, detection?: InstalledDetection): AgentProfile[] {
  if (choice !== undefined) {
    const expected = `${AGENTS.map(a => a.name).join(', ')}, all or none`
    // No trimming: `--agent` has always been exact (`' claude'` is refused), and a list is
    // refused the same way rather than quietly accepting a spelling nothing else accepts.
    const tokens = choice.split(',')
    if (tokens.some(token => token === '')) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
    if (tokens.includes('all') || tokens.includes('none')) {
      if (tokens.length > 1) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
      return tokens[0] === 'all' ? [...AGENTS] : []
    }
    // `agy` is the name of the antigravity binary, so it is accepted as an alias for
    // the profile; the refusal still lists the four profile names people choose by.
    const names = tokens.map(token => (token === 'agy' ? 'antigravity' : token))
    if (names.some(name => !AGENTS.some(agent => agent.name === name))) throw new UnknownAgentError(`--agent ${choice}: expected ${expected}`)
    return AGENTS.filter(agent => names.includes(agent.name))
  }
  if (interactive) return detection === undefined ? [...AGENTS] : defaultShellAgents(detection)
  const typed = command[0] ? basename(command[0]) : ''
  return AGENTS.filter(agent => agent.commands.includes(typed))
}
