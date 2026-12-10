import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The `network` key in `.vajra.json`: what is accepted, what is refused and why.
 * This is parsing only: these tests must not suggest that the shell is
 * restricted yet. The proxy and namespace come in a later task.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { parseNetworkPolicy, effectiveAllowList, NETWORK_PRESETS } = await import(pathToFileURL(join(dist, 'guard', 'network-policy.js')).href)
const { loadProjectPolicy, PolicyFileError } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { saveRights, saveGitMode } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)

function project(t, policy) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-network-policy-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'a.txt'), 'a\n')
  if (policy !== undefined) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  return root
}

const restricted = { mode: 'restricted', presets: ['opencode-go'], allow: ['registry.npmjs.org:443'] }

test('no network key means open, exactly as today', (t) => {
  const root = project(t, { version: 1 })
  const loaded = loadProjectPolicy(root)
  assert.deepEqual(loaded.network, { mode: 'open', presets: [], allow: [], effective: [] })
})

test('an explicit open mode is the same as no mode', () => {
  assert.deepEqual(parseNetworkPolicy({ mode: 'open' }), { mode: 'open', presets: [], allow: [], effective: [] })
  assert.deepEqual(parseNetworkPolicy({}), { mode: 'open', presets: [], allow: [], effective: [] })
})

test('a restricted policy expands and sorts presets and exact hosts', () => {
  const network = parseNetworkPolicy({
    mode: 'restricted',
    presets: ['openai', 'anthropic', 'opencode-go'],
    allow: ['registry.npmjs.org:443', 'api.anthropic.com:443'],
  })
  assert.equal(network.mode, 'restricted')
  assert.deepEqual(network.presets, ['openai', 'anthropic', 'opencode-go'])
  assert.deepEqual(network.allow, ['registry.npmjs.org:443', 'api.anthropic.com:443'])
  assert.deepEqual(network.effective, [
    'api.anthropic.com:443',
    'api.openai.com:443',
    'models.opencode.ai:443',
    'opencode.ai:443',
    'platform.claude.com:443',
    'registry.npmjs.org:443',
  ])
  assert.deepEqual(effectiveAllowList(network), network.effective)
})

test('presets are deduplicated, and an allow entry may repeat a preset host', () => {
  const network = parseNetworkPolicy({ mode: 'restricted', presets: ['anthropic', 'anthropic'], allow: ['api.anthropic.com:443'] })
  assert.deepEqual(network.presets, ['anthropic'])
  assert.deepEqual(network.effective, ['api.anthropic.com:443', 'platform.claude.com:443'])
})

test('opencode-go expands to the measured API and catalog hosts, deduplicated against allow', () => {
  const network = parseNetworkPolicy({ mode: 'restricted', presets: ['opencode-go'], allow: ['opencode.ai:443'] })
  assert.deepEqual(network.effective, ['models.opencode.ai:443', 'opencode.ai:443'])
})

test('a restricted policy with an empty effective list is accepted', () => {
  assert.deepEqual(parseNetworkPolicy({ mode: 'restricted' }), { mode: 'restricted', presets: [], allow: [], effective: [] })
  assert.deepEqual(parseNetworkPolicy({ mode: 'restricted', presets: [], allow: [] }), { mode: 'restricted', presets: [], allow: [], effective: [] })
})

test('agent presets hold measured model hosts and the token endpoints named in the agents\' binaries, never telemetry', () => {
  // A signed-in agent refreshes its login when the token expires, long after a short measured run ends, so the
  // refresh host named in its own binary is in the preset; a refusal there would end a long session.
  assert.deepEqual(NETWORK_PRESETS.anthropic, ['api.anthropic.com:443', 'platform.claude.com:443'])
  assert.deepEqual(NETWORK_PRESETS.openai, ['api.openai.com:443'])
  assert.deepEqual(NETWORK_PRESETS.chatgpt, ['chatgpt.com:443', 'auth.openai.com:443'])
  assert.deepEqual(NETWORK_PRESETS['opencode-go'], ['models.opencode.ai:443', 'opencode.ai:443'])
  // Antigravity's preset is the one host confined startup was measured attempting
  // before sign-in stopped it (docs/agent-hosts.md); no login or update host is in it.
  assert.deepEqual(NETWORK_PRESETS.antigravity, ['play.googleapis.com:443', 'oauth2.googleapis.com:443'])
  const agentHosts = ['anthropic', 'openai', 'chatgpt', 'opencode-go', 'antigravity'].flatMap(name => NETWORK_PRESETS[name]).join(' ')
  assert.doesNotMatch(agentHosts, /sentry|ingest|datadog|statsig|telemetry|segment|mcp-proxy/i)
})

