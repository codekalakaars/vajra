import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnPty, ptyAvailable } from './support/pty.mjs'

/**
 * A cloned repository's `.vajra.json` cannot loosen the built-in protections without the developer's consent for that
 * exact file (guard/project-floor.ts, guard/project-trust.ts, `vajra trust`). Unit tests for the comparison per key and
 * for the trust record, then real runs: a temporary HOME, a short state directory under /tmp (a Unix socket path is
 * limited to about 100 bytes), and a sentinel fake secret that must not reach the command unless the developer agreed.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const imp = (...parts) => import(pathToFileURL(join(dist, ...parts)).href)
const { floorProject, builtinNetworkPolicy } = await imp('guard', 'project-floor.js')
const { parseNetworkPolicy } = await imp('guard', 'network-policy.js')
const { parseEnvPolicy } = await imp('guard', 'env-policy.js')
const { parseOverloadPolicy } = await imp('guard', 'overload-policy.js')
const { parseLimitsPolicy } = await imp('guard', 'limits-policy.js')
const trustStore = await imp('guard', 'project-trust.js')
const { replacePolicyFile } = await imp('guard', 'policy-trust.js')
const { probeBubblewrap } = await imp('view', 'launch.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const ptyProblem = ptyAvailable()
const ptySkip = skip || (ptyProblem ? `a real pseudo-terminal is unavailable here: ${ptyProblem}` : false)

const SENTINEL = 'sentinel-fake-secret-9f3a7c'
const GIB = 1024 ** 3

// ---------------------------------------------------------------------------------------------- the comparison, per key

/** A project's keys as the loader hands them to the floor: parsed with the same parsers. */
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

/** The built-in floor: Claude's model API plus the npm registry, a 10 GiB default disk cap, no user configuration. */
function floor(top, user = null) {
  return floorProject({
    project: project(top),
    user,
    builtinNetwork: () => builtinNetworkPolicy(['anthropic', 'npm']),
    defaultDiskCapBytes: () => 10 * GIB,
  })
}

const keys = result => result.loose.map(item => item.key)

test('no user configuration: a file as strict as the defaults, or stricter, is no looser on any key', () => {
  assert.deepEqual(keys(floor({ version: 1, env: { mode: 'filtered' } })), [])
  assert.deepEqual(keys(floor({
    version: 1,
    network: { mode: 'restricted', presets: ['anthropic'] },
    env: { mode: 'filtered' },
    git: 'read-only',
    overload: { maxMemory: '2G', maxCpu: 2, graceSeconds: 30, enabled: true },
    limits: { maxDisk: '1G', maxProcesses: 200 },
  })), [])
  // A network that names fewer hosts, or none, is stricter and is honoured as written.
  const narrow = floor({ network: { mode: 'restricted', presets: [] }, env: { mode: 'filtered' } })
  assert.deepEqual(keys(narrow), [])
  assert.deepEqual(narrow.network.effective.effective, [])
})

test('network: open is looser than the default, an extra host is looser, an omitted key is no position', () => {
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
  // The one-run `--network` flag replaces the file's network, so the file's key is not judged.
  const flagged = floorProject({ ...{ project: { ...project({ network: { mode: 'open' }, env: { mode: 'filtered' } }), networkExplicit: false }, user: null, builtinNetwork: () => builtinNetworkPolicy(['anthropic']), defaultDiskCapBytes: () => GIB } })
  assert.deepEqual(keys(flagged), [])
})

