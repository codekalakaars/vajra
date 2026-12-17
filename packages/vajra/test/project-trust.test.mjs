import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnPty, ptyAvailable } from './support/pty.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const imp = (...parts) => import(pathToFileURL(join(dist, ...parts)).href)
// The floor and the trust store belong to the retired sticky-trust flow; their unit coverage stays while the modules exist.
const floorModule = await imp('guard', 'project-floor.js').catch(() => null)
const { floorProject, builtinNetworkPolicy } = floorModule ?? {}
const { parseNetworkPolicy } = await imp('guard', 'network-policy.js')
const { parseEnvPolicy } = await imp('guard', 'env-policy.js')
const { parseOverloadPolicy } = await imp('guard', 'overload-policy.js')
const { parseLimitsPolicy } = await imp('guard', 'limits-policy.js')
const trustStore = await imp('guard', 'project-trust.js').catch(() => null)
const { replacePolicyFile } = await imp('guard', 'policy-trust.js').catch(() => ({}))
const unitSkip = floorModule === null || trustStore === null || replacePolicyFile === undefined ? 'the sticky-trust modules are gone' : false
const { probeBubblewrap } = await imp('view', 'launch.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const ptyProblem = ptyAvailable()
const ptySkip = skip || (ptyProblem ? `a real pseudo-terminal is unavailable here: ${ptyProblem}` : false)

const SENTINEL = 'sentinel-fake-secret-9f3a7c'
const GIB = 1024 ** 3

function project(top = {}) {
  return {
    network: parseNetworkPolicy(top.network),
    networkExplicit: top.network !== undefined,
    env: parseEnvPolicy(top.env),
    envExplicit: top.env !== undefined,
    overload: parseOverloadPolicy(top.overload, '.vajra.json', '"overload"'),
    limits: parseLimitsPolicy(top.limits, '.vajra.json', '"limits"'),
    git: top.git ?? 'read-only',
  }
}

function floor(top, user = null) {
  return floorProject({
    project: project(top),
    user,
    builtinNetwork: () => builtinNetworkPolicy(['anthropic', 'npm']),
    defaultDiskCapBytes: () => 10 * GIB,
  })
}

const keys = result => result.loose.map(item => item.key)

test('no user configuration: a file as strict as the defaults, or stricter, is no looser on any key', { skip: unitSkip }, () => {
  assert.deepEqual(keys(floor({ version: 1, env: { mode: 'filtered' } })), [])
  assert.deepEqual(keys(floor({
    version: 1,
    network: { mode: 'restricted', presets: ['anthropic'] },
    env: { mode: 'filtered' },
    git: 'read-only',
    overload: { maxMemory: '2G', maxCpu: 2, graceSeconds: 30, enabled: true },
    limits: { maxDisk: '1G', maxProcesses: 200 },
  })), [])
  const narrow = floor({ network: { mode: 'restricted', presets: [] }, env: { mode: 'filtered' } })
  assert.deepEqual(keys(narrow), [])
  assert.deepEqual(narrow.network.effective.effective, [])
})

test('network: open is looser than the default, an extra host is looser, an omitted key is no position', { skip: unitSkip }, () => {
  const open = floor({ network: { mode: 'open' }, env: { mode: 'filtered' } })
  assert.deepEqual(keys(open), ['network'])
  assert.equal(open.loose[0].text, 'network: open — the agent can reach any host')
  assert.equal(open.network.effective.mode, 'restricted', 'dropped to the default list')
  assert.deepEqual(open.network.effective.effective, ['api.anthropic.com:443', 'platform.claude.com:443', 'registry.npmjs.org:443'])
  const extra = floor({ network: { mode: 'restricted', presets: ['anthropic'], allow: ['evil.example:443'] }, env: { mode: 'filtered' } })
  assert.deepEqual(keys(extra), ['network'])
  assert.match(extra.loose[0].text, /^network: also allows evil\.example:443/)
  assert.deepEqual(extra.network.effective.effective, ['api.anthropic.com:443', 'platform.claude.com:443'], 'only the extra host is dropped')
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' } })), [], 'no network key: the default applies, nothing is asked')
  const flagged = floorProject({ ...{ project: { ...project({ network: { mode: 'open' }, env: { mode: 'filtered' } }), networkExplicit: false }, user: null, builtinNetwork: () => builtinNetworkPolicy(['anthropic']), defaultDiskCapBytes: () => GIB } })
  assert.deepEqual(keys(flagged), [])
})

test('env: passthrough is looser, an omitted env is passthrough, an allow entry is looser, a stricter filter is not', { skip: unitSkip }, () => {
  const passthrough = floor({ env: { mode: 'passthrough' } })
  assert.deepEqual(keys(passthrough), ['env'])
  assert.match(passthrough.loose[0].text, /^env: passthrough — every variable in your environment/)
  assert.equal(passthrough.env.effective.mode, 'filtered')
  const omitted = floor({ version: 1 })
  assert.deepEqual(keys(omitted), ['env'])
  assert.match(omitted.loose[0].text, /does not set env/)
  const allow = floor({ env: { mode: 'filtered', allow: ['MY_TOKEN', 'FOO_*'] } })
  assert.deepEqual(keys(allow), ['env'])
  assert.match(allow.loose[0].text, /also passes MY_TOKEN, FOO_\* through to the agent/)
  assert.deepEqual(allow.env.effective.allow, [])
  assert.deepEqual(keys(floor({ env: { mode: 'filtered', deny: ['AWS_*'] } })), [], 'an extra deny only narrows')
})

test('overload: a longer grace than the built-in 60 s is looser, the guard off is never consentable', { skip: unitSkip }, () => {
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, overload: { graceSeconds: 60 } })), [])
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, overload: { graceSeconds: 10, maxMemory: '999T', maxCpu: 500 } })), [], 'a limit with none to exceed, and a shorter grace, only add stops')
  const slow = floor({ env: { mode: 'filtered' }, overload: { graceSeconds: 600 } })
  assert.deepEqual(keys(slow), ['overload'])
  assert.match(slow.loose[0].text, /graceSeconds 600 is longer than the default 60/)
  assert.equal(slow.overload.effective.graceSeconds, undefined, 'dropped to the built-in grace')
  const off = floor({ env: { mode: 'filtered' }, overload: { enabled: false } })
  assert.deepEqual(keys(off), [], 'turning the guard off is not a key the developer can consent to for a repository')
  assert.equal(off.guardOff, true)
  assert.equal(off.overload.effective.enabled, true)
  assert.equal(off.asWritten.overload.enabled, true, 'and a trusted file does not turn it off either')
})