const refusals = [
  ['network is not an object', 'nope', /"network" must be an object/],
  ['network is an array', [], /"network" must be an object/],
  ['unknown network key', { mode: 'restricted', hosts: [] }, /unknown key "hosts" in "network"/],
  ['wrong mode value', { mode: 'strict' }, /"network\.mode" must be "open" or "restricted"/],
  ['wrong mode type', { mode: 1 }, /"network\.mode" must be "open" or "restricted"/],
  ['presets not an array', { mode: 'restricted', presets: 'anthropic' }, /"network\.presets" must be an array/],
  ['non-string preset', { mode: 'restricted', presets: [1] }, /"network\.presets\[0\]" must be a string/],
  ['unknown preset names the valid ones', { mode: 'restricted', presets: ['nope'] }, /unknown network preset "nope"; valid presets are anthropic, antigravity, chatgpt, crates, go, gradle, hackage, hex, jsr, maven, npm, nuget, openai, opencode-go, packagist, pub, pypi, rubygems/],
  ['allow not an array', { mode: 'restricted', allow: 'example.com:443' }, /"network\.allow" must be an array/],
  ['non-string allow entry', { mode: 'restricted', allow: [1] }, /"network\.allow\[0\]" must be a string/],
  ['duplicate allow entry', { mode: 'restricted', allow: ['api.example.com:443', 'api.example.com:443'] }, /duplicate network allow entry "api\.example\.com:443"/],
  ['open mode with a preset', { mode: 'open', presets: ['anthropic'] }, /"network\.mode" is "open".*Remove them or set "mode": "restricted"/],
  ['open mode with allow', { mode: 'open', allow: ['api.example.com:443'] }, /"network\.mode" is "open".*Remove them or set "mode": "restricted"/],
  ['empty allow entry', { mode: 'restricted', allow: [''] }, /is empty; write an exact "host:port"/],
  ['URL scheme', { mode: 'restricted', allow: ['https://example.com:443'] }, /not a URL with a scheme/],
  ['path', { mode: 'restricted', allow: ['example.com/path:443'] }, /without a path, query or fragment/],
  ['query', { mode: 'restricted', allow: ['example.com:443?x=1'] }, /without a path, query or fragment/],
  ['wildcard', { mode: 'restricted', allow: ['*.example.com:443'] }, /must not contain a wildcard/],
  ['subdomain rule', { mode: 'restricted', allow: ['.example.com:443'] }, /must not be a subdomain rule/],
  ['uppercase', { mode: 'restricted', allow: ['Example.com:443'] }, /must be lowercase/],
  ['IDN', { mode: 'restricted', allow: ['bücher.example:443'] }, /must be ASCII; write the punycode form/],
  ['underscore', { mode: 'restricted', allow: ['_dmarc.example.com:443'] }, /must not contain underscores/],
  ['space', { mode: 'restricted', allow: ['example .com:443'] }, /must not contain spaces/],
  ['at sign', { mode: 'restricted', allow: ['user@example.com:443'] }, /must not contain userinfo/],
  ['missing port', { mode: 'restricted', allow: ['example.com'] }, /is missing its port/],
  ['empty port', { mode: 'restricted', allow: ['example.com:'] }, /is missing its port/],
  ['empty host', { mode: 'restricted', allow: [':443'] }, /has an empty host name/],
  ['port not a number', { mode: 'restricted', allow: ['example.com:https'] }, /port that is not a number/],
  ['port with leading zero', { mode: 'restricted', allow: ['example.com:0443'] }, /port with a leading zero/],
  ['port 80', { mode: 'restricted', allow: ['example.com:80'] }, /uses port 80; only port 443 is allowed/],
  ['port 8443', { mode: 'restricted', allow: ['example.com:8443'] }, /uses port 8443; only port 443 is allowed/],
  ['port 0', { mode: 'restricted', allow: ['example.com:0'] }, /outside 1-65535/],
  ['port too large', { mode: 'restricted', allow: ['example.com:70000'] }, /outside 1-65535/],
  ['trailing dot', { mode: 'restricted', allow: ['example.com.:443'] }, /must not end with a trailing dot/],
  ['two colons', { mode: 'restricted', allow: ['example.com:443:444'] }, /IPv6 or IP-literal target/],
  ['IPv4 dotted', { mode: 'restricted', allow: ['127.0.0.1:443'] }, /is an IP literal/],
  ['IPv4 decimal', { mode: 'restricted', allow: ['2130706433:443'] }, /is an IP literal/],
  ['IPv4 hex', { mode: 'restricted', allow: ['0x7f000001:443'] }, /is an IP literal/],
  ['IPv4 octal', { mode: 'restricted', allow: ['017700000001:443'] }, /is an IP literal/],
  ['IPv4 shortened', { mode: 'restricted', allow: ['127.1:443'] }, /is an IP literal/],
  ['IPv6 bracketed', { mode: 'restricted', allow: ['[::1]:443'] }, /IPv6 or IP-literal target/],
  ['IPv6 bare', { mode: 'restricted', allow: ['::1:443'] }, /IPv6 or IP-literal target/],
  ['empty label', { mode: 'restricted', allow: ['example..com:443'] }, /not a valid lowercase DNS name/],
  ['leading hyphen', { mode: 'restricted', allow: ['-example.com:443'] }, /not a valid lowercase DNS name/],
  ['trailing hyphen', { mode: 'restricted', allow: ['example-.com:443'] }, /not a valid lowercase DNS name/],
  ['label longer than 63', { mode: 'restricted', allow: [`${'a'.repeat(64)}.example:443`] }, /label longer than 63/],
  ['name longer than 253', { mode: 'restricted', allow: [`${Array.from({ length: 5 }, () => 'a'.repeat(60)).join('.')}:443`] }, /longer than 253/],
]