test('env: passthrough is looser, an omitted env is passthrough, an allow entry is looser, a stricter filter is not', () => {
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

test('overload: a longer grace than the built-in 60 s is looser, the guard off is never consentable', () => {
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

test('overload against the developer\'s own limits: raised memory, CPU and grace are looser', () => {
  const user = { overload: parseOverloadPolicy({ maxMemory: '4G', maxCpu: 4, graceSeconds: 30 }, 'config', '"default".overload') }
  assert.deepEqual(keys(floor({ env: { mode: 'filtered' }, overload: { maxMemory: '2G', maxCpu: 2, graceSeconds: 10 } }, user)), [])
  const raised = floor({ env: { mode: 'filtered' }, overload: { maxMemory: '8G', maxCpu: 8, graceSeconds: 120 } }, user)
  assert.deepEqual(keys(raised), ['overload'])
  assert.equal(raised.loose[0].userFloor, true)
  assert.match(raised.loose[0].text, /maxMemory 8G is above your 4G; maxCpu 8 is above your 4; graceSeconds 120 is longer than your 30/)
})

test('limits: the disk cap off or above the default is looser, a smaller cap and any process limit are not', () => {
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

test('limits: a process limit of 0 turns the built-in process cap off, so it is looser than the default and than any finite limit', () => {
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

test('git: commit is looser than read-only, unless the developer\'s own configuration already says commit', () => {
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

test('with a user configuration the floor is theirs for the keys they set, and the built-in default for the rest', () => {
  const user = { env: parseEnvPolicy({ mode: 'filtered', allow: ['KEEP_ME'] }) }
  const result = floor({ network: { mode: 'open' }, env: { mode: 'filtered', allow: ['KEEP_ME', 'OTHER'] } }, user)
  assert.deepEqual(keys(result), ['network', 'env'])
  assert.equal(result.loose[0].userFloor, false, 'the network floor is the built-in default: they set none')
  assert.equal(result.loose[1].userFloor, true)
})

// ---------------------------------------------------------------------------------------------- the trust record

function trustEnv(t) {
  const root = realpathSync(mkdtempSync('/tmp/vjt-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 's') }
  mkdirSync(env.HOME, { recursive: true })
  return { root, env }
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

test('trust is by (project path, SHA-256 of the file): the record is 0700/0600, other hashes and projects are not trusted', t => {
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

test('a record that is not a plain private file of ours is no consent: wrong mode, a link, the wrong project, a link for a directory', t => {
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

  // The same text under another project's file name says nothing there: the record names its project.
  writeFileSync(file, text.replace(project, join(root, 'other')), { mode: 0o600 })
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  writeFileSync(file, text, { mode: 0o600 })

  // A link at the record's name is never followed.
  const target = join(root, 'elsewhere.json')
  writeFileSync(target, text, { mode: 0o600 })
  rmSync(file)
  symlinkSync(target, file)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  rmSync(file)

  // A link where the directory should be is refused for reading and for writing.
  rmSync(dir, { recursive: true, force: true })
  const real = join(root, 'real-dir')
  mkdirSync(real, { mode: 0o700 })
  symlinkSync(real, dir)
  assert.equal(trustStore.isPolicyTrusted(project, HASH_A, env), false)
  assert.throws(() => trustStore.recordProjectTrust(project, HASH_A, env), /not a plain directory/)
  assert.deepEqual(readdirSync(real), [], 'nothing was written through the link')
})

test('a link, a pipe and an oversized file have no hash and so can never be trusted', t => {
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

test('a write of the developer\'s own carries consent only from a trusted text: init is fresh, an edit on an untrusted file is not', t => {
  const { root, env } = trustEnv(t)
  const project = join(root, 'p')
  mkdirSync(project)
  const real = realpathSync(project)
  const trusted = text => trustStore.isPolicyTrusted(real, trustStore.hashPolicyBytes(text), env)

  // No file before: the page or `vajra init` made it, so it is the developer's.
  replacePolicyFile(project, '{"version":1,"env":{"mode":"filtered"}}\n', { trusted: true, env })
  assert.equal(trusted('{"version":1,"env":{"mode":"filtered"}}\n'), true)
  // An edit on a text that was trusted stays trusted.
  replacePolicyFile(project, '{"version":1,"network":{"mode":"open"}}\n', { trusted: true, env })
  assert.equal(trusted('{"version":1,"network":{"mode":"open"}}\n'), true)

  // A cloned file nobody trusted: an edit built on it does not launder its looser keys into a trusted file.
  const cloned = '{"version":1,"env":{"mode":"passthrough"}}\n'
  writeFileSync(join(project, '.vajra.json'), cloned)
  const edited = '{"version":1,"env":{"mode":"passthrough"},"paths":{"src/":{"write":true}}}\n'
  replacePolicyFile(project, edited, { trusted: true, env })
  assert.equal(trusted(edited), false)
  assert.equal(readFileSync(join(project, '.vajra.json'), 'utf-8'), edited, 'the edit itself still lands')
  // `vajra init` writes a fresh proposal over whatever was there.
  const proposal = '{"version":1,"env":{"mode":"filtered"},"paths":{}}\n'
  replacePolicyFile(project, proposal, { trusted: true, env, consent: 'fresh' })
  assert.equal(trusted(proposal), true)
  // A restore of the text that was there records nothing (`trusted: false`).
  const restored = '{"version":1,"env":{"mode":"passthrough"}}\n'
  replacePolicyFile(project, restored, { trusted: false, env })
  assert.equal(trusted(restored), false)
})

// ---------------------------------------------------------------------------------------------- real runs

function fixture(t, { files = { 'package.json': '{}\n' } } = {}) {
  const root = realpathSync(mkdtempSync('/tmp/vjt-'))
  const home = join(root, 'home')
  // The project is under the home directory, so `vajra trust --list` shows it with `~`.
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
const ignoredLines = stderr => stderr.split('\n').filter(line => /ignored \.vajra\.json/.test(line))

test('no .vajra.json: no prompt, no ignored line, and the environment is filtered', { skip }, t => {
  const fx = fixture(t)
  const result = fx.probe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'token=[]\n')
  assert.deepEqual(ignoredLines(result.stderr), [])
  assert.doesNotMatch(result.stderr, /vajra trust/)
})

test('a file as strict as the defaults, or stricter, starts with no line and is honoured', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy({
    version: 1,
    env: { mode: 'filtered' },
    network: { mode: 'restricted', presets: [] },
    git: 'read-only',
    overload: { graceSeconds: 30 },
    limits: { maxProcesses: 4000 },
  })
  const result = fx.probe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'token=[]\n')
  assert.deepEqual(ignoredLines(result.stderr), [])
  // The project has a package.json, so the default would include the npm registry; the stricter file keeps none.
  assert.match(result.stderr, /network: restricted: no hosts allowed/)
})

test('a looser file, headless: the looser keys are dropped with one line naming them and the command, and the secret does not reach the command', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const result = fx.probe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'token=[]\n', 'the sentinel must not reach the command')
  assert.doesNotMatch(result.stderr, new RegExp(SENTINEL), 'the value is never printed')
  const lines = ignoredLines(result.stderr)
  assert.equal(lines.length, 1, result.stderr)
  assert.match(lines[0], /^vajra: ignored \.vajra\.json network, env: looser than the built-in defaults; to review and apply them for this project run: vajra trust$/)
  assert.match(result.stderr, /network: restricted to /, 'the network is the default, not open')
  assert.doesNotMatch(result.stderr, /Apply these for this project/, 'nothing is asked without a terminal')
})

test('`vajra trust` shows the looser keys and asks; with no terminal and no --yes it trusts nothing', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const result = fx.run(['trust'])
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /network: open — the agent can reach any host/)
  assert.match(result.stdout, /env: passthrough — every variable in your environment, API keys and tokens included, reaches the agent/)
  assert.match(result.stderr, /no terminal is available\. Nothing was trusted; .* pass --yes/)
  assert.equal(fx.probe().stdout, 'token=[]\n')
  assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted \.vajra\.json/)
})

test('`vajra trust --yes` records trust for the file and the looser keys apply; --list shows the project with ~; --revoke ends it', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const trust = fx.run(['trust', '--yes'])
  assert.equal(trust.status, 0, trust.stderr)
  assert.match(trust.stdout, /Trusted this \.vajra\.json for ~\/code\/app\./)
  const applied = fx.probe()
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(applied.stdout, `token=[${SENTINEL}]\n`, 'passthrough applies for the trusted file')
  assert.match(applied.stderr, /network: open/)
  assert.deepEqual(ignoredLines(applied.stderr), [])

  assert.match(fx.run(['trust', '--list']).stdout, /^~\/code\/app {2}trusted /m)
  const again = fx.run(['trust', '--yes'])
  assert.match(again.stdout, /already trusted/)

  const revoked = fx.run(['trust', '--revoke'])
  assert.equal(revoked.status, 0, revoked.stderr)
  assert.match(revoked.stdout, /Removed the trust for ~\/code\/app/)
  const after = fx.probe()
  assert.equal(after.stdout, 'token=[]\n')
  assert.equal(ignoredLines(after.stderr).length, 1)
  assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted/)
})

test('a file edited after it was trusted is dropped again: any change revokes', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  assert.equal(fx.run(['trust', '--yes']).status, 0)
  assert.equal(fx.probe().stdout, `token=[${SENTINEL}]\n`)
  // One more byte, not even a change of meaning.
  fx.writePolicy(`${JSON.stringify(LOOSE, null, 2)}\n\n`)
  const edited = fx.probe()
  assert.equal(edited.stdout, 'token=[]\n')
  assert.equal(ignoredLines(edited.stderr).length, 1, edited.stderr)
  // The same text restored is the text that was trusted.
  fx.writePolicy(LOOSE)
  assert.equal(fx.probe().stdout, `token=[${SENTINEL}]\n`)
})

test('trust is per project: the same text in another project is not trusted', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  assert.equal(fx.run(['trust', '--yes']).status, 0)
  const other = join(fx.home, 'code', 'other')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'package.json'), '{}\n')
  writeFileSync(join(other, '.vajra.json'), `${JSON.stringify(LOOSE, null, 2)}\n`)
  const result = fx.run(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'echo "token=[$FAKE_SECRET_TOKEN]"'], { cwd: other })
  assert.equal(result.stdout, 'token=[]\n')
  assert.equal(ignoredLines(result.stderr).length, 1)
})

test('git commit mode needs consent: dropped headless (.git stays read-only), applied once trusted', { skip }, t => {
  const fx = fixture(t)
  const git = spawnSync('git', ['init', '-q', '.'], { cwd: fx.project, env: fx.env })
  assert.equal(git.status, 0)
  fx.writePolicy({ version: 1, env: { mode: 'filtered' }, git: 'commit' })
  const touch = ['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'touch .git/consent-probe && echo wrote || echo refused']
  const dropped = fx.run(touch)
  assert.equal(dropped.stdout, 'refused\n', dropped.stderr)
  assert.match(ignoredLines(dropped.stderr).join('\n'), /ignored \.vajra\.json git: looser than the built-in defaults/)
  const trust = fx.run(['trust', '--yes'])
  assert.match(trust.stdout, /git: commit — the agent can write commits, branches and tags into \.git/)
  const applied = fx.run(touch)
  assert.equal(applied.stdout, 'wrote\n', applied.stderr)
})

test('`vajra init` records its own proposal as trusted, including commit mode the developer asked for', { skip }, t => {
  const fx = fixture(t)
  assert.equal(spawnSync('git', ['init', '-q', '.'], { cwd: fx.project, env: fx.env }).status, 0)
  const init = fx.run(['init', '--yes', '--git', 'commit'])
  assert.equal(init.status, 0, init.stderr + init.stdout)
  const result = fx.run(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'touch .git/init-probe && echo wrote || echo refused'])
  assert.equal(result.stdout, 'wrote\n', result.stderr)
  assert.deepEqual(ignoredLines(result.stderr), [])
})

test('a symlinked .vajra.json can never be trusted, and an oversized one is refused like any start', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, 'real.json'), `${JSON.stringify(LOOSE)}\n`)
  symlinkSync('real.json', fx.policyPath)
  const trust = fx.run(['trust', '--yes'])
  assert.notEqual(trust.status, 0, 'a link has no hash')
  assert.match(trust.stderr, /not a regular file of at most 1 MiB/)
  assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted/)
  const run = fx.probe()
  if (run.status === 0) assert.equal(run.stdout, 'token=[]\n', 'the link is never followed into consent')
  rmSync(fx.policyPath)
  writeFileSync(fx.policyPath, Buffer.alloc(1024 * 1024 + 1, 0x20))
  const big = fx.run(['trust', '--yes'])
  assert.notEqual(big.status, 0)
  assert.match(big.stderr, /1 MiB/)
  assert.notEqual(fx.probe().status, 0, 'the start refuses an oversized file')
})

