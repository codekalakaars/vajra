import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BY_HAND, INSTALL, needed, PROFILE, PROFILE_PATH } from '../dist/main/sandbox-profile.js'
import { modeProblems } from '../scripts/package.mjs'

test('a package whose files others could change is refused', () => {
  const line = (mode, owner = 'root/root') => `${mode} ${owner}  10 2026-12-25 11:16 ./opt/Vajra/x\n`
  assert.deepEqual(modeProblems(line('-rw-r--r--') + line('-rwxr-xr-x') + line('drwxr-xr-x') + line('lrwxrwxrwx')), [])
  for (const bad of [line('-rwxrwxrwx'), line('-rw-rw-r--'), line('drwxr-xrwx'), line('-rwsr-xr-x'), line('drwxr-xr-t'), line('-rw-r--r--', 'me/me')]) assert.equal(modeProblems(bad).length > 0, true, bad)
})

test('the AppImage starts without the window sandbox only to explain that it cannot start', () => {
  const lines = readFileSync(new URL('../assets/AppRun', import.meta.url), 'utf-8').split('\n').filter(line => !line.trim().startsWith('#'))
  assert.deepEqual(lines.filter(line => line.includes('no-sandbox')).map(line => line.trim()), ['exec "$app" --no-sandbox --vajra-setup'])
  assert.equal(lines.some(line => /LD_LIBRARY_PATH|\bPATH=/.test(line)), false)
})

test('the setup says what is really in the way', () => {
  const machine = files => path => files[path] ?? null
  assert.equal(needed(machine({})), 'profile')
  assert.equal(needed(machine({ [PROFILE_PATH]: 'something else' })), 'profile')
  assert.equal(needed(machine({ [PROFILE_PATH]: PROFILE })), 'installed')
  assert.equal(needed(machine({ '/proc/sys/user/max_user_namespaces': '0\n' })), 'namespaces-off')
  assert.equal(needed(machine({ '/proc/sys/kernel/unprivileged_userns_clone': '0\n', [PROFILE_PATH]: PROFILE })), 'namespaces-off')
})

test('a profile that cannot be installed leaves what was there before', () => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-profile-'))
  try {
    const [etc, bin] = ['etc', 'bin'].map(name => { mkdirSync(join(root, name)); return join(root, name) })
    const script = INSTALL.replaceAll('/etc/apparmor.d', etc)
    const parser = body => { writeFileSync(join(bin, 'apparmor_parser'), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, 'apparmor_parser'), 0o755) }
    const environment = { env: { PATH: `${bin}:/usr/bin:/bin` } }
    const file = join(etc, 'vajra-desktop-appimage')
    writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n')
    chmodSync(join(bin, 'sudo'), 0o755)
    for (const install of [
      () => spawnSync('/bin/sh', ['-c', script, 'sh', PROFILE], environment).status,
      // The same, typed into a terminal by the person.
      () => spawnSync('/bin/bash', ['-c', BY_HAND.replaceAll('/etc/apparmor.d', etc)], environment).status,
    ]) {
      rmSync(file, { force: true })
      parser('exit 1')
      assert.notEqual(install(), 0)
      assert.deepEqual(readdirSync(etc), [])
      writeFileSync(file, 'an earlier one')
      assert.notEqual(install(), 0)
      assert.equal(readFileSync(file, 'utf-8'), 'an earlier one')
      assert.deepEqual(readdirSync(etc), ['vajra-desktop-appimage'])
      parser('exit 0')
      assert.equal(install(), 0)
      assert.equal(readFileSync(file, 'utf-8'), PROFILE)
      assert.equal(statSync(file).mode & 0o777, 0o644)
      assert.deepEqual(readdirSync(etc), ['vajra-desktop-appimage'])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
