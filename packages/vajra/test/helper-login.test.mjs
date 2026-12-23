import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { helperLogin, holdsLogin, loginHasRunOut, loginPieces, readLogin } from '../dist/delegate/login.js'

const random = length => Array.from({ length }, (_, i) => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[(i * i + 3 * i) % 23]).join('')
const jwt = (claims, signature) => `${Buffer.from('{"alg":"x"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`

test('only the named parts of a login are kept, whatever else is added to the file', () => {
  const copy = helperLogin(JSON.stringify({ auth_mode: 'chatgpt', added: 'x', session: {}, other_sessions: [{}], tokens: { access_token: 'a', refresh_token: 'r', added: 'x' } }))
  assert.deepEqual(copy, { auth_mode: 'chatgpt', tokens: { access_token: 'a', refresh_token: '' } })
  assert.deepEqual(helperLogin('{"OPENAI_API_KEY":"k","tokens":null}'), { OPENAI_API_KEY: 'k' })
  for (const text of ['', 'x', '[]', 'null', '"x"', '{"tokens":[]}', '{"tokens":"x"}']) assert.equal(helperLogin(text), null, text)
})

test('a copied key is found whole or in part, and what every token shares is not taken for one', () => {
  const signature = random(300)
  const token = jwt({ exp: 1 }, signature)
  const pieces = loginPieces({ tokens: { access_token: token }, OPENAI_API_KEY: `sk-${'k9'.repeat(40)}` })
  for (const text of [token, `x ${signature.slice(50, 120)} y`, `sk-${'k9'.repeat(40)}`]) {
    assert.equal(holdsLogin(text, pieces), true, text)
    assert.equal(holdsLogin(Buffer.from(`+${text}\n`), pieces), true, text)
  }
  for (const text of ['', token.split('.').slice(0, 2).join('.'), 'an ordinary reply about sk- keys']) assert.equal(holdsLogin(text, pieces), false, text)
  assert.deepEqual(loginPieces(null), [])
})

test('a login has run out only when its own date says so', () => {
  const at = exp => ({ tokens: { access_token: jwt({ exp }, 's') } })
  assert.equal(loginHasRunOut(at(100), 100_000), true)
  assert.equal(loginHasRunOut(at(101), 100_000), false)
  for (const login of [null, {}, { tokens: {} }, { tokens: { access_token: 'opaque' } }, at('x')]) assert.equal(loginHasRunOut(login), false)
})

test('a link, a missing file and one too large are not read', t => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-helper-login-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'login'), '{"auth_mode":"x"}')
  symlinkSync('login', join(root, 'link'))
  writeFileSync(join(root, 'large'), `{"auth_mode":"${'x'.repeat(1024 * 1024)}"}`)
  assert.deepEqual(readLogin(join(root, 'login')), { auth_mode: 'x' })
  for (const name of ['link', 'missing', 'large']) assert.equal(readLogin(join(root, name)), null, name)
})
