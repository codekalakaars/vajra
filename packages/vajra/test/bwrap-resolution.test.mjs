import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `bwrap` is resolved once, safely (`view/bwrap-resolution.ts`): a repository
 * that puts its own `bwrap` first on `PATH` (`node_modules/.bin`, a direnv
 * `PATH_add`) must not be able to replace the whole sandbox with a script
 * that does nothing. These tests pin the resolution order and every refusal
 * rule with fake `bwrap` scripts in temporary directories; the system
 * candidate is a fake script that delegates to the real `bwrap`, so a probe
 * or a real session through it is a real one.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { resolveBubblewrap, verifyBwrapExecutable, bwrapRefusalMessage, SYSTEM_BWRAP_PATHS } = await import(pathToFileURL(join(dist, 'view', 'bwrap-resolution.js')).href)
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-bwrap-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const script = (dir, body, mode = 0o755) => {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'bwrap')
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, mode)
    return path
  }
  return { root, project, home, script }
}

/** The real system `bwrap`, resolved with no PATH and no project, or null when this machine has none to delegate to. */
const realBwrap = resolveBubblewrap({ env: { PATH: '' } }).path
const cli = join(dist, 'cli', 'index.js')
const sessionSkip = (() => { const view = probeBubblewrap(); return view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` })()

/** A child environment with a throwaway HOME/state under the fixture root; display variables removed, as every test that spawns Vajra does. */
function childEnv(fx, extra = {}) {
  const env = {
    ...process.env,
    HOME: fx.home,
    XDG_CONFIG_HOME: join(fx.root, 'config'),
    XDG_DATA_HOME: join(fx.root, 'data'),
    XDG_STATE_HOME: join(fx.root, 'state'),
    SHELL: '/bin/bash',
    ...extra,
  }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  delete env.VAJRA_GUARD
  if (!('VAJRA_BWRAP' in extra)) delete env.VAJRA_BWRAP
  return env
}

test('a repo-local bwrap first on PATH is skipped and the system one is used instead', t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)
  const systemDir = join(fx.root, 'system-bin')
  const systemBwrap = fx.script(systemDir, realBwrap === null ? 'echo fake-system' : `exec '${realBwrap}' "$@"`)
  const PATH = `${evilDir}:/usr/bin:/bin`

  const resolution = resolveBubblewrap({ env: { PATH }, projectRoot: fx.project, systemPaths: [systemBwrap] })
  assert.equal(resolution.path, realpathSync(systemBwrap), 'the system candidate wins over the repository\'s')
  assert.equal(resolution.source, 'system')
  // The system candidate is tried before PATH, so the repository's script is not even judged, let alone run.
  assert.deepEqual(resolution.rejected, [])

  const status = probeBubblewrap(PATH, { env: { PATH }, projectRoot: fx.project, systemPaths: [systemBwrap] })
  assert.equal(status.path, realpathSync(systemBwrap), 'the probe execs the resolved system candidate')
  assert.equal(existsSync(marker), false, 'the repo-local bwrap was never executed')
})

test('repo-local bwrap only: resolution refuses it, names the path and the fix, and runs nothing', t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'tools')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)

  const resolution = resolveBubblewrap({ env: { PATH: evilDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(resolution.path, null)
  assert.equal(resolution.rejected.length, 1)
  assert.equal(resolution.rejected[0].candidate, evil)
  assert.match(resolution.rejected[0].reason, /inside the project/)
  const message = bwrapRefusalMessage(resolution)
  assert.match(message, new RegExp(evil.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the refusal names the refused path')
  assert.match(message, /distribution's package manager/, 'and the fix: install from the distribution')
  assert.match(message, /remove the refused PATH entry/, 'or remove the PATH entry')

  const status = probeBubblewrap(evilDir, { env: { PATH: evilDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(status.works, false)
  assert.equal(status.path, null)
  assert.match(status.detail, /no trusted bubblewrap/)
  assert.equal(existsSync(marker), false, 'a refused candidate is never executed, not even to probe it')
})

test('a user-owned install outside the project is accepted (~/.local/bin, a nix profile, any PATH dir)', t => {
  const fx = fixture(t)
  const localBin = join(fx.home, '.local', 'bin')
  const local = fx.script(localBin, 'echo user-owned')
  const fromHome = resolveBubblewrap({ env: { PATH: localBin }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(fromHome.path, realpathSync(local))
  assert.equal(fromHome.source, 'path')

  const profileBin = join(fx.root, 'nix-profile', 'bin')
  // A nix-profile style link to a store file passes by the same rules: the real path is judged.
  const storeDir = join(fx.root, 'store-bin')
  const store = fx.script(storeDir, 'echo store')
  mkdirSync(profileBin, { recursive: true })
  symlinkSync(store, join(profileBin, 'bwrap'))
  const fromProfile = resolveBubblewrap({ env: { PATH: profileBin }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(fromProfile.path, realpathSync(store))
})

test('a group/world-writable candidate is refused, whichever directory it is in', t => {
  const fx = fixture(t)
  const writableDir = join(fx.root, 'writable-bin')
  fx.script(writableDir, 'echo x', 0o777)
  const world = resolveBubblewrap({ env: { PATH: writableDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(world.path, null)
  assert.match(world.rejected[0].reason, /group\/world-writable/)
  assert.match(world.rejected[0].reason, /mode 0777/, 'the refusal names the mode')

  const groupDir = join(fx.root, 'group-bin')
  fx.script(groupDir, 'echo x', 0o775)
  const group = resolveBubblewrap({ env: { PATH: groupDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(group.path, null)
  assert.match(group.rejected[0].reason, /group\/world-writable/)
})

test('a symlink from outside the project into the project is refused by its real path', t => {
  const fx = fixture(t)
  const evil = fx.script(join(fx.project, 'bin'), 'echo evil')
  const linkDir = join(fx.root, 'link-bin')
  mkdirSync(linkDir, { recursive: true })
  symlinkSync(evil, join(linkDir, 'bwrap'))

  const resolution = resolveBubblewrap({ env: { PATH: linkDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(resolution.path, null, 'the link\'s spelling is outside, its real path is the repository\'s')
  assert.match(resolution.rejected[0].reason, /inside the project/)
  assert.equal(resolution.rejected[0].realPath, realpathSync(evil))
})

test('a candidate under a directory writable by other users is refused; a sticky one (/tmp) is not', t => {
  const fx = fixture(t)
  const openDir = join(fx.root, 'open-bin')
  fx.script(openDir, 'echo x')
  chmodSync(openDir, 0o777)
  const open = resolveBubblewrap({ env: { PATH: openDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(open.path, null)
  assert.match(open.rejected[0].reason, /ancestor directory .* is writable by other users/)

  // The fixture root itself sits under the sticky /tmp: user installs there pass above.
  const stickyDir = join(fx.root, 'sticky-bin')
  const sticky = fx.script(stickyDir, 'echo x')
  const resolution = resolveBubblewrap({ env: { PATH: stickyDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(resolution.path, realpathSync(sticky), 'the sticky /tmp ancestor does not refuse a user install')
})

test('VAJRA_BWRAP pins one absolute file, validated alike, and never falls back when it is refused', t => {
  const fx = fixture(t)
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, 'echo evil')
  const userDir = join(fx.root, 'user-bin')
  const user = fx.script(userDir, 'echo user')

  const pinned = resolveBubblewrap({ env: { PATH: evilDir, VAJRA_BWRAP: user }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(pinned.path, realpathSync(user), 'a valid pin wins over PATH and the system list')
  assert.equal(pinned.source, 'env')

  const badPin = resolveBubblewrap({ env: { PATH: userDir, VAJRA_BWRAP: evil }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(badPin.path, null, 'a refused pin does not silently fall back to another program')
  assert.match(badPin.rejected[0].reason, /inside the project/)
  assert.match(bwrapRefusalMessage(badPin), /unset VAJRA_BWRAP/)

  const relative = resolveBubblewrap({ env: { PATH: userDir, VAJRA_BWRAP: 'bwrap' }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(relative.path, null)
  assert.match(relative.rejected[0].reason, /not an absolute path/)

  const missing = resolveBubblewrap({ env: { PATH: userDir, VAJRA_BWRAP: join(fx.root, 'no-such-bwrap') }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(missing.path, null)
  assert.match(missing.rejected[0].reason, /VAJRA_BWRAP names a file that does not exist/)

  // A project's own files never supply the pin: an `.envrc` in the project is not read.
  writeFileSync(join(fx.project, '.envrc'), `export VAJRA_BWRAP=${evil}\n`)
  const fromFiles = resolveBubblewrap({ env: { PATH: userDir }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(fromFiles.path, realpathSync(user), 'only the outer process environment is read, never a project file')
})

test('verifyBwrapExecutable fstats the file and refuses one swapped for another', t => {
  const fx = fixture(t)
  const dir = join(fx.root, 'verify-bin')
  const path = fx.script(dir, 'echo x')
  const identity = verifyBwrapExecutable(path, { projectRoot: fx.project })
  assert.equal(identity.path, realpathSync(path))
  assert.equal(identity.uid, process.getuid())

  assert.throws(
    () => verifyBwrapExecutable(path, { projectRoot: fx.project, expectedIdentity: { ...identity, ino: identity.ino + 1 } }),
    /changed since it was resolved/,
  )
  assert.throws(() => verifyBwrapExecutable(join(fx.project, 'bwrap'), { projectRoot: fx.project }), /no trusted bubblewrap/)
  if (process.getuid() !== 0) {
    // Judged as a different user, the same user-owned file is owned by neither root nor "you".
    assert.throws(() => verifyBwrapExecutable(path, { projectRoot: fx.project, currentUid: 0, groups: [987654] }), /no trusted bubblewrap/)
  }
})

test('the system locations are tried before PATH, in the documented order', () => {
  assert.deepEqual(SYSTEM_BWRAP_PATHS, [
    '/usr/bin/bwrap',
    '/bin/bwrap',
    '/usr/local/bin/bwrap',
    '/run/current-system/sw/bin/bwrap',
    '/usr/sbin/bwrap',
    '/home/linuxbrew/.linuxbrew/bin/bwrap',
  ])
})

test('no candidate anywhere says not installed (and names the system locations)', t => {
  const fx = fixture(t)
  const status = probeBubblewrap(join(fx.root, 'empty-bin'), { env: { PATH: join(fx.root, 'empty-bin') }, projectRoot: fx.project, systemPaths: [] })
  assert.equal(status.path, null)
  assert.equal(status.works, false)
  assert.match(status.detail, /is not installed/)
  assert.match(status.detail, /\/usr\/bin\/bwrap/)
  assert.deepEqual(status.rejected, [])
})

test('a real confined session still works with a repo-local bwrap first on PATH, and execs the resolved system path', { skip: sessionSkip }, t => {
  const fx = fixture(t)
  const evilMarker = join(fx.root, 'evil-ran')
  const secondMarker = join(fx.root, 'second-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  fx.script(evilDir, `echo ran > '${evilMarker}'\nexit 0`)
  // Second on PATH: a valid user-owned fake that does nothing. If resolution
  // fell through PATH order after skipping the repository's, this is the
  // program that would run and the command below would never execute.
  const secondDir = join(fx.root, 'second-bin')
  fx.script(secondDir, `echo ran > '${secondMarker}'\nexit 0`)
  writeFileSync(join(fx.project, 'a.txt'), 'inside\n')

  const result = spawnSync(process.execPath, [cli, 'run', '--headless', '--network', 'open', '--project', fx.project, '--', 'sh', '-c', 'echo confined-ok'], {
    cwd: fx.project,
    env: childEnv(fx, { PATH: `${evilDir}:${secondDir}:/usr/bin:/bin` }),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /confined-ok/, 'the real confined command ran')
  assert.equal(existsSync(evilMarker), false, 'the repo-local bwrap was never exec\'d')
  assert.equal(existsSync(secondMarker), false, 'the resolved system path was exec\'d, not the next PATH entry')
})

test('a launch whose only bubblewrap is refused exits 125, names the path and the fix, and runs nothing', t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)
  const userDir = join(fx.root, 'user-bin')
  fx.script(userDir, 'echo user')

  // The pin names the repository's own bwrap: validated like any candidate
  // (inside the project), it refuses instead of falling back to PATH.
  const result = spawnSync(process.execPath, [cli, 'run', '--headless', '--network', 'open', '--project', fx.project, '--', 'true'], {
    cwd: fx.project,
    env: childEnv(fx, { PATH: `${evilDir}:${userDir}:/usr/bin:/bin`, VAJRA_BWRAP: evil }),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /no trusted bubblewrap/)
  assert.match(result.stderr, new RegExp(evil.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the refusal names the refused path')
  assert.match(result.stderr, /inside the project/)
  assert.match(result.stderr, /distribution's package manager/)
  assert.match(result.stderr, /remove the refused PATH entry|unset VAJRA_BWRAP/)
  assert.equal(existsSync(marker), false, 'the refused bwrap was never exec\'d')
})

test('prepareLaunch execs only the verified absolute path and refuses a repo-local candidate', t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)
  const userDir = join(fx.root, 'user-bin')
  const user = fx.script(userDir, 'echo user')
  const launcher = join(fx.root, 'launch.mjs')
  writeFileSync(launcher, `
import { prepareLaunch } from ${JSON.stringify(pathToFileURL(join(dist, 'cli', 'session-launch.js')).href)}
try {
  const launch = prepareLaunch(process.argv[2], process.argv[3], null, { networkMode: 'open' })
  console.log(launch.command)
  launch.cleanup()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(42)
}
`)
  const run = bwrapPath => spawnSync(process.execPath, [launcher, fx.project, bwrapPath], {
    cwd: fx.project,
    env: childEnv(fx, { PATH: `${userDir}:/usr/bin:/bin` }),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  const refused = run(evil)
  assert.equal(refused.status, 42, refused.stderr)
  assert.match(refused.stderr, /no trusted bubblewrap/)
  assert.match(refused.stderr, /inside the project/)
  assert.equal(existsSync(marker), false)

  const accepted = run(user)
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(accepted.stdout.trim(), realpathSync(user), 'the launch command is the verified absolute real path')
  assert.equal(accepted.stdout.trim().includes('\n'), false, 'and it is one absolute path, nothing with a bare name in it')
})

test('doctor probes refuse a repo-local bwrap instead of running it, with the fix on the row', async t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)
  const { probeRestrictedNetwork, probeCommandRecording } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)
  const env = { PATH: evilDir, HOME: fx.home }

  const restricted = await probeRestrictedNetwork({ env, projectRoot: fx.project, systemPaths: [] })
  assert.equal(restricted.status, 'problem')
  assert.match(restricted.detail, /no trusted bubblewrap/)
  assert.match(restricted.detail, new RegExp(evil.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(restricted.fix, /distribution's package manager/)
  assert.match(restricted.fix, /remove the refused PATH entry/)

  const recording = await probeCommandRecording({ env, projectRoot: fx.project, systemPaths: [] })
  assert.equal(recording.status, 'info')
  assert.match(recording.detail, /no trusted bubblewrap/)
  assert.equal(existsSync(marker), false, 'no doctor probe exec\'d the refused candidate')
})

test('doctor diagnoses a rejected bubblewrap and the Bubblewrap row does not call it "not installed"', async t => {
  const fx = fixture(t)
  const evilDir = join(fx.project, 'tools')
  const evil = fx.script(evilDir, 'echo evil')
  const resolution = resolveBubblewrap({ env: { PATH: evilDir }, projectRoot: fx.project, systemPaths: [] })
  const refusal = bwrapRefusalMessage(resolution)
  const { diagnose } = await import(pathToFileURL(join(dist, 'cli', 'doctor-fix.js')).href)
  const problems = diagnose({
    landlockEnforced: true,
    landlockDetail: 'enforced',
    bwrapPath: null,
    bwrapWorks: false,
    bwrapDetail: refusal,
    bwrapRejected: refusal,
    apparmorRestrictsUserns: null,
    unprivilegedUsernsClone: null,
    maxUserNamespaces: null,
    hasApparmorParser: false,
    packageManager: null,
  })
  const rejected = problems.find(problem => problem.id === 'bubblewrap-rejected')
  assert.ok(rejected !== undefined, 'the diagnosis names the rejection, not a missing install')
  assert.match(rejected.manual, /distribution's package manager/)
  assert.match(rejected.manual, /remove the refused PATH entry/)

  const { renderChecklist } = await import(pathToFileURL(join(dist, 'cli', 'doctor.js')).href)
  const caps = { platform: 'linux', filesystem: 'enforced', mechanism: 'landlock', abi: 4, details: 'Landlock ABI 4' }
  const view = { path: null, works: false, detail: refusal, reason: resolution.rejected[0].reason, rejected: resolution.rejected, identity: null, source: null }
  const netns = { works: false, detail: `cannot create a network namespace: ${refusal}`, reason: resolution.rejected[0].reason }
  const checklist = renderChecklist(caps, '6.8.0', view, problems, netns)
  const row = checklist.rows.find(item => item.id === 'bubblewrap')
  assert.match(row.text, /only untrusted candidates found/)
  assert.doesNotMatch(row.text, /not installed/)
  assert.match(row.fix, /distribution's package manager/)
  assert.equal(row.data.rejected[0].candidate, evil)
  assert.equal(checklist.ready, false)
})

test('bugreport gathers the bubblewrap version from the resolved path only, and reports a refusal without running it', async t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\necho 'bubblewrap 9.9'`)
  const { bubblewrapVersion } = await import(pathToFileURL(join(dist, 'cli', 'bugreport.js')).href)

  const refused = bubblewrapVersion({ PATH: evilDir, HOME: fx.home }, { projectRoot: fx.project, systemPaths: [] })
  assert.equal(refused.version, null)
  assert.equal(refused.path, null)
  assert.match(refused.note, /no trusted bubblewrap/)
  assert.match(refused.note, new RegExp(evil.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(existsSync(marker), false, '--version was not run on the refused candidate')

  const found = bubblewrapVersion({ PATH: '/usr/bin:/bin', HOME: fx.home }, { projectRoot: fx.project })
  if (realBwrap !== null) {
    assert.match(found.version ?? '', /bubblewrap/i, 'the system candidate\'s version is gathered as a hint')
    assert.equal(found.path, realBwrap)
  }
})

test('vajra why refuses like a launch when the only bubblewrap is a refused one, and answers normally otherwise', t => {
  const fx = fixture(t)
  const marker = join(fx.root, 'evil-ran')
  const evilDir = join(fx.project, 'node_modules', '.bin')
  const evil = fx.script(evilDir, `echo ran > '${marker}'\nexit 0`)
  writeFileSync(join(fx.project, 'a.txt'), 'inside\n')

  const refused = spawnSync(process.execPath, [cli, 'why', 'a.txt'], {
    cwd: fx.project,
    env: childEnv(fx, { PATH: `${evilDir}:/usr/bin:/bin`, VAJRA_BWRAP: evil }),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /no trusted bubblewrap/)
  assert.match(refused.stderr, /inside the project/)
  assert.equal(existsSync(marker), false)

  const answered = spawnSync(process.execPath, [cli, 'why', 'a.txt'], {
    cwd: fx.project,
    env: childEnv(fx, { PATH: '/usr/bin:/bin' }),
    encoding: 'utf-8',
    timeout: 60_000,
  })
  assert.equal(answered.status, 0, answered.stderr)
  assert.match(answered.stdout, /visible/)
})
