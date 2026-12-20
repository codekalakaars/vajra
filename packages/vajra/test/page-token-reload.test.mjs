import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FakePageHarness, extractScript } from './support/fake-dom.mjs'

// The dashboard token arrives in the address fragment and is sent exactly once, to POST /api/login, then forgotten: it is never kept in sessionStorage. What the tab keeps there (port-scoped, for the tab's life) is the second secret the login returns, sent on every API call in a custom header beside the cookie the browser sends itself, so reloading the tab with no fragment keeps working. A token in a newly opened link exchanges again and hands out the same secret, so tabs cannot log each other out. A secret (or login token) the server rejects is dropped with a plain sign-in-link message and no more polling. Storage may be unavailable or throw at any point, and the page must cope from the fragment token and the in-memory secret alone.

const dist = join(import.meta.dirname, '..', 'dist')
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)

const SECRET_KEY = 'vajra-ui-secret'
const SECRET_HEADER = 'X-Vajra-Dashboard-Secret'
const LOGIN_SECRET = 'login-secret-from-server'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) { map.set(key, String(value)) },
    removeItem(key) { map.delete(key) },
  }
}

function throwingStorage() {
  const denied = () => { throw new Error('storage denied') }
  return { getItem: denied, setItem: denied, removeItem: denied }
}

function boot({ hash = '', storage, throwOnAccess = false, login = null, sessions = null } = {}) {
  const html = renderUiPage('nonce')
  let loginCalls = 0
  const routes = (url, call) => {
    if (url === '/api/login') {
      loginCalls += 1
      if (typeof login === 'function') return login(loginCalls, call)
      return { ok: true, secret: LOGIN_SECRET }
    }
    if (url === '/api/sessions') {
      if (typeof sessions === 'function') return sessions(call)
      return { sessions: [] }
    }
    return undefined
  }
  const harness = new FakePageHarness(html, { routes, hash })
  if (throwOnAccess) {
    Object.defineProperty(harness._sandbox, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('sessionStorage unavailable') },
    })
  } else if (storage !== undefined) {
    harness._sandbox.sessionStorage = storage
  }
  harness.run(html)
  return harness
}

const unauthorized = () => ({ status: 401, body: { error: 'missing or wrong token' } })

test('dashboard: the fragment token is exchanged once at login, forgotten, and only the returned secret is kept for the tab', async () => {
  const storage = memoryStorage()
  const h = boot({ hash: '#brand-new-token', storage })
  await h.flush()

  const loginCall = h.fetchCalls[0]
  assert.equal(loginCall.url, '/api/login')
  assert.equal(loginCall.method, 'POST')
  assert.equal(loginCall.headers.Authorization, 'Bearer brand-new-token')
  assert.deepEqual(loginCall.body, {})

  // Every later call carries the header secret and no bearer token at all.
  for (const call of h.fetchCalls.slice(1)) {
    assert.equal(call.headers.Authorization, undefined, `${call.url} still sends the access token`)
    assert.equal(call.headers[SECRET_HEADER], LOGIN_SECRET, call.url)
  }
  assert.equal(storage.map.get(SECRET_KEY), LOGIN_SECRET)
  assert.ok(![...storage.map.values()].includes('brand-new-token'), 'the access token was stored somewhere')
  assert.equal(storage.map.has('vajra-ui-token'), false, 'the old token key is still written')
  assert.equal(h.historyCalls[0].url, '/', 'the token is removed from the address bar')
  assert.equal(h.byId('banner').hidden, true)
})

test('dashboard: reloading with no fragment uses the secret stored for this tab and makes no login call', async () => {
  const storage = memoryStorage({ [SECRET_KEY]: 'stored-secret' })
  const h = boot({ hash: '', storage })
  await h.flush()

  assert.equal(h.fetchCalls[0].url, '/api/sessions')
  for (const call of h.fetchCalls) {
    assert.equal(call.headers.Authorization, undefined, call.url)
    assert.equal(call.headers[SECRET_HEADER], 'stored-secret', call.url)
  }
  assert.equal(storage.map.get(SECRET_KEY), 'stored-secret')
  assert.equal(h.byId('banner').hidden, true)
  assert.equal(h.historyCalls[0].url, '/')
})

