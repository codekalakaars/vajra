import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { environmentSecrets, helperLogin, holdsSecret, loginHasRunOut, loginSecrets, readLogin, secretPieces } from '../dist/delegate/login.js'

const random = length => Array.from({ length }, (_, i) => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[(i * i + 3 * i) % 23]).join('')
const jwt = (claims, signature) => `${Buffer.from('{"alg":"x"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`

test('only the named parts of a login are kept, as text, whatever else is in the file', () => {
  const extra = { added: 'x', session: {}, other_sessions: [{}], agent_identity: { key: 'x' }, bedrock_api_key: { api_key: 'x' } }
  const copy = helperLogin(JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, ...extra, tokens: { access_token: 'a', refresh_token: 'r', added: 'x', oauth_provenance: { refresh_token: 'r' } } }))
  assert.deepEqual(copy, { auth_mode: 'chatgpt', tokens: { access_token: 'a', refresh_token: '' } })
  assert.deepEqual(helperLogin(JSON.stringify(copy)), copy, 'a copy of the copy is the same')
  assert.deepEqual(helperLogin('{"OPENAI_API_KEY":"k","tokens":null}'), { OPENAI_API_KEY: 'k' })
  for (const text of ['', 'PRIVATE', '[]', 'null', '"x"', '{"tokens":[]}', '{"tokens":"x"}', '{"tokens":{"access_token":42}}', '{"tokens":{"id_token":{"refresh_token":"r"}}}', '{"auth_mode":["x"]}']) {
    assert.throws(() => helperLogin(text), error => error.constructor.name === 'LoginError' && !error.message.includes('PRIVATE'), text)
  }
})

test('only the credential the login uses is kept', () => {
  const all = { OPENAI_API_KEY: 'k', personal_access_token: 'p', tokens: { access_token: 'a' } }
  const kept = auth_mode => { const { auth_mode: _mode, ...rest } = helperLogin(JSON.stringify({ ...all, auth_mode })); return rest }
  const tokens = { tokens: { access_token: 'a', refresh_token: '' } }
  assert.deepEqual(kept('chatgpt'), tokens)
  assert.deepEqual(kept('chatgptAuthTokens'), tokens)
  assert.deepEqual(kept('apikey'), { OPENAI_API_KEY: 'k' })
  assert.deepEqual(kept('personalAccessToken'), { personal_access_token: 'p' })
  // With none named, Codex takes the first of these that is there.
  assert.deepEqual(kept(undefined), { personal_access_token: 'p' })
  assert.deepEqual(helperLogin(JSON.stringify({ OPENAI_API_KEY: 'k', tokens: all.tokens })), { OPENAI_API_KEY: 'k' })
  for (const mode of ['bedrockApiKey', 'agentIdentity', 'later', '']) assert.throws(() => kept(mode), /cannot use/, mode)
})

test('a copied key is found whole or in part, and what every token shares is not taken for one', () => {
  const signature = random(300)
  const token = jwt({ exp: 1 }, signature)
  const long = `sk-${'k9'.repeat(40)}`
  const pieces = secretPieces([...loginSecrets(helperLogin(JSON.stringify({ tokens: { access_token: token } }))), long])
  for (const text of [token, `x ${signature.slice(50, 113)} y`, signature.slice(-63), token.toLowerCase(), long]) {
    assert.equal(holdsSecret(text, pieces), true, text)
    assert.equal(holdsSecret(Buffer.from(`+${text}\n`), pieces), true, text)
  }
  for (const text of ['', token.split('.').slice(0, 2).join('.'), 'an ordinary reply about sk- keys']) assert.equal(holdsSecret(text, pieces), false, text)
  // Short, just under two pieces, and three-part ones that are not signed tokens.
  for (const secret of ['k'.repeat(12), 'test'.repeat(6), random(63), `test.${'test'.repeat(25)}.test`, `eyJx.${random(50)}.short`]) assert.equal(holdsSecret(`it is ${secret}.`, secretPieces([secret])), true, secret)
  assert.deepEqual(secretPieces(['', 'tiny', ...loginSecrets(null)]), [])
  assert.equal(holdsSecret('anything', []), false)
})

test('only the agent\'s own variables that name a secret count as its login', () => {
  const env = { OPENAI_API_KEY: 'a', CODEX_ACCESS_TOKEN: 'b', OPENAI_BASE_URL: 'c', AWS_SECRET_ACCESS_KEY: 'd', CODEX_HOME: 'e' }
  assert.deepEqual(environmentSecrets(env, ['OPENAI_*', 'CODEX_*']), ['a', 'b'])
})

test('a login has run out only when its own date says so', () => {
  const at = exp => ({ tokens: { access_token: jwt({ exp }, 's'), refresh_token: '' } })
  // Codex renews in the last five minutes, which a helper cannot.
  assert.equal(loginHasRunOut(at(1300), 1_000_000), true)
  assert.equal(loginHasRunOut(at(1301), 1_000_000), false)
  for (const login of [null, {}, { tokens: { refresh_token: '' } }, { tokens: { access_token: 'opaque', refresh_token: '' } }, at('x')]) assert.equal(loginHasRunOut(login), false)
})

test('a missing login is none, and a link, a second name, a folder or a file too large is refused', t => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-helper-login-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'login'), '{"OPENAI_API_KEY":"x"}')
  assert.deepEqual(readLogin(join(root, 'login')), { OPENAI_API_KEY: 'x' })
  writeFileSync(join(root, 'bytes'), Buffer.concat([Buffer.from('{"OPENAI_API_KEY":"'), Buffer.from([0xff]), Buffer.from('"}')]))
  assert.equal(readLogin(join(root, 'missing')), null)
  symlinkSync('login', join(root, 'link'))
  mkdirSync(join(root, 'folder'))
  writeFileSync(join(root, 'large'), `{"auth_mode":"${'x'.repeat(1024 * 1024)}"}`)
  writeFileSync(join(root, 'one'), '{}'); linkSync(join(root, 'one'), join(root, 'second'))
  for (const [name, why] of [['bytes', /not text/], ['link', /symbolic link/], ['folder', /regular file/], ['large', /too large/], ['second', /second name/]]) assert.throws(() => readLogin(join(root, name)), why, name)
})
