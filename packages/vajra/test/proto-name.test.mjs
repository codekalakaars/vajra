import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// A rule for a file called "__proto__" was accepted and then lost, so a file set to hidden stayed in sight.

const dist = join(import.meta.dirname, '..', 'dist')
const { loadProjectPolicy, parsePolicyText } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { rightsTopWith } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)

test('a rule that would be lost is refused, however it is given', t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-proto-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  writeFileSync(join(project, '__proto__'), 'x')
  mkdirSync(join(project, 'a'))
  writeFileSync(join(project, 'a/__proto__'), 'x')
  const load = (changes, text = '{"version":1}') => loadProjectPolicy(project, changes, new Set(), parsePolicyText(text))
  for (const name of ['__proto__', './__proto__', join(project, '__proto__')]) assert.throws(() => load({ denyRead: [name] }), /cannot have a rule/, name)
  for (const name of ['__proto__', './__proto__']) assert.throws(() => load({}, `{"version":1,"paths":{"${name}":{"read":false}}}`), /cannot have a rule/, name)
  assert.throws(() => rightsTopWith(project, { version: 1 }, '__proto__', false, { read: false, write: false, delete: false, create: false }), /cannot have rights/)
  assert.equal(load({ denyRead: ['a/__proto__'] }).config.files['a/__proto__'].read, false)
})
