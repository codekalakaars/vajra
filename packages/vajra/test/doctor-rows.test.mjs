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

const { renderChecklist, checkAgents, checkActivity, checkWrappers, probeRestrictedNetwork, probeCommandRecording, checkDashboardDir, checkShellAgents, checkUser, landlockFeatures } = doctor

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
  fakeScript(bin, 'codex', 'printf "fake-codex 4.5.6\\nsecond line ignored\\n"')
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
  assert.equal(byId['agents.codex'].status, 'ok')
  assert.match(byId['agents.codex'].text, /fake-codex 4\.5\.6/)
  assert.equal(byId['agents.codex'].data.stateExists, false)
  assert.match(byId['agents.codex'].text, /state .*missing/)
  assert.equal(byId['agents.antigravity'], undefined, 'there is no antigravity agent row')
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

// ------------------------------------------------------- command recording

test('command recording: a traced throwaway true that starts is ok', async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const found = await probeCommandRecording({
    env,
    bwrapPath: '/usr/bin/bwrap',
    run: ({ env: runEnv, timeoutMs }) => {
      assert.equal(runEnv.DISPLAY, undefined)
      assert.equal(runEnv.WAYLAND_DISPLAY, undefined)
      assert.match(runEnv.HOME, /vajra-doctor-/)
      assert.ok(timeoutMs > 0)
      return { status: 0, stdout: '', stderr: 'vajra: some status line\n', error: null }
    },
  })
  assert.equal(found.id, 'command-recording')
  assert.equal(found.status, 'ok')
  assert.match(found.text, /exec tracing.*works/)
  assert.equal(found.data.tracingAvailable, true)
  assert.match(found.data.probe, /--trace-exec/)
})

test('command recording: a tracer that cannot start is info (sessions run untraced), never a problem', async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const degraded = await probeCommandRecording({
    env,
    bwrapPath: '/usr/bin/bwrap',
    run: () => ({ status: 0, stdout: '', stderr: 'vajra: tracing could not start (seccomp refused); continuing without tracing\n', error: null }),
  })
  assert.equal(degraded.status, 'info')
  assert.match(degraded.text, /sessions will run without recording commands/)
  assert.match(degraded.detail, /tracing could not start/)
  assert.equal(degraded.data.tracingAvailable, false)

  const refused = await probeCommandRecording({
    env,
    bwrapPath: '/usr/bin/bwrap',
    run: () => ({ status: 125, stdout: '', stderr: 'vajra: refusing to start: the view cannot be built\n', error: null }),
  })
  assert.equal(refused.status, 'info')
  assert.match(refused.text, /sessions will run without recording commands/)
  assert.match(refused.detail, /refusing to start/)

  const timedOut = await probeCommandRecording({
    env,
    bwrapPath: '/usr/bin/bwrap',
    run: () => ({ status: null, stdout: '', stderr: '', error: 'the traced run did not finish within 30s' }),
  })
  assert.equal(timedOut.status, 'info')
  assert.match(timedOut.detail, /did not finish/)
})

test('command recording probe passes end to end on this machine', { skip: sandboxCapabilities().filesystem === 'enforced' ? false : 'cannot confine' }, async (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const found = await probeCommandRecording({ env, timeoutMs: 60_000 })
  assert.equal(found.status, 'ok', `${found.text} ${found.detail ?? ''}`)
})

// -------------------------------------------------------- dashboard directory

test('dashboard directory: missing and existing 0700 directories are ok when the socket path fits', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const missing = checkDashboardDir({ env, pid: 1234 })
  assert.equal(missing.id, 'dashboard-dir')
  assert.equal(missing.status, 'ok')
  assert.match(missing.text, /not present yet.*0700/)
  assert.equal(missing.data.exists, false)
  assert.equal(missing.data.fits, true)
  assert.ok(missing.data.socketPathBytes <= 100)
  const dir = join(root, 'state', 'vajra', 'control')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const present = checkDashboardDir({ env, pid: 1234 })
  assert.equal(present.status, 'ok')
  assert.match(present.text, /mode 0700/)
  assert.equal(present.data.mode, '700')
  assert.equal(present.data.symlink, false)
})

