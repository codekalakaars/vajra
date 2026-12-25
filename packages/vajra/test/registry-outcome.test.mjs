import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { REGISTRY_RETRY_MS, MAX_ATTEMPTS, RETRY_MS, afterFailedInstall, deniedHosts, hostsSentHome, unexpectedDenials } from './support/registry-outcome.mjs'

const hackage = new Set(['hackage.haskell.org:443'])
const packagist = new Set(['api.github.com:443', 'codeload.github.com:443', 'packagist.org:443', 'repo.packagist.org:443'])
// From the CI logs of 2026-12-22 and 2026-12-25.
const MIXED = `Warning: No mirrors found for https://hackage.haskell.org/
Verification loop. Errors in order:
  Invalid hash for <repo>/snapshot.json
  Invalid hash for <repo>/snapshot.json`
const REDIRECTED = `    Failed to download psr/log from dist: curl error 56 while downloading https://api.github.com/repos/php-fig/log/zipball/f16e: CONNECT tunnel failed, response 403
vajra: network denied api.github.com:443 (resolved to a blocked address)`

const after = (stderr, presetHosts, over = {}) => afterFailedInstall({ attempt: 1, stdout: 'INSTALL_FAILED:1', stderr, denials: deniedHosts(stderr), presetHosts, ...over })

test('a package index caught while it changed is tried again once its cache has run out, then fails', () => {
  assert.ok(REGISTRY_RETRY_MS > 60_000, 'longer than the CDN keeps a file')
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) assert.deepEqual([after(MIXED, hackage, { attempt }).step, after(MIXED, hackage, { attempt }).waitMs], ['retry', REGISTRY_RETRY_MS])
  assert.deepEqual(after(MIXED, hackage, { attempt: MAX_ATTEMPTS }), { step: 'fail' })
  assert.equal(after('Invalid hash for <repo>/01-index.tar.gz', hackage).step, 'retry')
  assert.deepEqual(after('Invalid hash for package split-0.2.4', hackage), { step: 'fail' })
})

// From the nightly run of 2026-12-13.
const LOST = {
  maven: '\tCould not find artifact org.apache.maven.plugins:maven-site-plugin:jar:3.12.1 in central (https://repo.maven.apache.org/maven2)',
  gradle: `   > Could not find commons-io:commons-io:2.16.1.
     Searched in the following locations:
       - https://repo.maven.apache.org/maven2/commons-io/commons-io/2.16.1/commons-io-2.16.1.pom`,
}

test('a package Maven Central has but says it does not is tried again, then fails', () => {
  const central = new Set(['repo.maven.apache.org:443', 'repo1.maven.org:443'])
  for (const [tool, text] of Object.entries(LOST)) assert.deepEqual([1, 2, 3].map(attempt => after(text, central, { attempt }).step), ['retry', 'retry', 'fail'], tool)
  for (const text of ['Could not find artifact a:b:jar:1 in other (https://example.com/)', 'Could not find method foo()']) assert.deepEqual(after(text, central), { step: 'fail' }, text)
})

