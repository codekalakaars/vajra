import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'

const rootDir = join(import.meta.dirname, '..')
const dist = join(rootDir, 'dist')
const { detectProject } = await import(pathToFileURL(join(dist, 'cli', 'init-proposal.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { planView } = await import(pathToFileURL(join(dist, 'view', 'plan.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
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
    ['make', ['Makefile'], ['Makefile (informational)']],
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
  assert.match(printDirs.stdout, /Would create output folders: dist/)
  assert.equal(existsSync(join(root, 'dist')), false)
  const declined = invoke(root, [])
  assert.notEqual(declined.status, 0)
  assert.match(declined.stdout, /--yes is needed|pass --yes/)
  assert.equal(existsSync(join(root, '.vajra.json')), false)
  const created = invoke(root, ['--yes', '--create-output-dirs'])
  assert.equal(created.status, 0, created.stderr)
  // The written proposal is the balanced preset, filtered env included, so the
  // in-memory default and `vajra init --yes` can never disagree.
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

test('init policies support Node, Rust and Python edit/build steps through the full stack', { skip: (() => { const view = probeBubblewrap(); return view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` })() }, t => {
  const fixtures = [
    { name: 'node', files: [['package.json', JSON.stringify({ scripts: { build: 'echo built > dist/out.txt' } })], ['config/.env', 'secret']], dirs: ['src', 'config'], args: ['--create-output-dirs'], command: 'npm run build', output: 'dist/out.txt', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
    { name: 'rust', files: [['Cargo.toml', '[package]\nname="tiny"\nversion="0.1.0"\nedition="2021"\n'], ['Cargo.lock', 'version = 4\n\n[[package]]\nname = "tiny"\nversion = "0.1.0"\n'], ['src/main.rs', 'fn main() {}\n'], ['config/.env', 'secret']], dirs: ['src', 'config', 'target/debug'], args: ['--create-output-dirs'], command: 'cargo build --locked --offline', output: 'target/debug/tiny', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
    { name: 'python', files: [['main.py', 'open("__pycache__/written", "w").write("ok")\n'], ['pyproject.toml', '[project]\nname="tiny"\nversion="0.1.0"\n'], ['config/.env', 'secret']], dirs: ['__pycache__', 'config'], args: ['--create-output-dirs'], command: 'python3 main.py', output: '__pycache__/written', check: 'test ! -e config/.env && test ! -w .vajra.json && test ! -w .git/config' },
  ]
  for (const item of fixtures) {
    if (item.name === 'rust' && spawnSync('cargo', ['--version']).status !== 0) { t.diagnostic('cargo missing; Rust workflow unavailable'); continue }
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
    if (process.env.HOME && existsSync(join(process.env.HOME, '.rustup'))) symlinkSync(join(process.env.HOME, '.rustup'), join(home, '.rustup'))
    const init = invoke(root, ['--yes', ...item.args])
    assert.equal(init.status, 0, init.stderr)
    if (item.name === 'python') {
      assert.equal(existsSync(join(root, '.venv')), false)
      assert.equal(existsSync(join(root, 'venv')), false)
    }
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).paths['config/.env'], { read: false })
    if (item.name === 'rust') assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf8')).paths['target/'], { write: true, delete: true })
    const result = runInView(root, `${item.command} && ${item.check}`, probeBubblewrap().path, { home })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(root, item.output)))
  }
})
