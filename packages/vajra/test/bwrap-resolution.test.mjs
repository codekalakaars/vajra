import { test } from 'node:test'
import assert from 'node:assert/strict'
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
