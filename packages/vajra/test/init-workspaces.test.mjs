import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
const rootDir = join(import.meta.dirname, '..')
const dist = join(rootDir, 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { detectProject } = await import(pathToFileURL(join(dist, 'cli', 'init-proposal.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const cli = join(dist, 'cli', 'index.js')

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-init-workspaces-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function write(root, rel, content = '') {
  const target = join(root, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function dir(root, rel) {
  mkdirSync(join(root, rel), { recursive: true })
}

/** The proposal must pass the real policy validator, not just look plausible. */
function assertValid(root, proposal) {
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(proposal.policy))
  assert.doesNotThrow(() => loadProjectPolicy(root))
}

function cleanEnv(home) {
  // A spawned process never gets this machine's display or the real home:
  // the CLI would otherwise consult (and write caches under) them.
  const env = { ...process.env, HOME: home }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  return env
}

test('pnpm workspace: member sources and existing outputs, never the parent or the member itself', t => {
  const root = project(t)
  write(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n")
  write(root, 'package.json', '{}')
  write(root, 'packages/a/package.json', '{}')
  write(root, 'packages/a/src/index.js', '')
  write(root, 'packages/b/package.json', '{}')
  write(root, 'packages/b/src/index.js', '')
  write(root, 'packages/b/dist/out.js', '')

  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['packages/a/src/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['packages/b/src/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['packages/b/dist/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['packages/'], undefined)
  assert.equal(proposal.policy.paths['packages/a/'], undefined)
  assert.equal(proposal.policy.paths['packages/a/package.json'], undefined)
  assert.equal(proposal.policy.paths['packages/b/package.json'], undefined)
  const row = proposal.rows.find(item => item.path === 'packages/a/src/')
  assert.ok(row.why.includes('(workspace member "packages/a", pnpm)'), row.why)
  assert.ok(proposal.risks.some(line => line.includes('packages/ stays read-only as a whole')))
  assertValid(root, proposal)
})

test('npm workspaces object form (and array form) declare members', t => {
  const root = project(t)
  write(root, 'package.json', JSON.stringify({ workspaces: { packages: ['apps/*'] } }))
  write(root, 'apps/web/package.json', '{}')
  write(root, 'apps/web/src/index.js', '')
  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['apps/web/src/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['apps/'], undefined)
  assert.equal(proposal.policy.paths['apps/web/'], undefined)
  assert.equal(proposal.policy.paths['apps/web/package.json'], undefined)
  assert.ok(proposal.rows.find(item => item.path === 'apps/web/src/').why.includes('(workspace member "apps/web", npm)'))
  assertValid(root, proposal)

  const arrayRoot = project(t)
  write(arrayRoot, 'package.json', JSON.stringify({ workspaces: ['packages/foo'] }))
  write(arrayRoot, 'packages/foo/src/index.js', '')
  const arrayProposal = detectProject(arrayRoot)
  assert.deepEqual(arrayProposal.policy.paths['packages/foo/src/'], { write: true, delete: true })
  assert.ok(arrayProposal.rows.find(item => item.path === 'packages/foo/src/').why.includes('(workspace member "packages/foo", npm)'))
  assertValid(arrayRoot, arrayProposal)
})

test('Cargo workspace: root target/ and member crates keep their own outputs', t => {
  const root = project(t)
  write(root, 'Cargo.toml', '[workspace]\nmembers = [\n  "crates/*",\n]\nresolver = "2"\n')
  dir(root, 'target/debug')
  write(root, 'crates/bar/Cargo.toml', '[package]\nname = "bar"\nversion = "0.1.0"\n')
  write(root, 'crates/bar/src/lib.rs', '')
  dir(root, 'crates/bar/target/debug')

  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['target/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['crates/bar/src/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['crates/bar/target/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['crates/'], undefined)
  assert.equal(proposal.policy.paths['crates/bar/'], undefined)
  assert.ok(proposal.rows.find(item => item.path === 'crates/bar/src/').why.includes('(workspace member "crates/bar", cargo)'))
  assertValid(root, proposal)
})

test('go.work use directives declare members', t => {
  const root = project(t)
  write(root, 'go.work', 'go 1.22\n\nuse (\n\t./services/api\n\t./services/worker\n)\n')
  write(root, 'services/api/go.mod', 'module example.com/api\n')
  write(root, 'services/api/cmd/main.go', '')
  write(root, 'services/api/internal/store.go', '')
  dir(root, 'services/api/bin')
  write(root, 'services/worker/go.mod', 'module example.com/worker\n')
  write(root, 'services/worker/pkg/jobs.go', '')

  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['services/api/cmd/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['services/api/internal/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['services/api/bin/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['services/worker/pkg/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['services/'], undefined)
  assert.equal(proposal.policy.paths['services/api/'], undefined)
  assert.ok(proposal.rows.find(item => item.path === 'services/api/cmd/').why.includes('(workspace member "services/api", go)'))
  assertValid(root, proposal)
})

test('uv workspace members in pyproject.toml', t => {
  const root = project(t)
  write(root, 'pyproject.toml', '[project]\nname = "root"\nversion = "0.1.0"\n\n[tool.uv.workspace]\nmembers = [\n  "packages/*",\n]\n')
  write(root, 'packages/tool/pyproject.toml', '[project]\nname = "tool"\nversion = "0.1.0"\n')
  write(root, 'packages/tool/src/tool/__init__.py', '')
  dir(root, 'packages/tool/dist')

  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['packages/tool/src/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['packages/tool/dist/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['packages/'], undefined)
  assert.equal(proposal.policy.paths['packages/tool/'], undefined)
  assert.ok(proposal.rows.find(item => item.path === 'packages/tool/src/').why.includes('(workspace member "packages/tool", uv)'))
  assertValid(root, proposal)
})

test('a member glob matching a symlink out of the project is ignored', t => {
  const root = project(t)
  const outside = project(t)
  write(outside, 'src/index.js', '')
  write(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n")
  write(root, 'package.json', '{}')
  write(root, 'packages/real/src/index.js', '')
  symlinkSync(outside, join(root, 'packages', 'evil'))

  const proposal = detectProject(root)
  assert.deepEqual(proposal.policy.paths['packages/real/src/'], { write: true, delete: true })
  assert.equal(proposal.policy.paths['packages/evil/src/'], undefined)
  assert.equal(proposal.policy.paths['packages/'], undefined)
  assert.ok(proposal.risks.some(line => line.includes('"packages/evil"') && line.includes('symbolic link')), proposal.risks.join('\n'))
  assertValid(root, proposal)
})

test('the workspace member cap stops at 200 and says so', t => {
  const root = project(t)
  write(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n")
  write(root, 'package.json', '{}')
  for (let i = 0; i < 205; i += 1) {
    dir(root, `packages/m${String(i).padStart(3, '0')}/src`)
  }

  const proposal = detectProject(root)
  const granted = Object.keys(proposal.policy.paths).filter(path => /^packages\/m\d+\/src\/$/.test(path))
  assert.equal(granted.length, 200)
  assert.ok(proposal.policy.paths['packages/m199/src/'] !== undefined)
  assert.equal(proposal.policy.paths['packages/m200/src/'], undefined)
  assert.ok(proposal.risks.some(line => line.includes('200') && line.includes('cap')), proposal.risks.join('\n'))
  assertValid(root, proposal)
})

test('malformed workspace manifests are ignored with a risk line, never a throw', t => {
  const cases = [
    ['package.json', '{ not json', 'package.json workspaces could not be read'],
    ['pnpm-workspace.yaml', 'packages: "packages/*"\n', 'pnpm-workspace.yaml could not be read'],
    ['Cargo.toml', '[workspace]\nmembers = ["crates/*"\n', 'Cargo.toml [workspace] members could not be read'],
    ['go.work', 'go 1.22\n\nuse (\n\t./services/api\n', 'go.work use directives could not be read'],
    ['pyproject.toml', '[tool.uv.workspace]\nmembers = "packages/*"\n', 'pyproject.toml [tool.uv.workspace] members could not be read'],
  ]
  for (const [file, content, expected] of cases) {
    const root = project(t)
    write(root, file, content)
    write(root, 'packages/a/src/index.js', '')
    write(root, 'crates/bar/src/lib.rs', '')
    write(root, 'services/api/internal/x.go', '')
    let proposal
    assert.doesNotThrow(() => { proposal = detectProject(root) }, file)
    assert.ok(proposal.risks.some(line => line.includes(expected) && line.includes('ignored')), `${file}: ${proposal.risks.join('\n')}`)
    assert.ok(!Object.values(proposal.rows.map(row => row.why)).some(why => why.includes('workspace member')), file)
    assertValid(root, proposal)
  }
})

test('end to end: a confined run edits a member source and cannot edit its manifest', { skip: (() => { const view = probeBubblewrap(); return view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` })() }, t => {
  const parent = project(t)
  const root = join(parent, 'proj')
  const home = join(parent, 'home')
  mkdirSync(root, { recursive: true })
  mkdirSync(home, { recursive: true })
  write(root, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n")
  write(root, 'package.json', '{}')
  write(root, 'packages/a/package.json', '{}')
  write(root, 'packages/a/src/index.js', '')
  const manifestBefore = readFileSync(join(root, 'packages/a/package.json'), 'utf8')

  const init = spawnSync(process.execPath, [cli, 'init', '--yes'], { cwd: root, encoding: 'utf8', env: cleanEnv(home) })
  assert.equal(init.status, 0, init.stderr)
  assert.ok(existsSync(join(root, '.vajra.json')))

  const edited = spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo x >> packages/a/src/index.js'], { cwd: root, encoding: 'utf8', env: cleanEnv(home) })
  assert.equal(edited.status, 0, edited.stderr)
  assert.ok(readFileSync(join(root, 'packages/a/src/index.js'), 'utf8').includes('x'))

  const refused = spawnSync(process.execPath, [cli, 'run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo y >> packages/a/package.json'], { cwd: root, encoding: 'utf8', env: cleanEnv(home) })
  assert.notEqual(refused.status, 0)
  assert.equal(readFileSync(join(root, 'packages/a/package.json'), 'utf8'), manifestBefore)
})