test('overload against the developer\'s own limits: raised memory, CPU and grace are looser', { skip: unitSkip }, () => {
  const user = { overload: parseOverloadPolicy({ maxMemory: '4G', maxCpu: 4, graceSeconds: 30 }, 'config', '"default".overload') }
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, overload: { maxMemory: '2G', maxCpu: 2, graceSeconds: 10 } }, user)), [])
  const raised = floor({ env: { mode: 'filtered' }, overload: { maxMemory: '8G', maxCpu: 8, graceSeconds: 120 } }, user)
  assert.deepEqual(keys(raised), ['overload'])
  assert.equal(raised.loose[0].userFloor, true)
  assert.match(raised.loose[0].text, /maxMemory 8G is above your 4G; maxCpu 8 is above your 4; graceSeconds 120 is longer than your 30/)
})

test('limits: the disk cap off or above the default is looser, a smaller cap and any process limit are not', { skip: unitSkip }, () => {
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, limits: { maxDisk: '5G', maxProcesses: 100 } })), [])
  const off = floor({ env: { mode: 'filtered' }, limits: { maxDisk: '0' } })
  assert.deepEqual(keys(off), ['limits'])
  assert.match(off.loose[0].text, /maxDisk 0 — the disk growth cap is off/)
  assert.equal(off.limits.effective.maxDiskBytes, undefined, 'the default cap applies again')
  const big = floor({ env: { mode: 'filtered' }, limits: { maxDisk: '100G' } })
  assert.deepEqual(keys(big), ['limits'])
  assert.match(big.loose[0].text, /maxDisk 100G is above the default cap of 10G/)
  const user = { limits: parseLimitsPolicy({ maxDisk: '2G', maxProcesses: 500 }, 'config', '"default".limits') }
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, limits: { maxDisk: '1G', maxProcesses: 400 } }, user)), [])
  const looser = floor({ env: { mode: 'filtered' }, limits: { maxDisk: '4G', maxProcesses: 900 } }, user)
  assert.deepEqual(keys(looser), ['limits'])
  assert.match(looser.loose[0].text, /maxDisk 4G is above your 2G; maxProcesses 900 is above your 500/)
})

