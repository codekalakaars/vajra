import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The Seatbelt profile compiler, as text. Nothing here needs macOS: the compiler is a pure function of the
 * policy. What the profile DOES when the kernel reads it is proved by seatbelt-run.test.mjs, on macOS.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { buildSeatbeltProfile } = await import(pathToFileURL(join(dist, 'darwin', 'profile.js')).href)
const { quote, subpath, literal, SbplError } = await import(pathToFileURL(join(dist, 'darwin', 'sbpl.js')).href)

const P = '/Users/dev/code/app'
const deny = { read: true, write: false, edit: false, delete: false }
const config = (files = {}) => ({ version: 1, default: deny, files })

/** A fake filesystem: directories and files named, with the entries each folder holds. */
function fakeFs({ dirs = [], files = [], listing = {} } = {}) {
  const dirSet = new Set([P, ...dirs])
  const fileSet = new Set(files)
  return {
    isDirectory: path => dirSet.has(path),
    exists: path => dirSet.has(path) || fileSet.has(path),
    list: path => listing[path] ?? [],
  }
}

const base = (overrides = {}) => ({
  projectRoot: P,
  config: config(),
  plan: { hidden: [], writable: [], creatable: [], protectedGit: [], gitConfigProtected: [] },
  readExecute: [],
  readWrite: [],
  hiddenHome: [],
  network: { mode: 'open' },
  policyFile: '.vajra.json',
  fs: fakeFs(),
  ...overrides,
})

const lines = profile => profile.split('\n')
const indexOf = (profile, text) => lines(profile).findIndex(line => line.includes(text))

test('a profile starts deny-by-default with the baseline, and the project is readable but not writable', () => {
  const profile = buildSeatbeltProfile(base())
  assert.match(profile, /^\(version 1\)\n\(deny default\)\n\(import "\/System\/Library\/Sandbox\/Profiles\/bsd\.sb"\)/)
  assert.ok(profile.includes(`(allow file-read* (subpath "${P}"))`))
  assert.doesNotMatch(profile, /allow file-write[^\n]*\(subpath "\/Users\/dev\/code\/app"\)/, 'the project root is not writable by default')
})

test('write, create and delete are separate grants, on a folder and on a file', () => {
  const fs = fakeFs({ dirs: [`${P}/src`, `${P}/out`], files: [`${P}/notes.txt`] })
  const profile = buildSeatbeltProfile(base({
    fs,
    config: config({ 'src/': { read: true, write: true, edit: true, delete: false }, 'out/': { read: true, write: true, edit: true, delete: true }, 'notes.txt': { read: true, write: true, edit: true, delete: false } }),
    plan: { hidden: [], writable: ['src', 'out', 'notes.txt'], creatable: [], protectedGit: [], gitConfigProtected: [] },
  }))
  assert.match(profile, /\(allow file-write-data [^)]*file-write-create \(subpath "\/Users\/dev\/code\/app\/src"\)\)/)
  assert.doesNotMatch(profile, /file-write-unlink \(subpath "\/Users\/dev\/code\/app\/src"\)/, 'src may not delete')
  assert.match(profile, /\(allow file-write-unlink \(subpath "\/Users\/dev\/code\/app\/out"\)\)/)
  assert.match(profile, /\(allow file-write-data [^)]*\(literal "\/Users\/dev\/code\/app\/notes\.txt"\)\)/)
  assert.doesNotMatch(profile, /file-write-create \(literal/, 'a file gets no create right')
})