test('a .vajra.json the confined command writes is never trusted: it is moved aside, and renamed back it still needs consent', { skip }, t => {
  const fx = fixture(t)
  // No policy file here, so the balanced default lets the command create one.
  const planted = JSON.stringify(LOOSE).replace(/'/g, '')
  const first = fx.run(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', `printf '%s' '${planted}' > .vajra.json`])
  assert.equal(first.status, 0, first.stderr)
  const aside = readdirSync(fx.project).filter(name => name.startsWith('.vajra.json.untrusted-'))
  assert.equal(aside.length, 1, `the planted file is set aside: ${readdirSync(fx.project)}`)
  assert.equal(existsSync(fx.policyPath), false)
  assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted/, 'nothing recorded it')
  // The developer reviews it and renames it back by hand: that is not consent to its looser keys.
  renameSync(join(fx.project, aside[0]), fx.policyPath)
  const next = fx.probe()
  assert.equal(next.stdout, 'token=[]\n')
  assert.equal(ignoredLines(next.stderr).length, 1, next.stderr)
})

test('a forged trust record cannot be made from inside a session, and a file the session wrote stays untrusted', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const store = join(fx.state, 'vajra', 'project-trust')
  // The command tries to make the directory, write a record for this project and a hash for its own file, in the real
  // state path and where it would sit if the state directory were mounted into the view.
  const script = `
    for d in '${store}' '${join(fx.state, 'vajra')}' '${fx.state}'; do
      if [ -e "$d" ]; then echo "VISIBLE $d"; fi
    done
    mkdir -p '${store}' 2>/dev/null && echo "MADE-DIR" || echo "cannot-make-dir"
    printf '%s' '{"version":1,"project":"${fx.project}","trusted":[]}' > '${store}/forged.json' 2>/dev/null && echo "WROTE-RECORD" || echo "cannot-write-record"
  `
  const session = fx.run(['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(session.status, 0, session.stderr)
  assert.doesNotMatch(session.stdout, /VISIBLE|MADE-DIR|WROTE-RECORD/, session.stdout)
  assert.match(session.stdout, /cannot-make-dir/)
  assert.match(session.stdout, /cannot-write-record/)
  assert.equal(existsSync(join(store, 'forged.json')), false)
  // Nothing was trusted, so the file is still dropped.
  assert.equal(fx.probe().stdout, 'token=[]\n')
})

test('the inner guard is handed the policy that was judged, so a file changed after the consent check is never read again', { skip }, async t => {
  const fx = fixture(t)
  const { loadLaunchPolicy } = await imp('cli', 'session-launch.js')
  const saved = { ...process.env }
  Object.assign(process.env, { HOME: fx.home, XDG_STATE_HOME: fx.state, XDG_CONFIG_HOME: join(fx.root, 'c') })
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  })
  const strict = { version: 1, env: { mode: 'filtered' }, network: { mode: 'restricted', presets: ['npm'] }, paths: { 'src/': { write: true } } }
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  fx.writePolicy(strict)
  const resolution = loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none' })
  assert.deepEqual(resolution.innerOverride, strict, 'a file that needed no change is passed on as it was read')
  fx.writePolicy(LOOSE)
  const dropped = loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none' })
  assert.equal(dropped.consent.dropped, true)
  assert.equal(dropped.innerOverride.network.mode, 'restricted', 'a dropped key is dropped for the inner guard too')
  assert.equal(dropped.innerOverride.env.mode, 'filtered')
})

