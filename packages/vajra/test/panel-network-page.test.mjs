import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Script } from 'node:vm'

const dist = join(import.meta.dirname, '..', 'dist')
const { startPanel } = await import(pathToFileURL(join(dist, 'panel', 'server.js')).href)
const { renderPage } = await import(pathToFileURL(join(dist, 'panel', 'page.js')).href)

/**
 * The page half of the network section: the denial data is untrusted (a CONNECT target
 * comes from the shell), so it has to arrive as text and never as markup.
 */

async function panel(t, denials) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-net-page-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, network: { mode: 'restricted', allow: ['allowed.example:443'] } }))
  const server = await startPanel({
    projectRoot: root,
    appliedPolicy: () => '',
    agent: () => null,
    onApply: () => {},
    network: () => ({ applied: null, denials }),
  })
  t.after(async () => { await server.close() })
  return { root, server, base: `http://127.0.0.1:${server.port}` }
}

test('a hostile denial host is JSON data and never appears as markup on the page', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>.example'
  const { server, base } = await panel(t, [{ host: hostile, port: 443, reason: 'not a valid DNS name', at: 1 }])
  const json = await (await fetch(base + '/api/network', { headers: { Authorization: `Bearer ${server.token}` } })).text()
  assert.ok(json.includes(hostile), 'the denial is still reported, as data')
  const html = await (await fetch(base + '/')).text()
  assert.ok(!html.includes(hostile), 'the page never embeds denial data')
  const script = html.match(/<script nonce="([^"]+)">([\s\S]*)<\/script>/)[2]
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  // The denial target and reason are written through textContent in the network section.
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
  const { server, base } = await panel(t, denials)
  const state = await (await fetch(base + '/api/network', { headers: { Authorization: `Bearer ${server.token}` } })).json()
  const byTarget = Object.fromEntries(state.denials.map(denial => [`${denial.target}:${denial.kind}`, denial]))
  assert.equal(byTarget['denied.example:443:denied'].offerable, true)
  assert.equal(byTarget['failed.example:443:failed'].offerable, false)
  assert.equal(byTarget[`${hostile}:443:failed`].offerable, false)

  const html = await (await fetch(base + '/')).text()
  assert.ok(!html.includes(hostile), 'the page never embeds a failed host as markup either')
  const script = html.match(/<script nonce="([^"]+)">([\s\S]*)<\/script>/)[2]
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!script.includes(unsafe), `uses ${unsafe}`)
  // The failed group is titled exactly, is split out by kind, and rows are muted text.
  assert.match(script, /Allowed hosts that failed to connect/)
  assert.match(script, /denial\.kind === 'failed'/)
  assert.match(script, /'denial failed'/)
  assert.match(html, /\.denial\.failed \{ color: var\(--muted\); \}/)
  // Both groups write the target and reason as text, never as HTML.
  assert.match(script, /target\.textContent = denial\.target/)
  assert.match(script, /reason\.textContent = denial\.reason/)
  // The only Allow button is built in the denied branch: the failed group appends a bare row.
  assert.match(script, /failed\.forEach\(function \(denial\) \{\s*networkDenials\.appendChild\(denialRow\(denial\)\);\s*\}\)/)
  // Scoped to the denials renderer: the activity section below legitimately builds its own Allow button for refused hosts.
  const denialsRenderer = script.slice(script.indexOf('function renderDenials'), script.indexOf('function renderNetwork'))
  assert.doesNotMatch(denialsRenderer.slice(denialsRenderer.indexOf('Allowed hosts that failed to connect')), /createElement\('button'\)/)
})

test('the page script is valid and has the network controls', () => {
  const html = renderPage('abc')
  const script = html.match(/<script nonce="abc">([\s\S]*)<\/script>/)[1]
  assert.doesNotThrow(() => new Script(script))
  for (const id of ['network-control', 'network-mode', 'network-applied', 'network-pending', 'network-denials', 'network-mode-toggle', 'network-add-host', 'network-add']) {
    assert.ok(html.includes(`id="${id}"`), id)
  }
  assert.match(html, /Apply and restart shell/)
  assert.match(html, /takes effect after Apply and restart shell/)
  assert.match(script, /window\.confirm/)
})
