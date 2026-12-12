import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { DASHBOARD_LOGIN_HEADER, startUiServer } = await import(pathToFileURL(join(dist, 'ui', 'server.js')).href)

// The browser login: the fragment token is exchanged once (POST /api/login, bearer only) for a signed, port-named, session cookie plus a second secret derived from a per-run signing key the server never writes anywhere. A browser request needs both halves in constant-time comparison — the cookie alone would be handed by the browser to every other loopback port — while the CLI keeps using the bearer token. Both halves are the same for every login to one run (so tabs cannot log each other out) and worthless to the next run.

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-ui-login-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, state, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'one\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, TMPDIR: temp, SHELL: '/bin/bash' }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.BROWSER
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_DASHBOARD_PORT
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, project, home, state, env }
}

const ENV_KEYS = ['HOME', 'XDG_STATE_HOME', 'TMPDIR']
// Captured before any test mutates the process environment, so restores always land on the runner's own values (stacked per-server snapshots would restore a deleted fixture's TMPDIR).
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key]
    else process.env[key] = ORIGINAL_ENV[key]
  }
}

async function startRecorded(t, fx, options = {}) {
  for (const key of ENV_KEYS) process.env[key] = fx.env[key]
  const server = await startUiServer({ port: 0, record: true, ...options })
  t.after(async () => {
    await server.close().catch(() => {})
    restoreEnv()
  })
  return server
}

function rawCall(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function login(server, { token = server.token, headers = {}, body = '{}', contentType = 'application/json' } = {}) {
  return rawCall(server.port, '/api/login', {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(contentType ? { 'Content-Type': contentType } : {}),
      ...headers,
    },
    body,
  })
}

function cookiePair(setCookie) {
  assert.equal(Array.isArray(setCookie), true, `expected one Set-Cookie, got ${JSON.stringify(setCookie)}`)
  assert.equal(setCookie.length, 1)
  return setCookie[0]
}

function allFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const info = statSync(path)
    if (info.isDirectory()) out.push(...allFiles(path))
    else out.push(path)
  }
  return out
}