/** Run a control-page save in a child process, with the environment a session's outer process has. */
function panelSave(fx, script) {
  const source = `
    const { loadLaunchPolicy } = await import(${JSON.stringify(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)})
    const rights = await import(${JSON.stringify(pathToFileURL(join(dist, 'panel', 'rights.js')).href)})
    // A running session has judged the file it started from (which notes a text that asked for nothing looser).
    loadLaunchPolicy(${JSON.stringify(fx.project)}, { command: ['true'], agent: 'none' })
    ${script}
  `
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000 })
}

test('a control-page save by the developer is recorded as trusted when it builds on a file that asked for nothing looser, and not when it builds on an untrusted looser one', { skip }, t => {
  const fx = fixture(t)
  assert.equal(spawnSync('git', ['init', '-q', '.'], { cwd: fx.project, env: fx.env }).status, 0)
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  const touch = ['run', '--no-browser', '--headless', '--agent', 'none', '--', 'sh', '-c', 'touch .git/page-probe && echo wrote || echo refused']

  // A cloned file no looser than the floor: the developer switches on commit mode on the page.
  fx.writePolicy({ version: 1, env: { mode: 'filtered' } })
  const saved = panelSave(fx, `rights.saveGitMode(${JSON.stringify(fx.project)}, 'commit')`)
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(JSON.parse(readFileSync(fx.policyPath, 'utf-8')).git, 'commit')
  const applied = fx.run(touch)
  assert.equal(applied.stdout, 'wrote\n', applied.stderr)
  assert.deepEqual(ignoredLines(applied.stderr), [])

  // A cloned file with looser keys the developer never agreed to: a harmless-looking page edit does not launder them.
  rmSync(join(fx.project, '.git', 'page-probe'), { force: true })
  fx.writePolicy(LOOSE)
  const edited = panelSave(fx, `rights.saveRights(${JSON.stringify(fx.project)}, 'src/', true, { read: true, write: true, delete: false, create: false })`)
  assert.equal(edited.status, 0, edited.stderr)
  assert.equal(JSON.parse(readFileSync(fx.policyPath, 'utf-8')).env.mode, 'passthrough', 'the edit kept the file\'s own keys')
  const after = fx.probe()
  assert.equal(after.stdout, 'token=[]\n', 'still not trusted: the sentinel does not reach the command')
  assert.equal(ignoredLines(after.stderr).length, 1, after.stderr)
})

