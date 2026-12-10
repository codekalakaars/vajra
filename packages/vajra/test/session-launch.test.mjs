import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The confined session grants the directories of the packages it loads
 * before Landlock (session-launch.ts). Those directories must be found
 * by module resolution, not derived from this package's checkout path:
 * in an npm install the siblings are node_modules/@codekalakaars/
 * vajra-sandbox and .../vajra-native, and a checkout-relative
 * `../../sandbox` computes a directory that does not exist there
 * (reproduced against the packaged tarballs by scripts/verify-install.sh).
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { resolvedPackageRoot, containingNodeModules } = await import(
  pathToFileURL(join(dist, 'cli', 'session-launch.js')).href
)

test('sandbox and native package roots resolve to their installed directories', () => {
  // The directory name differs by layout (packages/sandbox in a checkout,
  // node_modules/@codekalakaars/vajra-sandbox in an npm install), so the
  // package.json name is the assertion that holds in both.
  const pkgName = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')).name

  const sandbox = resolvedPackageRoot('@codekalakaars/vajra-sandbox', 2)
  assert.ok(sandbox !== null, 'the sandbox package resolves')
  assert.equal(pkgName(sandbox), '@codekalakaars/vajra-sandbox')
  assert.ok(statSync(sandbox).isDirectory())

  const native = resolvedPackageRoot('@codekalakaars/vajra-native', 1)
  assert.ok(native !== null, 'the native loader package resolves')
  assert.equal(pkgName(native), '@codekalakaars/vajra-native')
  assert.ok(existsSync(join(native, 'index.js')))
})

test('containingNodeModules finds the shared node_modules of an npm layout and none in a checkout', () => {
  assert.equal(
    containingNodeModules('/tmp/prefix/node_modules/@codekalakaars/vajra'),
    '/tmp/prefix/node_modules',
  )
  assert.equal(
    containingNodeModules('/tmp/prefix/lib/node_modules/@codekalakaars/vajra'),
    '/tmp/prefix/lib/node_modules',
  )
  // A checkout's packages/vajra has workspace siblings instead; the
  // helper must not invent a node_modules ancestor for it.
  assert.equal(containingNodeModules('/some/checkout/packages/vajra'), null)
})
