import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  PUBLISHED_PACKAGE_DIRS,
  SUMS_FILE,
  SBOM_FILE,
  parseSourceDateEpoch,
  tarballFileName,
  writeSupplyChainFiles,
} from '../../../scripts/supply-chain.mjs'
import { checkWorkflow, checkWorkflowsDir, parseWorkflow } from '../../../scripts/check-workflows.mjs'

/**
 * The release trust story, checked offline: no workflow can publish
 * for real, release-check refuses to run with a publish token in the
 * environment, SHA256SUMS verifies against the tarballs it sits
 * beside, the SBOM lists exactly the packages that would ship, and
 * neither file carries a build-machine path.
 *
 * Nothing here builds Rust or runs the packaging pipeline: the sums
 * and SBOM are exercised on fixture tarballs through the same
 * generator scripts/package.mjs calls, and the token refusal exits
 * before release-check.sh builds anything. That keeps the test fast
 * and usable on a machine with no cargo at all — the real pipeline
 * is rehearsed by scripts/release-check.sh itself and by the
 * manual-dispatch release-rehearsal workflow. The one spawn that
 * needs a tool (npm pack determinism) skips when npm is absent.
 */

const packageDir = resolve(import.meta.dirname, '..')
const root = resolve(packageDir, '..', '..')
const workflowsDir = join(root, '.github', 'workflows')

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function cleanEnv(home) {
  const env = { ...process.env, HOME: home }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.NPM_TOKEN
  delete env.NODE_AUTH_TOKEN
  return env
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** name -> {version, license} read straight from the workspace manifests. */
function expectedPackages() {
  const expected = new Map()
  for (const dir of PUBLISHED_PACKAGE_DIRS) {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf-8'))
    expected.set(pkg.name, { version: pkg.version, license: pkg.license })
  }
  return expected
}

// --- Workflows ---------------------------------------------------------

test('every workflow passes the workflow checker (no real publish, no pull_request_target)', () => {
  assert.deepEqual(checkWorkflowsDir(workflowsDir), [])
  for (const name of readdirSync(workflowsDir).filter(n => /\.ya?ml$/.test(n))) {
    const parsed = parseWorkflow(readFileSync(join(workflowsDir, name), 'utf-8'))
    assert.equal(parsed.hasPullRequestTarget, false, `${name} uses pull_request_target`)
    assert.deepEqual(parsed.tabLines, [], `${name} has tab indentation`)
    // The rule the task states, asserted directly rather than only
    // through the checker: a publish line may exist only in the
    // rehearsal workflow, and there only with --dry-run.
    for (const publish of parsed.npmPublishLines) {
      assert.equal(name, 'release-rehearsal.yml', `${name}:${publish.line} runs npm publish outside the rehearsal workflow`)
      assert.ok(publish.text.includes('--dry-run'), `${name}:${publish.line} publishes without --dry-run`)
    }
    // No workflow may reference a secret to publish with; the
    // rehearsal workflow is checked for this by the checker too.
    if (name === 'release-rehearsal.yml') assert.deepEqual(parsed.secretsLines, [])
  }
})

test('the rehearsal workflow is dispatch-only, read-only and publishes nothing by itself', () => {
  const text = readFileSync(join(workflowsDir, 'release-rehearsal.yml'), 'utf-8')
  const parsed = parseWorkflow(text)
  assert.deepEqual(parsed.triggers, ['workflow_dispatch'])
  assert.deepEqual(
    parsed.permissions.flatMap(block => block.entries),
    ['contents: read'],
    'rehearsal grants contents: read only (no id-token: a dry-run needs no OIDC identity)',
  )
  assert.deepEqual(parsed.npmPublishLines, [], 'rehearsal delegates publishing checks to release-check.sh, which dry-runs')
  // Both platforms, the release check itself, and the artifacts a
  // maintainer would verify a release against.
  for (const needed of ['ubuntu-22.04', 'ubuntu-24.04-arm', 'scripts/release-check.sh', 'actions/upload-artifact', SUMS_FILE, SBOM_FILE]) {
    assert.ok(text.includes(needed), `release-rehearsal.yml does not mention ${needed}`)
  }
  const packageWorkflow = readFileSync(join(workflowsDir, 'package.yml'), 'utf-8')
  assert.ok(packageWorkflow.includes(SUMS_FILE), 'package.yml does not upload SHA256SUMS')
  assert.ok(packageWorkflow.includes(SBOM_FILE), 'package.yml does not upload the SBOM')
})

test('release-check.sh carries --dry-run on every publish line it contains', () => {
  const text = readFileSync(join(root, 'scripts/release-check.sh'), 'utf-8')
  const publishLines = text.split('\n').filter(line => /\bnpm\s+publish\b/.test(line))
  assert.ok(publishLines.length > 0, 'release-check.sh has no publish line to check')
  for (const line of publishLines) {
    assert.ok(line.includes('--dry-run'), `publish line without --dry-run: ${line.trim()}`)
  }
})

test('the workflow checker catches the bad shapes it exists to catch', () => {
  const publishElsewhere = checkWorkflow('ci.yml', 'name: CI\non: [push]\njobs:\n  j:\n    steps:\n      - run: npm publish --access public x.tgz\n')
  assert.ok(publishElsewhere.some(f => /only release-rehearsal\.yml may run npm publish/.test(f)), publishElsewhere.join('\n'))

  const badRehearsal = checkWorkflow('release-rehearsal.yml', [
    'name: Release rehearsal',
    'on:',
    '  push:',
    'permissions:',
    '  contents: write',
    'jobs:',
    '  j:',
    '    steps:',
    '      - run: echo ${{ secrets.NPM_TOKEN }}',
    '      - run: npm publish --access public x.tgz',
    '',
  ].join('\n'))
  assert.ok(badRehearsal.some(f => /workflow_dispatch/.test(f)), badRehearsal.join('\n'))
  assert.ok(badRehearsal.some(f => /must not reference any secret/.test(f)), badRehearsal.join('\n'))
  assert.ok(badRehearsal.some(f => /contents: write.*not allowed/.test(f)), badRehearsal.join('\n'))
  assert.ok(badRehearsal.some(f => /--dry-run/.test(f)), badRehearsal.join('\n'))

  const prTarget = checkWorkflow('x.yml', 'name: X\non:\n  pull_request_target:\njobs: {}\n')
  assert.ok(prTarget.some(f => /pull_request_target/.test(f)), prTarget.join('\n'))

  const tabbed = checkWorkflow('x.yml', 'name: X\non:\n\tpush:\njobs: {}\n')
  assert.ok(tabbed.some(f => /tab indentation/.test(f)), tabbed.join('\n'))
})

test('the packaging scripts wire the sums and SBOM checks in', () => {
  const packageSh = readFileSync(join(root, 'scripts/package.sh'), 'utf-8')
  assert.ok(packageSh.includes('sha256sum -c SHA256SUMS'), 'package.sh does not verify SHA256SUMS')
  assert.ok(packageSh.includes(SBOM_FILE), 'package.sh does not cover the SBOM in its privacy grep')
  const packageMjs = readFileSync(join(root, 'scripts/package.mjs'), 'utf-8')
  assert.ok(packageMjs.includes('writeSupplyChainFiles'), 'package.mjs does not write sums/SBOM')
  const releaseCheck = readFileSync(join(root, 'scripts/release-check.sh'), 'utf-8')
  assert.ok(releaseCheck.includes('sha256sum -c SHA256SUMS'), 'release-check.sh does not verify SHA256SUMS')
  const verifyInstall = readFileSync(join(root, 'scripts/verify-install.sh'), 'utf-8')
  assert.ok(verifyInstall.includes('sha256sum -c SHA256SUMS'), 'verify-install.sh does not verify SHA256SUMS')
})

// --- release-check refuses publish tokens ------------------------------

for (const variable of ['NPM_TOKEN', 'NODE_AUTH_TOKEN']) {
  test(`release-check.sh refuses to run with ${variable} set, before bumping anything`, (t) => {
    const home = tempDir(t, 'vajra-rel-token-')
    const vajraPkg = join(root, 'packages/vajra/package.json')
    const versionBefore = JSON.parse(readFileSync(vajraPkg, 'utf-8')).version
    const env = cleanEnv(home)
    env[variable] = 'sentinel-fake-token-not-a-real-credential'
    const run = spawnSync('bash', ['scripts/release-check.sh', '0.1.0'], { cwd: root, encoding: 'utf-8', env })
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`)
    assert.match(`${run.stdout}\n${run.stderr}`, /NPM_TOKEN or NODE_AUTH_TOKEN is set/)
    assert.equal(JSON.parse(readFileSync(vajraPkg, 'utf-8')).version, versionBefore, 'a refused run still bumped a version')
  })
}

// --- SHA256SUMS and SBOM ------------------------------------------------

function assertSumsVerify(distDir, tarballNames) {
  const sumsText = readFileSync(join(distDir, SUMS_FILE), 'utf-8')
  const lines = sumsText.split('\n').filter(Boolean)
  assert.deepEqual(lines.map(line => line.split(/\s+/)[1]).sort(), [...tarballNames].sort())
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([^/\s]+)$/.exec(line)
    assert.ok(match, `sums line is not "<hash>  <basename>": ${line}`)
    assert.equal(match[1], sha256(join(distDir, match[2])), `SHA256SUMS does not verify for ${match[2]}`)
  }
  return sumsText
}

test('SHA256SUMS verifies, the SBOM lists exactly the shippable packages, and neither leaks a path', (t) => {
  const distDir = tempDir(t, 'vajra-supply-')
  const expected = expectedPackages()
  assert.equal(expected.size, 5)
  // One platform's tarballs, as scripts/package.sh produces them.
  const present = [...expected.keys()].filter(name => !name.endsWith('linux-arm64-gnu'))
  for (const name of present) {
    const pkg = expected.get(name)
    writeFileSync(join(distDir, tarballFileName(name, pkg.version)), `fixture tarball for ${name}\n`)
  }
  const presentNames = present.map(name => tarballFileName(name, expected.get(name).version))

  const { sbom } = writeSupplyChainFiles({ root, distDir, sourceDateEpoch: 1700000000 })
  const sumsText = assertSumsVerify(distDir, presentNames)
  const sbomText = readFileSync(join(distDir, SBOM_FILE), 'utf-8')
  assert.deepEqual(JSON.parse(sbomText), sbom)

  assert.equal(sbom.bomFormat, 'CycloneDX')
  assert.deepEqual(sbom.components.map(c => c.name).sort(), [...expected.keys()].sort())
  for (const component of sbom.components) {
    const pkg = expected.get(component.name)
    assert.equal(component.version, pkg.version, `${component.name} version`)
    assert.deepEqual(component.licenses, [{ license: { id: pkg.license } }], `${component.name} license`)
    assert.ok(component.purl.endsWith(`@${pkg.version}`), `${component.name} purl ${component.purl}`)
    if (present.includes(component.name)) {
      assert.deepEqual(component.hashes, [{ alg: 'SHA-256', content: sha256(join(distDir, tarballFileName(component.name, pkg.version))) }], `${component.name} hash`)
    } else {
      assert.equal(component.hashes, undefined, `${component.name} must not claim a hash for a tarball that is not here`)
    }
  }
  assert.equal(sbom.metadata.timestamp, new Date(1700000000 * 1000).toISOString())

  // No build-machine paths: not this fixture dir, not the checkout,
  // not the home directory, in either file.
  for (const [label, text] of [[SUMS_FILE, sumsText], [SBOM_FILE, sbomText]]) {
    assert.ok(!text.includes(distDir), `${label} contains the fixture path`)
    assert.ok(!text.includes(root), `${label} contains the checkout path`)
    assert.ok(!text.includes(homedir()), `${label} contains the home directory`)
  }

  // Deterministic: same inputs, same outputs; without
  // SOURCE_DATE_EPOCH there is no timestamp to disagree.
  const firstSbom = sbomText
  const firstSums = sumsText
  writeSupplyChainFiles({ root, distDir, sourceDateEpoch: 1700000000 })
  assert.equal(readFileSync(join(distDir, SBOM_FILE), 'utf-8'), firstSbom)
  assert.equal(readFileSync(join(distDir, SUMS_FILE), 'utf-8'), firstSums)
  const undated = writeSupplyChainFiles({ root, distDir, sourceDateEpoch: null }).sbom
  assert.equal(undated.metadata.timestamp, undefined)
  assert.throws(() => parseSourceDateEpoch('not-a-number'), /not a non-negative integer/)

  // The combined set (both platform tarballs in one directory, as a
  // maintainer assembles before publishing) hashes every component.
  const arm = '@codekalakaars/vajra-native-linux-arm64-gnu'
  writeFileSync(join(distDir, tarballFileName(arm, expected.get(arm).version)), 'fixture arm64 tarball\n')
  const combined = writeSupplyChainFiles({ root, distDir, sourceDateEpoch: null }).sbom
  assertSumsVerify(distDir, [...presentNames, tarballFileName(arm, expected.get(arm).version)])
  for (const component of combined.components) {
    assert.equal(component.hashes?.[0]?.alg, 'SHA-256', `${component.name} unhashed in the combined set`)
  }
})

test('when dist-packages was built locally, its SHA256SUMS verifies against its tarballs', () => {
  const distDir = join(root, 'dist-packages')
  const sumsPath = join(distDir, SUMS_FILE)
  if (!existsSync(sumsPath)) return
  const tarballs = readdirSync(distDir).filter(name => name.endsWith('.tgz'))
  if (tarballs.length === 0) return
  assertSumsVerify(distDir, tarballs)
  const sbom = JSON.parse(readFileSync(join(distDir, SBOM_FILE), 'utf-8'))
  assert.deepEqual(sbom.components.map(c => c.name).sort(), [...expectedPackages().keys()].sort())
})

// --- npm pack determinism ------------------------------------------------

function packFixture(t, home, { mtime, reverse }) {
  const base = tempDir(t, 'vajra-pack-')
  const pkgDir = join(base, 'pkg')
  const destDir = join(base, 'dest')
  mkdirSync(pkgDir, { recursive: true })
  mkdirSync(destDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), `${JSON.stringify({ name: 'vajra-pack-fixture', version: '1.0.0', files: ['a.txt', 'b.txt'] })}\n`)
  const files = reverse
    ? [['b.txt', 'second file\n'], ['a.txt', 'first file\n']]
    : [['a.txt', 'first file\n'], ['b.txt', 'second file\n']]
  for (const [name, content] of files) {
    const path = join(pkgDir, name)
    writeFileSync(path, content)
    const when = new Date(mtime * 1000)
    utimesSync(path, when, when)
  }
  const run = spawnSync('npm', ['pack', '--pack-destination', destDir, pkgDir], {
    encoding: 'utf-8',
    env: { ...cleanEnv(home), npm_config_cache: join(base, 'npm-cache') },
  })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  const tarball = readdirSync(destDir).find(name => name.endsWith('.tgz'))
  assert.ok(tarball, 'npm pack produced no tarball')
  return sha256(join(destDir, tarball))
}

test('npm pack is deterministic across file mtimes and creation order (same inputs, same tarball)', (t) => {
  const home = tempDir(t, 'vajra-pack-home-')
  const probe = spawnSync('npm', ['--version'], { encoding: 'utf-8', env: cleanEnv(home) })
  if (probe.error?.code === 'ENOENT') return t.skip('npm is not installed')
  assert.equal(probe.status, 0, probe.stderr)
  const first = packFixture(t, home, { mtime: 1000000000, reverse: false })
  const second = packFixture(t, home, { mtime: 2000000000, reverse: true })
  assert.equal(second, first, 'npm pack output depends on file mtimes or creation order; SHA256SUMS would not be reproducible')
})
