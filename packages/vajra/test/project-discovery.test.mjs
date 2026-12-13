import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { findEnclosingProject, resolveProject } = await import(pathToFileURL(join(dist, 'cli', 'project-root.js')).href)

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

test('discovery: a subdirectory finds the enclosing .vajra.json and keeps the subdirectory as the working directory', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src', 'deep')
  mkdirSync(deep, { recursive: true })
  policy(project)
  const resolved = resolveProject({ cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, project)
  assert.equal(resolved.workingDir, deep)
  assert.equal(resolved.discoveredFrom, deep)
  assert.equal(findEnclosingProject(deep, env), project)
})

test('discovery: the current folder\'s own .vajra.json is the boundary, not a discovery', t => {
  const { project, policy, env } = fixture(t)
  const outer = join(project, 'outer')
  const inner = join(outer, 'inner')
  mkdirSync(inner, { recursive: true })
  policy(outer)
  policy(inner)
  const nested = resolveProject({ cwd: inner, env, discoverEnclosing: true })
  assert.equal(nested.projectRoot, inner)
  mkdirSync(project, { recursive: true })
  policy(project)
  const resolved = resolveProject({ cwd: project, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, project)
  assert.equal(resolved.workingDir, project)
  assert.equal(resolved.discoveredFrom, undefined)
})

test('discovery: in nested projects the nearest enclosing .vajra.json wins', t => {
  const { project, policy, env } = fixture(t)
  const inner = join(project, 'inner')
  const deep = join(inner, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  policy(inner)
  const resolved = resolveProject({ cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, inner)
  assert.equal(resolved.workingDir, deep)
  assert.equal(resolved.discoveredFrom, deep)
})

test('discovery: no enclosing .vajra.json leaves the current folder as the project', t => {
  const { project, env } = fixture(t)
  const deep = join(project, 'src')
  mkdirSync(deep, { recursive: true })
  const resolved = resolveProject({ cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, deep)
  assert.equal(resolved.discoveredFrom, undefined)
  assert.equal(findEnclosingProject(deep, env), undefined)
})

test('discovery: without the opt-in the current folder stays the project (the other commands keep their meaning)', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  const resolved = resolveProject({ cwd: deep, env })
  assert.equal(resolved.projectRoot, deep)
  assert.equal(resolved.discoveredFrom, undefined)
})

test('discovery: an explicit --project is a boundary and is never walked past, even as "."', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  for (const given of [deep, '.']) {
    const resolved = resolveProject({ project: given, cwd: deep, env, discoverEnclosing: true })
    assert.equal(resolved.projectRoot, deep, `--project ${given}`)
    assert.equal(resolved.workingDir, deep)
    assert.equal(resolved.discoveredFrom, undefined)
  }
})

test('discovery: an explicit --project above the current folder still keeps the current folder as the working directory', t => {
  const { project, policy, env } = fixture(t)
  const deep = join(project, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  const resolved = resolveProject({ project, cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, project)
  assert.equal(resolved.workingDir, deep)
  assert.equal(resolved.discoveredFrom, undefined)
})

test('discovery: a .vajra.json that is not a regular file stops the walk instead of being skipped for a farther policy', t => {
  const { project, policy, env } = fixture(t)
  const mid = join(project, 'mid')
  const deep = join(mid, 'src')
  mkdirSync(deep, { recursive: true })
  policy(project)
  symlinkSync(join(project, '.vajra.json'), join(mid, '.vajra.json'))
  assert.equal(findEnclosingProject(deep, env), undefined)
  const resolved = resolveProject({ cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, deep)
  assert.equal(resolved.discoveredFrom, undefined)
})

test('discovery: the home directory\'s own .vajra.json is found, then refused like any home project unless allowed', t => {
  const { home, policy, env } = fixture(t)
  const deep = join(home, 'code', 'app', 'src')
  mkdirSync(deep, { recursive: true })
  policy(home)
  assert.equal(findEnclosingProject(deep, env), home)
  assert.throws(() => resolveProject({ cwd: deep, env, discoverEnclosing: true }), /home directory/)
  const allowed = resolveProject({ cwd: deep, env, discoverEnclosing: true, allowHomeProject: true })
  assert.equal(allowed.projectRoot, home)
  assert.equal(allowed.workingDir, deep)
  assert.equal(allowed.allowedHomeProject, true)
  assert.equal(allowed.discoveredFrom, deep)
})

test('discovery: the walk never ascends above the home directory', t => {
  const { root, home, policy, env } = fixture(t)
  const deep = join(home, 'code', 'app')
  mkdirSync(deep, { recursive: true })
  policy(root)
  assert.equal(findEnclosingProject(deep, env), undefined)
  const resolved = resolveProject({ cwd: deep, env, discoverEnclosing: true })
  assert.equal(resolved.projectRoot, deep)
})

test('discovery: running in the home directory itself finds nothing above it', t => {
  const { root, home, policy, env } = fixture(t)
  policy(root)
  policy(home)
  assert.equal(findEnclosingProject(home, env), undefined)
})
