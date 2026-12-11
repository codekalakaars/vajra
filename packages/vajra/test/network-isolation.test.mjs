import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView, runInViewAsync } from './support/run-in-view.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap, probeNetworkNamespace, requireNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { prepareLaunch } = await import(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { prepareRuntimeDirectory, startNetworkSession, NetworkSessionManager } = await import(pathToFileURL(join(dist, 'network', 'session.js')).href)
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)

const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'bubblewrap is not installed' } : probeNetworkNamespace(view.path)
const skip = view.works && netns.works ? false : `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}`
const bwrap = view.path ?? 'bwrap'
const hasCurl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf-8' }).status === 0

/** The public address the injected resolver returns. The connector ignores it and uses the local echo server. */
const PUBLIC_LOOKALIKE = { address: '93.184.216.34', family: 4 }

function project(t, network, extra = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-net-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, ...extra, ...(network === undefined ? {} : { network }) }))
  return root
}

function writeScript(root, name, source) {
  writeFileSync(join(root, name), source)
  return `node ${name}`
}

/** A host TCP echo server; the injected connector maps allowed names to it. */
async function hostEcho(t) {
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('data', chunk => socket.write(chunk))
    socket.on('end', () => socket.end())
    socket.on('close', () => sockets.delete(socket))
  })
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close() })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { port: server.address().port }
}

/** A resolver and connector that walk the production proxy path but stay on this machine. */
function injected(echoPort) {
  return {
    resolver: async host => {
      assert.equal(host, 'allowed.test')
      return [PUBLIC_LOOKALIKE]
    },
    connector: () => connect({ host: '127.0.0.1', port: echoPort }),
  }
}

/** Ask a proxy Unix socket for one CONNECT and return its status line. */
function proxyStatus(socketPath, target) {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath })
    let buffer = ''
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`timeout for ${target}`)) }, 5000)
    timer.unref?.()
    socket.on('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (!buffer.includes('\r\n\r\n')) return
      clearTimeout(timer)
      resolve(buffer.split('\r\n')[0])
      socket.destroy()
    })
    socket.on('error', error => { clearTimeout(timer); reject(error) })
  })
}

