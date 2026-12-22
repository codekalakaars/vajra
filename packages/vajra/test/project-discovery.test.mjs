import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { resolveProject } = await import(pathToFileURL(join(dist, 'cli', 'project-root.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-discovery-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  const policy = (dir) => writeFileSync(join(dir, '.vajra.json'), '{"version":1}\n')
  const env = { HOME: home }
  return { root, home, project, policy, env }
}

// A `.vajra.json` somewhere above the current folder is just a file: it never moves the project root, so no enclosing folder's files or rights widen a session.
const widening = [{}, { discoverEnclosing: true }]

test('no enclosing: an enclosing .vajra.json never widens the project; the current folder is the root, with or without the old discovery option', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src', 'deep')
  mkdirSync(deep, { recursive: true })
  policy(project)
  for (const extra of widening) {
    const resolved = resolveProject({ cwd: deep, env, ...extra })
    assert.equal(resolved.projectRoot, deep, JSON.stringify(extra))
    assert.equal(resolved.workingDir, deep)
    assert.equal(resolved.discoveredFrom, undefined)
  }
})

test('no enclosing: nested .vajra.json files do not matter, the nearest folder is the root', t => {
  const { project, policy, env } = fixture(t)
  const inner = join(project, 'inner')
  const deep = join(inner, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  policy(inner)
  for (const extra of widening) {
    assert.equal(resolveProject({ cwd: deep, env, ...extra }).projectRoot, deep)
    assert.equal(resolveProject({ cwd: inner, env, ...extra }).projectRoot, inner)
    assert.equal(resolveProject({ cwd: project, env, ...extra }).projectRoot, project)
  }
})

test('no enclosing: a link or a folder named .vajra.json above changes nothing either', t => {
  const { project, policy, env } = fixture(t)
  const mid = join(project, 'mid')
  const deep = join(mid, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  symlinkSync(join(project, '.vajra.json'), join(mid, '.vajra.json'))
  for (const extra of widening) assert.equal(resolveProject({ cwd: deep, env, ...extra }).projectRoot, deep)
})

test('an explicit --project is the root, and the current folder inside it stays the working directory', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  for (const given of [deep, '.']) {
    const resolved = resolveProject({ project: given, cwd: deep, env })
    assert.equal(resolved.projectRoot, deep, `--project ${given}`)
    assert.equal(resolved.workingDir, deep)
    assert.equal(resolved.discoveredFrom, undefined)
  }
  const above = resolveProject({ project, cwd: deep, env })
  assert.equal(above.projectRoot, project)
  assert.equal(above.workingDir, deep)
  assert.equal(above.discoveredFrom, undefined)
})

test('the home directory is refused as a project, with or without a .vajra.json in it, unless allowed', t => {
  const { home, policy, env } = fixture(t)
  const deep = join(home, 'code', 'app', 'src')
  mkdirSync(deep, { recursive: true })
  policy(home)
  // Running deep inside home with a policy at home does not turn home into the project.
  for (const extra of widening) assert.equal(resolveProject({ cwd: deep, env, ...extra }).projectRoot, deep)
  assert.throws(() => resolveProject({ cwd: home, env }), /home directory/)
  const allowed = resolveProject({ cwd: home, env, allowHomeProject: true })
  assert.equal(allowed.projectRoot, home)
  assert.equal(allowed.allowedHomeProject, true)
})

test('no enclosing: a .vajra.json above the home directory is never consulted', t => {
  const { root, home, policy, env } = fixture(t)
  const deep = join(home, 'code', 'app')
  mkdirSync(deep, { recursive: true })
  policy(root)
  for (const extra of widening) assert.equal(resolveProject({ cwd: deep, env, ...extra }).projectRoot, deep)
})
