import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const doctor = await import(pathToFileURL(join(dist, 'cli', 'doctor.js')).href)
const wrappers = await import(pathToFileURL(join(dist, 'cli', 'wrappers.js')).href)
const { sandboxCapabilities } = await import('@codekalakaars/vajra-sandbox')

const { renderChecklist, checkAgents, checkActivity, checkWrappers, probeRestrictedNetwork, landlockFeatures } = doctor

function throwaway(t) {
  const root = mkdtempSync(join(tmpdir(), 'vajra-doctor-rows-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function envFor(root, extra = {}) {
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    PATH: process.env.PATH,
    DISPLAY: ':99',
    WAYLAND_DISPLAY: 'wayland-9',
    XAUTHORITY: join(root, 'xauth'),
    ...extra,
  }
}

function fakeScript(dir, name, body) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

function sessionDir(root, id) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ version: 1, id, pid: process.pid, startedAt: 1 }))
  return dir
}

// ------------------------------------------------------------- Landlock rows

test('landlock features above ABI 3 say which are used: TCP and ioctl are not, abstract-socket scoping is', () => {
  assert.deepEqual(landlockFeatures(undefined), [])
  const at4 = landlockFeatures(4)
  assert.deepEqual(at4.map(f => f.feature), ['tcp-port-rules'])
  assert.equal(at4[0].used, false)
  const at6 = Object.fromEntries(landlockFeatures(6).map(f => [f.feature, f.used]))
  assert.equal(at6['tcp-port-rules'], false)
  assert.equal(at6['device-ioctl'], false)
  assert.equal(at6['abstract-unix-socket-scoping'], true)
  assert.equal(at6['signal-scoping'], false)
  const at8 = Object.fromEntries(landlockFeatures(8).map(f => [f.feature, f.used]))
  assert.equal(at8['audit-log-control'], false)
  assert.equal(at8['pathname-unix-socket-scoping'], false)
})

test('the Sockets row explains itself: blocked at ABI 6 with the feature list, reachable below it', () => {
  const caps = abi => ({ platform: 'linux', filesystem: 'enforced', mechanism: 'landlock', details: `Landlock ABI ${abi}`, abi })
  const working = { path: '/usr/bin/bwrap', works: true, detail: 'ok', reason: null }
  const netns = { works: true, detail: 'works', reason: null }
  const at6 = renderChecklist(caps(6), '6.12.0', working, [], netns)
  const text6 = at6.lines.join('\n')
  assert.match(text6, /Sockets +host abstract unix sockets: blocked \(Landlock ABI 6\)/)
  assert.match(text6, /ABI 4 tcp-port-rules: not used/)
  assert.match(text6, /ABI 6 abstract-unix-socket-scoping: used/)
  const row6 = at6.rows.find(r => r.id === 'sockets')
  assert.equal(row6.data.features.find(f => f.feature === 'abstract-unix-socket-scoping').used, true)
  const at5 = renderChecklist(caps(5), '6.10.0', working, [], netns)
  assert.match(at5.lines.join('\n'), /reachable while the network is open/)
  assert.match(at5.lines.join('\n'), /ABI 5 device-ioctl: not used/)
})

// ------------------------------------------------------------------- agents

test('agents: a fake PATH reports versions with display variables removed, missing agents are info, state presence is named', (t) => {
  const root = throwaway(t)
  const bin = join(root, 'bin')
  fakeScript(bin, 'claude', 'printf "fake-claude 1.2.3 display=%s\\n" "${DISPLAY:-unset}"')
  fakeScript(bin, 'agy', 'printf "fake-agy 4.5.6\\nsecond line ignored\\n"')
  const env = envFor(root, { PATH: bin })
  mkdirSync(join(env.HOME, '.claude'), { recursive: true })
  const rows = checkAgents({ env })
  const byId = Object.fromEntries(rows.map(r => [r.id, r]))
  assert.equal(byId['agents.claude'].status, 'ok')
  assert.match(byId['agents.claude'].text, /fake-claude 1\.2\.3 display=unset/)
  assert.equal(byId['agents.claude'].data.stateExists, true)
  assert.equal(byId['agents.claude'].data.version, 'fake-claude 1.2.3 display=unset')
  assert.equal(byId['agents.opencode'].status, 'info')
  assert.match(byId['agents.opencode'].text, /not installed/)
  assert.equal(byId['agents.opencode'].data.installed, false)
  assert.equal(byId['agents.codex'].status, 'info')
  assert.equal(byId['agents.antigravity'].status, 'ok')
  assert.match(byId['agents.antigravity'].text, /fake-agy 4\.5\.6/)
  assert.equal(byId['agents.antigravity'].data.stateExists, false)
  assert.match(byId['agents.antigravity'].text, /state .*missing/)
})