test('a preset host that this machine sends to itself is not verified, and only then', async () => {
  const denials = deniedHosts(REDIRECTED)
  const found = await hostsSentHome(denials, packagist, async name => { assert.equal(name, 'api.github.com'); return ['127.0.0.2'] })
  assert.deepEqual(found, ['api.github.com:443 to 127.0.0.2'])
  const { step, reason } = after(REDIRECTED, packagist, { sentHome: found })
  assert.equal(step, 'skip')
  assert.match(reason, /^not verified: this machine's DNS sends api\.github\.com:443 to 127\.0\.0\.2/)
  // A public address that Vajra refused is a mistake in Vajra, and a private one is not this case: both are tried again, then fail.
  for (const address of ['140.82.112.6', '2606:50c0:8000::153', '10.0.0.1']) {
    const other = await hostsSentHome(denials, packagist, async () => [address])
    assert.deepEqual(other, [], address)
    assert.deepEqual([1, 2].map(attempt => after(REDIRECTED, packagist, { attempt, sentHome: other }).step), ['retry', 'fail'])
  }
  assert.deepEqual(await hostsSentHome(denials, packagist, async () => { throw new Error('no answer') }), [])
  // Refused for another reason, or a host the preset does not name.
  assert.deepEqual(await hostsSentHome(['api.github.com:443 (not in the allowlist)', 'other.example:443 (resolved to a blocked address)'], packagist, async () => ['127.0.0.2']), [])
})

test('a transient answer is tried once more, a rate limit is not verified, and anything else fails', () => {
  const bad = 'The requested URL returned error: 503'
  assert.deepEqual([1, 2].map(attempt => after(bad, packagist, { attempt }).step), ['retry', 'fail'])
  assert.equal(after(bad, packagist).waitMs, RETRY_MS)
  const limited = 'status code: 429, reason phrase: Too Many Requests (429)'
  assert.deepEqual([1, 2].map(attempt => after(limited, packagist, { attempt }).step), ['retry', 'skip'])
  assert.deepEqual(after('vajra: network denied packagist.org:443 (could not connect)', packagist).step, 'retry')
  for (const stderr of ['', 'compile error', 'vajra: network denied packagist.org:443 (not in the allowlist)', 'vajra: network denied other.example:443 (could not connect)']) assert.deepEqual(after(stderr, packagist), { step: 'fail' }, stderr)
})

test('a host outside the preset is unexpected, whatever the reason', () => {
  const denials = deniedHosts('network denied example.com:443 (not in the allowlist)\nnetwork denied other.example:443 (resolved to a blocked address)\nnetwork denied request (Only CONNECT is accepted, not GET)\nnetwork denied api.github.com:443 (could not resolve)')
  assert.deepEqual(unexpectedDenials(denials, packagist), ['other.example:443 (resolved to a blocked address)'])
})

const script = join(import.meta.dirname, '../../../scripts/ci-public-dns.sh')

test('both workflows run the DNS step before the installs, without needing the script to be executable', () => {
  for (const name of ['ci.yml', 'e2e.yml']) {
    const text = readFileSync(join(import.meta.dirname, '../../../.github/workflows', name), 'utf8')
    const step = text.indexOf('run: bash scripts/ci-public-dns.sh')
    assert.ok(step > 0 && step < text.indexOf('registry-presets.e2e.test.mjs'), name)
  }
})

// Stand-ins for the machine: `sudo` only notes what it was asked to do.
function machine(t, { before, afterwards, stub = true }) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-ci-dns-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = (name, text) => { writeFileSync(join(root, name), `#!/bin/sh\n${text}\n`); chmodSync(join(root, name), 0o755) }
  program('sudo', `echo "$@" >> '${root}/asked'`)
  program('getent', `if [ "$2" = api.github.com ]; then if [ -e '${root}/asked' ]; then a=${afterwards}; else a=${before}; fi; else a=140.82.112.3; fi; [ -z "$a" ] || echo "$a STREAM $2"`)
  if (stub) writeFileSync(join(root, 'stub'), 'nameserver 127.0.0.53\n')
  const ran = spawnSync('bash', [script], { env: { PATH: `${root}:/usr/bin:/bin`, VAJRA_CI_STUB_RESOLV: join(root, 'stub') }, encoding: 'utf8' })
  return { ...ran, root, asked: existsSync(join(root, 'asked')) ? readFileSync(join(root, 'asked'), 'utf8') : '' }
}

test('the CI step changes the DNS only where GitHub sends its own host to the machine itself', t => {
  const plain = machine(t, { before: '140.82.112.6', afterwards: '140.82.112.6' })
  assert.deepEqual([plain.status, plain.asked], [0, ''], plain.stdout)
  const none = machine(t, { before: '""', afterwards: '""' })
  assert.deepEqual([none.status, none.asked], [0, ''], 'no answer at all is not this case')
  const redirected = machine(t, { before: '127.0.0.2', afterwards: '140.82.112.6' })
  assert.equal(redirected.status, 0, redirected.stderr)
  assert.equal(redirected.asked, `ln -sf ${redirected.root}/stub /etc/resolv.conf\nresolvectl flush-caches\n`)
  assert.match(redirected.stdout, /api\.github\.com resolves to 127\.0\.0\.2[\s\S]*::notice/)
  assert.match(machine(t, { before: '127.0.0.2', afterwards: '127.0.0.2' }).stdout, /::warning.*still redirected/)
  const missing = machine(t, { before: '127.0.0.2', afterwards: '127.0.0.2', stub: false })
  assert.deepEqual([missing.status, missing.asked], [0, ''], 'never points the machine at a file that is not there')
  assert.match(missing.stdout, /::warning.*is missing/)
})