test('login exchanges the bearer token for a signed port-named session cookie plus a derived header secret, and both halves are required', async t => {
  const fx = fixture(t)
  const server = await startRecorded(t, fx)
  const base = `http://127.0.0.1:${server.port}`

  // A wrong token is refused and sets nothing.
  const wrong = await login(server, { token: 'wrong-token' })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers['set-cookie'], undefined)
  assert.equal(JSON.stringify(wrong.json).includes('secret'), false)

  // The login route keeps the ordinary Host, Origin and body checks.
  assert.equal(await rawCall(server.port, '/api/login', { method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json', Host: 'evil.example' }, body: '{}' }).then(r => r.status), 403)
  assert.equal((await login(server, { headers: { Origin: 'http://evil.example' } })).status, 403)
  assert.equal((await login(server, { contentType: 'text/plain' })).status, 400)
  assert.equal((await login(server, { body: '{not json' })).status, 400)
  assert.equal((await login(server, { body: JSON.stringify({ x: 'a'.repeat(9000) }) })).status, 400)
  assert.equal((await login(server, { token: null })).status, 401)

  const first = await login(server)
  assert.equal(first.status, 200, first.text)
  assert.equal(first.json.ok, true)
  assert.equal(typeof first.json.secret, 'string')
  assert.ok(first.json.secret.length >= 32)
  const cookie = cookiePair(first.headers['set-cookie'])
  // HttpOnly, Secure, SameSite=Strict, Path=/api, port in the name, and no Max-Age or Expires (a session cookie): the exact shape leaves nowhere for a lifetime to hide.
  assert.match(cookie, new RegExp(`^vajra-ui-${server.port}=1\\.[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Strict; Path=/api$`))
  assert.doesNotMatch(cookie, /Max-Age|Expires/i)
  const cookieValue = cookie.split(';')[0]
  const secret = first.json.secret

  // A second login (a second tab, or the same link opened again) hands out the same pair, so neither tab logs the other out.
  const second = await login(server)
  assert.equal(second.status, 200)
  assert.equal(second.json.secret, secret, 'the header secret changed between logins to one run')
  assert.equal(cookiePair(second.headers['set-cookie']), cookie, 'the cookie changed between logins to one run')

  const sessions = path => rawCall(server.port, path, { headers: {} })
  const both = { Cookie: cookieValue, [DASHBOARD_LOGIN_HEADER]: secret }

  // Cookie alone and header alone are each refused; together they are accepted, on reads and on a POST.
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Cookie: cookieValue } })).status, 401, 'cookie alone authorised a request')
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { [DASHBOARD_LOGIN_HEADER]: secret } })).status, 401, 'header alone authorised a request')
  assert.equal((await sessions('/api/sessions')).status, 401)
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: both })).status, 200)
  assert.equal((await rawCall(server.port, '/api/sessions/no-such/stop', { method: 'POST', headers: { ...both, 'Content-Type': 'application/json' }, body: '{}' })).status, 404, 'a POST with both halves did not pass authentication')
  assert.equal((await rawCall(server.port, '/api/sessions/no-such/stop', { method: 'POST', headers: { Cookie: cookieValue, 'Content-Type': 'application/json' }, body: '{}' })).status, 401)
  assert.equal((await rawCall(server.port, '/api/viewers', { headers: both })).status, 200, 'the viewers route refused the browser pair')

  // Altered and forged values are refused even beside the genuine other half.
  const alteredCookie = cookieValue.slice(0, -1) + (cookieValue.endsWith('A') ? 'B' : 'A')
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Cookie: alteredCookie, [DASHBOARD_LOGIN_HEADER]: secret } })).status, 401, 'an altered cookie was accepted')
  const forgedCookie = `vajra-ui-${server.port}=1.${'A'.repeat(43)}`
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Cookie: forgedCookie, [DASHBOARD_LOGIN_HEADER]: secret } })).status, 401, 'a forged cookie was accepted')
  const alteredSecret = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A')
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Cookie: cookieValue, [DASHBOARD_LOGIN_HEADER]: alteredSecret } })).status, 401, 'an altered header secret was accepted')
  // A cookie minted for a different port's name is not this dashboard's.
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Cookie: `vajra-ui-${server.port + 1}=${cookieValue.split('=')[1]}`, [DASHBOARD_LOGIN_HEADER]: secret } })).status, 401)

  // The login route itself is bearer-only: the browser pair cannot mint a fresh pair, and a GET is not a login.
  assert.equal((await rawCall(server.port, '/api/login', { method: 'POST', headers: { ...both, 'Content-Type': 'application/json' }, body: '{}' })).status, 401)
  assert.equal((await rawCall(server.port, '/api/login', { headers: { Authorization: `Bearer ${server.token}` } })).status, 404)

  // The CLI's bearer token still works on its own, and a wrong bearer beside a valid pair neither helps nor hurts the pair.
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { Authorization: `Bearer ${server.token}` } })).status, 200)
  assert.equal((await rawCall(server.port, '/api/viewers', { headers: { Authorization: `Bearer ${server.token}` } })).status, 200)
  assert.equal((await rawCall(server.port, '/api/sessions', { headers: { ...both, Authorization: 'Bearer wrong' } })).status, 200)

  // Nothing a login produced is in any file under the state directory: the only record is ui.json with its known fields (the access token it has always held), and neither the derived secret nor the cookie value or its signature appears anywhere.
  const stateDir = join(fx.state, 'vajra')
  const files = allFiles(stateDir)
  assert.ok(files.length >= 1)
  const signature = cookieValue.split('.')[1]
  for (const file of files) {
    const content = readFileSync(file, 'utf-8')
    assert.ok(!content.includes(secret), `${file} holds the header secret`)
    assert.ok(!content.includes(cookieValue), `${file} holds the cookie`)
    assert.ok(!content.includes(signature), `${file} holds the cookie signature`)
  }
  const record = JSON.parse(readFileSync(join(stateDir, 'ui.json'), 'utf-8'))
  assert.deepEqual(Object.keys(record).sort(), ['pid', 'port', 'procStartTime', 'token', 'version'])
  assert.equal(record.token, server.token)
  assert.equal(record.port, server.port)
  assert.ok(existsSync(join(stateDir, 'ui.json')))
  assert.ok(base.startsWith('http://127.0.0.1:'))
})