test('dashboard: a token in a newly opened link exchanges again and its secret replaces the stored one', async () => {
  for (const hash of ['#brand-new-token', '#token=brand-new-token']) {
    const storage = memoryStorage({ [SECRET_KEY]: 'old-secret' })
    const h = boot({ hash, storage, login: () => ({ ok: true, secret: 'fresh-secret' }) })
    await h.flush()
    assert.equal(h.fetchCalls[0].url, '/api/login', hash)
    assert.equal(h.fetchCalls[0].headers.Authorization, 'Bearer brand-new-token', hash)
    assert.equal(h.fetchCalls[1].url, '/api/sessions', hash)
    assert.equal(h.fetchCalls[1].headers[SECRET_HEADER], 'fresh-secret', hash)
    assert.equal(storage.map.get(SECRET_KEY), 'fresh-secret', hash)
    assert.ok(![...storage.map.values()].includes('brand-new-token'), hash)
  }
})

test('dashboard: two tabs both work, and the second tab\'s login does not log the first out', async () => {
  const storageA = memoryStorage()
  const storageB = memoryStorage()
  const a = boot({ hash: '#shared-token', storage: storageA })
  await a.flush()
  const b = boot({ hash: '#shared-token', storage: storageB })
  await b.flush()

  assert.equal(a.fetchCalls[0].headers.Authorization, 'Bearer shared-token')
  assert.equal(b.fetchCalls[0].headers.Authorization, 'Bearer shared-token')
  assert.equal(storageA.map.get(SECRET_KEY), LOGIN_SECRET)
  assert.equal(storageB.map.get(SECRET_KEY), LOGIN_SECRET)

  // The first tab keeps polling successfully after the second tab logged in.
  const beforeA = a.fetchCalls.length
  await a.runIntervals()
  assert.ok(a.fetchCalls.length > beforeA, 'the first tab stopped polling after the second tab logged in')
  for (const call of a.fetchCalls.slice(beforeA)) assert.equal(call.headers[SECRET_HEADER], LOGIN_SECRET)
  assert.equal(a.byId('banner').hidden, true)
  assert.equal(b.byId('banner').hidden, true)
})