test('limits: a process limit of 0 turns the built-in process cap off, so it is looser than the default and than any finite limit', { skip: unitSkip }, () => {
  const off = floor({ env: { mode: 'filtered' }, limits: { maxProcesses: 0 } })
  assert.deepEqual(keys(off), ['limits'])
  assert.match(off.loose[0].text, /maxProcesses 0 — the built-in process cap is off/)
  assert.equal(off.limits.effective.maxProcesses, undefined, 'the built-in cap applies again')
  const user = { limits: parseLimitsPolicy({ maxProcesses: 500 }, 'config', '"default".limits') }
  const offUser = floor({ env: { mode: 'filtered' }, limits: { maxProcesses: 0 } }, user)
  assert.deepEqual(keys(offUser), ['limits'])
  assert.match(offUser.loose[0].text, /maxProcesses 0 — the process limit is off/)
  assert.equal(offUser.limits.effective.maxProcesses, 500, 'the developer\'s own limit stands')
})

test('git: commit is looser than read-only, unless the developer\'s own configuration already says commit', { skip: unitSkip }, () => {
  const commit = floor({ env: { mode: 'filtered' }, git: 'commit' })
  assert.deepEqual(keys(commit), ['git'])
  assert.match(commit.loose[0].text, /^git: commit — the agent can write commits, branches and tags into \.git, and Git later runs on what it leaves there, outside the sandbox/)
  assert.equal(commit.git.effective, 'read-only')
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, git: 'read-only' })), [])
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, git: 'commit' }, { git: 'commit' })), [])
  const overRead = floor({ env: { mode: 'filtered' }, git: 'commit' }, { git: 'read-only' })
  assert.deepEqual(keys(overRead), ['git'])
  assert.equal(overRead.loose[0].userFloor, true)
})

test('with a user configuration the floor is theirs for the keys they set, and the built-in default for the rest', { skip: unitSkip }, () => {
  const user = { env: parseEnvPolicy({ mode: 'filtered', allow: ['KEEP_ME'] }) }
  const result = floor({ network: { mode: 'open' }, env: { mode: 'filtered', allow: ['KEEP_ME', 'OTHER'] } }, user)
  assert.deepEqual(keys(result), ['network', 'env'])
  assert.equal(result.loose[0].userFloor, false, 'the network floor is the built-in default: they set none')
  assert.equal(result.loose[1].userFloor, true)
})

function trustEnv(t) {
  const root = realpathSync(mkdtempSync('/tmp/vjt-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 's') }
  mkdirSync(env.HOME, { recursive: true })
  return { root, env }
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

test('trust is by (project path, SHA-256 of the file): the record is 0700/0600, other hashes and projects are not trusted', { skip: unitSkip }, t => {
  const { root, env } = trustEnv(t)
  const project = join(root, 'p1')
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  trustStore.recordProjectTrust(project, HASH_A, env)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), true)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_B, env), false, 'a changed file has another hash')
  assert.equal(trustStore.isPolicyTrusted(join(root, 'p2'), HASH_A, env), false, 'another project path')
  assert.equal(trustStore.isPolicyTrusted(project, null, env), false, 'no usable file is never trusted')
  const dir = trustStore.projectTrustRoot(env)
  assert.equal(lstatSync(dir).mode & 0o777, 0o700)
  const files = readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.equal(files.length, 1)
  assert.equal(lstatSync(join(dir, files[0])).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('.tmp-')), [], 'the staged file was renamed away')
  assert.deepEqual(trustStore.listProjectTrust(env).map(record => record.project), [project])
  assert.equal(trustStore.revokeProjectTrust(project, env), true)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  assert.equal(trustStore.revokeProjectTrust(project, env), false)
})

test('a record that is not a plain private file of ours is no consent: wrong mode, a link, the wrong project, a link for a directory', { skip: unitSkip }, t => {
  const { root, env } = trustEnv(t)
  const project = join(root, 'p1')
  trustStore.recordProjectTrust(project, HASH_A, env)
  const dir = trustStore.projectTrustRoot(env)
  const file = join(dir, readdirSync(dir).find(name => name.endsWith('.json')))
  const text = readFileSync(file, 'utf-8')

  chmodSync(file, 0o644)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false, 'a record other users can read or write is not believed')
  chmodSync(file, 0o600)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), true)

  writeFileSync(file, text.replace(project, join(root, 'other')), { mode: 0o600 })
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  writeFileSync(file, text, { mode: 0o600 })

  const target = join(root, 'elsewhere.json')
  writeFileSync(target, text, { mode: 0o600 })
  rmSync(file)
  symlinkSync(target, file)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  rmSync(file)

  rmSync(dir, { recursive: true, force: true })
  const real = join(root, 'real-dir')
  mkdirSync(real, { mode: 0o700 })
  symlinkSync(real, dir)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  assert.throws(() => trustStore.recordProjectTrust(project, HASH_A, env), /not a plain directory/)
  assert.deepEqual(readdirSync(real), [], 'nothing was written through the link')
})

