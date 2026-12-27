import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import type { LoginFormat } from '../guard/agents.js'

// The login a helper is given, and the check that it does not come back out. Written for Codex's auth.json. Claude's own login file is never read: Anthropic asks that other programs do not store or pass on a claude.ai login (code.claude.com/docs/en/legal-and-compliance, 2026-12-27), so a Claude helper runs only with a token or key the user put in the environment.

const MAX_LOGIN_BYTES = 1024 * 1024
// Named one by one, and only as text, so anything else in the file stays out: other signed-in accounts, and whatever is added later.
const KEPT = ['auth_mode', 'last_refresh']
const KEPT_TOKENS = ['id_token', 'access_token', 'account_id']
const PIECE = 32
// Shorter than this, a value would be found in ordinary text.
const SHORTEST = 12
// A main agent of the same kind can write this file, so a kept field may only look like what it is, and carries no words to the helper.
const KEY = /^[\x21-\x7e]{1,16384}$/
const PROVIDER = /^[A-Za-z0-9][\w.-]{0,63}$/
const NAME = /^[\w.:+-]{0,128}$/
// Codex renews a login this long before its end.
const RENEWED_BEFORE_MS = 5 * 60_000

export class LoginError extends Error {}

export interface HelperLogin {
  auth_mode?: string
  OPENAI_API_KEY?: string
  last_refresh?: string
  personal_access_token?: string
  tokens?: { id_token?: string; access_token?: string; account_id?: string; refresh_token: '' }
  // OpenCode's: the key of one provider, by its name.
  providers?: Record<string, { type: 'api'; key: string }>
}

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)

function pickText(from: Fields, names: readonly string[]): Fields {
  const found: Fields = {}
  for (const name of names) {
    const value = Object.hasOwn(from, name) ? from[name] : null
    if (value === null || value === undefined) continue
    if (typeof value !== 'string') throw new LoginError('a field of it is not text')
    if (!(name.endsWith('_token') || name === 'OPENAI_API_KEY' ? KEY : NAME).test(value)) throw new LoginError(`its ${name} does not look like one`)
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

// OpenCode's auth.json, cut down to the plain API keys in it. A sign-in of another kind can renew itself, which a helper must not.
function openCodeLogin(all: Fields): HelperLogin {
  const providers: NonNullable<HelperLogin['providers']> = Object.create(null) as NonNullable<HelperLogin['providers']>
  for (const [name, entry] of Object.entries(all).slice(0, 200)) {
    if (!PROVIDER.test(name) || !isFields(entry) || entry.type !== 'api' || typeof entry.key !== 'string' || !KEY.test(entry.key)) continue
    providers[name] = { type: 'api', key: entry.key }
  }
  return { providers }
}

// Only the provider the model is asked of. Null when there is no key for it.
export function onlyProvider(login: HelperLogin | null, provider: string): HelperLogin | null {
  const entry = login?.providers !== undefined && Object.hasOwn(login.providers, provider) ? login.providers[provider] : undefined
  return entry === undefined ? null : { providers: { [provider]: entry } }
}

// What `opencode auth export` printed, in the shape of auth.json. OpenCode 2 keeps its sign-ins in a database and only imports that file.
export function fromOpenCodeExport(text: string): HelperLogin {
  let all: unknown
  try { all = JSON.parse(text) } catch { throw new LoginError('it is not JSON') }
  if (!Array.isArray(all)) throw new LoginError('it is not a list')
  const file: Fields = Object.create(null) as Fields
  for (const one of all) {
    const value = isFields(one) ? one.value : undefined
    if (!isFields(one) || typeof one.integrationID !== 'string' || one.active === false || !isFields(value) || value.type !== 'key') continue
    file[one.integrationID] = { type: 'api', key: value.key }
  }
  return openCodeLogin(file)
}

// The login without what renews it. Codex takes an empty renewal key as "cannot be renewed", and requires the field (0.180.0).
export function helperLogin(text: string, format: LoginFormat = 'codex'): HelperLogin {
  let all: unknown
  try { all = JSON.parse(text) } catch { throw new LoginError('it is not JSON') }
  if (!isFields(all)) throw new LoginError('it is not a JSON object')
  if (format === 'opencode') return openCodeLogin(all)
  const login: HelperLogin = pickText(all, KEPT)
  const used = credentialUsed(all, login.auth_mode)
  if (used !== 'tokens') return { ...login, ...pickText(all, [used]) }
  if (all.tokens === undefined || all.tokens === null) return login
  if (!isFields(all.tokens)) throw new LoginError('its tokens are not an object')
  return { ...login, tokens: { ...pickText(all.tokens, KEPT_TOKENS), refresh_token: '' } }
}

// As the agent's own file has it.
export function loginFileText(login: HelperLogin): string {
  return JSON.stringify(login.providers ?? login)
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
  return [...Object.values(login?.providers ?? {}).map(entry => entry.key), login?.OPENAI_API_KEY, login?.personal_access_token, login?.tokens?.id_token, login?.tokens?.access_token].filter(value => value !== undefined)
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
  const token = login?.tokens?.access_token
  if (token === undefined) return false
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'))
    return isFields(claims) && typeof claims.exp === 'number' && claims.exp * 1000 <= now + before
  } catch { return false }
}
