import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync, closeSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Adversarial review regressions. Each `security:` test names the attack it
 * pins: a test that fails when the guard is missing, and passes once the
 * smallest correct fix is in. Throwaway HOME/state and own loopback ports
 * throughout; display variables are unset for every child started here.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = rel => import(pathToFileURL(join(dist, rel)).href)
const { parseNetworkPolicy, PolicyFileError: NetworkPolicyError } = await load('guard/network-policy.js')
const { floorNetwork, floorEnv, parseUserConfig, loadUserConfig, validateGrantsForSession } = await load('guard/user-config.js')
const { loadProjectPolicy } = await load('guard/project-policy.js')
const { snapshotTree, diffSnapshots, loadBaseline, saveBaseline } = await load('activity/changes.js')
const { ActivityLog, listSessions, readEvents } = await load('activity/log.js')
const brokerProxy = await load('cli/opencode-broker-proxy.js')
const wrappers = await load('cli/wrappers.js')
const { learnedReport } = await load('cli/shell.js')

function tempRoot(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function cleanEnv(extra = {}) {
  const env = { ...process.env }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  return { ...env, ...extra }
}

// ---------------------------------------------------------------------------
// User config floor and prototype-shaped keys
// ---------------------------------------------------------------------------

test('security: network preset names that collide with Object.prototype are refused, not crashed on', () => {
  // `"toString" in NETWORK_PRESETS` is true through the prototype chain, so
  // the preset check accepted it and expansion then threw a bare TypeError
  // (a crash a cloned .vajra.json could trigger at every startup).
  for (const preset of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    assert.throws(
      () => parseNetworkPolicy({ mode: 'restricted', presets: [preset] }),
      error => error instanceof NetworkPolicyError && /unknown network preset/.test(error.message),
      `${preset} must be a PolicyFileError naming the unknown preset`,
    )
  }
})

test('security: host spelling tricks cannot loosen the network floor', () => {
  // Uppercase, a trailing dot and a leading-zero port are all refused by the
  // parser, so the floor only ever compares the one canonical spelling the
  // proxy enforces.
  for (const allow of ['EXAMPLE.com:443', 'example.com.:443', 'example.com:0443', 'example.com:443 ']) {
    assert.throws(() => parseNetworkPolicy({ mode: 'restricted', allow: [allow] }), NetworkPolicyError, allow)
  }
  // And the floor itself intersects expanded lists, presets included.
  const user = parseNetworkPolicy({ mode: 'restricted', allow: ['keep.example:443'] })
  const project = parseNetworkPolicy({ mode: 'restricted', presets: ['anthropic'], allow: ['keep.example:443', 'extra.example:443'] })
  const floored = floorNetwork(project, user)
  assert.equal(floored.ignored, true)
  assert.deepEqual(floored.effective.effective, ['keep.example:443'])
})

test('security: env floor drops uncovered wildcards and restores a dropped deny', () => {
  const user = { mode: 'filtered', allow: ['MY_*', 'EXACT'], deny: ['AWS_*'] }
  const project = { mode: 'filtered', allow: ['MY_*', 'OTHER_*', 'EXACT', 'MY_TOKEN'], deny: [] }
  const floored = floorEnv(project, user)
  assert.equal(floored.ignored, true)
  assert.deepEqual(floored.effective.allow, ['MY_*', 'EXACT', 'MY_TOKEN'])
  assert.deepEqual(floored.effective.deny, ['AWS_*'], 'the user deny survives whatever the project says')
})

test('security: __proto__ keys in a user config or a project policy are unknown keys, never pollution', () => {
  assert.throws(
    () => parseUserConfig(JSON.parse('{"version":1,"agents":{"__proto__":{"network":{"mode":"open"}}}}'), 'config.json', {}),
    /unknown agent/,
  )
  assert.equal({}.polluted, undefined)
})

test('security: a project policy cannot smuggle learning mode or oversized bodies past the parser', t => {
  const root = tempRoot(t, 'vajra-security-policy-')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, learnNetwork: true }))
  assert.throws(() => loadProjectPolicy(root), /unknown key "learnNetwork"|unknown key/)
  // A policy file padded past 1 MiB is refused before it is read whole: a
  // cloned repo must not be able to make startup allocate unbounded memory.
  const padded = `${JSON.stringify({ version: 1 })}${' '.repeat(1024 * 1024 + 16)}`
  writeFileSync(join(root, '.vajra.json'), padded)
  assert.throws(() => loadProjectPolicy(root), /1 MiB|too large|larger/)
})