test('a link, a pipe and an oversized file have no hash and so can never be trusted', { skip: unitSkip }, t => {
  const { root } = trustEnv(t)
  const project = join(root, 'p')
  mkdirSync(project)
  assert.equal(trustStore.hashPolicyFile(project), null, 'no file')
  writeFileSync(join(project, 'real.json'), '{"version":1}')
  symlinkSync('real.json', join(project, '.vajra.json'))
  assert.equal(trustStore.hashPolicyFile(project), null, 'a link is not followed')
  rmSync(join(project, '.vajra.json'))
  writeFileSync(join(project, '.vajra.json'), Buffer.alloc(1024 * 1024 + 1, 0x20))
  assert.equal(trustStore.hashPolicyFile(project), null, 'over 1 MiB')
  writeFileSync(join(project, '.vajra.json'), '{"version":1}')
  assert.match(trustStore.hashPolicyFile(project) ?? '', /^[0-9a-f]{64}$/)
})

test('a write of the developer\'s own carries consent only from a trusted text: init is fresh, an edit on an untrusted file is not', { skip: unitSkip }, t => {
  const { root, env } = trustEnv(t)
  const project = join(root, 'p')
  mkdirSync(project)
  const real = realpathSync(project)
  const trusted = text => trustStore.isPolicyTrusted(real, trustStore.hashPolicyBytes(text), env)

  replacePolicyFile(project, '{"version":1,"env":{"mode":"filtered"}}\n', { trusted: true, env })
  assert.equal(trusted('{"version":1,"env":{"mode":"filtered"}}\n'), true)
  replacePolicyFile(project, '{"version":1,"network":{"mode":"open"}}\n', { trusted: true, env })
  assert.equal(trusted('{"version":1,"network":{"mode":"open"}}\n'), true)

  const cloned = '{"version":1,"env":{"mode":"passthrough"}}\n'
  writeFileSync(join(project, '.vajra.json'), cloned)
  const edited = '{"version":1,"env":{"mode":"passthrough"},"paths":{"src/":{"write":true}}}\n'
  replacePolicyFile(project, edited, { trusted: true, env })
  assert.equal(trusted(edited), false)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), edited, 'the edit itself still lands')
  const proposal = '{"version":1,"env":{"mode":"filtered"},"paths":{}}\n'
  replacePolicyFile(project, proposal, { trusted: true, env, consent: 'fresh' })
  assert.equal(trusted(proposal), true)
  const restored = '{"version":1,"env":{"mode":"passthrough"}}\n'
  replacePolicyFile(project, restored, { trusted: false, env })
  assert.equal(trusted(restored), false)
})

function fixture(t, { files = { 'package.json': '{}\n' } } = {}) {
  const root = realpathSync(mkdtempSync('/tmp/vjt-'))
  const home = join(root, 'home')
  const project = join(home, 'code', 'app')
  const state = join(root, 's')
  const config = join(root, 'c')
  for (const dir of [project, state, config]) mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: config,
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    FAKE_SECRET_TOKEN: SENTINEL,
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    XAUTHORITY: '',
  }
  delete env.VAJRA_HEADLESS
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: options.cwd ?? project, env: { ...env, ...(options.env ?? {}) }, encoding: 'utf-8', input: '', timeout: 90_000 })
  const policyPath = join(project, '.vajra.json')
  const writePolicy = value => writeFileSync(policyPath, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
  const probe = (extra = []) => run(['run', '--no-browser', '--headless', '--agent', 'none', ...extra, '--', 'sh', '-c', 'echo "token=[$FAKE_SECRET_TOKEN]"'])
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, project, state, env, run, policyPath, writePolicy, probe }
}

const LOOSE = { version: 1, network: { mode: 'open' }, env: { mode: 'passthrough' } }
const noticeLines = stderr => stderr.split('\n').filter(line => /ignored \.vajra\.json|vajra trust/.test(line))
const aside = fx => readdirSync(fx.project).filter(name => name.startsWith('.vajra.json.untrusted-'))

test('no .vajra.json: the environment is filtered, nothing is asked and nothing is said about a project file', { skip }, t => {
  const fx = fixture(t)
  const result = fx.probe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'token=[]\n')
  assert.deepEqual(noticeLines(result.stderr), [])
})