test('dashboard: a stored secret the server rejects is dropped, with a plain sign-in-link message and no more polling', async () => {
  const storage = memoryStorage({ [SECRET_KEY]: 'previous-runs-secret' })
  const h = boot({ hash: '', storage, sessions: unauthorized })
  await h.flush()

  assert.equal(storage.map.has(SECRET_KEY), false, 'the rejected secret is dropped from storage')
  assert.equal(h.byId('banner').hidden, false)
  assert.equal(h.byId('banner').className, 'error')
  assert.match(h.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui, then open the link it prints \(it ends in #…\)\./)
  assert.equal(h.fetchCalls.length, 1)
  await h.runIntervals()
  assert.equal(h.fetchCalls.length, 1, 'polling stops instead of retrying a dropped secret')
})

test('dashboard: a fragment token the server rejects at login is dropped with the same message, keeping nothing', async () => {
  const storage = memoryStorage({ [SECRET_KEY]: 'old-secret' })
  const h = boot({ hash: '#stale-token', storage, login: unauthorized })
  await h.flush()

  assert.equal(h.fetchCalls.length, 1, 'only the login attempt was made')
  assert.equal(storage.map.has(SECRET_KEY), false, 'the old secret is dropped too, so a reload cannot retry it')
  assert.ok(![...storage.map.values()].includes('stale-token'))
  assert.match(h.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui, then open the link it prints/)
  await h.runIntervals()
  assert.equal(h.fetchCalls.length, 1, 'polling stops after a refused login')
})

test('dashboard: a login response without a usable secret is refused like a rejected login', async () => {
  const h = boot({ hash: '#some-token', storage: memoryStorage(), login: () => ({ ok: true }) })
  await h.flush()
  assert.equal(h.fetchCalls.length, 1)
  assert.match(h.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui/)
  await h.runIntervals()
  assert.equal(h.fetchCalls.length, 1)
})

test('dashboard: no token or secret anywhere shows the sign-in-link message and makes no API call', async () => {
  const storage = memoryStorage()
  const h = boot({ hash: '', storage })
  await h.flush()
  assert.equal(h.fetchCalls.length, 0)
  assert.match(h.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui, then open the link it prints/)
})

test('dashboard: a failed login exchange is retried on the next poll tick, not mistaken for a refused token', async () => {
  const storage = memoryStorage()
  const h = boot({
    hash: '#retry-token',
    storage,
    login: calls => calls === 1 ? { networkError: new Error('fetch failed') } : { ok: true, secret: LOGIN_SECRET },
  })
  await h.flush()
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(h.fetchCalls[0].url, '/api/login')
  assert.match(h.textOf('banner-text'), /Lost the connection/)

  await h.runIntervals()
  assert.equal(h.fetchCalls.filter(call => call.url === '/api/login').length, 2, 'the login was not retried')
  assert.ok(h.fetchCalls.some(call => call.url === '/api/sessions' && call.headers[SECRET_HEADER] === LOGIN_SECRET))
  assert.equal(storage.map.get(SECRET_KEY), LOGIN_SECRET)
  assert.equal(h.byId('banner').hidden, true)
})

test('dashboard: throwing storage still works from the fragment token and the in-memory secret', async () => {
  const withHash = boot({ hash: '#token=hash-token', storage: throwingStorage() })
  await withHash.flush()
  assert.equal(withHash.fetchCalls[0].url, '/api/login')
  assert.equal(withHash.fetchCalls[0].headers.Authorization, 'Bearer hash-token')
  assert.ok(withHash.fetchCalls.slice(1).every(call => call.headers[SECRET_HEADER] === LOGIN_SECRET))
  assert.equal(withHash.byId('banner').hidden, true)

  const withoutHash = boot({ hash: '', storage: throwingStorage() })
  await withoutHash.flush()
  assert.equal(withoutHash.fetchCalls.length, 0)
  assert.match(withoutHash.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui/)
})

test('dashboard: storage access itself throwing does not break the page', async () => {
  const withHash = boot({ hash: '#plain-token', throwOnAccess: true })
  await withHash.flush()
  assert.equal(withHash.fetchCalls[0].url, '/api/login')
  assert.ok(withHash.fetchCalls.slice(1).every(call => call.headers[SECRET_HEADER] === LOGIN_SECRET))
  assert.equal(withHash.byId('banner').hidden, true)

  const withoutHash = boot({ hash: '', throwOnAccess: true })
  await withoutHash.flush()
  assert.equal(withoutHash.fetchCalls.length, 0)
  assert.match(withoutHash.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui/)
})

test('dashboard: a rejected secret is forgotten in memory even when removing it from storage throws', async () => {
  const storage = {
    getItem: () => 'bad-secret',
    setItem: () => {},
    removeItem: () => { throw new Error('storage denied') },
  }
  const h = boot({ hash: '', storage, sessions: unauthorized })
  await h.flush()
  assert.match(h.textOf('banner-text'), /This page needs its sign-in link\. In a terminal run vajra ui/)
  const calls = h.fetchCalls.length
  await h.runIntervals()
  assert.equal(h.fetchCalls.length, calls)
})

test('dashboard: with sessionStorage unavailable the exchanged secret still works from memory', async () => {
  const h = boot({ hash: '#token=only-token' })
  await h.flush()
  assert.equal(h.fetchCalls[0].url, '/api/login')
  assert.equal(h.fetchCalls[0].headers.Authorization, 'Bearer only-token')
  assert.ok(h.fetchCalls.slice(1).every(call => call.headers[SECRET_HEADER] === LOGIN_SECRET))
  assert.equal(h.byId('banner').hidden, true)
})

test('dashboard: the page script sends the access token only to the login route and keeps only the returned secret', () => {
  const script = extractScript(renderUiPage('nonce'))
  assert.match(script, /\/api\/login/)
  assert.match(script, /sessionStorage/)
  assert.equal((script.match(/Authorization/g) ?? []).length, 1, 'Authorization is built in exactly one place: the login exchange')
  assert.match(script, /X-Vajra-Dashboard-Secret/)
  assert.doesNotMatch(script, /vajra-ui-token|document\.cookie/)
  // localStorage holds only the sidebar's collapsed/expanded preference; the login secret stays in sessionStorage.
  assert.match(script, /vajra-ui-sidebar/)
  for (const line of script.split('\n').filter(text => text.includes('localStorage'))) {
    assert.match(line, /SIDEBAR_KEY/, 'localStorage is only touched for the sidebar preference')
    assert.doesNotMatch(line, /secret|token|cookie/i, 'no credential reaches localStorage')
  }
})