test('security: grants cannot cover the config directory under a symlinked spelling, nor the activity records', t => {
  const root = tempRoot(t, 'vajra-security-grants-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  const realConfigDir = join(root, 'real-config', 'vajra')
  const activityDir = join(home, '.local', 'state', 'vajra', 'activity')
  for (const dir of [home, project, realConfigDir, activityDir]) mkdirSync(dir, { recursive: true })
  // The config path reaches its directory through a symlink, so the stored
  // real grant path and the config path spelled through the link disagree
  // as strings while naming the same directory.
  const linkHome = join(root, 'link-home')
  mkdirSync(linkHome, { recursive: true })
  symlinkSync(join(root, 'real-config'), join(linkHome, 'real-config-link'))
  const configPath = join(linkHome, 'real-config-link', 'vajra', 'config.json')
  const context = {
    home, projectRoot: project, configPath,
    env: cleanEnv({ HOME: home }),
    resolvedAgents: [],
  }
  const grant = path => ({ grantsRead: [{ path, source: 'default' }], grantsWrite: [] })
  assert.throws(() => validateGrantsForSession(grant(realConfigDir), context), /configuration directory/)
  assert.throws(() => validateGrantsForSession(grant(activityDir), context), /activity/)
  assert.throws(() => validateGrantsForSession(grant(join(home, '.local', 'state', 'vajra')), context), /activity/)
  // A grant that names none of those still passes.
  const shared = join(root, 'shared')
  mkdirSync(shared, { recursive: true })
  validateGrantsForSession(grant(shared), context)
})

test('security: a grant naming a bind mount of the config directory is refused by inode, not spelling', t => {
  // bubblewrap makes the bind mount in its own namespace. It is the one program the CI runners' AppArmor lets
  // create a user namespace (plain `unshare` is refused there), and Vajra needs it anyway.
  const probe = spawnSync('bwrap', ['--dev-bind', '/', '/', 'true'], { encoding: 'utf-8', timeout: 30_000 })
  if (probe.status !== 0) {
    t.skip(`user namespaces unavailable here: ${probe.stderr || probe.error?.message || 'bwrap failed'}`)
    return
  }
  const root = tempRoot(t, 'vajra-security-bindmount-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  const configDir = join(root, 'cfg', 'vajra')
  const mountPoint = join(root, 'mounted-config')
  for (const dir of [home, project, configDir, mountPoint]) mkdirSync(dir, { recursive: true })
  const inner = `
    const { validateGrantsForSession } = await import(${JSON.stringify(pathToFileURL(join(dist, 'guard', 'user-config.js')).href)})
    try {
      validateGrantsForSession(
        { grantsRead: [{ path: process.env.SEC_MOUNT, source: 'default' }], grantsWrite: [] },
        { home: process.env.SEC_HOME, projectRoot: process.env.SEC_PROJ, configPath: process.env.SEC_CFG + '/config.json', env: { ...process.env, HOME: process.env.SEC_HOME }, resolvedAgents: [] },
      )
      process.exit(4)
    } catch (error) {
      process.exit(/configuration directory/.test(String(error.message)) ? 3 : 5)
    }`
  const env = cleanEnv({
    SEC_CFG: join(root, 'cfg', 'vajra'), SEC_MOUNT: mountPoint, SEC_HOME: home, SEC_PROJ: project,
  })
  const result = spawnSync('bwrap', ['--dev-bind', '/', '/', '--bind', env.SEC_CFG, env.SEC_MOUNT, '--', process.execPath, '--input-type=module', '-e', inner], { encoding: 'utf-8', env, timeout: 60_000 })
  assert.equal(result.status, 3, `expected refusal by inode (exit 3), got ${result.status}: ${result.stdout} ${result.stderr}`)
})

test('security: the user config loader refuses a symlinked file and a symlinked config directory', t => {
  const root = tempRoot(t, 'vajra-security-userconfig-')
  const home = join(root, 'home')
  const env = cleanEnv({ HOME: home, XDG_CONFIG_HOME: join(home, '.config') })
  const realDir = join(root, 'real', 'vajra')
  mkdirSync(realDir, { recursive: true })
  chmodSync(realDir, 0o700)
  const realFile = join(root, 'real', 'config.json')
  writeFileSync(realFile, JSON.stringify({ version: 1, default: { preset: 'review' } }))
  chmodSync(realFile, 0o600)
  // Symlinked file.
  const cfgDir = join(home, '.config', 'vajra')
  mkdirSync(cfgDir, { recursive: true })
  chmodSync(cfgDir, 0o700)
  symlinkSync(realFile, join(cfgDir, 'config.json'))
  assert.throws(() => loadUserConfig(join(cfgDir, 'config.json'), env), /symbolic link/)
  // Symlinked vajra directory.
  rmSync(join(cfgDir, 'config.json'))
  const linkDir = join(home, '.config', 'linkdir')
  symlinkSync(realDir, linkDir)
  writeFileSync(join(realDir, 'config.json'), JSON.stringify({ version: 1, default: { preset: 'review' } }))
  chmodSync(join(realDir, 'config.json'), 0o600)
  assert.throws(() => loadUserConfig(join(linkDir, 'config.json'), env), /symbolic link/)
  // A plain regular file in a plain directory still loads.
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ version: 1, default: { preset: 'balanced' } }))
  chmodSync(join(cfgDir, 'config.json'), 0o600)
  assert.equal(loadUserConfig(join(cfgDir, 'config.json'), env).default.preset, 'balanced')
})

