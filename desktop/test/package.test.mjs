import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modeProblems } from '../scripts/package.mjs'

test('a package whose files others could change is refused', () => {
  const line = (mode, owner = 'root/root') => `${mode} ${owner}  10 2026-12-25 11:16 ./opt/Vajra/x\n`
  assert.deepEqual(modeProblems(line('-rw-r--r--') + line('-rwxr-xr-x') + line('drwxr-xr-x') + line('lrwxrwxrwx')), [])
  for (const bad of [line('-rwxrwxrwx'), line('-rw-rw-r--'), line('drwxr-xrwx'), line('-rwsr-xr-x'), line('drwxr-xr-t'), line('-rw-r--r--', 'me/me')]) assert.equal(modeProblems(bad).length > 0, true, bad)
})