test('agents: an installed agent whose --version fails is a problem with the fix, and its stderr is never shown', (t) => {
  const root = throwaway(t)
  const bin = join(root, 'bin')
  fakeScript(bin, 'codex', 'printf "secret-from-stderr\\n" >&2; exit 7')
  const env = envFor(root, { PATH: bin })
  const found = checkAgents({ env }).find(r => r.id === 'agents.codex')
  assert.equal(found.status, 'problem')
  assert.match(found.text, /--version failed/)
  assert.match(found.fix, /reinstall or update codex/)
  assert.doesNotMatch(`${found.text} ${found.detail ?? ''} ${found.fix ?? ''}`, /secret-from-stderr/)
  assert.doesNotMatch(found.detail ?? '', /\n\s+at /)
})

test('agents: a hung --version times out as a problem instead of hanging doctor', (t) => {
  const root = throwaway(t)
  const bin = join(root, 'bin')
  fakeScript(bin, 'opencode', 'while :; do :; done')
  const env = envFor(root, { PATH: bin })
  const found = checkAgents({ env, timeoutMs: 400 }).find(r => r.id === 'agents.opencode')
  assert.equal(found.status, 'problem')
  assert.match(found.detail, /did not answer --version/)
})

// ----------------------------------------------------------------- activity

test('activity: missing is ok and will be created 0700; an existing 0700 directory counts its sessions', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const missing = checkActivity({ env })
  assert.equal(missing.status, 'ok')
  assert.match(missing.text, /not present yet.*0700/)
  assert.equal(missing.data.sessions, 0)
  const dir = join(root, 'state', 'vajra', 'activity')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  sessionDir(dir, '20261211-010203-abcd')
  sessionDir(dir, '20261211-010204-ef01')
  const present = checkActivity({ env })
  assert.equal(present.status, 'ok')
  assert.match(present.text, /mode 0700/)
  assert.equal(present.data.sessions, 2)
  assert.equal(present.data.mode, '700')
})

test('activity: a permissive mode is a problem naming the exact chmod; a symbolic link is refused, not followed', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const dir = join(root, 'state', 'vajra', 'activity')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  chmodSync(dir, 0o755)
  const loose = checkActivity({ env })
  assert.equal(loose.status, 'problem')
  assert.match(loose.fix, new RegExp(`chmod 700 ${dir}`))
  // A symlink to a filled tree: the count behind it must not be taken.
  const target = join(root, 'elsewhere')
  mkdirSync(target, { recursive: true })
  sessionDir(target, '20261211-010203-abcd')
  rmSync(dir, { recursive: true, force: true })
  symlinkSync(target, dir)
  const linked = checkActivity({ env })
  assert.equal(linked.status, 'problem')
  assert.match(linked.text, /symbolic link/)
  assert.equal(linked.data.sessions, 0)
  assert.match(linked.fix, /unlink/)
})

// ----------------------------------------------------------------- wrappers

function writeWrapper(root, env, { agent = 'claude', marker = true, probeBody = null } = {}) {
  const defs = wrappers.WRAPPER_AGENTS
  const def = defs.find(d => d.id === agent)
  const dir = wrappers.defaultWrappersDir(env)
  const targetDir = join(dir, def.id)
  mkdirSync(targetDir, { recursive: true })
  const target = join(targetDir, def.exeName)
  // The embedded launcher path must exist, exactly as `wrappers check` requires.
  const launcher = [process.execPath]
  const realBinary = fakeScript(join(root, 'realbin'), def.binaryName, probeBody ?? 'printf "real %s\\n" "$1"')
  const content = marker
    ? wrappers.wrapperScriptContent(launcher, def, realBinary)
    : '#!/bin/sh\necho not a wrapper\n'
  writeFileSync(target, content)
  chmodSync(target, 0o755)
  return { dir, target, realBinary, launcher }
}

test('wrappers: none installed is one informational row saying how to install them', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const rows = checkWrappers({ env })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'info')
  assert.equal(rows[0].id, 'wrappers')
  assert.match(rows[0].text, /none in/)
  assert.match(rows[0].fix, /vajra wrappers install/)
})