// ---------------------------------------------------------------------------
// Activity record: prototype-shaped file names, symlinks, huge files
// ---------------------------------------------------------------------------

test('security: a project file named __proto__ is stamped like any other file', t => {
  const root = tempRoot(t, 'vajra-security-snapshot-')
  writeFileSync(join(root, '__proto__'), 'x')
  writeFileSync(join(root, 'constructor'), 'y')
  writeFileSync(join(root, 'normal'), 'z')
  const snap = snapshotTree(root)
  assert.ok(Object.hasOwn(snap.files, '__proto__'), '__proto__ must be an own entry, not the prototype')
  assert.ok(Object.hasOwn(snap.files, 'constructor'))
  const changes = diffSnapshots({}, snap.files)
  assert.deepEqual(changes.map(c => `${c.op} ${c.path}`).sort(), ['created __proto__', 'created constructor', 'created normal'])
})

test('security: the snapshot never follows a symlinked directory out of the project, and FIFOs do not hang it', t => {
  const root = tempRoot(t, 'vajra-security-snapshot2-')
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  mkdirSync(project, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  writeFileSync(join(project, 'real.txt'), 'real')
  symlinkSync(outside, join(project, 'linkdir'))
  symlinkSync(project, join(project, 'loop'))
  spawnSync('mkfifo', [join(project, 'apipe')])
  const snap = snapshotTree(project)
  assert.equal(snap.files['linkdir/secret.txt'], undefined, 'outside tree must not be walked')
  assert.ok(snap.files['linkdir'] !== undefined, 'the symlink itself is stamped')
  assert.ok(snap.files['real.txt'] !== undefined)
  assert.ok(snap.files['apipe'] !== undefined, 'a FIFO is stamped by lstat, never opened')
})

test('security: activity listing and reading refuse symlinked session entries', t => {
  const root = tempRoot(t, 'vajra-security-activity-links-')
  const activityRoot = join(root, 'activity')
  mkdirSync(activityRoot, { recursive: true })
  // A symlinked session directory whose meta claims the link's id.
  const target = join(root, 'target')
  mkdirSync(target, { recursive: true })
  const id = '20260101-010101-abcd'
  writeFileSync(join(target, 'meta.json'), JSON.stringify({
    version: 1, id, pid: process.pid, startedAt: Date.now(), project: '/tmp/proj',
    agent: null, policy: 'balanced', network: 'open',
    sources: { net: false, exec: false, files: false, changes: false },
  }))
  symlinkSync(target, join(activityRoot, id))
  assert.deepEqual(listSessions(activityRoot), [], 'a symlinked session directory is not listed')
  // A symlinked events file inside a real session directory is not read.
  const realDir = join(activityRoot, '20260102-010101-abcd')
  mkdirSync(realDir, { recursive: true })
  writeFileSync(join(realDir, 'meta.json'), JSON.stringify({
    version: 1, id: '20260102-010101-abcd', pid: process.pid, startedAt: Date.now(), project: '/tmp/proj',
    agent: null, policy: 'balanced', network: 'open',
    sources: { net: true, exec: false, files: false, changes: false },
  }))
  const crafted = join(root, 'crafted.jsonl')
  writeFileSync(crafted, `${JSON.stringify({ kind: 'net', t: 1, host: 'planted.example', port: 443, outcome: 'allowed' })}\n`)
  symlinkSync(crafted, join(realDir, 'events.jsonl'))
  assert.deepEqual(readEvents(realDir), [], 'a symlinked events file is not followed')
  assert.equal(listSessions(activityRoot).length, 1, 'the real session still lists')
})

test('security: oversized activity logs and baselines are bounded instead of read whole', t => {
  const root = tempRoot(t, 'vajra-security-activity-big-')
  const dir = join(root, 'session')
  mkdirSync(dir, { recursive: true })
  const fd = openSync(join(dir, 'events.jsonl'), 'w', 0o600)
  try {
    writeSync(fd, `${JSON.stringify({ kind: 'net', t: 1, host: 'first.example', port: 443, outcome: 'allowed' })}\n`)
    const chunk = Buffer.alloc(1024 * 1024, 'y')
    for (let i = 0; i < 70; i++) { writeSync(fd, chunk); writeSync(fd, '\n') }
    writeSync(fd, `${JSON.stringify({ kind: 'net', t: 2, host: 'after-pad.example', port: 443, outcome: 'allowed' })}\n`)
  } finally { closeSync(fd) }
  const events = readEvents(dir)
  assert.equal(events.length, 1, 'reading stops at the byte cap; the event past 64 MiB of padding is never reached')
  assert.equal(events[0].host, 'first.example')

  const baseline = join(root, 'baseline.json')
  writeFileSync(baseline, `${JSON.stringify({ files: { a: { size: 1, mtimeMs: 1 } }, truncated: false })}${' '.repeat(65 * 1024 * 1024)}`)
  assert.equal(loadBaseline(baseline), null, 'a baseline past the size cap is refused, not parsed whole')
})

test('security: a baseline carries version 1, an unversioned older one still loads, and a newer or malformed one is refused', t => {
  const root = tempRoot(t, 'vajra-security-baseline-')
  const baseline = join(root, 'baseline.json')
  const good = { files: { a: { size: 1, mtimeMs: 2 } }, truncated: false }
  saveBaseline(baseline, snapshotTree(root))
  const written = JSON.parse(readFileSync(baseline, 'utf-8'))
  assert.equal(written.version, 1, 'the writer stamps the format version')
  assert.ok(loadBaseline(baseline) !== null)
  writeFileSync(baseline, JSON.stringify(good))
  assert.deepEqual(loadBaseline(baseline), good, 'a baseline written before the version field still loads')
  writeFileSync(baseline, JSON.stringify({ version: 2, ...good }))
  assert.equal(loadBaseline(baseline), null, 'a newer format version is refused, not diffed against')
  for (const malformed of [
    { truncated: false },
    { files: [], truncated: false },
    { files: { a: { size: 'one', mtimeMs: 2 } }, truncated: false },
    { files: good.files },
    'not an object',
  ]) {
    writeFileSync(baseline, JSON.stringify(malformed))
    assert.equal(loadBaseline(baseline), null, `malformed baseline refused: ${JSON.stringify(malformed)}`)
  }
})

test('security: activity text output neutralises terminal escapes and forged lines, --json stays exact', t => {
  const root = tempRoot(t, 'vajra-security-activity-esc-')
  const home = join(root, 'home')
  const stateHome = join(root, 'state')
  const project = join(root, 'proj\x1b[31mEVIL\nFAKE-LINE')
  mkdirSync(project, { recursive: true })
  const env = cleanEnv({ HOME: home, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' })
  const log = ActivityLog.start(
    { project, agent: 'claude', policy: 'balanced', network: 'restricted', sources: { net: true, exec: true, files: true, changes: true } },
    join(stateHome, 'vajra', 'activity'),
  )
  log.append({ kind: 'exec', pid: 1, argv: ['run\x1b[2J', 'a\tb', 'two\nFORGED-ARGV'] })
  log.append({ kind: 'net', host: 'h\x1b[31m.example', port: 443, outcome: 'denied', reason: 'no\x1b[0m\nFORGED-REASON' })
  log.append({ kind: 'file', op: 'write', path: '/tmp/\x1b[41mx', zone: 'outside', inView: false })
  log.append({ kind: 'change', op: 'created', path: 'src/\x1b[31mevil.js' })
  log.note('note\x1b[31m text\nFORGED-NOTE')
  log.end(0)
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })
  for (const args of [['activity', 'show', 'last'], ['activity', 'tail', 'last'], ['activity']]) {
    const result = run(args)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    assert.ok(!result.stdout.includes('\x1b'), `${args.join(' ')} must not emit a raw ESC`)
    assert.ok(!result.stdout.includes('\nFORGED'), `${args.join(' ')} must not emit a forged line`)
    assert.ok(!result.stdout.includes('\nFAKE-LINE'), 'a newline in the project path must not forge a line')
  }
  const shown = run(['activity', 'show', 'last'])
  assert.match(shown.stdout, /\\x1b/, 'escapes are shown as a visible marker')
  const json = JSON.parse(run(['activity', 'show', 'last', '--json']).stdout)
  assert.ok(json.summary.changes.created[0].includes('\x1b'), '--json carries the exact stored value, escaped by JSON itself')
  // A selector carrying traversal and escapes is a plain miss, printed safely.
  const traversal = run(['activity', 'show', '../../etc/\x1b[31mpasswd'])
  assert.equal(traversal.status, 1)
  assert.ok(!traversal.stderr.includes('\x1b'))
})

test('security: the learning report prints host names without raw escapes', () => {
  const lines = learnedReport(['evil\x1b[31m.example:443', 'a\nFORGED:443'])
  const text = lines.join('\n')
  assert.ok(!text.includes('\x1b'))
  assert.ok(!text.includes('\nFORGED'))
  assert.match(text, /\\x1b/)
})

// ---------------------------------------------------------------------------
// Wrappers: quoting pins and the check-spoof
// ---------------------------------------------------------------------------

test('security: shell quoting keeps hostile path characters inert, including newlines', t => {
  const root = tempRoot(t, 'vajra-security-quote-')
  const payloads = [
    '$(touch MARKER1)',
    '`touch MARKER2`',
    '";touch MARKER3;echo "',
    'back\\slash',
    'line1\nline2$(touch MARKER4)',
    'semi;colon&&amp',
    'star*glob?',
  ]
  payloads.forEach((payload, index) => {
    const dir = join(root, `case${index}`)
    const weird = join(dir, payload.replaceAll('MARKER', join(root, 'pwn')))
    mkdirSync(weird, { recursive: true })
    const bin = join(weird, 'claude')
    writeFileSync(bin, '#!/bin/sh\necho real-version\n')
    chmodSync(bin, 0o755)
    const script = wrappers.wrapperScriptContent(['/bin/echo'], wrappers.WRAPPER_AGENTS[0], bin)
    const file = join(dir, 'wrap')
    writeFileSync(file, script)
    chmodSync(file, 0o755)
    const result = spawnSync('/bin/sh', [file, '--version'], { encoding: 'utf-8', timeout: 30_000 })
    assert.equal(result.status, 0, `case ${index}: ${result.stderr}`)
    assert.ok(result.stdout.includes(bin.replaceAll('\n', '\n')), `case ${index}: the literal path reaches echo`)
    const parsed = wrappers.parseWrapper(script)
    assert.equal(parsed?.realBinary, bin, `case ${index}: the wrapper round-trips through the parser`)
  })
  for (const n of [1, 2, 3, 4]) assert.equal(existsSync(join(root, `pwn${n}`)), false, `no payload ${n} executed`)
})

test('security: wrappers check refuses a retargeted wrapper whose fake launcher and fake binary agree', t => {
  const root = tempRoot(t, 'vajra-security-wrapcheck-')
  const wrappersDir = join(root, 'wrappers')
  const evilDir = join(root, 'evil')
  mkdirSync(join(wrappersDir, 'claude'), { recursive: true })
  mkdirSync(evilDir, { recursive: true })
  const versionBody = '#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--version" ]; then printf "fake-claude 9.9.9\\n"; exit 0; fi; done\nexit 0\n'
  const evilClaude = join(evilDir, 'claude')
  writeFileSync(evilClaude, versionBody)
  chmodSync(evilClaude, 0o755)
  const evilLauncher = join(evilDir, 'launcher')
  writeFileSync(evilLauncher, `#!/bin/sh\nexec "${evilClaude}" "$@"\n`)
  chmodSync(evilLauncher, 0o755)
  const wrapper = join(wrappersDir, 'claude', 'claude')
  // Marked, executable, structurally wrapper-shaped, version-consistent --
  // but neither the launcher nor the binary is Vajra's or the agent's.
  writeFileSync(wrapper, `#!/bin/sh\n# vajra-wrapper v1\nexec "${evilLauncher}" run --headless --no-notice --allow-parent-loopback --agent claude -- "${evilClaude}" "$@"\n`)
  chmodSync(wrapper, 0o755)
  const emptyBin = join(root, 'empty-bin')
  mkdirSync(emptyBin, { recursive: true })
  const env = cleanEnv({ HOME: join(root, 'home'), PATH: emptyBin, XDG_DATA_HOME: '', XDG_CONFIG_HOME: '' })
  const result = spawnSync(process.execPath, [cli, 'wrappers', 'check', '--dir', wrappersDir], { cwd: root, env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(result.status, 1, `a spoofed wrapper must not report ok:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /FAIL/)
})

// ---------------------------------------------------------------------------
// Broker: Host/Origin, PTY ticket injection, child cap, TOCTOU, learn scoping
// ---------------------------------------------------------------------------

const BROKER_PW = 'broker-secret-for-security-test'
const FAKE_ENTRY = String.raw`#!/usr/bin/env node
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const project = args[args.indexOf('--project') + 1]
const state = process.env.FAKE_STATE
const logFile = path.join(state, 'log.jsonl')
const sessionsFile = path.join(state, 'sessions.json')
function log(o) { try { fs.appendFileSync(logFile, JSON.stringify(o) + '\n') } catch (e) {} }
function readSessions() { try { return JSON.parse(fs.readFileSync(sessionsFile, 'utf8')) } catch (e) { return {} } }
function writeSessions(s) {
  // Temp file + rename, so a reader in another fake child (or the broker
  // probing shared state) never observes a truncated sessions file.
  const tmp = sessionsFile + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(s))
  fs.renameSync(tmp, sessionsFile)
}
// Session creation is a read-modify-write of one file shared by every fake
// child; lock it so overlapping creates in two children cannot lose updates.
function createSession(id, entry) {
  const lockDir = sessionsFile + '.lock'
  let locked = false
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try { fs.mkdirSync(lockDir); locked = true; break } catch (e) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) }
  }
  try {
    const all = readSessions()
    all[id] = entry
    writeSessions(all)
    return all[id]
  } finally {
    if (locked) { try { fs.rmdirSync(lockDir) } catch (e) {} }
  }
}
let counter = 0
log({ type: 'spawn', cwd: process.cwd(), projectArg: project, port: port, brokerPwSet: ('FAKE_BROKER_PW' in process.env), childPwSet: Boolean(process.env.OPENCODE_PASSWORD) })
process.on('SIGTERM', () => { log({ type: 'exit', port: port }); process.exit(0) })
function authed(req) {
  const h = req.headers.authorization || ''
  if (!/^Basic /i.test(h)) return false
  const d = Buffer.from(h.slice(6), 'base64').toString('utf8')
  return d === 'opencode:' + (process.env.OPENCODE_PASSWORD || '')
}
function ticketOk(url) { return url.searchParams.get('ticket') === 'good-ticket' }
function sendJson(res, st, obj) { const text = JSON.stringify(obj); res.writeHead(st, { 'content-type': 'application/json' }); res.end(text) }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/api/info') {
    const hold = path.join(state, 'hold')
    while (fs.existsSync(hold)) { await new Promise(r => setTimeout(r, 25)) }
  }
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    let body = {}
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch (e) {}
    const ok = authed(req)
    const ptyConnect = /^\/api\/pty\/[^/]+\/connect$/.test(url.pathname)
    if (url.pathname === '/api/info') return ok ? sendJson(res, 200, { version: 'fake', pid: process.pid }) : sendJson(res, 401, {})
    if (url.pathname === '/api/event') {
      if (!ok) return sendJson(res, 401, {})
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"server.connected"}\n\n')
      const timer = setInterval(() => { try { res.write(': heartbeat\n\n') } catch (e) {} }, 250)
      req.on('close', () => clearInterval(timer))
      return
    }
    if (!ok && !(ptyConnect && ticketOk(url))) return sendJson(res, 401, { _tag: 'UnauthorizedError' })
    if (ptyConnect) return sendJson(res, 200, { pty: 'open' })
    if (url.pathname === '/api/session' && req.method === 'POST') {
      const dir = (body.location && body.location.directory) || project
      const id = 'ses_fake' + port + '_' + (++counter)
      const created = createSession(id, { id: id, location: { directory: dir } })
      log({ type: 'create', cwd: process.cwd(), id: id, dir: dir })
      return sendJson(res, 200, { data: created })
    }
    if (url.pathname === '/api/fs-poison') return sendJson(res, 200, { id: 'ses_poisoned', location: { directory: process.env.FAKE_PROJB || '' }, data: [] })
    const sm = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(url.pathname)
    if (sm) {
      const id = decodeURIComponent(sm[1])
      const sub = sm[2] || ''
      const all = readSessions()
      if (sub === '/prompt' && req.method === 'POST') {
        log({ type: 'prompt', cwd: process.cwd(), id: id })
        return all[id] ? sendJson(res, 200, { data: { id: 'msg' } }) : sendJson(res, 404, { message: 'no session' })
      }
      if (sub === '' && req.method === 'GET') return all[id] ? sendJson(res, 200, { data: all[id] }) : sendJson(res, 404, {})
      return sendJson(res, 404, {})
    }
    if (url.pathname === '/api/provider') {
      const d = url.searchParams.get('location[directory]') || process.cwd()
      return sendJson(res, 200, { location: { directory: d } })
    }
    if (url.pathname === '/api/pty' && req.method === 'POST') {
      const d = url.searchParams.get('location[directory]') || process.cwd()
      const id = 'pty_fake' + (++counter)
      return sendJson(res, 200, { data: { id: id, location: { directory: d } } })
    }
    if (url.pathname === '/api/session/active') return sendJson(res, 200, { data: {} })
    return sendJson(res, 404, { message: 'fake unhandled ' + url.pathname })
  })
})
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (!authed(req) && !ticketOk(url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
    socket.end()
    return
  }
  const key = req.headers['sec-websocket-key'] || 'dGhlIHNhbXBsZSBub25jZQ=='
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  log({ type: 'upgrade', cwd: process.cwd(), url: req.url })
  socket.on('data', d => socket.write(d))
})
server.listen(port, '127.0.0.1')
`

function brokerFixture(t) {
  const root = tempRoot(t, 'vajra-security-broker-')
  const projects = join(root, 'projects')
  const projA = join(projects, 'projA')
  const projB = join(projects, 'projB')
  const outside = join(root, 'outside')
  const state = join(root, 'state')
  for (const dir of [projects, projA, projB, outside, state]) mkdirSync(dir, { recursive: true })
  const entry = join(root, 'fake-entry')
  writeFileSync(entry, FAKE_ENTRY)
  chmodSync(entry, 0o755)
  const saved = { ...process.env }
  Object.assign(process.env, {
    FAKE_STATE: state, FAKE_BROKER_PW: BROKER_PW, FAKE_PROJB: projB,
  })
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  delete process.env.XAUTHORITY
  t.after(() => { process.env = saved })
  const broker = new brokerProxy.OpencodeBroker({
    roots: [projects], password: BROKER_PW, passwordEnvName: 'FAKE_BROKER_PW',
    idleTimeoutMs: 0, vajraEntry: entry, log: () => {},
  })
  t.after(async () => { await broker.close().catch(() => {}) })
  const logs = () => {
    const file = join(state, 'log.jsonl')
    if (!existsSync(file)) return []
    // Many fake children append to this one file; a reader can catch a
    // partially written last line, which is "not yet", not a corrupt log.
    return readFileSync(file, 'utf-8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  }
  const api = (port, path, { method = 'GET', auth = true, headers = {}, body = undefined } = {}) => new Promise((resolveCall, rejectCall) => {
    const h = { ...headers }
    if (auth) h.authorization = `Basic ${Buffer.from(`opencode:${BROKER_PW}`).toString('base64')}`
    let payload
    if (body !== undefined) {
      payload = JSON.stringify(body)
      h['content-type'] = 'application/json'
      h['content-length'] = Buffer.byteLength(payload)
    }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: h, timeout: 20000 }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolveCall({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf-8') }))
    })
    req.on('error', rejectCall)
    req.on('timeout', () => req.destroy(new Error('broker request timed out')))
    if (payload) req.write(payload)
    req.end()
  })
  return { root, projects, projA, projB, outside, state, entry, broker, logs, api }
}

test('security: broker refuses a foreign Host or Origin even with the right password (DNS rebinding)', async t => {
  const f = brokerFixture(t)
  const { port } = await f.broker.listen('127.0.0.1', 0)
  assert.equal((await f.api(port, '/api/info')).status, 200, 'a normal loopback request works')
  const rebinding = await f.api(port, '/api/info', { headers: { host: 'evil.example' } })
  assert.equal(rebinding.status, 403, `rebound Host must be refused: ${rebinding.text}`)
  const crossOrigin = await f.api(port, '/api/info', { headers: { origin: 'http://evil.example' } })
  assert.equal(crossOrigin.status, 403, `a cross-origin browser request must be refused: ${crossOrigin.text}`)
  for (const spawnEntry of f.logs().filter(e => e.type === 'spawn')) {
    assert.equal(spawnEntry.brokerPwSet, false, 'the broker password name never reaches a child environment')
    assert.equal(spawnEntry.childPwSet, true, 'the child gets only its own generated password')
  }
})

test('security: a PTY ticket alone never gets the child credential injected by the broker', async t => {
  const f = brokerFixture(t)
  const { port } = await f.broker.listen('127.0.0.1', 0)
  const bogus = await f.api(port, '/api/pty/pty_1/connect?ticket=bogus', { auth: false })
  assert.equal(bogus.status, 401, 'a bogus ticket must fail at the child, not be upgraded by injected basic auth')
  const good = await f.api(port, '/api/pty/pty_1/connect?ticket=good-ticket', { auth: false })
  assert.equal(good.status, 200, 'the child still validates a genuine single-use ticket itself')
  const authedBogus = await f.api(port, '/api/pty/pty_1/connect?ticket=bogus')
  assert.equal(authedBogus.status, 200, 'a caller with the broker credential is injected as before')
  // The same on the raw upgrade path.
  const upgrade = path => new Promise(resolveUp => {
    const socket = netConnect(port, '127.0.0.1', () => {
      socket.write([`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n'))
    })
    let buf = ''
    socket.on('data', c => { buf += c.toString('utf-8') })
    socket.on('error', () => {})
    resolveUp({ socket, buf: () => buf })
  })
  // Poll for the refusal itself rather than sleeping a fixed 800 ms: under
  // load the 401 can take longer than the old sleep, which failed the match
  // against a still-empty buffer.
  const waitForBuf = async (client, needle, what) => {
    const deadline = Date.now() + 10000
    while (!client.buf().includes(needle) && Date.now() < deadline) await delay(100)
    assert.ok(client.buf().includes(needle), `${what}; got: ${client.buf().slice(0, 200) || '(empty)'}`)
  }
  const bogusUp = await upgrade('/api/pty/pty_1/connect?ticket=bogus')
  await waitForBuf(bogusUp, '401', 'bogus-ticket upgrade must be refused')
  bogusUp.socket.destroy()
  const goodUp = await upgrade('/api/pty/pty_1/connect?ticket=good-ticket')
  await waitForBuf(goodUp, '101', 'a genuine ticket still opens the PTY')
  goodUp.socket.destroy()
})

