import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

// The login a helper is given, and the check that it does not come back out. Written for Codex's auth.json and Claude's .credentials.json.

const MAX_LOGIN_BYTES = 1024 * 1024
// Named one by one, and only as text, so anything else in the file stays out: other signed-in accounts, and whatever is added later.
const KEPT = ['auth_mode', 'last_refresh']
const KEPT_TOKENS = ['id_token', 'access_token', 'account_id']
const PIECE = 32
// Shorter than this, a value would be found in ordinary text.
const SHORTEST = 12
// Claude's file also holds the logins of MCP servers. These scopes are what running a model takes; the others are for connectors, uploads and cloud sessions.
const CLAUDE_KEPT = ['accessToken', 'subscriptionType', 'rateLimitTier']
// The main agent can write this file when it is Claude too, so a kept field may only look like what it is: a key, or a short name.
const CLAUDE_KEY = /^[\x21-\x7e]{1,4096}$/
const CLAUDE_NAME = /^[\w.-]{1,64}$/
const CLAUDE_SCOPES = ['user:inference', 'user:profile']
// Codex renews a login this long before its end.
const RENEWED_BEFORE_MS = 5 * 60_000

export class LoginError extends Error {}

export type LoginFormat = 'codex' | 'claude'

export interface HelperLogin {
  claudeAiOauth?: { accessToken?: string; refreshToken: ''; expiresAt?: number; scopes?: string[]; subscriptionType?: string; rateLimitTier?: string }
  auth_mode?: string
  OPENAI_API_KEY?: string
  last_refresh?: string
  personal_access_token?: string
  tokens?: { id_token?: string; access_token?: string; account_id?: string; refresh_token: '' }
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)

function pickText(from: Fields, names: readonly string[]): Fields {
  const found: Fields = {}
  for (const name of names) {
    const value = Object.hasOwn(from, name) ? from[name] : null
    if (value === null || value === undefined) continue
    if (typeof value !== 'string') throw new LoginError('a field of it is not text')
    found[name] = value
  }
  return found
}

type Credential = 'tokens' | 'OPENAI_API_KEY' | 'personal_access_token'
const USED_BY: Readonly<Record<string, Credential>> = { chatgpt: 'tokens', chatgptAuthTokens: 'tokens', apikey: 'OPENAI_API_KEY', personalAccessToken: 'personal_access_token' }

// The one credential Codex would use: the file can hold others from earlier logins.
function credentialUsed(all: Fields, mode: string | undefined): Credential {
  if (mode === undefined) return (['personal_access_token', 'OPENAI_API_KEY'] as const).find(name => all[name] !== undefined && all[name] !== null) ?? 'tokens'
  const used = Object.hasOwn(USED_BY, mode) ? USED_BY[mode] : undefined
  if (used === undefined) throw new LoginError('it is of a kind a helper cannot use')
  return used
}

function claudeLogin(all: Fields): HelperLogin {
  const own = Object.hasOwn(all, 'claudeAiOauth') ? all.claudeAiOauth : undefined
  if (own === undefined || own === null) return {}
  if (!isFields(own)) throw new LoginError('its login is not an object')
  const { expiresAt, scopes } = own
  const kept = pickText(own, CLAUDE_KEPT)
  for (const [name, value] of Object.entries(kept)) {
    if (!(name === 'accessToken' ? CLAUDE_KEY : CLAUDE_NAME).test(value as string)) throw new LoginError(`its ${name} does not look like one`)
  }
  // Without its end, a login that has run out would only be found by the helper failing.
  if (typeof expiresAt !== 'number') throw new LoginError('it does not say when the login ends')
  if (scopes !== undefined && !Array.isArray(scopes)) throw new LoginError('its scopes are not a list')
  return { claudeAiOauth: { ...kept, refreshToken: '', expiresAt, scopes: CLAUDE_SCOPES.filter(scope => scopes === undefined || scopes.includes(scope)) } }
}