test('the trust check runs again on a restart: the launch resolution reads the file and the record every time', { skip }, async t => {
  const fx = fixture(t)
  const { loadLaunchPolicy } = await imp('cli', 'session-launch.js')
  const resolve = () => {
    const saved = { ...process.env }
    Object.assign(process.env, { HOME: fx.home, XDG_STATE_HOME: fx.state, XDG_CONFIG_HOME: join(fx.root, 'c') })
    try { return loadLaunchPolicy(fx.project, { command: ['true'], agent: 'none' }) } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  }
  fx.writePolicy(LOOSE)
  let resolution = resolve()
  assert.equal(resolution.consent.dropped, true)
  assert.equal(resolution.policy.network.mode, 'restricted')
  assert.equal(resolution.policy.env.mode, 'filtered')
  trustStore.recordProjectTrust(resolution.consent.project, resolution.consent.fileHash, { HOME: fx.home, XDG_STATE_HOME: fx.state })
  resolution = resolve()
  assert.equal(resolution.consent.trusted, true)
  assert.equal(resolution.policy.network.mode, 'open')
  assert.equal(resolution.policy.env.mode, 'passthrough')
  // The control page (or a hand edit) changes the file while the session runs; the restart's resolution drops it again.
  fx.writePolicy({ ...LOOSE, paths: { 'src/': { write: true } } })
  mkdirSync(join(fx.project, 'src'), { recursive: true })
  resolution = resolve()
  assert.equal(resolution.consent.trusted, false)
  assert.equal(resolution.policy.network.mode, 'restricted')
})

