import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'
import { prepareRustToolchain } from './support/rust-toolchain.mjs'

const rootDir = join(import.meta.dirname, '..')
const dist = join(rootDir, 'dist')
const { detectProject } = await import(pathToFileURL(join(dist, 'cli', 'init-proposal.js')).href)
const { ECOSYSTEMS } = await import(pathToFileURL(join(dist, 'ecosystems', 'index.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { planView } = await import(pathToFileURL(join(dist, 'view', 'plan.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { parseFolderChoice } = await import(pathToFileURL(join(dist, 'cli', 'init.js')).href)
const { spawnPty, ptyAvailable } = await import('./support/pty.mjs')
const cli = join(dist, 'cli', 'index.js')

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-init-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function invoke(root, args) { return spawnSync(process.execPath, [cli, 'init', ...args], { cwd: root, encoding: 'utf8' }) }

test('detects Node, Rust, Go, Python and informational Makefile fixtures; each proposal loads and plans', t => {
  const fixtures = [
    ['node', ['package.json', 'pnpm-lock.yaml'], ['Node.js']],
    ['rust', ['Cargo.toml', 'Cargo.lock'], ['Rust']],
    ['go', ['go.mod', 'go.sum'], ['Go']],
    ['python', ['pyproject.toml', 'requirements-dev.txt', 'setup.py'], ['Python']],
    ['make', ['Makefile'], ['C/C++']],
  ]
  for (const [name, files, expected] of fixtures) {
    const root = join(project(t), name)
    mkdirSync(root)
    mkdirSync(join(root, 'src'))
    for (const file of files) writeFileSync(join(root, file), '')
    const proposal = detectProject(root)
    assert.deepEqual(proposal.ecosystems, expected)
    writeFileSync(join(root, '.vajra.json'), JSON.stringify(proposal.policy))
    const loaded = loadProjectPolicy(root)
    assert.doesNotThrow(() => planView(root, loaded.config, loaded.create, undefined, loaded.git))
  }
})

test('hides root secrets and removes writable parent rights when a hidden name is inside it', t => {
  const root = project(t)
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', '.env'), 'secret')
  writeFileSync(join(root, '.env.example'), 'sample')
  writeFileSync(join(root, 'id.key'), 'secret')
  const proposal = detectProject(root)
  assert.equal(proposal.policy.paths['src/'], undefined)
  assert.deepEqual(proposal.policy.paths['src/.env'], { read: false })
  assert.deepEqual(proposal.policy.paths['id.key'], { read: false })
  assert.equal(proposal.policy.paths['.env.example'], undefined)
  assert.ok(proposal.risks.some(line => line.includes('stays read-only because it contains hidden')))
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(proposal.policy))
  const loaded = loadProjectPolicy(root)
  assert.deepEqual(planView(root, loaded.config, loaded.create).hidden.sort(), ['id.key', 'src/.env'])
})

test('a secret in a writable folder lists the other existing paths individually and says why', t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'sub'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'src', 'index.js'), 'old\n')
  writeFileSync(join(root, 'src', 'sub', 'keep.js'), 'keep\n')
  writeFileSync(join(root, 'src', '.env'), 'secret')
  const proposal = detectProject(root)
  assert.equal(proposal.policy.paths['src/'], undefined)
  assert.deepEqual(proposal.policy.paths['src/index.js'], { write: true })
  assert.deepEqual(proposal.policy.paths['src/sub/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['src/.env'], { read: false })
  assert.deepEqual(proposal.blockedFolders, [{ folder: 'src', secrets: ['src/.env'], expanded: 2, capped: false }])
  assert.ok(proposal.risks.some(line => line.includes('src/ stays read-only as a whole because it contains hidden src/.env') && line.includes('new names cannot be created directly in src/') && line.includes('Move the hidden name out of src/')))
  assertPlannable(root, proposal)
})

test('a deeper secret lists paths beside it individually without granting its parent folder', t => {
  const root = project(t)
  mkdirSync(join(root, 'src', 'sub'), { recursive: true })
  mkdirSync(join(root, 'src', 'other'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'src', 'top.js'), 'top\n')
  writeFileSync(join(root, 'src', 'sub', 'ok.js'), 'ok\n')
  writeFileSync(join(root, 'src', 'sub', '.env'), 'secret')
  writeFileSync(join(root, 'src', 'other', 'deep.js'), 'deep\n')
  const proposal = detectProject(root)
  assert.equal(proposal.policy.paths['src/'], undefined)
  assert.equal(proposal.policy.paths['src/sub/'], undefined)
  assert.deepEqual(proposal.policy.paths['src/sub/ok.js'], { write: true })
  assert.deepEqual(proposal.policy.paths['src/other/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['src/top.js'], { write: true })
  assert.deepEqual(proposal.blockedFolders, [{ folder: 'src', secrets: ['src/sub/.env'], expanded: 3, capped: false }])
  assertPlannable(root, proposal)
  const loaded = loadProjectPolicy(root)
  assert.deepEqual(planView(root, loaded.config, loaded.create).hidden.sort(), ['src/sub/.env'])
})

test('a folder with too many names for individual listing stays read-only as a whole and says so', t => {
  const root = project(t)
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'src', '.env'), 'secret')
  for (let index = 0; index < 201; index++) writeFileSync(join(root, 'src', `f${index}.js`), 'x\n')
  const proposal = detectProject(root)
  assert.equal(proposal.policy.paths['src/'], undefined)
  assert.equal(Object.keys(proposal.policy.paths).filter(path => path.startsWith('src/f')).length, 0)
  assert.deepEqual(proposal.blockedFolders, [{ folder: 'src', secrets: ['src/.env'], expanded: 0, capped: true }])
  assert.ok(proposal.risks.some(line => line.includes('too many names to list the others individually')))
  assertPlannable(root, proposal)
})

test('ordinary source folders are writable, CI and build folders stay read-only and are named', t => {
  const root = project(t)
  const source = ['components', 'hooks', 'utils', 'util', 'styles', 'public', 'types', 'pages', 'routes', 'views', 'templates', 'static', 'assets', 'stories', 'fixtures', 'mocks']
  for (const name of [...source, '.github', 'config', 'infra', 'deploy', 'custom', 'vault', '.git']) mkdirSync(join(root, name), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'vault', '.env'), 'secret')
  const proposal = detectProject(root)
  for (const name of source) assert.deepEqual(proposal.policy.paths[`${name}/`], { write: true, delete: true }, name)
  for (const name of ['.github', 'config', 'infra', 'deploy', 'custom', 'vault']) assert.equal(proposal.policy.paths[`${name}/`], undefined, name)
  assert.deepEqual(proposal.policy.paths['vault/.env'], { read: false })
  for (const name of ['.github', 'config', 'custom', 'deploy', 'infra']) assert.ok(proposal.readOnlyTopLevel.includes(name), name)
  assert.ok(!proposal.readOnlyTopLevel.includes('vault'), 'a folder holding a secret is not offered whole')
  assert.ok(!proposal.readOnlyTopLevel.includes('.git'))
  assert.ok(!proposal.readOnlyTopLevel.includes('components'))
  assertPlannable(root, proposal)
})

