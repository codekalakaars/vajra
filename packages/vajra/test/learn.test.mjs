import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'

/**
 * File learning (`--learn`): the proposal logic (collapsing, secret refusal,
 * never broadening), the parser refusal for enabling it from a project file,
 * and real confined runs whose attempts become proposals — without the run
 * itself ever seeing more than the normal policy allows.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const learn = await import(pathToFileURL(join(dist, 'cli', 'learn.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { rightsFor } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const NODE_OUTPUTS = ['dist', 'build', '.cache', 'node_modules'].map(name => ({ name, label: 'Node.js' }))

function unitProject(t, policyPaths = { 'src/': { write: true }, 'private/': { read: false } }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-learn-unit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  for (const dir of ['src', 'dist/sub', 'build', '.cache', 'data', 'private', 'node_modules/pkg', 'deep/a/b/c', 'secrets']) {
    mkdirSync(join(project, dir), { recursive: true })
  }
  mkdirSync(join(home, '.codex'), { recursive: true })
  for (const file of ['src/a.txt', 'dist/old.txt', 'data/x1.txt', 'data/x2.txt', 'data/.env', 'private/secret.txt', 'node_modules/pkg/index.js', 'todelete.txt', '.env']) {
    writeFileSync(join(project, file), 'x\n')
  }
  const policyObject = { version: 1, paths: policyPaths }
  const loaded = loadProjectPolicy(project, {}, new Set(), policyObject)
  const createSet = new Set(loaded.create)
  const ctx = {
    projectRoot: project,
    home,
    rightsFor: (rel, isDir) => rightsFor(loaded.config, rel, isDir, createSet).rights,
    rootCreateGranted: createSet.has(''),
    grantRead: [],
    grantWrite: [],
    agentStatePaths: [],
    toolCachePaths: [join(home, '.cache', 'vajra', 'projects', 'p')],
    allAgentStatePaths: [join(home, '.codex'), join(home, '.claude')],
    ecosystemOutputs: NODE_OUTPUTS,
  }
  const ev = (op, path, path2) => ({ op, path: path.startsWith('/') ? path : join(project, path), ...(path2 !== undefined ? { path2: path2.startsWith('/') ? path2 : join(project, path2) } : {}) })
  const homeEv = (op, rel) => ({ op, path: join(home, rel) })
  return { root, project, home, ctx, policyObject, ev, homeEv }
}

const proposalByKey = result => new Map(result.proposals.map(proposal => [proposal.key, proposal]))

test('many files in ecosystem outputs collapse to the folder the ecosystem table names', t => {
  const fx = unitProject(t)
  const collector = learn.createLearnCollector()
  for (const event of [
    fx.ev('write', 'dist/out.js'),
    fx.ev('write', 'dist/sub/bundle.js'),
    fx.ev('create', '.cache/blob1'),
    fx.ev('create', '.cache/sub/blob2'),
    fx.ev('delete', 'dist/old.txt'),
    fx.ev('mkdir', 'build/sub'),
    fx.ev('write', 'node_modules/pkg/index.js'),
    fx.ev('write', 'src/a.txt'), // already granted: no proposal
    fx.ev('read', 'src/a.txt'),
  ]) learn.recordLearnFile(collector, event)
  const result = learn.buildLearnProposal(collector, fx.ctx)
  assert.deepEqual(result.proposals.map(p => p.key), ['.cache/', 'build/', 'dist/', 'node_modules/'])
  const byKey = proposalByKey(result)
  assert.deepEqual(byKey.get('dist/').rights, { write: true, delete: true })
  assert.deepEqual(byKey.get('.cache/').rights, { write: true })
  assert.deepEqual(byKey.get('build/').rights, { write: true })
  assert.deepEqual(byKey.get('node_modules/').rights, { write: true })
  // Evidence names the real attempts, with counts.
  const distEvidence = byKey.get('dist/').evidence.map(item => `${item.path} ${item.op} x${item.count}`).sort()
  assert.deepEqual(distEvidence, ['dist/old.txt delete x1', 'dist/out.js write x1', 'dist/sub/bundle.js write x1'])
  // And the merged policy is one the real parser and view planner accept.
  const { result: filtered, rejected } = learn.filterValidProposals(fx.project, fx.policyObject, result)
  assert.deepEqual(rejected, [])
  assert.deepEqual(filtered.proposals.map(p => p.key), ['.cache/', 'build/', 'dist/', 'node_modules/'])
  const report = learn.learnReportLines(filtered, rejected).join('\n')
  assert.match(report, /"dist\/": \{"write":true,"delete":true\}/)
  assert.match(report, /LEARNING RUN \(--learn\) ended/)
})

test('a single changed file is a file rule; repeated files in one folder become the folder', t => {
  const fx = unitProject(t)
  const one = learn.createLearnCollector()
  learn.recordLearnFile(one, fx.ev('write', 'data/x1.txt'))
  learn.recordLearnFile(one, fx.ev('write', 'data/x1.txt'))
  const single = learn.buildLearnProposal(one, fx.ctx)
  assert.deepEqual(single.proposals.map(p => [p.key, p.rights]), [['data/x1.txt', { write: true }]])
  assert.equal(single.proposals[0].evidence[0].count, 2)

  const two = learn.createLearnCollector()
  learn.recordLearnFile(two, fx.ev('write', 'data/x1.txt'))
  learn.recordLearnFile(two, fx.ev('write', 'data/x2.txt'))
  const folder = learn.buildLearnProposal(two, fx.ctx)
  assert.deepEqual(folder.proposals.map(p => [p.key, p.rights]), [['data/', { write: true }]])
})

test('deep attempts collapse to the smallest enclosing folder, never the root or home', t => {
  const fx = unitProject(t)
  const collector = learn.createLearnCollector()
  learn.recordLearnFile(collector, fx.ev('create', 'deep/a/b/c/new.js'))
  learn.recordLearnFile(collector, fx.ev('delete', 'deep/a/b/c/gone.js'))
  learn.recordLearnFile(collector, fx.ev('create', 'newtop.txt'))
  learn.recordLearnFile(collector, fx.ev('delete', 'todelete.txt'))
  learn.recordLearnFile(collector, { op: 'write', path: '/' })
  const result = learn.buildLearnProposal(collector, fx.ctx)
  const byKey = proposalByKey(result)
  assert.deepEqual(byKey.get('deep/a/b/c/').rights, { write: true, delete: true })
  assert.deepEqual(byKey.get('').rights, { create: true }, 'a new root name is default.create, the one right the root can take')
  assert.equal(byKey.has('deep/'), false)
  assert.equal(byKey.has('/'), false)
  assert.ok(result.touchedOther.some(entry => entry.path === 'todelete.txt' && /project root is never granted/.test(entry.reason)))
  assert.ok(result.touchedOther.some(entry => entry.path === '/' && /filesystem root is never granted/.test(entry.reason)))
  // The merged policy (root create included) still loads.
  const merged = learn.mergeLearnPolicy(fx.policyObject, result)
  assert.equal(merged.default.create, true)
  loadProjectPolicy(fx.project, {}, new Set(), merged)
})

test('secrets and other agents\' state are touched, never proposed', t => {
  const fx = unitProject(t)
  const collector = learn.createLearnCollector()
  for (const event of [
    fx.homeEv('read', '.ssh/id_rsa'),
    fx.homeEv('write', '.ssh/config'),
    fx.homeEv('write', '.aws/credentials'),
    fx.homeEv('read', '.config/google-chrome/Default/Cookies'),
    fx.homeEv('read', '.codex/auth.json'),
    fx.ev('create', '.env'),
    fx.ev('read', 'private/secret.txt'),
    fx.ev('write', '.git/config'),
    fx.ev('write', '.vajra.json'),
  ]) learn.recordLearnFile(collector, event)
  const result = learn.buildLearnProposal(collector, fx.ctx)
  assert.deepEqual(result.proposals, [])
  const secretPaths = result.touchedSecrets.map(entry => entry.path)
  for (const expected of ['~/.ssh', '~/.aws', '~/.config/google-chrome', '~/.codex']) {
    assert.ok(secretPaths.includes(expected), `expected ${expected} in ${JSON.stringify(secretPaths)}`)
  }
  assert.ok(result.touchedSecrets.some(entry => entry.path === '.env'))
  assert.ok(result.touchedOther.some(entry => entry.path === 'private/secret.txt' && /never proposes unhiding/.test(entry.reason)))
  assert.ok(result.touchedOther.some(entry => entry.path === '.git/' && /"git" setting/.test(entry.reason)))
  assert.ok(result.touchedOther.some(entry => entry.path === '.vajra.json' && /policy file itself/.test(entry.reason)))
  const report = learn.learnReportLines(result).join('\n')
  assert.match(report, /touched, not proposed/)
  assert.match(report, /~\/\.ssh — read ×1, write ×1/)
  assert.equal(learn.isSecretHomeRel('.gnupg/private-keys-v1.d/x.key'), true)
  assert.equal(learn.isSecretProjectRel('config/prod.pem'), true)
  assert.equal(learn.isSecretProjectRel('.env.example'), false)
})

test('a proposal the view planner refuses is dropped with its reason, not written', t => {
  // data/ holds a hidden .env: a writable folder rule over it is refused at startup.
  const fx = unitProject(t, { 'data/': { read: true }, 'data/.env': { read: false } })
  const collector = learn.createLearnCollector()
  learn.recordLearnFile(collector, fx.ev('write', 'data/x1.txt'))
  learn.recordLearnFile(collector, fx.ev('write', 'data/x2.txt'))
  const result = learn.buildLearnProposal(collector, fx.ctx)
  assert.deepEqual(result.proposals.map(p => p.key), ['data/'])
  const { result: filtered, rejected } = learn.filterValidProposals(fx.project, fx.policyObject, result)
  assert.deepEqual(filtered.proposals, [])
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].path, 'data/')
  assert.match(rejected[0].reason, /policy parser refused/)
})

test('exec attempts and system reads do not become proposals', t => {
  const fx = unitProject(t)
  const collector = learn.createLearnCollector()
  learn.recordLearnFile(collector, { op: 'read', path: '/usr/share/doc/readme' })
  learn.recordLearnExec(collector, { argv: ['/usr/bin/true'], cwd: fx.project })
  learn.recordLearnExec(collector, { argv: ['./src/a.txt'], cwd: fx.project }) // readable already
  learn.recordLearnExec(collector, { argv: ['/opt/tool/run'], cwd: fx.project })
  // A binary in a directory the launch already grants (a toolchain home) is a current grant, not an attempt outside the rights.
  fx.ctx.policyRead = [join(fx.home, '.opencode', 'bin')]
  learn.recordLearnExec(collector, { argv: [join(fx.home, '.opencode', 'bin', 'opencode')], cwd: fx.project })
  const result = learn.buildLearnProposal(collector, fx.ctx)
  assert.deepEqual(result.proposals, [])
  assert.ok(result.stats.ignoredSystem >= 1)
  assert.ok(result.touchedOther.some(entry => entry.path === '/opt/tool' && /outside the project/.test(entry.reason)))
  assert.equal(result.touchedOther.some(entry => entry.path.includes('.opencode')), false)
})

test('learn mode cannot be enabled from a project file: the parser refuses the key', t => {
  const fx = unitProject(t)
  assert.throws(() => loadProjectPolicy(fx.project, {}, new Set(), { version: 1, learn: true }), /unknown key "learn"/)
  assert.throws(() => loadProjectPolicy(fx.project, {}, new Set(), { version: 1, learnWrite: true }), /unknown key "learnWrite"/)
})

test('the write decision and the TTY prompt', async () => {
  assert.equal(learn.learnWriteDecision({ learnWrite: true, isTTY: false, hasProposals: true }), 'write')
  assert.equal(learn.learnWriteDecision({ learnWrite: false, isTTY: true, hasProposals: true }), 'ask')
  assert.equal(learn.learnWriteDecision({ learnWrite: false, isTTY: false, hasProposals: true }), 'never')
  assert.equal(learn.learnWriteDecision({ learnWrite: true, isTTY: true, hasProposals: false }), 'never')
  for (const [answer, expected] of [['y\n', true], ['yes\n', true], ['n\n', false], ['\n', false]]) {
    const input = new PassThrough()
    const output = new PassThrough()
    let prompt = ''
    output.on('data', chunk => { prompt += chunk })
    const asking = learn.askLearnWrite(input, output)
    input.end(answer)
    assert.equal(await asking, expected)
    assert.match(prompt, /Write these rights to \.vajra\.json\?/)
  }
})

// --- Real confined runs -----------------------------------------------------

function learnFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-learn-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of ['src', 'dist', 'build', '.cache']) mkdirSync(join(project, dir), { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"learn-fixture"}\n')
  writeFileSync(join(project, 'dist', 'old.txt'), 'old\n')
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'SENTINEL-SECRET\n')
  const policy = { version: 1, paths: { 'src/': { write: true } } }
  const policyText = `${JSON.stringify(policy, null, 2)}\n`
  writeFileSync(join(project, '.vajra.json'), policyText)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' }
  const vajra = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  // dist/ and .cache/ are read-only under this strict policy, ~/.ssh is not in the view at all:
  // every one of these attempts fails, the learning run included. src/ is writable.
  const script = [
    'echo x > dist/out.txt 2>/dev/null',
    'echo x > .cache/blob1 2>/dev/null',
    'echo x > .cache/blob2 2>/dev/null',
    'rm -f dist/old.txt',
    'mkdir build/sub 2>/dev/null',
    'cat "$HOME/.ssh/id_rsa" > src/leaked.txt 2>/dev/null',
    'echo ok > src/ok.txt',
    'true',
  ].join('; ')
  return { root, project, home, state, vajra, policyText, script }
}

test('a real --learn run proposes the build and cache folders, reports ~/.ssh touched, writes nothing', { skip }, t => {
  const fx = learnFixture(t)
  const run = fx.vajra(['run', '--no-browser', '--headless', '--network', 'open', '--learn', '--agent', 'none', '--', 'sh', '-c', fx.script])
  assert.equal(run.status, 0, run.stderr)
  // Loud at the start and at the end.
  assert.match(run.stderr, /warning: LEARNING RUN \(--learn\)/)
  assert.match(run.stderr, /LEARNING RUN \(--learn\) ended/)
  // The proposals, collapsed, with evidence.
  assert.match(run.stderr, /"dist\/": \{"write":true,"delete":true\}/)
  assert.match(run.stderr, /evidence: .*dist\/old\.txt \(delete ×1\)/)
  assert.match(run.stderr, /".cache\/": \{"write":true\}/)
  assert.match(run.stderr, /"build\/": \{"write":true\}/)
  // The secret was touched in the view (where it does not exist) and is reported, never proposed.
  assert.match(run.stderr, /~\/\.ssh — read ×1/)
  assert.match(run.stderr, /touched, not proposed/)
  assert.doesNotMatch(`${run.stdout}\n${run.stderr}`, /SENTINEL-SECRET/)
  // Confinement during learning was the normal policy: the denied writes really were denied.
  assert.equal(existsSync(join(fx.project, 'dist', 'out.txt')), false)
  assert.equal(existsSync(join(fx.project, 'dist', 'old.txt')), true)
  assert.equal(readFileSync(join(fx.project, 'src', 'ok.txt'), 'utf-8'), 'ok\n')
  assert.equal(readFileSync(join(fx.project, 'src', 'leaked.txt'), 'utf-8'), '')
  // Nothing written without being asked.
  assert.equal(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'), fx.policyText)
  assert.match(run.stderr, /nothing was written/)
})

test('a real --learn --learn-write run writes the proposals, works next run, and vajra undo reverts', { skip }, t => {
  const fx = learnFixture(t)
  const run = fx.vajra(['run', '--no-browser', '--headless', '--network', 'open', '--learn', '--learn-write', '--agent', 'none', '--', 'sh', '-c', fx.script])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /wrote the proposed rights to \.vajra\.json/)
  const written = JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'))
  assert.deepEqual(written.paths['dist/'], { write: true, delete: true })
  assert.deepEqual(written.paths['.cache/'], { write: true })
  assert.deepEqual(written.paths['build/'], { write: true })
  assert.deepEqual(written.paths['src/'], { write: true })
  // The new rights really work in an ordinary run now.
  const after = fx.vajra(['run', '--no-browser', '--headless', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'echo made > dist/new.txt; rm dist/old.txt'])
  assert.equal(after.status, 0, after.stderr)
  assert.equal(readFileSync(join(fx.project, 'dist', 'new.txt'), 'utf-8'), 'made\n')
  assert.equal(existsSync(join(fx.project, 'dist', 'old.txt')), false)
  // And the write is revertible through the normal policy history.
  const undo = fx.vajra(['undo', '--yes'])
  assert.equal(undo.status, 0, undo.stderr)
  assert.equal(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'), fx.policyText)
})

test('enabling learn from a project file refuses the run itself', { skip }, t => {
  const fx = learnFixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), `${JSON.stringify({ version: 1, learn: true })}\n`)
  const run = fx.vajra(['run', '--no-browser', '--headless', '--network', 'open', '--learn', '--agent', 'none', '--', 'true'])
  assert.equal(run.status, 125)
  assert.match(run.stderr, /unknown key "learn"/)
})