test('a previous run\'s cookie and header pair is refused after a restart on the same port', async t => {
  const fx = fixture(t)
  const first = await startRecorded(t, fx)
  const port = first.port
  const firstLogin = await login(first)
  assert.equal(firstLogin.status, 200)
  const oldCookie = cookiePair(firstLogin.headers['set-cookie']).split(';')[0]
  const oldSecret = firstLogin.json.secret
  const oldToken = first.token
  assert.equal((await rawCall(port, '/api/sessions', { headers: { Cookie: oldCookie, [DASHBOARD_LOGIN_HEADER]: oldSecret } })).status, 200)

  await first.close()
  assert.equal(existsSync(join(fx.state, 'vajra', 'ui.json')), false, 'ui.json was left behind by the first run')

  const second = await startRecorded(t, fx, { port })
  assert.equal(second.port, port)
  assert.notEqual(second.token, oldToken)
  // Same port, fresh signing key: the old pair and the old access token are both refused, and a fresh login mints a different pair.
  assert.equal((await rawCall(port, '/api/sessions', { headers: { Cookie: oldCookie, [DASHBOARD_LOGIN_HEADER]: oldSecret } })).status, 401, 'the previous run\'s pair was accepted by the next run')
  assert.equal((await login(second, { token: oldToken })).status, 401, 'the previous run\'s token logged in to the next run')
  const secondLogin = await login(second)
  assert.equal(secondLogin.status, 200)
  assert.notEqual(secondLogin.json.secret, oldSecret)
  assert.notEqual(cookiePair(secondLogin.headers['set-cookie']).split(';')[0], oldCookie)
  assert.equal((await rawCall(port, '/api/sessions', { headers: { Cookie: cookiePair(secondLogin.headers['set-cookie']).split(';')[0], [DASHBOARD_LOGIN_HEADER]: secondLogin.json.secret } })).status, 200)
})

test('two recorded dashboards on different ports do not share a cookie name or accept each other\'s pair', async t => {
  const fx = fixture(t)
  const one = await startRecorded(t, fx)
  const two = await startUiServer({ port: 0, record: false })
  t.after(() => two.close())
  const loginOne = await login(one)
  const loginTwo = await login(two)
  assert.equal(loginOne.status, 200)
  assert.equal(loginTwo.status, 200)
  const cookieOne = cookiePair(loginOne.headers['set-cookie'])
  const cookieTwo = cookiePair(loginTwo.headers['set-cookie'])
  assert.ok(cookieOne.startsWith(`vajra-ui-${one.port}=`))
  assert.ok(cookieTwo.startsWith(`vajra-ui-${two.port}=`))
  assert.notEqual(loginOne.json.secret, loginTwo.json.secret)
  // A browser sends both 127.0.0.1 cookies to either port: each server must refuse the other's cookie (and the other's secret), which is the whole reason the header half exists.
  const bothCookies = `${cookieOne.split(';')[0]}; ${cookieTwo.split(';')[0]}`
  assert.equal((await rawCall(one.port, '/api/sessions', { headers: { Cookie: bothCookies, [DASHBOARD_LOGIN_HEADER]: loginOne.json.secret } })).status, 200)
  assert.equal((await rawCall(two.port, '/api/sessions', { headers: { Cookie: bothCookies, [DASHBOARD_LOGIN_HEADER]: loginTwo.json.secret } })).status, 200)
  assert.equal((await rawCall(two.port, '/api/sessions', { headers: { Cookie: cookieOne.split(';')[0], [DASHBOARD_LOGIN_HEADER]: loginOne.json.secret } })).status, 401)
  assert.equal((await rawCall(one.port, '/api/sessions', { headers: { Cookie: cookieTwo.split(';')[0], [DASHBOARD_LOGIN_HEADER]: loginTwo.json.secret } })).status, 401)
})