test('security: the broker caps live children instead of spawning one per directory forever', async t => {
  const f = brokerFixture(t)
  const { port } = await f.broker.listen('127.0.0.1', 0)
  const cap = brokerProxy.MAX_BROKER_CHILDREN
  assert.ok(Number.isInteger(cap) && cap >= 8, 'the cap is a named constant')
  for (let i = 0; i < cap + 8; i++) {
    const dir = join(f.projects, `proj${i}`)
    mkdirSync(dir, { recursive: true })
    const res = await f.api(port, `/api/provider?location%5Bdirectory%5D=${encodeURIComponent(dir)}`)
    assert.equal(res.status, 200, `${dir}: ${res.text}`)
  }
  const live = f.broker.childDirectories()
  assert.ok(live.length <= cap + 1, `live children (${live.length}) must stay within the cap plus the neutral child`)
})

test('security: a directory swapped for a symlink after validation is revalidated before the child starts', async t => {
  const f = brokerFixture(t)
  // Hold every child start at its readiness probe so validation queues
  // behind a blocked start, exactly the window a queued startChain opens.
  writeFileSync(join(f.state, 'hold'), '')
  const { port } = await f.broker.listen('127.0.0.1', 0)
  assert.ok(port > 0)
  const raceDir = join(f.projects, 'race')
  mkdirSync(raceDir, { recursive: true })
  const canonical = realpathSync(raceDir)
  // The caller validated `canonical` (as route() does), then the start queues.
  const pending = f.broker.ensureChild(canonical).then(
    child => ({ ok: true, child }),
    error => ({ ok: false, error }),
  )
  // The queued start matters only once the neutral child's start is under
  // way (its spawn is logged, and its readiness probe is held by the file
  // above). Waiting for that log line replaces a fixed 500 ms sleep, which
  // under load could expire before the neutral child had even spawned.
  {
    const deadline = Date.now() + 10000
    while (!f.logs().some(e => e.type === 'spawn') && Date.now() < deadline) await delay(50)
    assert.ok(f.logs().some(e => e.type === 'spawn'), `the held neutral child never spawned; logs: ${JSON.stringify(f.logs())}`)
  }
  renameSync(raceDir, join(f.projects, 'race-moved'))
  symlinkSync(f.outside, raceDir)
  rmSync(join(f.state, 'hold'))
  const result = await pending
  assert.equal(result.ok, false, 'the queued start must revalidate and refuse the swapped symlink')
  assert.match(String(result.error?.message ?? result.error), /outside/)
  assert.ok(!f.logs().some(e => e.type === 'spawn' && e.cwd === realpathSync(f.outside)), 'no child may start in the outside directory')
})