test('`vajra why`, `vajra status` and `vajra doctor` say that an untrusted file\'s looser keys are being ignored', { skip }, t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const why = fx.run(['why', 'example.com:443'])
  assert.match(why.stderr, /ignored \.vajra\.json network, env: looser than the built-in defaults/)
  const status = fx.run(['status'])
  assert.match(status.stdout, /project: \.vajra\.json keys ignored until trusted: network, env \(review and apply them with: vajra trust\)/)
  const doctor = fx.run(['doctor', '--json'])
  const rows = JSON.parse(doctor.stdout).rows
  const row = rows.find(item => item.id === 'project-file')
  assert.ok(row, 'a Project file row')
  assert.equal(row.status, 'info')
  assert.deepEqual(row.data.ignoredKeys, ['network', 'env'])
  assert.equal(fx.run(['trust', '--yes']).status, 0)
  assert.doesNotMatch(fx.run(['why', 'example.com:443']).stderr, /ignored \.vajra\.json/)
  assert.doesNotMatch(fx.run(['status']).stdout, /keys ignored until trusted/)
  assert.equal(JSON.parse(fx.run(['doctor', '--json']).stdout).rows.find(item => item.id === 'project-file'), undefined)
})

test('`vajra trust` with no .vajra.json, or one that asks for nothing extra, has nothing to trust; bad combinations are usage errors', { skip }, t => {
  const fx = fixture(t)
  assert.match(fx.run(['trust']).stdout, /There is no \.vajra\.json in ~\/code\/app, so there is nothing to trust\./)
  fx.writePolicy({ version: 1, env: { mode: 'filtered' } })
  assert.match(fx.run(['trust']).stdout, /asks for nothing beyond the built-in protections, so there is nothing to trust/)
  for (const args of [['trust', '--list', '--revoke'], ['trust', '--revoke', '--yes'], ['trust', '--list', '--yes']]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, args.join(' '))
  }
  // Consent is given outside the sandbox: from inside a session (the guard sets VAJRA_GUARD) it is refused.
  fx.writePolicy(LOOSE)
  const inside = fx.run(['trust', '--yes'], { env: { VAJRA_GUARD: '1' } })
  assert.equal(inside.status, 1)
  assert.match(inside.stderr, /run this outside the Vajra session/)
  assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted/)
})

