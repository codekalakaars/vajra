import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'

// The login a helper is given, and the check that it does not come back out. Written for Codex's auth.json.

const MAX_LOGIN_BYTES = 1024 * 1024
// Named one by one, so anything added to the file later is left out until someone has looked at it. The file can hold other signed-in accounts too.
const KEPT = ['auth_mode', 'OPENAI_API_KEY', 'last_refresh', 'agent_identity', 'personal_access_token', 'bedrock_api_key', 'bedrock_access_keys']
const KEPT_TOKENS = ['id_token', 'access_token', 'account_id', 'oauth_provenance', 'login_owner_id']
const PIECE = 32

type Fields = Record<string, unknown>
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const pick = (from: Fields, names: readonly string[]): Fields => Object.fromEntries(names.filter(name => Object.hasOwn(from, name)).map(name => [name, from[name]]))

// The login without what renews it. Codex requires the field, and takes an empty one as "cannot be renewed".
export function helperLogin(text: string): Fields | null {
  let all: unknown
  try { all = JSON.parse(text) } catch { return null }
  if (!isFields(all)) return null
  const login = pick(all, KEPT)
  if (all.tokens === undefined || all.tokens === null) return login
  if (!isFields(all.tokens)) return null
  return { ...login, tokens: { ...pick(all.tokens, KEPT_TOKENS), refresh_token: '' } }
}

export function readLoginFd(fd: number): Fields | null {
  const info = fstatSync(fd)
  if (!info.isFile() || info.size > MAX_LOGIN_BYTES) return null
  return helperLogin(readFileSync(fd, 'utf-8'))
}

// Null when there is none to read. A file that is there but unfit is refused by the helper's own session.
export function readLogin(path: string): Fields | null {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { return null }
  try { return readLoginFd(fd) } catch { return null } finally { closeSync(fd) }
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : []
}

// The pieces whose presence gives a login away. A signed token is useless without its signature, and its first parts are much the same in every token.
export function loginPieces(login: Fields | null): string[] {
  if (login === null) return []
  const { auth_mode: _mode, last_refresh: _date, tokens, ...keys } = login
  const { id_token, access_token } = isFields(tokens) ? tokens : {} as Fields
  return strings([keys, id_token, access_token]).flatMap(secret => {
    const parts = secret.split('.')
    const telling = parts.length === 3 ? parts[2] as string : secret
    return Array.from({ length: Math.floor(telling.length / PIECE) }, (_, index) => telling.slice(index * PIECE, (index + 1) * PIECE))
  })
}

// Finds a copied login, whole or in part. One that was encoded or broken up on purpose gets past.
export function holdsLogin(data: string | Buffer, pieces: readonly string[]): boolean {
  return pieces.some(piece => data.includes(piece))
}

export function loginHasRunOut(login: Fields | null, now: number = Date.now()): boolean {
  const token = isFields(login?.tokens) ? login.tokens.access_token : undefined
  if (typeof token !== 'string') return false
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'))
    return isFields(claims) && typeof claims.exp === 'number' && claims.exp * 1000 <= now
  } catch { return false }
}
