import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { needed, PROFILE, PROFILE_PATH } from '../dist/main/sandbox-profile.js'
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