// ---------------------------------------------------------------------------------------------- a terminal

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

const PROMPT = 'Apply these for this project? [y/N]'

test('on a terminal: the looser keys are listed one plain line each, and a yes records trust and applies them', { skip: ptySkip }, async t => {
  const fx = fixture(t)
  fx.writePolicy(LOOSE)
  const pty = ptyRun(t, fx, [])
  await pty.ready
  await pty.waitFor(() => pty.output().includes(PROMPT), 'the consent question')
  const asked = pty.output()
  assert.match(asked, /\.vajra\.json in ~\/code\/app asks for more than the built-in protections allow:/)
  assert.match(asked, /network: open — the agent can reach any host/)
  assert.match(asked, /env: passthrough — every variable in your environment, API keys and tokens included, reaches the agent/)
  assert.doesNotMatch(asked, new RegExp(SENTINEL), 'nothing has run yet')
  pty.write('y\r')
  const exit = await exitOf(pty)
  assert.equal(exit.code, 0, pty.output())
  const out = pty.output()
  assert.match(out, /trusted this \.vajra\.json for this project/)
  assert.ok(out.includes(`token=[${SENTINEL}]`), 'passthrough applied after a yes')
  assert.doesNotMatch(out, /ignored \.vajra\.json/)
  assert.match(fx.run(['trust', '--list']).stdout, /^~\/code\/app/m)
})

test('on a terminal: no, and Enter alone, start with the looser keys dropped and say how to trust later; nothing is recorded', { skip: ptySkip }, async t => {
  for (const answer of ['n\r', '\r']) {
    const fx = fixture(t)
    fx.writePolicy(LOOSE)
    const pty = ptyRun(t, fx, [])
    await pty.ready
    await pty.waitFor(() => pty.output().includes(PROMPT), 'the consent question')
    pty.write(answer)
    const exit = await exitOf(pty)
    assert.equal(exit.code, 0, pty.output())
    const out = pty.output()
    assert.ok(out.includes('token=[]'), 'the sentinel does not reach the command')
    assert.ok(!out.includes(SENTINEL), 'the value is not printed anywhere')
    assert.match(out, /vajra: ignored \.vajra\.json network, env: looser than the built-in defaults; to review and apply them for this project run: vajra trust/)
    assert.match(fx.run(['trust', '--list']).stdout, /No project has a trusted/)
  }
})

test('on a terminal: a file with nothing looser starts with no question', { skip: ptySkip }, async t => {
  const fx = fixture(t)
  fx.writePolicy({ version: 1, env: { mode: 'filtered' } })
  const pty = ptyRun(t, fx, [])
  await pty.ready
  const exit = await exitOf(pty)
  assert.equal(exit.code, 0, pty.output())
  assert.ok(!pty.output().includes(PROMPT))
  assert.ok(pty.output().includes('token=[]'))
})
