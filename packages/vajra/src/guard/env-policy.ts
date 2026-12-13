import { PolicyFileError, describeValue } from './policy-error.js'

export { PolicyFileError }

export type EnvMode = 'passthrough' | 'filtered'

export interface EnvPolicy {
  mode: EnvMode
  allow: string[]
  deny: string[]
}

const ENV_KEYS = new Set(['mode', 'allow', 'deny'])

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\*?$/

export function parseEnvPolicy(value: unknown, label = '.vajra.json'): EnvPolicy {
  if (value === undefined) return { mode: 'passthrough', allow: [], deny: [] }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PolicyFileError(`${label}: "env" must be an object`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ENV_KEYS.has(key)) throw new PolicyFileError(`${label}: unknown key "${key}" in "env"`)
  }

  const rawMode = record.mode ?? 'passthrough'
  if (rawMode !== 'passthrough' && rawMode !== 'filtered') {
    throw new PolicyFileError(`${label}: "env.mode" must be "passthrough" or "filtered", not ${describeValue(rawMode)}`)
  }
  const mode: EnvMode = rawMode

  const allow = parseNames(record.allow, 'allow', label)
  const deny = parseNames(record.deny, 'deny', label)

  if (mode === 'passthrough' && allow.length > 0) {
    throw new PolicyFileError(`${label}: "env.allow" cannot be used with "env.mode": "passthrough"; "allow" would look restrictive without filtering anything. Remove "allow" or set "mode": "filtered"`)
  }

  return { mode, allow, deny }
}

function parseNames(value: unknown, field: 'allow' | 'deny', label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new PolicyFileError(`${label}: "env.${field}" must be an array of variable names`)
  const out: string[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      throw new PolicyFileError(`${label}: "env.${field}[${index}]" must be a string, not ${describeValue(entry)}`)
    }
    if (entry === '' || entry === '*' || !NAME_PATTERN.test(entry)) {
      throw new PolicyFileError(`${label}: "env.${field}[${index}]" entry "${entry}" is not a valid environment variable name; use [A-Za-z_][A-Za-z0-9_]* optionally ending in a single "*"`)
    }
    if (out.includes(entry)) {
      throw new PolicyFileError(`${label}: duplicate env.${field} entry "${entry}"; list each name once`)
    }
    out.push(entry)
  }
  return out
}

export function matchesEnvPattern(name: string, pattern: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
}

function matchesAny(name: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => matchesEnvPattern(name, pattern))
}

const SECRET_PARTS = new Set([
  'TOKEN', 'TOKENS', 'SECRET', 'SECRETS', 'PASSWORD', 'PASSWD', 'PASSPHRASE',
  'CREDENTIAL', 'CREDENTIALS', 'COOKIE', 'APIKEY', 'AUTH', 'KEY',
])

const SECRET_PREFIXES = ['AWS_', 'AZURE_', 'GH_', 'GITHUB_', 'GITLAB_']

const SECRET_EXACT = new Set([
  'GPG_AGENT_INFO', 'DOCKER_HOST', 'KUBECONFIG', 'DATABASE_URL', 'REDIS_URL', 'MONGODB_URI',
])

// Split on _ first, so MONKEY/KEYBOARD are not secret; this heuristic only names warnings, it never decides what is kept.
export function looksSecret(name: string): boolean {
  const upper = name.toUpperCase()
  if (SECRET_EXACT.has(upper)) return true
  if (SECRET_PREFIXES.some(prefix => upper.startsWith(prefix))) return true
  return upper.split('_').some(part => SECRET_PARTS.has(part))
}

export const BASE_ENV_NAMES: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'TZ',
  'PWD', 'HOSTNAME', 'SHLVL', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'COLUMNS', 'LINES', 'EDITOR', 'VISUAL', 'PAGER', 'CI',
]

const BASE_ENV_SET = new Set(BASE_ENV_NAMES)

export const PROXY_ENV_NAMES: readonly string[] = [
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]

export const CACHE_ENV_NAMES: readonly string[] = [
  'npm_config_cache', 'pnpm_config_store_dir', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR',
  'UV_CACHE_DIR', 'GOCACHE', 'GOMODCACHE', 'BUN_INSTALL_CACHE_DIR', 'CARGO_HOME',
]