test('restricted: an allowlisted name works through the relay, after the guard is applied', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const command = writeScript(root, 'allowed-probe.mjs', `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
console.log('lower:' + new URL(process.env.https_proxy).port)
console.log('all:' + new URL(process.env.ALL_PROXY).port)
console.log('no-proxy:' + process.env.NO_PROXY)
console.log('node-fetch-proxy:' + process.env.NODE_USE_ENV_PROXY)
console.log('guard:' + process.env.VAJRA_GUARD)
const socket = net.connect(Number(proxy.port), proxy.hostname)
let header = ''
let phase = 'header'
socket.setTimeout(5000, () => { console.log('timeout:' + phase); socket.destroy() })
socket.on('connect', () => socket.write('CONNECT allowed.test:443 HTTP/1.1\\r\\nHost: allowed.test:443\\r\\n\\r\\n'))
socket.on('data', chunk => {
  if (phase === 'header') {
    header += chunk.toString('latin1')
    if (!header.includes('\\r\\n\\r\\n')) return
    console.log('header:' + JSON.stringify(header.split('\\r\\n')[0]))
    phase = 'echo'
    socket.write('ping-through')
    return
  }
  console.log('echo:' + chunk.toString())
  socket.end()
})
socket.on('error', error => console.log('error:' + error.code))
socket.on('close', () => {})
`)
  const result = await runInViewAsync(root, command, bwrap, { ...injected(echo.port), printLaunchMessages: true, verbose: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /vajra: network: restricted to allowed\.test:443/)
  assert.match(result.stdout, /header:"HTTP\/1\.1 200 Connection Established"/)
  assert.match(result.stdout, /echo:ping-through/)
  // The command ran only after the guard applied; the relay kept serving afterwards.
  assert.match(result.stdout, new RegExp(`guard:${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(result.stdout, /node-fetch-proxy:1/)
  assert.match(result.stdout, /no-proxy:127\.0\.0\.1,localhost,::1/)
  const proxyPort = /^lower:(\d+)$/m.exec(result.stdout)?.[1]
  const allPort = /^all:(\d+)$/m.exec(result.stdout)?.[1]
  assert.ok(proxyPort && proxyPort === allPort, 'the proxy variables all name the relay port')
})

test('restricted: a name outside the allowlist is refused with 403 and one developer-facing line', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const command = writeScript(root, 'denied-probe.mjs', `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
function attempt() {
  return new Promise(resolve => {
    const socket = net.connect(Number(proxy.port), proxy.hostname)
    let buffer = ''
    socket.setTimeout(3000, () => { resolve('timeout'); socket.destroy() })
    socket.on('connect', () => socket.write('CONNECT denied.test:443 HTTP/1.1\\r\\nHost: denied.test:443\\r\\n\\r\\n'))
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (!buffer.includes('\\r\\n\\r\\n')) return
      resolve(buffer.split('\\r\\n')[0])
      socket.destroy()
    })
    socket.on('error', error => resolve('error:' + error.code))
  })
}
console.log(await attempt())
console.log(await attempt())
`)
  const result = await runInViewAsync(root, command, bwrap, { ...injected(echo.port), printLaunchMessages: true, verbose: true })
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout.match(/HTTP\/1\.1 403 Forbidden/g) ?? []).length, 2)
  assert.equal(result.denials.filter(denial => denial.host === 'denied.test').length, 2, 'both attempts are in the bounded log')
  assert.equal(result.networkLog.filter(line => /network denied denied\.test:443 \(not in the allowlist\)/.test(line)).length, 1, 'the terminal sees the distinct denial once')
  assert.match(result.stderr, /vajra: denied hosts can be allowed on the control page/)
})

test('restricted: a denied CONNECT reaches the panel denial list and one click allows it', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const command = writeScript(root, 'panel-denied-probe.mjs', `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
await new Promise(resolve => {
  const socket = net.connect(Number(proxy.port), proxy.hostname)
  socket.setTimeout(3000, () => { socket.destroy(); resolve() })
  socket.on('connect', () => socket.write('CONNECT denied.test:443 HTTP/1.1\\r\\nHost: denied.test:443\\r\\n\\r\\n'))
  socket.on('data', chunk => {
    if (!chunk.toString('latin1').includes('\\r\\n\\r\\n')) return
    socket.destroy(); resolve()
  })
  socket.on('error', () => resolve())
})
`)
  const result = await runInViewAsync(root, command, bwrap, { ...injected(echo.port), printLaunchMessages: true, verbose: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /vajra: denied hosts can be allowed on the control page/)
  assert.ok(result.denials.some(denial => denial.host === 'denied.test' && denial.port === 443), JSON.stringify(result.denials))

  // The page reads only this snapshot: the applied policy and the denials the proxy reported.
  const server = await startPanel({
    projectRoot: root,
    appliedPolicy: () => '',
    agent: () => null,
    onApply: () => {},
    network: () => ({ applied: loadProjectPolicy(root).network, denials: result.denials }),
  })
  t.after(async () => { await server.close() })
  const call = (path, body) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${server.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const state = await (await call('/api/network')).json()
  const denied = state.denials.find(denial => denial.target === 'denied.test:443')
  assert.ok(denied, JSON.stringify(state.denials))
  assert.equal(denied.offerable, true)
  assert.equal((await call('/api/network/allow-denied', { host: 'denied.test:443' })).status, 200)
  // A restart re-reads the file; the running shell and its proxy were never touched.
  assert.ok(loadProjectPolicy(root).network.effective.includes('denied.test:443'))
  assert.equal(loadProjectPolicy(root).network.mode, 'restricted')
})

test('restricted: curl honours the proxy and reaches CONNECT for an allowlisted name', { skip: skip || (hasCurl ? false : 'curl is not installed') }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const command = [
    'out=$(curl -sv --proxy "$HTTPS_PROXY" --max-time 5 https://allowed.test/ 2>&1 || true)',
    'printf "%s\\n" "$out" | grep -qi "200 Connection established" && echo curl-connect-ok || { echo curl-connect-failed; printf "%s\\n" "$out"; }',
  ].join('\n')
  const result = await runInViewAsync(root, command, bwrap, injected(echo.port))
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /curl-connect-ok/, result.stdout)
})

test('restricted: direct IPv4 and host-loopback connections have no route', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const command = writeScript(root, 'direct-probe.mjs', `
import net from 'node:net'
function probe(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => { socket.destroy(); resolve('timeout') }, 2500)
    socket.on('connect', () => { clearTimeout(timer); resolve('CONNECTED'); socket.destroy() })
    socket.on('error', error => { clearTimeout(timer); resolve(error.code ?? error.message) })
  })
}
console.log('direct-ip:' + await probe('1.1.1.1', 443))
console.log('direct-host-loopback:' + await probe('127.0.0.1', ${echo.port}))
`)
  const result = await runInViewAsync(root, command, bwrap, injected(echo.port))
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /CONNECTED/, result.stdout)
  const ip = /direct-ip:(.*)$/m.exec(result.stdout)?.[1]
  const loopback = /direct-host-loopback:(.*)$/m.exec(result.stdout)?.[1]
  assert.ok(['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'EPERM', 'timeout'].includes(ip), `direct IP result: ${ip}`)
  assert.ok(['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'timeout'].includes(loopback), `host loopback result: ${loopback}`)
})

test('open mode is unchanged: the host loopback is reachable and the banner says NOT restricted', { skip }, async t => {
  // Restricted is the default now, so a project that wants the host network says so.
  const root = project(t, { mode: 'open' })
  const echo = await hostEcho(t)
  const command = `node -e 'const net=require("node:net");const s=net.connect(${echo.port},"127.0.0.1");s.setTimeout(3000,()=>{console.log("open-timeout");s.destroy()});s.on("connect",()=>{console.log("open-connected");s.destroy()});s.on("error",e=>console.log("open-"+e.code))'`
  // Async, because the echo server lives in this process: a synchronous
  // spawn would block the event loop serving it, and the connect would then
  // only be completing at kernel level (the listen backlog) rather than
  // against an accepted connection.
  const result = await runInViewAsync(root, command, bwrap, { printLaunchMessages: true, verbose: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /open-connected/, result.stdout)
  // The async helper reports open mode with its "--network open" warning
  // line rather than the synchronous helper's "network: NOT restricted"
  // session banner; both say the network is not restricted, which is the claim.
  assert.match(result.stderr, /not restricted/i)
  assert.doesNotMatch(result.stderr, /vajra: network: restricted/)
  assert.doesNotMatch(result.stderr, /denied hosts can be allowed on the control page/)
})

test('a setup failure refuses before a shell exists', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] }, { default: { create: true } })
  // The command would leave this marker if a shell ever started.
  await assert.rejects(
    runInViewAsync(root, 'echo started > started.txt', bwrap, {
      startProxy: async () => { throw new Error('simulated proxy failure') },
    }),
    /egress proxy could not start: simulated proxy failure/,
  )
  assert.equal(existsSync(join(root, 'started.txt')), false)
})

test('an unavailable network namespace is refused with a doctor hint', () => {
  assert.throws(
    () => requireNetworkNamespace('/usr/bin/bwrap', () => ({ works: false, detail: 'cannot create a network namespace: simulated', reason: 'simulated' })),
    /cannot create a network namespace: simulated[\s\S]*vajra doctor/,
  )
})

test('a socket directory that is not private is refused', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-net-dir-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'shared'), { mode: 0o755 })
  assert.throws(() => prepareRuntimeDirectory(join(root, 'shared')), /is not a private directory owned by this user/)
  await assert.rejects(
    startNetworkSession({ allow: [], runtimeBase: join(root, 'shared') }),
    /not a private directory owned by this user/,
  )
})

test('restricted mode needs a started egress session before it will build a launch', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  assert.throws(() => prepareLaunch(root, bwrap, null), /restricted networking needs a started egress session/)
})

test('after the shell exits the proxy socket and runtime directory are gone', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] })
  const echo = await hostEcho(t)
  const result = await runInViewAsync(root, 'true', bwrap, injected(echo.port))
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.socketPath, 'the session started')
  assert.equal(existsSync(result.socketPath), false, 'the proxy socket is removed')
  assert.equal(existsSync(result.runtimeDirectory), false, 'the private runtime directory is removed')
})

test('a restart removes the old socket and applies only the new allowlist', { skip }, async t => {
  const root = project(t, { mode: 'restricted', allow: ['a.test:443'] })
  const echo = await hostEcho(t)
  const resolver = async () => [PUBLIC_LOOKALIKE]
  const connector = () => connect({ host: '127.0.0.1', port: echo.port })
  const lines = []
  const manager = new NetworkSessionManager()
  t.after(() => manager.close())

  const first = await manager.start({ allow: loadProjectPolicy(root).network.effective, resolver, connector, write: line => lines.push(line) })
  const oldSocket = first.socketPath
  assert.ok(existsSync(oldSocket))
  assert.match(await proxyStatus(oldSocket, 'a.test:443'), /200 Connection Established/)

  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['b.test:443'] } }))
  const second = await manager.restart({ allow: loadProjectPolicy(root).network.effective, resolver, connector, write: line => lines.push(line) })
  assert.equal(existsSync(oldSocket), false, 'the old proxy socket is gone')
  assert.equal(existsSync(dirname(oldSocket)), false, 'the old runtime directory is gone')
  assert.ok(existsSync(second.socketPath), 'the new proxy socket exists')
  assert.match(await proxyStatus(second.socketPath, 'b.test:443'), /200 Connection Established/)
  assert.match(await proxyStatus(second.socketPath, 'a.test:443'), /403 Forbidden/, 'the old allowlist no longer applies')

  await manager.close()
  assert.equal(existsSync(second.socketPath), false)
  assert.equal(existsSync(dirname(second.socketPath)), false)
})

// The point of a live allow: the shell that was refused a host keeps running and is let through on its next attempt,
// with no restart. The proxy is on the host, so the host extends it; the shell never touches it.
test('restricted: a host added to the running proxy is reachable from the same shell, and only that host', { skip }, async t => {
  const echo = await hostEcho(t)
  const root = project(t, { mode: 'restricted', allow: ['allowed.test:443'] }, { default: { create: true } })
  const { startEgressProxy } = await import(pathToFileURL(join(dist, 'network', 'proxy.js')).href)
  let handle = null
  const command = writeScript(root, 'later.mjs', `