test('a create folder allows new names, and every existing name is pinned read-only after it', () => {
  const fs = fakeFs({ dirs: [`${P}/lib`], files: [`${P}/a.txt`], listing: { [P]: [{ name: 'a.txt', symlink: false }, { name: 'lib', symlink: false }, { name: 'link', symlink: true }] } })
  const profile = buildSeatbeltProfile(base({ fs, plan: { hidden: [], writable: [], creatable: ['.'], protectedGit: [], gitConfigProtected: [] } }))
  const grant = indexOf(profile, `file-write-create file-write-data`)
  const pinA = indexOf(profile, `(deny file-write* (literal "${P}/a.txt"))`)
  const pinLib = indexOf(profile, `(deny file-write* (subpath "${P}/lib"))`)
  assert.ok(grant >= 0 && pinA > grant && pinLib > grant, 'the pins come after the grant, so they win')
  assert.doesNotMatch(profile, /link"\)\)/, 'a symbolic link is left alone, as in the Linux view')
})

test('restrictions come after every grant: hidden paths, protected git files and the policy file', () => {
  const fs = fakeFs({ dirs: [`${P}/secrets`, `${P}/.git`], files: [`${P}/.git/config`] })
  const profile = buildSeatbeltProfile(base({
    fs,
    readWrite: ['/private/var/folders/x/T/vajra-tmp'],
    plan: { hidden: ['secrets', '.env'], writable: ['.git'], creatable: [], protectedGit: [`${P}/.git/config`, `${P}/.git/hooks`], gitConfigProtected: [] },
    config: config({ '.git/': { read: true, write: true, edit: true, delete: true } }),
    hiddenHome: ['/Users/dev/.ssh'],
  }))
  const lastGrant = Math.max(...lines(profile).map((line, index) => (line.startsWith('(allow') ? index : -1)))
  const firstDeny = lines(profile).findIndex(line => line.startsWith('(deny file-read* file-write*'))
  assert.ok(firstDeny > lastGrant, 'every deny after every allow')
  assert.ok(profile.includes('(deny file-read* file-write* (subpath "/Users/dev/.ssh"))'))
  assert.ok(profile.includes(`(deny file-read* file-write* (subpath "${P}/secrets"))`))
  assert.ok(profile.includes(`(deny file-read* file-write* (literal "${P}/.env"))`), 'a hidden path that does not exist is still denied by name')
  assert.ok(profile.includes(`(deny file-write* (literal "${P}/.git/config"))`))
  assert.ok(profile.includes(`(deny file-write* (literal "${P}/.git/hooks"))`) || profile.includes(`(deny file-write* (subpath "${P}/.git/hooks"))`))
  assert.ok(profile.trim().endsWith(`(deny file-write* (literal "${P}/.vajra.json"))`), 'the policy file is the last word')
})

test('network: open allows it, restricted allows the relay port, the proxy socket and loopback servers only', () => {
  assert.match(buildSeatbeltProfile(base()), /^\(allow network\*\)$/m)
  const restricted = buildSeatbeltProfile(base({ network: { mode: 'restricted', relayPort: 41234, socketPath: '/private/var/folders/x/T/vajra-net-abc/egress.sock' } }))
  assert.doesNotMatch(restricted, /\(allow network\*\)/)
  assert.match(restricted, /\(allow network-outbound \(remote ip "localhost:41234"\)\)/)
  assert.match(restricted, /\(allow network-outbound \(remote unix-socket \(path-literal "\/private\/var\/folders\/x\/T\/vajra-net-abc\/egress\.sock"\)\)\)/)
  assert.match(restricted, /\(allow network-bind \(local ip "localhost:\*"\)\)/)
  assert.doesNotMatch(restricted, /remote ip "localhost:\*"|remote ip "\*|remote tcp/, 'no blanket outbound, not even to loopback')
})

test('hostile text cannot end a string or add a rule', () => {
  assert.equal(quote('/a/b'), '"/a/b"')
  assert.equal(quote('/a/"quoted"'), '"/a/\\"quoted\\""')
  assert.equal(quote('/a/back\\slash'), '"/a/back\\\\slash"')
  for (const bad of ['/a\n(allow default)', '/a\r', '/a\x00b', '/a\x1b[2J', '/a\u2028b']) assert.throws(() => quote(bad), SbplError, JSON.stringify(bad))
  assert.throws(() => subpath('relative/path'), SbplError)
  assert.throws(() => literal('./x'), SbplError)
  // A hostile file name inside a create folder reaches the profile only through quote().
  const fs = fakeFs({ listing: { [P]: [{ name: 'x"))(allow default)(deny file-write* (subpath "/', symlink: false }] } })
  const profile = buildSeatbeltProfile(base({ fs, plan: { hidden: [], writable: [], creatable: ['.'], protectedGit: [], gitConfigProtected: [] } }))
  assert.doesNotMatch(profile, /^\(allow default\)/m)
  assert.ok(profile.includes('\\"))(allow default)'), 'the quote is escaped, so the name stays one string')
  const newline = fakeFs({ listing: { [P]: [{ name: 'a\n(allow default)', symlink: false }] } })
  assert.throws(() => buildSeatbeltProfile(base({ fs: newline, plan: { hidden: [], writable: [], creatable: ['.'], protectedGit: [], gitConfigProtected: [] } })), SbplError)
})