test('dashboard directory: a loose mode, a symbolic link, and another user\'s directory are problems with fixes', (t) => {
  const root = throwaway(t)
  const env = envFor(root)
  const dir = join(root, 'state', 'vajra', 'control')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  chmodSync(dir, 0o755)
  const loose = checkDashboardDir({ env, pid: 1234 })
  assert.equal(loose.status, 'problem')
  assert.match(loose.fix, new RegExp(`chmod 700 ${dir}`))

  chmodSync(dir, 0o700)
  const notOurs = checkDashboardDir({ env, pid: 1234, uid: process.getuid() + 1 })
  assert.equal(notOurs.status, 'problem')
  assert.match(notOurs.text, /not owned by this user/)
  assert.match(notOurs.fix, /XDG_STATE_HOME/)

  const target = join(root, 'elsewhere')
  mkdirSync(target, { recursive: true })
  rmSync(dir, { recursive: true, force: true })
  symlinkSync(target, dir)
  const linked = checkDashboardDir({ env, pid: 1234 })
  assert.equal(linked.status, 'problem')
  assert.match(linked.text, /symbolic link/)
  assert.match(linked.fix, /unlink/)
})

test('dashboard directory: a socket path over about 100 bytes is info with the shorten-XDG_STATE_HOME fix', (t) => {
  const root = throwaway(t)
  const longState = join(root, 'a-very-long-state-directory-name-for-the-socket-path', 'another-long-directory-name')
  const env = envFor(root, { XDG_STATE_HOME: longState })
  const found = checkDashboardDir({ env, pid: 1234 })
  assert.equal(found.status, 'info')
  assert.ok(found.data.socketPathBytes > 100, `${found.data.socketPathBytes} should exceed the limit`)
  assert.equal(found.data.fits, false)
  assert.match(found.text, /dashboard cannot control sessions/)
  assert.match(found.fix, /shorten XDG_STATE_HOME/)
  // An existing private directory at the same long path still reports its mode.
  const dir = join(longState, 'vajra', 'control')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const present = checkDashboardDir({ env, pid: 1234 })
  assert.equal(present.status, 'info')
  assert.equal(present.data.exists, true)
  assert.equal(present.data.mode, '700')
})

test('activity and dashboard rows: a state root that cannot be created is a problem with the fix, not ok', (t) => {
  const root = throwaway(t)
  const ro = join(root, 'ro')
  mkdirSync(ro, { mode: 0o555 })
  chmodSync(ro, 0o555)
  t.after(() => { try { chmodSync(ro, 0o755) } catch { /* the throwaway cleanup may run first */ } })
  const env = envFor(root, { XDG_STATE_HOME: join(ro, 'state') })
  const activity = checkActivity({ env, countSessions: () => 0 })
  assert.equal(activity.status, 'problem')
  assert.match(activity.text, /cannot be created/)
  assert.match(activity.fix, /XDG_STATE_HOME/)
  assert.equal(activity.data.creatable, false)
  const dashboard = checkDashboardDir({ env, pid: 1234 })
  assert.equal(dashboard.status, 'problem')
  assert.match(dashboard.text, /cannot be created/)
  assert.match(dashboard.fix, /XDG_STATE_HOME/)
  assert.equal(dashboard.data.creatable, false)
  // The /proc case that used to hang a session start: doctor must say so too.
  const procEnv = envFor(root, { XDG_STATE_HOME: '/proc/vajra-test-state' })
  const procActivity = checkActivity({ env: procEnv, countSessions: () => 0 })
  assert.equal(procActivity.status, 'problem')
  assert.match(procActivity.text, /cannot be created/)
})

// ---------------------------------------------------------------------- user