test('folder choices for vajra init parse numbers and names, and reject anything else whole', () => {
  const candidates = ['components', 'infra', 'plain']
  assert.deepEqual(parseFolderChoice('', candidates), [])
  assert.deepEqual(parseFolderChoice('none', candidates), [])
  assert.deepEqual(parseFolderChoice('1, 3', candidates), ['components', 'plain'])
  assert.deepEqual(parseFolderChoice('components', candidates), ['components'])
  assert.deepEqual(parseFolderChoice('plain/', candidates), ['plain'])
  assert.deepEqual(parseFolderChoice('2 components 2', candidates), ['components', 'infra'])
  assert.equal(parseFolderChoice('9', candidates), null)
  assert.equal(parseFolderChoice('0', candidates), null)
  assert.equal(parseFolderChoice('1, bogus', candidates), null)
  assert.equal(parseFolderChoice('none, 1', candidates), null)
})

test('--print names the read-only top-level folders and writes nothing', t => {
  const root = project(t)
  mkdirSync(join(root, 'plain'))
  mkdirSync(join(root, 'custom'))
  writeFileSync(join(root, 'plain', 'a.txt'), 'a\n')
  writeFileSync(join(root, 'package.json'), '{}')
  const printed = invoke(root, ['--print'])
  assert.equal(printed.status, 0, printed.stderr)
  assert.match(printed.stdout, /Read-only top-level folders: custom\/, plain\//)
  assert.equal(existsSync(join(root, '.vajra.json')), false)
})

test('at a terminal vajra init lets the developer choose read-only folders to make writable', { skip: (() => { const problem = ptyAvailable(); return problem ? `a real pseudo-terminal is unavailable here: ${problem}` : false })() }, async t => {
  const root = project(t)
  const home = join(project(t), 'home')
  mkdirSync(home)
  for (const name of ['src', 'other', 'plain']) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, 'a.txt'), 'a\n')
  }
  writeFileSync(join(root, 'package.json'), '{}')
  const pty = spawnPty({ argv: [process.execPath, cli, 'init'], cwd: root, env: { HOME: home, PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  t.after(() => pty.kill())
  await pty.ready
  await pty.waitFor(() => pty.output().includes('Make any of these folders writable?'), 'the folder choice')
  assert.match(pty.output(), /1\. other\//)
  assert.match(pty.output(), /2\. plain\//)
  pty.write('9\r')
  await pty.waitFor(() => pty.output().includes('Enter numbers from the list'), 'a rejected choice is asked again')
  pty.write('2\r')
  await pty.waitFor(() => pty.output().includes('Added writable folders: plain/'), 'the added folder')
  pty.write('y\r')
  const exit = await pty.waitExit(60_000)
  assert.equal(exit.code, 0, pty.output())
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8'))
  assert.deepEqual(policy.paths['plain/'], { write: true, delete: true })
  assert.equal(policy.paths['other/'], undefined)
  assert.deepEqual(policy.paths['src/'], { write: true, delete: true })
})

test('--print and non-TTY without --yes never write; --force replaces and --create-output-dirs is explicit', t => {
  const root = project(t)
  const help = invoke(root, ['--help'])
  assert.equal(help.status, 0)
  for (const option of ['--yes', '--print', '--force', '--git <mode>', '--create-output-dirs']) assert.ok(help.stdout.includes(option))
  writeFileSync(join(root, 'package.json'), '{}')
  const printed = invoke(root, ['--print'])
  assert.equal(printed.status, 0, printed.stderr)
  assert.equal(existsSync(join(root, '.vajra.json')), false)
  const printDirs = invoke(root, ['--print', '--create-output-dirs'])
  assert.equal(printDirs.status, 0, printDirs.stderr)
  assert.match(printDirs.stdout, /Would create output folders: dist, build, coverage/)
  assert.equal(existsSync(join(root, 'dist')), false)
  const declined = invoke(root, [])
  assert.notEqual(declined.status, 0)
  assert.match(declined.stdout, /--yes is needed|pass --yes/)
  assert.equal(existsSync(join(root, '.vajra.json')), false)
  const created = invoke(root, ['--yes', '--create-output-dirs'])
  assert.equal(created.status, 0, created.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).env, { mode: 'filtered' })
  assert.deepEqual(detectProject(root).policy.env, { mode: 'filtered' })
  assert.ok(existsSync(join(root, 'dist')))
  assert.match(created.stdout, /Created output folders/)
  writeFileSync(join(root, '.vajra.json'), '{"version":1}')
  const kept = invoke(root, ['--yes'])
  assert.equal(kept.status, 0)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf8'), '{"version":1}')
  assert.match(kept.stdout, /Changes relative to existing .vajra.json/)
  const replaced = invoke(root, ['--yes', '--force'])
  assert.equal(replaced.status, 0, replaced.stderr)
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).paths['package.json'], { write: true })
})