test('wrappers: an installed wrapper is verified like `wrappers check` — matching --version ok, differing stdout a problem', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const { target, realBinary, launcher } = writeWrapper(root, env)
  const matching = checkWrappers({
    env,
    expectedLauncher: launcher,
    runVersion: path => ({ status: 0, stdout: Buffer.from('same version\n'), error: null }),
  })
  assert.equal(matching.length, 1)
  assert.equal(matching[0].status, 'ok')
  assert.match(matching[0].text, /--version matches/)
  assert.equal(matching[0].data.path, target)
  assert.equal(matching[0].data.realBinary, realBinary)
  const differing = checkWrappers({
    env,
    expectedLauncher: launcher,
    runVersion: path => ({ status: 0, stdout: Buffer.from(path === target ? 'wrapper says other\n' : 'same version\n'), error: null }),
  })
  assert.equal(differing[0].status, 'problem')
  assert.match(differing[0].detail, /differs/)
  assert.match(differing[0].fix, /vajra wrappers install/)
})

test('wrappers: a file without the marker, and a wrapper embedding another build\'s launcher, are problems', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  writeWrapper(root, env, { marker: false })
  const noMarker = checkWrappers({ env, expectedLauncher: [process.execPath] })
  assert.equal(noMarker[0].status, 'problem')
  assert.match(`${noMarker[0].text} ${noMarker[0].detail ?? ''}`, /marker/)
  const env2 = envFor(join(root, 'second'))
  writeWrapper(root, env2)
  const wrongLauncher = checkWrappers({ env: env2, expectedLauncher: ['/some/other/vajra'] })
  assert.equal(wrongLauncher[0].status, 'problem')
  assert.match(`${wrongLauncher[0].text} ${wrongLauncher[0].detail ?? ''}`, /not this build's launcher/)
})

// ---------------------------------------------------------- restricted probe

test('restricted probe passes end to end on this machine', { skip: sandboxCapabilities().filesystem === 'enforced' ? false : 'cannot confine' }, async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const found = await probeRestrictedNetwork({ env, timeoutMs: 60_000 })
  assert.equal(found.status, 'ok', `${found.text} ${found.detail ?? ''}`)
  assert.match(found.text, /restricted run of true: works/)
})

test('restricted probe: a failing namespace probe is a clear problem with the bubblewrap fix, no stack trace', async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const found = await probeRestrictedNetwork({
    env,
    bwrapPath: '/usr/bin/bwrap',
    probeNamespace: () => ({ works: false, detail: 'cannot create a network namespace: bwrap: setting up uid map: Permission denied', reason: 'denied' }),
  })
  assert.equal(found.status, 'problem')
  assert.match(found.detail, /Permission denied/)
  assert.match(found.fix, /vajra doctor --fix/)
  assert.doesNotMatch(`${found.detail}\n${found.fix}`, /\n\s+at /)
})

test('restricted probe: a too-long runtime path makes the proxy start fail clearly', async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  // A private directory whose name alone pushes the socket path past the
  // ~108-byte Unix limit, so the real proxy bind must refuse it.
  let base = root
  while (Buffer.byteLength(join(base, 'vajra-net-XXXXXX', 'egress.sock')) <= 108) base = join(base, 'a-very-long-directory-name-for-the-socket-path')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  chmodSync(base, 0o700)
  const found = await probeRestrictedNetwork({
    env,
    bwrapPath: '/usr/bin/bwrap',
    netns: { works: true, detail: 'works', reason: null },
    runtimeBase: base,
  })
  assert.equal(found.status, 'problem')
  assert.match(found.detail, /egress proxy could not start/)
  assert.match(found.fix, /shorten the runtime path/)
})

test('restricted probe: a failing restricted run names its cause on one line and the reproduce command', async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const found = await probeRestrictedNetwork({
    env,
    bwrapPath: '/usr/bin/bwrap',
    netns: { works: true, detail: 'works', reason: null },
    startProxySession: async () => ({ close: async () => {} }),
    run: ({ env: runEnv }) => {
      assert.equal(runEnv.DISPLAY, undefined)
      assert.equal(runEnv.WAYLAND_DISPLAY, undefined)
      assert.match(runEnv.HOME, /vajra-doctor-/)
      return {
        status: 125,
        stdout: '',
        stderr: 'vajra: refusing restricted networking: the egress proxy could not start: bind failed\n    at somewhere (file.js:1:1)\n',
        error: null,
      }
    },
  })
  assert.equal(found.status, 'problem')
  assert.match(found.detail, /egress proxy could not start/)
  assert.doesNotMatch(found.detail, /at somewhere/)
  assert.match(found.fix, /vajra run --network restricted -- true/)
})