import net from 'node:net'
import { writeFileSync, existsSync } from 'node:fs'
const proxy = new URL(process.env.HTTPS_PROXY)
const ask = target => new Promise(resolve => {
  const socket = net.connect(Number(proxy.port), proxy.hostname)
  let header = ''
  socket.setTimeout(4000, () => { socket.destroy(); resolve('timeout') })
  socket.on('connect', () => socket.write('CONNECT ' + target + ' HTTP/1.1\\r\\nHost: ' + target + '\\r\\n\\r\\n'))
  socket.on('data', chunk => { header += chunk.toString('latin1'); if (header.includes('\\r\\n\\r\\n')) { socket.destroy(); resolve(header.split('\\r\\n')[0]) } })
  socket.on('error', error => resolve('error:' + error.code))
})
console.log('before:' + await ask('later.test:443'))
writeFileSync('asked-once', 'x')
// Wait for the host to extend the proxy, then ask again from this same process.
for (let i = 0; i < 100 && !existsSync('extended'); i++) await new Promise(r => setTimeout(r, 100))
console.log('after:' + await ask('later.test:443'))
console.log('other:' + await ask('other.test:443'))
`)
  const seen = { resolved: [] }
  const run = runInViewAsync(root, command, bwrap, {
    resolver: async host => { seen.resolved.push(host); return [PUBLIC_LOOKALIKE] },
    connector: () => connect({ host: '127.0.0.1', port: echo.port }),
    startProxy: async options => { handle = await startEgressProxy(options); return handle },
  })
  // The shell's first ask is refused; only then does the host extend the running proxy.
  for (let i = 0; i < 200 && !existsSync(join(root, 'asked-once')); i++) await new Promise(r => setTimeout(r, 50))
  assert.ok(existsSync(join(root, 'asked-once')), 'the shell asked once')
  assert.ok(handle, 'the proxy handle was captured')
  handle.addAllow(['later.test:443'])
  writeFileSync(join(root, 'extended'), 'x')
  const result = await run
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /before:HTTP\/1\.1 403/)
  assert.match(result.stdout, /after:HTTP\/1\.1 200 Connection Established/)
  assert.match(result.stdout, /other:HTTP\/1\.1 403/, 'nothing but the named host was added')
  assert.deepEqual(seen.resolved, ['later.test'], 'only the added host was ever resolved')
})