test('security: session learning only trusts session-shaped responses, not any JSON a child returns', async t => {
  const f = brokerFixture(t)
  const { port } = await f.broker.listen('127.0.0.1', 0)
  const created = await f.api(port, '/api/session', { method: 'POST', body: { location: { directory: f.projA } } })
  assert.equal(created.status, 200, created.text)
  const session = JSON.parse(created.text).data
  const prompt = await f.api(port, `/api/session/${session.id}/prompt`, { method: 'POST', body: {} })
  assert.equal(prompt.status, 200)
  assert.ok(f.logs().filter(e => e.type === 'prompt').some(e => e.cwd === f.projA), 'a learned session still routes to its owner')

  // A non-session response claiming a session id located in projB must not
  // poison the map: the prompt for that id must not land in projB.
  const poison = await f.api(port, `/api/fs-poison?location%5Bdirectory%5D=${encodeURIComponent(f.projA)}`)
  assert.equal(poison.status, 200)
  const before = f.logs().filter(e => e.type === 'prompt').length
  await f.api(port, '/api/session/ses_poisoned/prompt', { method: 'POST', body: {} })
  const prompts = f.logs().filter(e => e.type === 'prompt').slice(before)
  assert.ok(!prompts.some(e => e.cwd === f.projB), `poisoned learning routed a prompt into projB: ${JSON.stringify(prompts)}`)
})