// The login without what renews it. Both agents take an empty renewal key as "cannot be renewed" (Codex 0.180.0, Claude Code 2.1.358), and Codex requires the field.
export function helperLogin(text: string, format: LoginFormat = 'codex'): HelperLogin {
  let all: unknown
  try { all = JSON.parse(text) } catch { throw new LoginError('it is not JSON') }
  if (!isFields(all)) throw new LoginError('it is not a JSON object')
  if (format === 'claude') return claudeLogin(all)
  const login: HelperLogin = pickText(all, KEPT)
  const used = credentialUsed(all, login.auth_mode)
  if (used !== 'tokens') return { ...login, ...pickText(all, [used]) }
  if (all.tokens === undefined || all.tokens === null) return login
  if (!isFields(all.tokens)) throw new LoginError('its tokens are not an object')
  return { ...login, tokens: { ...pickText(all.tokens, KEPT_TOKENS), refresh_token: '' } }
}

// Null when there is no such file. The errors never quote the file.
export function readLogin(path: string, format: LoginFormat = 'codex'): HelperLogin | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    throw new LoginError(code === 'ELOOP' ? 'it is a symbolic link; replace it with a real file' : `it cannot be opened (${code})`)
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new LoginError('it is not a regular file')
    if (info.nlink > 1) throw new LoginError('it has a second name (a hard link); replace it with a copy')
    if (info.size > MAX_LOGIN_BYTES) throw new LoginError('it is too large')
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)) } catch { throw new LoginError('it is not text') }
    return helperLogin(text, format)
  } finally { closeSync(fd) }
}

export function loginSecrets(login: HelperLogin | null): string[] {
  return [login?.claudeAiOauth?.accessToken, login?.OPENAI_API_KEY, login?.personal_access_token, login?.tokens?.id_token, login?.tokens?.access_token].filter(value => value !== undefined)
}

// A login can also come in the environment. `patterns` are the agent's own variables, such as OPENAI_*.
export function environmentSecrets(env: NodeJS.ProcessEnv, patterns: readonly string[]): string[] {
  const own = (name: string): boolean => patterns.some(pattern => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern)
  return Object.entries(env).flatMap(([name, value]) => {
    if (value === undefined || !own(name)) return []
    // One `Name: value` a line (ANTHROPIC_CUSTOM_HEADERS). A value is also looked for without its scheme, such as "Bearer".
    if (/HEADERS$/i.test(name)) return value.split('\n').flatMap(line => { const held = line.slice(line.indexOf(':') + 1).trim(); return [held, held.split(/\s+/).at(-1) as string] })
    return /KEY|TOKEN|SECRET|AUTH|CREDENTIAL|PASSWORD/i.test(name) ? [value] : []
  })
}

// The pieces whose presence gives a secret away. A signed token is useless without its signature, and its first parts are much the same in every token.
export function secretPieces(secrets: readonly string[]): string[] {
  const pieces = secrets.flatMap(secret => {
    const parts = secret.split('.')
    const last = parts.at(-1) as string
    const telling = parts.length === 3 && secret.startsWith('eyJ') && last.length >= PIECE ? last : secret
    if (telling.length < 2 * PIECE) return telling.length < SHORTEST ? [] : [telling]
    return Array.from({ length: Math.floor(telling.length / PIECE) }, (_, index) => telling.slice(index * PIECE, (index + 1) * PIECE))
  })
  return [...new Set(pieces.map(piece => piece.toLowerCase()))]
}

// Finds a copied secret, in any case, whole or in part. One that was encoded or broken up on purpose gets past.
export function holdsSecret(data: string | Buffer, pieces: readonly string[]): boolean {
  if (pieces.length === 0) return false
  // Reading bytes as UTF-8 keeps every plain character, whatever is around it, so no odd byte can hide a key.
  const text = (typeof data === 'string' ? data : data.toString('utf-8')).toLowerCase()
  return pieces.some(piece => text.includes(piece))
}

export function loginHasRunOut(login: HelperLogin | null, now: number = Date.now(), before: number = RENEWED_BEFORE_MS): boolean {
  const end = login?.claudeAiOauth?.expiresAt
  if (end !== undefined) return end <= now + before
  const token = login?.tokens?.access_token
  if (token === undefined) return false
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'))
    return isFields(claims) && typeof claims.exp === 'number' && claims.exp * 1000 <= now + before
  } catch { return false }
}