for (const [name, input, expected] of refusals) {
  test(`refuses ${name}`, () => {
    assert.throws(() => parseNetworkPolicy(input), error => error instanceof PolicyFileError && expected.test(error.message))
  })
}

function policyErrorMessage(run) {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof PolicyFileError)
    return error.message
  }
  assert.fail('expected a PolicyFileError')
}

const quoted40 = 'x'.repeat(40)

// The exact tail names what was written in "network.mode": a string as written
// (controls replaced, over 40 characters cut off), anything else by type only.
// A null mode is not here: `?? 'open'` treats it as absent, as before.
const networkModeValues = [
  ['bogus', 'not "bogus"'],
  [1, 'not a number'],
  [true, 'not a boolean'],
  [[], 'not an array'],
  [{}, 'not an object'],
  ['a\nb', 'not "a?b"'],
  ['a\rb\tc', 'not "a?b?c"'],
  ['\u001b[31mRED\u001b[0m', 'not "?[31mRED?[0m"'],
  [quoted40, `not "${quoted40}"`],
  ['x'.repeat(41), `not "${quoted40}..."`],
  ['x'.repeat(100), `not "${quoted40}..."`],
]

for (const [value, tail] of networkModeValues) {
  test(`network.mode error ends with ${tail}`, () => {
    const message = policyErrorMessage(() => parseNetworkPolicy({ mode: value }))
    assert.equal(message, `.vajra.json: "network.mode" must be "open" or "restricted", ${tail}`)
    assert.doesNotMatch(message, /[\u0000-\u001f\u007f-\u009f]/)
    assert.equal(message.includes('x'.repeat(41)), false)
  })
}

// Entry type errors: the entry is never a string here, so it is named by type.
const networkEntryValues = [
  [1, 'not a number'],
  [null, 'not null'],
  [true, 'not a boolean'],
  [[], 'not an array'],
  [{}, 'not an object'],
  [undefined, 'not undefined'],
]

for (const field of ['presets', 'allow']) {
  for (const [value, tail] of networkEntryValues) {
    test(`network.${field} entry error ends with ${tail}`, () => {
      const message = policyErrorMessage(() => parseNetworkPolicy({ mode: 'restricted', [field]: [value] }))
      assert.equal(message, `.vajra.json: "network.${field}[0]" must be a string, ${tail}`)
    })
  }
}

test('the loader refuses a bad network key with PolicyFileError', (t) => {
  const root = project(t, { version: 1, network: { mode: 'open', allow: ['example.com:443'] } })
  assert.throws(() => loadProjectPolicy(root), error => error instanceof PolicyFileError && /"network\.mode" is "open"/.test(error.message))
})

test('the loader returns the network policy alongside the file rights', (t) => {
  const root = project(t, { version: 1, network: restricted })
  const loaded = loadProjectPolicy(root)
  assert.deepEqual(loaded.network, {
    mode: 'restricted',
    presets: ['opencode-go'],
    allow: ['registry.npmjs.org:443'],
    effective: ['models.opencode.ai:443', 'opencode.ai:443', 'registry.npmjs.org:443'],
  })
  assert.equal(loaded.fromFile, true)
})

test('the loader JSON preserves network and its position', (t) => {
  const root = project(t, {
    version: 1,
    network: restricted,
    paths: { 'a.txt': { write: true } },
  })
  const parsed = JSON.parse(loadProjectPolicy(root).json)
  assert.deepEqual(Object.keys(parsed), ['version', 'network', 'paths'])
  assert.deepEqual(parsed.network, restricted)
})

test('saving rights from the control page keeps network and its position', (t) => {
  const root = project(t, {
    version: 1,
    network: restricted,
    paths: { 'a.txt': { read: true } },
  })
  saveRights(root, 'a.txt', false, { read: true, write: true, delete: false, create: false })
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'network', 'paths'])
  assert.deepEqual(saved.network, restricted)
  assert.deepEqual(saved.paths, { 'a.txt': { write: true } })
})

test('saving the Git mode from the control page keeps network and its position', (t) => {
  const root = project(t, {
    version: 1,
    network: restricted,
    paths: {},
  })
  saveGitMode(root, 'read-only')
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(Object.keys(saved), ['version', 'network', 'paths'])
  assert.deepEqual(saved.network, restricted)
})
