import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { startControlServer } = await import(pathToFileURL(join(dist, 'panel', 'control-server.js')).href)
const { renderUiPage } = await import(pathToFileURL(join(dist, 'ui', 'page.js')).href)

async function panel(t, denials) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-net-page-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['allowed.example:443'] } }))
  const socket = join(root, 'control.sock')
  const server = await startControlServer({
    projectRoot: root,
    controlSocket: socket,
    appliedPolicy: () => '',
    agent: () => null,
    onApply: () => {},
    network: () => ({ applied: null, denials }),
  })
  t.after(async () => { await server.close() })
  return { root, server, socket }
}

function dashboardScript() {
  const html = renderUiPage('abc')
  return { html, script: html.match(/<script nonce="abc">([\s\S]*)<\/script>/)[1] }
}

test('a hostile denial host is JSON data on the control socket and never appears as markup in the dashboard', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>.example'
  const { socket } = await panel(t, [{ host: hostile, port: 443, reason: 'not a valid DNS name', at: 1 }])
  const json = await (await controlCall(socket, '/api/network')).text()
  assert.ok(json.includes(hostile), 'the denial is still reported, as data')
  const { html, script } = dashboardScript()
  assert.ok(!html.includes(hostile), 'the dashboard never embeds denial data')
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  assert.match(script, /target\.textContent = denial\.target/)
  assert.match(script, /reason\.textContent = denial\.reason/)
})

test('failed connections get their own muted group with the reason and no Allow button', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>.example'
  const denials = [
    { host: 'denied.example', port: 443, kind: 'denied', reason: 'Denied denied.example:443; add it to the network allowlist in .vajra.json to permit it.', at: 1 },
    { host: 'failed.example', port: 443, kind: 'failed', reason: 'Could not resolve allowed host failed.example.', at: 2 },
    { host: hostile, port: 443, kind: 'failed', reason: 'Could not resolve allowed host <img src=x onerror=alert(1)>.example.', at: 3 },
  ]
  const { socket } = await panel(t, denials)
  const state = await (await controlCall(socket, '/api/network')).json()
  const byTarget = Object.fromEntries(state.denials.map(denial => [`${denial.target}:${denial.kind}`, denial]))
  assert.equal(byTarget['denied.example:443:denied'].offerable, true)
  assert.equal(byTarget['failed.example:443:failed'].offerable, false)
  assert.equal(byTarget[`${hostile}:443:failed`].offerable, false)

  const { html, script } = dashboardScript()
  assert.ok(!html.includes(hostile), 'the dashboard never embeds a failed host as markup either')
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  assert.match(script, /Allowed hosts that failed to connect/)
  assert.match(script, /target\.textContent = denial\.target/)
  assert.match(script, /reason\.textContent = denial\.reason/)
  assert.match(html, /\.denial\.failed \{ color: var\(--muted\); \}/)
  const denialsRenderer = script.slice(script.indexOf('function renderControlDenials'), script.indexOf('function renderNetworkRules'))
  const failedGroup = denialsRenderer.slice(denialsRenderer.indexOf('Allowed hosts that failed to connect'))
  assert.doesNotMatch(failedGroup, /createElement\('button'\)|el\('button'/, 'a failed host gets no Allow button')
})

test('the dashboard script is valid and has the network controls for the selected session', () => {
  const { html, script } = dashboardScript()
  assert.doesNotThrow(() => new Script(script))
  assert.match(script, /ctl-network-add-host/)
  assert.match(script, /Change in Settings/, 'network mode now changes in the Settings tab')
  assert.doesNotMatch(script, /Switch to open networking/)
  assert.doesNotMatch(script, /control\/network\/mode/)
  assert.match(html + script, /Apply and restart/)
  assert.doesNotMatch(script, /window\.confirm/, 'no network mode confirmation remains in this tab')
})