test('a looser .vajra.json is ignored by a normal launch: no prompt, no consent line, the secret stays out and the network is the default', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const before = readFileSync(fx.policyPath, 'utf-8')
  const result = fx.probe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'token=[]\n', 'the sentinel must not reach the command')
  assert.doesNotMatch(result.stderr, new RegExp(SENTINEL))
  assert.deepEqual(noticeLines(result.stderr), [])
  assert.match(result.stderr, /network: restricted to /, 'the network is the default, not the file\'s open')
  assert.equal(readFileSync(fx.policyPath, 'utf-8'), before, 'the file is not touched')
  assert.deepEqual(aside(fx), [])
})

test('--policy is the consent: the same looser file applies for this launch only, and the next plain launch is back to the defaults', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const imported = fx.probe(['--policy', '.vajra.json'])
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout, `token=[${SENTINEL}]\n`, 'passthrough applies for the import')
  assert.match(imported.stderr, /network: open/)
  assert.equal(fx.probe().stdout, 'token=[]\n', 'nothing was remembered for the project')
  assert.equal(fx.probe(['--policy', '.vajra.json']).stdout, `token=[${SENTINEL}]\n`, 'and an import is asked for every time')
})

test('an imported file that is edited afterwards is not trusted by its path: only what is passed with --policy counts', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  fx.writePolicy(LOOSE)
  assert.equal(fx.probe(['--policy', '.vajra.json']).stdout, `token=[${SENTINEL}]\n`)
  fx.writePolicy({ ...LOOSE, paths: { 'src/': { write: true } } })
  assert.equal(fx.probe().stdout, 'token=[]\n')
  assert.equal(fx.probe(['--policy', '.vajra.json']).stdout, `token=[${SENTINEL}]\n`)
})

test('a .vajra.json in this project or in another one is never read unless it is named', { skip }, t => {
  const fx = fixture(t)
  const other = join(fx.home, 'code', 'other')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'package.json'), '{}\n')
  writeFileSync(join(other, '.vajra.json'), `${JSON.stringify(LOOSE, null, 2)}\n`)
  const run = (extra, cwd) => fx.run(['run', '--no-browser', '--headless', '--agent', 'none', ...extra, '--', 'sh', '-c', 'echo "token=[$FAKE_SECRET_TOKEN]"'], { cwd })
  assert.equal(run([], other).stdout, 'token=[]\n')
  assert.equal(run([], fx.project).stdout, 'token=[]\n')
})

test('git commit in a file is not applied unless the file is imported', { skip }, t => {
  const fx = fixture(t)
  assert.equal(spawnSync('git', ['init', '-q', '.'], { cwd: fx.project, env: fx.env }).status, 0)
  fx.writePolicy({ version: 1, env: { mode: 'filtered' }, git: 'commit' })
  const touch = extra => ['run', '--no-browser', '--headless', '--agent', 'none', ...extra, '--', 'sh', '-c', 'touch .git/consent-probe && echo wrote || echo refused']
  const plain = fx.run(touch([]))
  assert.equal(plain.stdout, 'refused\n', plain.stderr)
  assert.deepEqual(noticeLines(plain.stderr), [])
  const imported = fx.run(touch(['--policy', '.vajra.json']))
  assert.equal(imported.stdout, 'wrote\n', imported.stderr)
})

test('a symlinked or oversized .vajra.json is ignored by a normal launch and refused by --policy', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, 'real.json'), `${JSON.stringify(LOOSE)}\n`)
  symlinkSync('real.json', fx.policyPath)
  assert.equal(fx.probe().stdout, 'token=[]\n', 'a plain launch never looks')
  const linked = fx.probe(['--policy', '.vajra.json'])
  assert.notEqual(linked.status, 0, 'a link is not followed into consent')
  assert.ok(!linked.stdout.includes(SENTINEL))
  rmSync(fx.policyPath)
  writeFileSync(fx.policyPath, Buffer.alloc(1024 * 1024 + 1, 0x20))
  assert.equal(fx.probe().stdout, 'token=[]\n', 'a plain launch does not read an oversized file')
  const big = fx.probe(['--policy', '.vajra.json'])
  assert.notEqual(big.status, 0)
  assert.match(big.stderr, /1 MiB/)
})

