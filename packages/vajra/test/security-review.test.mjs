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
