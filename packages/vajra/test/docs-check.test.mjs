import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDocs, slugifyHeading } from '../scripts/check-docs.mjs'

const knownFlags = new Set(['--verbose', '--help', '--doctor-only'])

/** A tiny tree shaped like this repo, just enough for the checker to pass. */
function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-docs-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name, text) => {
    const path = join(root, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  put('README.md', '# Vajra\n\nSee [the commands](docs/cli.md#commands), run `--verbose`, or read `packages/vajra/src/kept.ts`.\n\n```bash\nvajra doctor\n```\n')
  put('docs/cli.md', '# Command reference\n\n## Commands\n\n`--verbose` prints more.\n')
  put('docs/quickstart.md', '# Quick start\n\n```bash\nvajra doctor\nvajra --network open claude\n```\n')
  put('docs/README.md', '# Documentation\n\n| Document | What it is |\n|----------|------------|\n| [cli.md](cli.md) | commands |\n| [quickstart.md](quickstart.md) | start |\n| [threat-model.md](threat-model.md) | threats |\n')
  put('docs/threat-model.md', '# Threat model\n\n| Attack | Layer | Test |\n|--------|-------|------|\n| Read a secret | Landlock | `packages/vajra/test/kept.test.mjs` |\n| Connect a socket in a granted folder | not stopped: Landlock does not mediate it | not tested as a prevention |\n')
  put('packages/vajra/src/kept.ts', 'export {}\n')
  put('packages/vajra/test/kept.test.mjs', '')
  for (const [name, text] of Object.entries(files)) put(name, text)
  return root
}

function findingsFor(t, files) {
  return checkDocs(fixture(t, files), { knownFlags }).findings
}

test('docs checker: the fixture tree passes, and a "not stopped" row needs no test for it', (t) => {
  assert.deepEqual(findingsFor(t, {}), [])
})

test('docs checker: heading slugs follow GitHub rules', () => {
  assert.equal(slugifyHeading('Your `network.allow` adds to the default'), 'your-networkallow-adds-to-the-default')
  assert.equal(slugifyHeading('`vajra doctor` --json: a Heading!'), 'vajra-doctor---json-a-heading')
  assert.equal(slugifyHeading('Plain   spaces'), 'plain---spaces')
})

test('docs checker: a broken relative link fails', (t) => {
  const findings = findingsFor(t, { 'README.md': '# Vajra\n\nSee [missing](docs/missing.md).\n' })
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], /^README\.md:3: /)
  assert.match(findings[0], /docs\/missing\.md/)
})

test('docs checker: a bad anchor fails', (t) => {
  const findings = findingsFor(t, { 'README.md': '# Vajra\n\nSee [missing](docs/cli.md#no-such-heading).\n' })
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], /anchor 'no-such-heading'/)
})

test('docs checker: a backticked repo path that does not exist fails', (t) => {
  const findings = findingsFor(t, { 'README.md': '# Vajra\n\nRead `packages/vajra/src/gone.ts`.\n' })
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], /packages\/vajra\/src\/gone\.ts/)
})

test('docs checker: a threat-model row naming a missing test file fails', (t) => {
  const findings = findingsFor(t, {
    'docs/threat-model.md': '# Threat model\n\n| Attack | Layer | Test |\n|--------|-------|------|\n| Read a secret | Landlock | `packages/vajra/test/gone.test.mjs` |\n',
  })
  // The same missing file is also a missing backticked path, so it is
  // reported by both checks; what matters here is the threat-model finding.
  assert.ok(findings.some(f => /docs\/threat-model\.md:\d+: .*gone\.test\.mjs/.test(f) && /test file/.test(f)), findings.join('\n'))
})

test('docs checker: a threat-model row with no test and no "not stopped" fails', (t) => {
  const findings = findingsFor(t, {
    'docs/threat-model.md': '# Threat model\n\n| Attack | Layer | Test |\n|--------|-------|------|\n| Open a file by handle | seccomp | not tested |\n',
  })
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], /no test file/)
})

test('docs checker: an unknown flag in backticks fails, but an agent flag on the allow-list does not', (t) => {
  const bad = findingsFor(t, { 'docs/cli.md': '# Command reference\n\n## Commands\n\n`--definitely-not-a-flag`.\n' })
  assert.equal(bad.length, 1, bad.join('\n'))
  assert.match(bad[0], /--definitely-not-a-flag/)

  const allowed = findingsFor(t, { 'docs/cli.md': '# Command reference\n\n## Commands\n\nClaude gets `--continue` and `--model`.\n' })
  assert.deepEqual(allowed, [])
})

test('docs checker: an unknown vajra command in a bash block fails', (t) => {
  const findings = findingsFor(t, { 'docs/quickstart.md': '# Quick start\n\n```bash\nvajra frobnicate\n```\n' })
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], /frobnicate/)
})

test('docs checker: a docs page missing from the index fails', (t) => {
  const findings = findingsFor(t, {
    'docs/README.md': '# Documentation\n\n| Document | What it is |\n|----------|------------|\n| [cli.md](cli.md) | commands |\n| [quickstart.md](quickstart.md) | start |\n',
  })
  assert.ok(findings.some(f => /docs\/README\.md:1: .*docs\/threat-model\.md/.test(f)), findings.join('\n'))
})

test('docs checker: a flag in a command\'s real --help but not in its cli.md section fails', (t) => {
  const root = fixture(t, {
    'docs/cli.md': '# Command reference\n\n## Commands\n\n`--verbose` prints more.\n\n## `vajra doctor`\n\n`--fix` repairs.\n',
  })
  const helpByCommand = [{ args: ['doctor'], flags: new Set(['--fix', '--json']), subs: [] }]
  const flags = new Set(['--verbose', '--fix', '--json'])
  const { findings } = checkDocs(root, { knownFlags: flags, helpByCommand })
  assert.ok(findings.some(f => /--json/.test(f) && /vajra doctor --help/.test(f)), findings.join('\n'))
  assert.equal(findings.filter(f => /--fix/.test(f) && /--help/.test(f)).length, 0, findings.join('\n'))
})

test('docs checker: a subcommand in real --help but not named in cli.md fails', (t) => {
  const root = fixture(t, {})
  const helpByCommand = [{ args: [], flags: new Set(), subs: ['doctor', 'frobnicate'] }]
  const { findings } = checkDocs(root, { knownFlags: new Set(['--verbose']), helpByCommand })
  assert.ok(findings.some(f => /subcommand 'frobnicate'/.test(f)), findings.join('\n'))
})

test('docs checker: the real tree has no findings', () => {
  const packageDir = join(import.meta.dirname, '..')
  const env = { ...process.env }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const run = spawnSync(process.execPath, ['scripts/check-docs.mjs'], { cwd: packageDir, encoding: 'utf-8', env })
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
  assert.equal(run.stdout, '')
})