test('user row: root is a problem naming the fix, root with the opt-in is info, a normal user has no row', () => {
  const root = checkUser({ env: {}, uid: 0 })
  assert.equal(root.id, 'user')
  assert.equal(root.status, 'problem')
  assert.match(root.text, /root \(uid 0\)/)
  assert.match(root.fix, /normal user/)
  assert.match(root.fix, /VAJRA_ALLOW_ROOT=1/)
  const allowed = checkUser({ env: { VAJRA_ALLOW_ROOT: '1' }, uid: 0 })
  assert.equal(allowed.status, 'info')
  assert.match(allowed.text, /VAJRA_ALLOW_ROOT=1/)
  assert.equal(checkUser({ env: {}, uid: 1000 }), null)
  assert.equal(checkUser({ env: {}, uid: null }), null)
})

// ------------------------------------------------------------ shell agents

test('shell agents summary: the plain shell grants the installed agents, named the way a person types them', (t) => {
  const root = throwaway(t)
  const bin = join(root, 'bin')
  fakeScript(bin, 'claude', 'printf "fake\\n"')
  fakeScript(bin, 'codex', 'printf "fake\\n"')
  const env = envFor(root, { PATH: bin })
  const summary = checkShellAgents({ env, home: env.HOME, projectRoot: null })
  assert.equal(summary.id, 'agents.shell')
  assert.equal(summary.status, 'ok')
  assert.equal(summary.text, 'the plain `vajra` shell grants: claude, codex (not installed: opencode)')
  assert.deepEqual(summary.data.granted, ['claude', 'codex'])
  assert.deepEqual(summary.data.installed, ['claude', 'codex'])
  assert.deepEqual(summary.data.notInstalled, ['opencode'])
  assert.equal(summary.data.fallback, false)
})

test('shell agents summary: existing agent state counts as installed, and none detected falls back to granting all', (t) => {
  const root = throwaway(t)
  const env = envFor(root, { PATH: join(root, 'empty-bin') })
  mkdirSync(join(env.HOME, '.codex'), { recursive: true })
  const byState = checkShellAgents({ env, home: env.HOME, projectRoot: null })
  assert.equal(byState.status, 'ok')
  assert.equal(byState.text, 'the plain `vajra` shell grants: codex (not installed: claude, opencode)')

  const root2 = throwaway(t)
  const env2 = envFor(root2, { PATH: join(root2, 'empty-bin') })
  const none = checkShellAgents({ env: env2, home: env2.HOME, projectRoot: null })
  assert.equal(none.status, 'info')
  assert.equal(none.data.fallback, true)
  assert.deepEqual(none.data.installed, [])
  assert.deepEqual(none.data.granted, ['claude', 'opencode', 'codex'])
  assert.match(none.text, /none detected as installed, so all are granted/)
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
  for (const expected of ['kernel', 'landlock', 'sockets', 'bubblewrap', 'network', 'config', 'restricted-network', 'command-recording', 'activity', 'dashboard-dir', 'agents.claude', 'agents.opencode', 'agents.codex', 'agents.shell', 'wrappers']) {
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
  const recordingRow = report.rows.find(r => r.id === 'command-recording')
  assert.notEqual(recordingRow.status, 'problem', 'command recording degrades to info, never a problem')
  assert.equal(typeof recordingRow.data.tracingAvailable, 'boolean')
  assert.match(recordingRow.data.probe, /--trace-exec/)
  const dashboardRow = report.rows.find(r => r.id === 'dashboard-dir')
  assert.ok(['ok', 'info'].includes(dashboardRow.status), `dashboard row is ${dashboardRow.status}`)
  assert.equal(typeof dashboardRow.data.socketPathBytes, 'number')
  assert.equal(typeof dashboardRow.data.fits, 'boolean')
  const shellRow = report.rows.find(r => r.id === 'agents.shell')
  assert.match(shellRow.text, /^the plain `vajra` shell grants: /)
  assert.ok(Array.isArray(shellRow.data.granted))
  assert.ok(Array.isArray(shellRow.data.notInstalled))

  const both = spawnSync('node', [cli, 'doctor', '--json', '--fix'], { encoding: 'utf-8', env, timeout: 60_000 })
  assert.equal(both.status, 125)
  assert.match(both.stderr, /cannot be combined/)
  assert.equal(both.stdout, '')
})