// -------------------------------------------------------------- render + json

test('renderChecklist: info extra rows never block ready; a problem extra row does, with its fix shown', () => {
  const caps = { platform: 'linux', filesystem: 'enforced', mechanism: 'landlock', details: 'Landlock ABI 4', abi: 4 }
  const working = { path: '/usr/bin/bwrap', works: true, detail: 'ok', reason: null }
  const netns = { works: true, detail: 'works', reason: null }
  const info = { id: 'agents.codex', name: 'codex', status: 'info', text: 'not installed', detail: null, fix: 'install codex if you use it', data: {} }
  const withInfo = renderChecklist(caps, '6.8.0', working, [], netns, false, undefined, { rows: [info] })
  assert.equal(withInfo.ready, true)
  assert.match(withInfo.lines.join('\n'), /ℹ +codex +not installed/)
  const problem = { id: 'restricted-network', name: 'Restricted', status: 'problem', text: 'restricted run of true: failed', detail: 'the relay could not bind', fix: 'reproduce with vajra run', data: {} }
  const withProblem = renderChecklist(caps, '6.8.0', working, [], netns, false, undefined, { rows: [info, problem] })
  assert.equal(withProblem.ready, false)
  const text = withProblem.lines.join('\n')
  assert.match(text, /✘ +Restricted +restricted run of true: failed/)
  assert.match(text, /the relay could not bind/)
  assert.match(text, /Fix: reproduce with vajra run/)
})

test('`vajra doctor --json` prints the documented stable shape with a throwaway HOME, and --fix with --json is a usage error', (t) => {
  const root = throwaway(t)
  const bin = join(root, 'bin')
  fakeScript(bin, 'claude', 'printf "fake-claude 9.9.9\\n"')
  const env = envFor(root, { PATH: `${bin}:${process.env.PATH}` })
  const result = spawnSync('node', [cli, 'doctor', '--json'], { encoding: 'utf-8', env, timeout: 180_000 })
  const report = JSON.parse(result.stdout)
  assert.equal(typeof report.ready, 'boolean')
  assert.equal(typeof report.enforced, 'boolean')
  assert.equal(typeof report.kernel, 'string')
  assert.equal(result.status, report.ready ? 0 : 1)
  assert.ok(Array.isArray(report.rows) && Array.isArray(report.problems))
  const ids = report.rows.map(r => r.id)
  for (const expected of ['kernel', 'landlock', 'sockets', 'bubblewrap', 'network', 'config', 'restricted-network', 'activity', 'agents.claude', 'agents.opencode', 'agents.codex', 'agents.antigravity', 'wrappers']) {
    assert.ok(ids.includes(expected), `${expected} is a row`)
  }
  for (const item of report.rows) {
    assert.equal(typeof item.id, 'string')
    assert.equal(typeof item.name, 'string')
    assert.ok(['ok', 'problem', 'info'].includes(item.status))
    assert.equal(typeof item.text, 'string')
    assert.ok(item.detail === null || typeof item.detail === 'string')
    assert.ok(item.fix === null || typeof item.fix === 'string')
    assert.equal(typeof item.data, 'object')
    assert.doesNotMatch(item.text, /\n/)
  }
  const claudeRow = report.rows.find(r => r.id === 'agents.claude')
  assert.equal(claudeRow.status, 'ok')
  assert.match(claudeRow.data.version, /fake-claude 9\.9\.9/)
  const wrapperRow = report.rows.find(r => r.id === 'wrappers')
  assert.equal(wrapperRow.status, 'info')
  assert.match(wrapperRow.fix, /vajra wrappers install/)
  const socketsRow = report.rows.find(r => r.id === 'sockets')
  assert.ok(Array.isArray(socketsRow.data.features))

  const both = spawnSync('node', [cli, 'doctor', '--json', '--fix'], { encoding: 'utf-8', env, timeout: 60_000 })
  assert.equal(both.status, 125)
  assert.match(both.stderr, /cannot be combined/)
  assert.equal(both.stdout, '')
})