test('the changes list against an existing file includes the network key, and a bad --git value exits 125', t => {
  const root = project(t)
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, '.vajra.json'), '{"version":1,"network":{"mode":"open"}}\n')
  const shown = invoke(root, ['--print'])
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /Changes relative to existing \.vajra\.json:/)
  assert.match(shown.stdout, /- network: \{"mode":"open"\} -> \{"mode":"restricted"/)
  const badGit = invoke(root, ['--git', 'bogus'])
  assert.equal(badGit.status, 125, `${badGit.stdout} ${badGit.stderr}`)
  assert.match(`${badGit.stdout} ${badGit.stderr}`, /--git accepts only commit/)
})

test('init policies support Node, Rust and Python edit/build steps through the full stack', { skip: (() => { const view = probeBubblewrap(); return view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` })() }, t => {
  const fixtures = [
    { name: 'node', files: [['package.json', JSON.stringify({ scripts: { build: 'echo built > dist/out.txt' } })], ['config/.env', 'secret']], dirs: ['src', 'config'], args: ['--create-output-dirs'], command: 'npm run build', output: 'dist/out.txt', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
    { name: 'rust', files: [['Cargo.toml', '[package]\nname="tiny"\nversion="0.1.0"\nedition="2021"\n'], ['Cargo.lock', 'version = 4\n\n[[package]]\nname = "tiny"\nversion = "0.1.0"\n'], ['src/main.rs', 'fn main() {}\n'], ['config/.env', 'secret']], dirs: ['src', 'config', 'target/debug'], args: ['--create-output-dirs'], command: 'cargo build --locked --offline', output: 'target/debug/tiny', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
    { name: 'python', files: [['main.py', 'open("__pycache__/written", "w").write("ok")\n'], ['pyproject.toml', '[project]\nname="tiny"\nversion="0.1.0"\n'], ['config/.env', 'secret']], dirs: ['__pycache__', 'config'], args: ['--create-output-dirs'], command: 'python3 main.py', output: '__pycache__/written', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
  ]
  for (const item of fixtures) {
    const root = project(t)
    for (const dir of item.dirs) mkdirSync(join(root, dir), { recursive: true })
    for (const [path, content] of item.files) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '')
    const home = join(root, 'test-home')
    mkdirSync(home)
    const rust = item.name === 'rust' ? prepareRustToolchain(home) : null
    if (item.name === 'rust' && !rust) { t.diagnostic('no rust toolchain found; Rust workflow unavailable'); continue }
    const init = invoke(root, ['--yes', ...item.args])
    assert.equal(init.status, 0, init.stderr)
    if (item.name === 'python') {
      assert.equal(existsSync(join(root, '.venv')), false)
      assert.equal(existsSync(join(root, 'venv')), false)
    }
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).paths['config/.env'], { read: false })
    if (item.name === 'rust') assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).paths['target/'], { write: true, delete: true })
    const previousPath = process.env.PATH
    if (rust?.cargoBin) process.env.PATH = `${rust.cargoBin}:${previousPath ?? ''}`
    let result
    try {
      const command = rust?.rustupHomeInHome ? `export RUSTUP_HOME="$HOME/.rustup"; ${item.command}` : item.command
      result = runInView(root, `${command} && ${item.check}`, probeBubblewrap().path, { home, networkMode: 'open' })
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
    }
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(root, item.output)))
  }
})

function literalOutputs(ecosystem) {
  return ecosystem.outputs.filter(output => !output.includes('*')).map(output => output.replace(/\/$/, ''))
}
function detectSample(ecosystem) {
  const pattern = ecosystem.detect.find(name => !name.includes('*')) ?? ecosystem.detect[0]
  return pattern.replace('*', 'App')
}
function assertPlannable(root, proposal) {
  writeFileSync(join(root, '.vajra.json'), JSON.stringify(proposal.policy))
  const loaded = loadProjectPolicy(root)
  assert.doesNotThrow(() => planView(root, loaded.config, loaded.create, undefined, loaded.git))
}

test('init follows the ecosystem table for every ecosystem', t => {
  for (const ecosystem of ECOSYSTEMS) {
    const root = join(project(t), ecosystem.id)
    mkdirSync(root)
    writeFileSync(join(root, detectSample(ecosystem)), '')
    for (const name of literalOutputs(ecosystem)) mkdirSync(join(root, name))
    const proposal = detectProject(root)
    assert.deepEqual(proposal.ecosystems, [ecosystem.label], ecosystem.id)
    assert.deepEqual(proposal.detectedEcosystems.map(item => item.id), [ecosystem.id], ecosystem.id)
    for (const name of literalOutputs(ecosystem)) {
      assert.deepEqual(proposal.policy.paths[`${name}/`], { write: true, delete: true }, `${ecosystem.id}: ${name}/`)
    }
    assert.ok(Object.keys(proposal.policy.paths).every(path => !path.includes('*')), ecosystem.id)
    assert.equal(proposal.policy.network.mode, 'restricted', ecosystem.id)
    if (ecosystem.preset !== undefined) assert.ok(proposal.policy.network.presets.includes(ecosystem.preset), `${ecosystem.id}: ${ecosystem.preset}`)
    assert.ok(proposal.risks.some(line => line.startsWith('The network is restricted')), ecosystem.id)
    assertPlannable(root, proposal)
  }
})

test('init lists every ecosystem in a monorepo root', t => {
  const root = project(t)
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, 'App.csproj'), '')
  writeFileSync(join(root, 'go.mod'), '')
  for (const name of ['dist', 'bin', 'obj', 'build']) mkdirSync(join(root, name))
  const proposal = detectProject(root)
  assert.deepEqual(proposal.ecosystems, ['Node.js', 'Go', '.NET'])
  assert.deepEqual(proposal.policy.paths['bin/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['obj/'], { write: true, delete: true })
  assert.deepEqual(proposal.policy.paths['dist/'], { write: true, delete: true })
  assertPlannable(root, proposal)
})

test('table detection does not follow a symlinked detect file', t => {
  const root = project(t)
  const outside = join(project(t), 'outside.json')
  writeFileSync(outside, '{}')
  symlinkSync(outside, join(root, 'package.json'))
  const proposal = detectProject(root)
  assert.deepEqual(proposal.ecosystems, [])
})

test('a root secret plus a detected ecosystem keeps the secret rules', t => {
  const root = project(t)
  writeFileSync(join(root, 'package.json'), '{}')
  writeFileSync(join(root, '.env'), 'secret')
  mkdirSync(join(root, 'dist'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', '.env'), 'secret')
  const proposal = detectProject(root)
  assert.deepEqual(proposal.ecosystems, ['Node.js'])
  assert.deepEqual(proposal.policy.paths['.env'], { read: false })
  assert.deepEqual(proposal.policy.paths['src/.env'], { read: false })
  assert.equal(proposal.policy.paths['src/'], undefined)
  assert.deepEqual(proposal.policy.default, {})
  assert.ok(proposal.risks.some(line => line.includes('Root create is disabled because a hidden secret is at the project root')))
  assert.deepEqual(proposal.policy.paths['dist/'], { write: true, delete: true })
  assertPlannable(root, proposal)
})

test('glob outputs expand to existing folders and otherwise get a clear note', t => {
  const root = project(t)
  writeFileSync(join(root, 'CMakeLists.txt'), '')
  mkdirSync(join(root, 'build'))
  mkdirSync(join(root, 'cmake-build-debug'))
  const matched = detectProject(root)
  assert.deepEqual(matched.policy.paths['cmake-build-debug/'], { write: true, delete: true })
  assert.ok(Object.keys(matched.policy.paths).every(path => !path.includes('*')))
  assertPlannable(root, matched)

  const bare = project(t)
  writeFileSync(join(bare, 'CMakeLists.txt'), '')
  const unmatched = detectProject(bare)
  assert.ok(Object.keys(unmatched.policy.paths).every(path => !path.includes('*')))
  assert.ok(unmatched.risks.some(line => line.includes('cmake-build-*/') && line.includes('glob pattern') && line.includes('will not create')))
  assert.ok(!unmatched.risks.some(line => line.startsWith('cmake-build-*/ does not exist')))
  assertPlannable(bare, unmatched)
})

test('--create-output-dirs creates literal table outputs only, never from a glob', t => {
  const root = project(t)
  writeFileSync(join(root, 'CMakeLists.txt'), '')
  const printed = invoke(root, ['--print', '--create-output-dirs'])
  assert.equal(printed.status, 0, printed.stderr)
  const wouldCreateLine = printed.stdout.split('\n').find(line => line.startsWith('Would create output folders:')) ?? ''
  assert.ok(!wouldCreateLine.includes('cmake-build'))
  assert.match(printed.stdout, /Would create output folders: build \(print mode made no changes\)/)
  assert.equal(existsSync(join(root, 'build')), false)
  const created = invoke(root, ['--yes', '--create-output-dirs'])
  assert.equal(created.status, 0, created.stderr)
  assert.ok(existsSync(join(root, 'build')))
  assert.equal(existsSync(join(root, 'out')), false, 'out/ is optional and is not created when missing')
  assert.ok(readdirSync(root).every(name => !name.includes('*')))
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8'))
  assert.deepEqual(policy.paths['build/'], { write: true, delete: true })
  assert.equal(policy.paths['out/'], undefined)
})

test('--create-output-dirs never creates through or onto a symlinked output folder', t => {
  const root = project(t)
  writeFileSync(join(root, 'App.csproj'), '')
  const outside = project(t)
  symlinkSync(outside, join(root, 'bin'))
  symlinkSync(join(outside, 'obj-target'), join(root, 'obj'))
  const result = invoke(root, ['--yes', '--create-output-dirs'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(lstatSync(join(root, 'bin')).isSymbolicLink())
  assert.ok(lstatSync(join(root, 'obj')).isSymbolicLink())
  assert.deepEqual(readdirSync(outside), [])
  const policy = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8'))
  assert.equal(policy.paths['bin/'], undefined)
  assert.equal(policy.paths['obj/'], undefined)
})
