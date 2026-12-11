import { PolicyFileError, describeValue } from './policy-error.js'

export { PolicyFileError }

/**
 * The optional `env` key in `.vajra.json`: which of the developer's environment
 * variables the confined shell may see.
 *
 * The default is passthrough, exactly as Vajra behaved before this key existed,
 * except that `deny` entries are removed and a warning names any secret-looking
 * variables still passed through. `filtered` keeps only a base set, the chosen
 * agent's own variables, Vajra's own variables and names the policy allows.
 *
 * This file only parses and computes. `cli/session-launch.ts` builds the confined
 * environment once, in the outer process, so every way of starting a session
 * (shell, `vajra run`, `vajra <agent>` and the test harness) gets the same result.
 * Values are never included in a warning or an error: only names.
 */

export type EnvMode = 'passthrough' | 'filtered'

export interface EnvPolicy {
  mode: EnvMode
  /** Names (optionally ending in a single `*`) kept in filtered mode. Empty in passthrough. */
  allow: string[]
  /** Names (optionally ending in a single `*`) removed in either mode. Deny wins over allow. */
  deny: string[]
}

const ENV_KEYS = new Set(['mode', 'allow', 'deny'])

/** A variable name, optionally with one trailing `*` for a prefix wildcard. Lowercase is allowed: names are case sensitive. */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\*?$/

/** Parse an `env` key, naming `label` (the file it came from) in any refusal. */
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

  // `allow` in passthrough mode would look restrictive while changing nothing, so it
  // is refused, exactly as open network mode refuses an allowlist it would ignore.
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
    // The same exact name twice in one list is a mistake the developer would want
    // told about; the same name in both lists is allowed, because deny wins below.
    if (out.includes(entry)) {
      throw new PolicyFileError(`${label}: duplicate env.${field} entry "${entry}"; list each name once`)
    }
    out.push(entry)
  }
  return out
}

/** True when `pattern` (a validated name, optionally ending in `*`) matches `name`. Matching is case sensitive. */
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

/**
 * Whether a name looks secret. The name is uppercased first and split on `_`, so
 * `MONKEY` and `KEYBOARD` are not secret (no whole part matches) while `API_KEY`,
 * `SSH_AUTH_SOCK` and lowercase `npm_token` are. This is a warning heuristic only:
 * it never decides what is kept, only what is named in a warning.
 */
export function looksSecret(name: string): boolean {
  const upper = name.toUpperCase()
  if (SECRET_EXACT.has(upper)) return true
  if (SECRET_PREFIXES.some(prefix => upper.startsWith(prefix))) return true
  return upper.split('_').some(part => SECRET_PARTS.has(part))
}

/** Variables every filtered shell keeps, because a shell without them barely works. Every `LC_*` is kept too. */
export const BASE_ENV_NAMES: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'TZ',
  'PWD', 'HOSTNAME', 'SHLVL', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'COLUMNS', 'LINES', 'EDITOR', 'VISUAL', 'PAGER', 'CI',
]

const BASE_ENV_SET = new Set(BASE_ENV_NAMES)

/** Proxy variables Vajra sets itself in restricted mode. In open mode Vajra sets none, so a developer's are not kept in filtered mode. */
export const PROXY_ENV_NAMES: readonly string[] = [
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]

/** Per-project cache variables Vajra sets itself for the confined shell. */
export const CACHE_ENV_NAMES: readonly string[] = [
  'npm_config_cache', 'pnpm_config_store_dir', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR',
  'UV_CACHE_DIR', 'GOCACHE', 'GOMODCACHE', 'BUN_INSTALL_CACHE_DIR', 'CARGO_HOME',
]

/** Vajra's own variables that are not under the `VAJRA_` prefix. */
const OWN_EXACT = new Set([
  'VAJRA', 'PS1', 'TMPDIR', 'TMP', 'TEMP',
  ...PROXY_ENV_NAMES,
  ...CACHE_ENV_NAMES,
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_OPTIONAL_LOCKS',
])

/**
 * Whether a name belongs to Vajra itself (rule 3b). Such names are never reported
 * as secret-looking, and in filtered mode only the values Vajra computes are kept:
 * a developer-supplied value for a name Vajra did not compute is dropped, never
 * passed through under Vajra's name.
 */
export function isVajraOwnName(name: string): boolean {
  return name === 'VAJRA' || name.startsWith('VAJRA_') || OWN_EXACT.has(name)
}

function isBaseName(name: string): boolean {
  return BASE_ENV_SET.has(name) || name.startsWith('LC_')
}

export interface BuildConfinedEnvInput {
  policy: EnvPolicy
  /** The developer's environment, before Vajra added anything. */
  developerEnv: Readonly<Record<string, string | undefined>>
  /**
   * Values Vajra itself computes for this session (HOME, the shim PATH, VAJRA,
   * VAJRA_NOTICE_FILE, and any cache, proxy, temporary-directory or Git-config
   * values a caller computed). These win over the developer's values, are kept
   * in filtered mode, and `deny` never removes them: deny cannot break Vajra's
   * own variables.
   */
  vajraEnv?: Readonly<Record<string, string | undefined>>
  /** The chosen agent's own variable patterns (from its profile in `guard/agents.ts`), for rule 3c. */
  agentEnvPatterns?: readonly string[]
}

export interface ConfinedEnv {
  env: Record<string, string>
  /** Warning lines for stderr, without trailing newlines. Values are never included. */
  lines: string[]
  /** How many of the developer's variables are in `env`. */
  kept: number
  /** How many variables the developer had. */
  total: number
}

/**
 * Build the confined environment once, in the outer process.
 *
 * Passthrough: the developer's environment unchanged, minus `deny`, with Vajra's
 * own values applied on top. Filtered: only the base set, the chosen agent's own
 * variables, `allow` matches and Vajra's computed values; `deny` then removes
 * base, agent and allow matches but never a value in `vajraEnv`.
 */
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
      // Deny removes every developer variable it matches. A name Vajra computes
      // itself is applied below regardless, so deny cannot break it.
      if (matchesAny(name, policy.deny) && !vajraNames.has(name)) continue
      env[name] = value
    }
  } else {
    for (const [name, value] of developer) {
      // Vajra's names keep only Vajra's computed values (applied below), never the
      // developer's, so a value here is dropped even when the name is a Vajra name.
      if (isVajraOwnName(name)) continue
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