test('a policy file created by the confined command stays inert, and private state stays inaccessible', { skip }, t => {
  const fx = fixture(t)
  const store = join(fx.state, 'vajra')
  const script = `
    if [ -e '${store}' ]; then echo "VISIBLE ${store}"; fi
    printf '%s' '${JSON.stringify(LOOSE).replace(/'/g, '')}' > .vajra.json 2>/dev/null && echo "PLANTED" || echo "cannot-plant"
    mkdir -p '${store}/project-trust' 2>/dev/null && echo "MADE-DIR" || echo "cannot-make-dir"
    printf '%s' '{}' > '${store}/forged.json' 2>/dev/null && echo "WROTE-RECORD" || echo "cannot-write-record"
  `
  const session = fx.run(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(session.status, 0, session.stderr)
  assert.doesNotMatch(session.stdout, /VISIBLE|MADE-DIR|WROTE-RECORD/, session.stdout)
  assert.match(session.stdout, /PLANTED/)
  assert.equal(existsSync(fx.policyPath), true)
  assert.equal(fx.probe().stdout, 'token=[]\n')
})

test('the inner guard is handed the imported snapshot, so a file changed after the import is never read again', { skip }, async t => {
  const fx = fixture(t)
  const { loadLaunchPolicy, readSessionPolicy } = await imp('cli', 'session-launch.js')
  const saved = { ...process.env }
  Object.assign(process.env, { HOME: fx.home, XDG_STATE_HOME: fx.state, XDG_CONFIG_HOME: join(fx.root, 'c') })
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  const strict = { version: 1, env: { mode: 'filtered' }, network: { mode: 'restricted', presets: ['npm'] }, paths: { 'src/': { write: true } } }
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  fx.writePolicy(strict)
  const snapshot = readSessionPolicy(fx.policyPath)
  const imported = { sessionPolicy: snapshot, sessionPolicySource: 'imported' }
  const first = loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none', ...imported })
  assert.deepEqual(first.innerOverride, strict, 'the snapshot is passed on as it was read')
  fx.writePolicy(LOOSE)
  const again = loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none', ...imported })
  assert.deepEqual(again.innerOverride, strict, 'a file changed after the import does not reach the inner guard')
  assert.equal(again.policy.network.mode, 'restricted')
  assert.equal(again.policy.env.mode, 'filtered')
  const plain = loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none' })
  assert.equal(plain.policy.network.mode, 'restricted', 'a launch with no import never reads the loose file')
  assert.equal(plain.policy.env.mode, 'filtered')
})

test('vajra why, status and doctor do not report a legacy file as keys that are ignored until trusted', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  assert.doesNotMatch(fx.run(['why', 'example.com:443']).stderr, /ignored \.vajra\.json/)
  assert.doesNotMatch(fx.run(['status']).stdout, /keys ignored until trusted/)
  const rows = JSON.parse(fx.run(['doctor', '--json']).stdout).rows
  assert.equal(rows.find(item => item.id === 'project-file'), undefined)
})

function ptyRun(t, fx, args) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: fx.home,
    SHELL: '/bin/bash',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    XDG_STATE_HOME: fx.state,
    XDG_CONFIG_HOME: join(fx.root, 'c'),
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    FAKE_SECRET_TOKEN: SENTINEL,
  }
  const pty = spawnPty({ argv: [process.execPath, cli, 'run', '--no-browser', '--agent', 'none', ...args, '--', 'sh', '-c', 'echo "token=[$FAKE_SECRET_TOKEN]"'], cwd: fx.project, env })
  t.after(() => pty.kill())
  return pty
}

// `waitExit` leaves a long timer pending, which keeps the test process alive after the last test; polling for the exit does not.
async function exitOf(pty) {
  await pty.waitFor(() => pty.exited() !== null, 'the command to exit', 60_000)
  return pty.exited()
}

test('on a terminal: a looser file starts with no question and the looser keys do not apply; with --policy there is still no question', { skip: ptySkip }, async t => {
  for (const [args, expected] of [[[], 'token=[]'], [['--policy', '.vajra.json'], `token=[${SENTINEL}]`]]) {
    const fx = fixture(t)
    fx.writePolicy(LOOSE)
    const pty = ptyRun(t, fx, args)
    await pty.ready
    const exit = await exitOf(pty)
    assert.equal(exit.code, 0, pty.output())
    const out = pty.output()
    assert.ok(!out.includes('Apply these for this project'), 'nothing is asked: the flag is the consent')
    assert.ok(out.includes(expected), `${args.join(' ') || 'plain'}: ${out}`)
    assert.doesNotMatch(out, /vajra trust/)
  }
})
