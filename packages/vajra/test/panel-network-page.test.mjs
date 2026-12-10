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