const OWN_EXACT = new Set([
  'VAJRA', 'PS1', 'TMPDIR', 'TMP', 'TEMP',
  ...PROXY_ENV_NAMES,
  ...CACHE_ENV_NAMES,
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_OPTIONAL_LOCKS',
])

// Names that hand the shell the address or password of a server outside it: OpenCode's background-service
// password (either spelling) and its SSH askpass loopback port and token. OpenCode sets its own askpass pair
// for its own children when it starts one inside, so removing the host's costs nothing there. Removed in both
// env modes, ahead of any allow list: a policy that kept them would look filtered while leaving the escape.
export const SERVER_CREDENTIAL_ENV: ReadonlySet<string> = new Set([
  'OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SSH_ASKPASS_PORT', 'OPENCODE_SSH_ASKPASS_TOKEN',
])

// A developer-supplied value for a name Vajra computes is dropped in filtered mode, never passed through under Vajra's name.
export function isVajraOwnName(name: string): boolean {
  return name === 'VAJRA' || name.startsWith('VAJRA_') || OWN_EXACT.has(name)
}

function isBaseName(name: string): boolean {
  return BASE_ENV_SET.has(name) || name.startsWith('LC_')
}

export interface BuildConfinedEnvInput {
  policy: EnvPolicy
  developerEnv: Readonly<Record<string, string | undefined>>
  // Vajra's computed values win over the developer's, are kept in filtered mode, and deny never removes them.
  vajraEnv?: Readonly<Record<string, string | undefined>>
  agentEnvPatterns?: readonly string[]
}

export interface ConfinedEnv {
  env: Record<string, string>
  lines: string[]
  kept: number
  total: number
}

export function buildConfinedEnv(input: BuildConfinedEnvInput): ConfinedEnv {
  const { policy } = input
  const vajraEnv = definedEntries(input.vajraEnv ?? {})
  const vajraNames = new Set(vajraEnv.map(([name]) => name))
  const agentPatterns = input.agentEnvPatterns ?? []
  const developer = definedEntries(input.developerEnv)
  const developerNames = new Set(developer.map(([name]) => name))

  const env: Record<string, string> = {}
  if (policy.mode === 'passthrough') {
    for (const [name, value] of developer) {
      if (SERVER_CREDENTIAL_ENV.has(name) && !vajraNames.has(name)) continue
      if (matchesAny(name, policy.deny) && !vajraNames.has(name)) continue
      env[name] = value
    }
  } else {
    for (const [name, value] of developer) {
      if (isVajraOwnName(name)) continue
      if (SERVER_CREDENTIAL_ENV.has(name)) continue
      if (matchesAny(name, policy.deny)) continue
      if (isBaseName(name) || matchesAny(name, agentPatterns) || matchesAny(name, policy.allow)) {
        env[name] = value
      }
    }
  }
  for (const [name, value] of vajraEnv) env[name] = value

  const kept = [...developerNames].filter(name => name in env).length
  const total = developerNames.size
  const lines: string[] = []

  const reportable = (name: string): boolean =>
    looksSecret(name) && !isVajraOwnName(name) && !vajraNames.has(name) && !matchesAny(name, agentPatterns)

  if (policy.mode === 'passthrough') {
    const secret = Object.keys(env).filter(reportable).sort()
    if (secret.length > 0) {
      lines.push(`vajra: env: passing through ${secret.length} secret-looking variables: ${secret.join(', ')} (values are not shown); see docs/project-policy.md to filter them`)
    }
  } else {
    lines.push(`vajra: env: filtered; kept ${kept} of ${total} variables`)
    const keptByAllow = Object.keys(env)
      .filter(name => developerNames.has(name))
      .filter(name => matchesAny(name, policy.allow))
      .filter(name => !isBaseName(name))
      .filter(reportable)
      .sort()
    if (keptByAllow.length > 0) {
      lines.push(`vajra: env: secret-looking variables kept by allow: ${keptByAllow.join(', ')}`)
    }
  }

  return { env, lines, kept, total }
}

function definedEntries(env: Readonly<Record<string, string | undefined>>): [string, string][] {
  return Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
}
