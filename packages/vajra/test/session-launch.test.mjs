import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { resolvedPackageRoot, containingNodeModules } = await import(
  pathToFileURL(join(dist, 'cli', 'session-launch.js')).href
)

test('sandbox and native package roots resolve to their installed directories', () => {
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
  assert.equal(containingNodeModules('/some/checkout/packages/vajra'), null)
})
