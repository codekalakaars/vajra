import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const { blockedFileAllow, cleanRelative, draftConflict, findInProject, FIND_MAX_MATCHES, inheritedRights, listFolder, rightsFor, saveDraftChanges, saveRights, validateDraftRights, withRights, RightsError } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)

function project(t, files, policy) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-panel-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    if (!file.endsWith('/')) writeFileSync(join(root, file), 'x\n')
  }
  if (policy) writeFileSync(join(root, '.vajra.json'), JSON.stringify(policy))
  return root
}
const all = (read, write = false, del = false, create = false) => ({ read, write, delete: del, create })

test('a path with no rule gets the rights of the nearest folder above it, else the default', (t) => {
  const root = project(t, ['src/deep/a.ts', 'top.txt'], { version: 1, paths: { 'src/': { write: true } } })
  const { config } = loadProjectPolicy(root)
  assert.deepEqual(rightsFor(config, 'src/deep/a.ts', false), { rights: all(true, true), source: 'inherited' })
  assert.deepEqual(rightsFor(config, 'top.txt', false), { rights: all(true), source: 'default' })
  assert.equal(rightsFor(config, 'src', true).source, 'rule')
})

test('only the rights that differ from what a path inherits are written', (t) => {
  const root = project(t, ['src/a.ts'], { version: 1, paths: { 'src/': { write: true } } })
  const { config } = loadProjectPolicy(root)
  const changed = withRights({ 'src/': { write: true } }, config, 'src/a.ts', false, all(false))
  assert.deepEqual(changed['src/a.ts'], { read: false, write: false })
  const same = withRights({ 'src/': { write: true }, 'src/a.ts': { read: false } }, config, 'src/a.ts', false, all(true, true))
  assert.equal(same['src/a.ts'], undefined, 'set back to what it inherits, the rule is dropped')
})

test('delete on a single file is refused, with the reason', (t) => {
  const root = project(t, ['a.txt'])
  const { config } = loadProjectPolicy(root)
  assert.throws(() => withRights({}, config, 'a.txt', false, all(true, true, true)), err => err instanceof RightsError && /single file/.test(err.message))
})

test('paths are cleaned: nothing outside the project, nothing odd', () => {
  assert.equal(cleanRelative(''), '')
  assert.equal(cleanRelative('a/b/'), 'a/b')
  for (const bad of ['../x', '/etc', 'a/../b', 'a//b', 'a\\b', 'a\0b', './a', 7]) assert.throws(() => cleanRelative(bad), RightsError, String(bad))
})

test('a blocked attempt gets the narrowest staged allow, and what the policy refuses gets none', (t) => {
  const root = project(t, ['components/button.js', 'lib/db.js', 'node_modules/p/i.js', 'secret.env', 'real.txt', '.git/config'], {
    version: 1,
    paths: { 'lib/': { write: true }, 'secret.env': { read: false } },
  })
  symlinkSync('real.txt', join(root, 'link.txt'))
  const at = rel => join(root, rel)
  // A write to a file that is there: the file's own write right.
  assert.deepEqual(blockedFileAllow(root, at('components/button.js'), 'write', 'refused'), {
    path: 'components/button.js', isDir: false, rights: all(true, true), needed: 'write',
  })
  // Creating a name in a read-only folder: create on the folder, not write on the new file.
  assert.deepEqual(blockedFileAllow(root, at('components/new.txt'), 'create', 'refused'), {
    path: 'components', isDir: true, rights: all(true, false, false, true), needed: 'create',
  })
  // Deleting a file: delete (with write and read) on its folder, the only place it can go.
  assert.deepEqual(blockedFileAllow(root, at('components/button.js'), 'delete', 'refused'), {
    path: 'components', isDir: true, rights: all(true, true, true), needed: 'delete',
  })
  // Inside a dependency folder only the folder itself can carry a rule.
  assert.deepEqual(blockedFileAllow(root, at('node_modules/p/i.js'), 'write', 'refused'), {
    path: 'node_modules', isDir: true, rights: all(true, true), needed: 'write',
  })
  for (const [label, args] of [
    ['hidden kind', [at('components/button.js'), 'write', 'hidden']],
    ['hidden by rule', [at('secret.env'), 'read', 'refused']],
    ['policy file', [at('.vajra.json'), 'write', 'refused']],
    ['git path', [at('.git/config'), 'write', 'refused']],
    ['outside the project', ['/etc/passwd', 'write', 'refused']],
    ['rename needs two rights', [at('components/button.js'), 'rename', 'refused']],
    ['symbolic link', [at('link.txt'), 'write', 'refused']],
    ['already allowed', [at('lib/db.js'), 'write', 'refused']],
    ['deeper than the sandbox reaches', [at('a/b/c/d/e/f/g/h/i.txt'), 'write', 'refused']],
  ]) {
    assert.equal(blockedFileAllow(root, ...args), null, label)
  }
})

test('a listing has folders first, the rights of each entry, and why something cannot be changed', (t) => {
  const root = project(t, ['b.txt', 'a/x', 'node_modules/p/i.js', 'real.txt'], { version: 1, paths: { 'a/': { write: true } } })
  symlinkSync('real.txt', join(root, 'link'))
  const { config } = loadProjectPolicy(root)
  const entries = listFolder(root, '', config)
  assert.deepEqual(entries.filter(e => e.isDir).map(e => e.name), ['a', 'node_modules'])
  assert.equal(entries.find(e => e.name === 'a').rights.write, true)
  assert.match(entries.find(e => e.name === '.vajra.json').locked, /policy file/)
  assert.match(entries.find(e => e.name === 'link').locked, /symbolic link/)
  assert.equal(entries.find(e => e.name === 'node_modules').locked, null)
  assert.equal(entries.find(e => e.name === 'b.txt').locked, null)
  assert.throws(() => listFolder(root, 'link', config), RightsError, 'a symlink is not a folder to list')
})

test('the skipped folder itself can be edited, but its contents stay locked', (t) => {
  const root = project(t, ['node_modules/p/i.js', 'target/build/file.o', '.git/config'])
  const { config } = loadProjectPolicy(root)
  const top = listFolder(root, '', config)
  assert.equal(top.find(e => e.name === 'node_modules').locked, null)
  assert.equal(top.find(e => e.name === 'target').locked, null)
  assert.match(top.find(e => e.name === 'node_modules').createLocked, /create is not supported/)
  assert.match(top.find(e => e.name === '.git').locked, /stay read-only/)
  assert.match(listFolder(root, 'node_modules', config)[0].locked, /inside node_modules/)
  assert.match(listFolder(root, 'target', config)[0].locked, /inside target/)
  assert.match(listFolder(root, '.git', config)[0].locked, /stay read-only/)
  saveRights(root, 'node_modules', true, all(true, true, true))
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, { 'node_modules/': { write: true, delete: true } })
})

test('a deep allowed dependency-folder rule can be reached through locked ancestors', (t) => {
  const folder = 'a/b/c/d/e/f/g/h/i/node_modules'
  const root = project(t, [`${folder}/p/i.js`], { version: 1, paths: { [`${folder}/`]: { write: true } } })
  const { config } = loadProjectPolicy(root)
  let rel = ''
  for (const part of 'a/b/c/d/e/f/g/h/i'.split('/')) {
    const entry = listFolder(root, rel, config).find(item => item.name === part)
    assert.ok(entry, `${part} is listed under ${rel}`)
    if (entry.locked) assert.equal(entry.expandable, true)
    rel = entry.path
  }
  const dependencyFolder = listFolder(root, rel, config).find(item => item.name === 'node_modules')
  assert.equal(dependencyFolder.locked, null)
  assert.equal(dependencyFolder.createLocked !== null, true)
})

test('saving writes the rule to .vajra.json and keeps the rest of the file', (t) => {
  const root = project(t, ['src/a.ts', 'notes.md'], { version: 1, default: { read: true }, paths: { 'src/': { write: true } } })
  saveRights(root, 'notes.md', false, all(true, true))
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.paths, { 'src/': { write: true }, 'notes.md': { write: true } })
  assert.deepEqual(saved.default, { read: true }, 'other keys survive')
})

test('hiding a file writes read: false', (t) => {
  const root = project(t, ['secret.txt'])
  saveRights(root, 'secret.txt', false, all(false), 'review')
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, { 'secret.txt': { read: false } })
})

test('a change the shell could not start from is refused and the file is put back exactly', (t) => {
  const original = { version: 1, paths: { 'src/': { write: true } } }
  const root = project(t, ['src/a.ts', 'src/token'], original)
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  assert.throws(() => saveRights(root, 'src/token', false, all(false)), err => err instanceof RightsError && /cannot lose write inside src\//.test(err.message))
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
})

test('a refused change to a project with no policy file leaves it with none', (t) => {
  const root = project(t, ['a.txt'])
  assert.throws(() => saveRights(root, 'a.txt', false, all(true, true, true)), RightsError)
  assert.equal(existsSync(join(root, '.vajra.json')), false)
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'd/': { write: true } } }))
  mkdirSync(join(root, 'd'))
  writeFileSync(join(root, 'd', 'f'), 'x')
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  assert.throws(() => saveRights(root, 'd/f', false, all(true, false)), RightsError)
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
})

test('an unusable policy on disk is reported as such, not as a crash', (t) => {
  const root = project(t, ['a.txt'])
  writeFileSync(join(root, '.vajra.json'), '{ not json')
  assert.throws(() => saveRights(root, 'a.txt', false, all(true, true)), err => err instanceof RightsError && /not usable/.test(err.message))
})

test('the root can be given create and nothing else', (t) => {
  assert.throws(() => saveRights(project(t, []), '', true, all(true, true)), RightsError)
  assert.throws(() => saveRights(project(t, []), '', true, all(true, false, true)), RightsError)
  const root = project(t, ['a.txt'])
  saveRights(root, '', true, all(true, false, false, true))
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')), { version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', presets: [] }, paths: {} })
  assert.deepEqual(loadProjectPolicy(root).create, [''])
  saveRights(root, '', true, all(true))
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')), { version: 1, env: { mode: 'filtered' }, network: { mode: 'restricted', presets: [] }, paths: {} })
})

test('create on a folder is written, shows in the listing, and is not inherited by what is inside', (t) => {
  const root = project(t, ['src/deep/a.ts', 'src/b.ts'])
  saveRights(root, 'src', true, all(true, false, false, true))
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, { 'src/': { create: true } })
  const loaded = loadProjectPolicy(root)
  assert.deepEqual(loaded.create, ['', 'src/'])
  const entries = listFolder(root, '', loaded.config, new Set(loaded.create))
  assert.deepEqual(entries.find(e => e.name === 'src').rights, all(true, false, false, true))
  const inside = listFolder(root, 'src', loaded.config, new Set(loaded.create))
  assert.equal(inside.find(e => e.name === 'deep').rights.create, false)
  assert.throws(() => saveRights(root, 'src/b.ts', false, all(true, false, false, true)), RightsError)
})

test('write already includes create, so asking for both writes only write', (t) => {
  const root = project(t, ['src/a.ts'])
  saveRights(root, 'src', true, all(true, true, false, true))
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8')).paths, { 'src/': { write: true } })
})

test('a staged batch saves once: root create, a file rule and the Git mode land together', (t) => {
  const root = project(t, ['a.txt', '.git/config'], { version: 1, env: { mode: 'filtered' } })
  assert.equal(validateDraftRights(root, '', true, all(true, false, false, true)), '')
  assert.throws(() => validateDraftRights(root, 'a.txt', false, all(true, true, true)), RightsError)
  saveDraftChanges(root, [
    { path: 'a.txt', isDir: false, before: all(true), after: all(true, true) },
    { path: '', isDir: true, before: all(true), after: all(true, false, false, true) },
  ], 'commit')
  const saved = JSON.parse(readFileSync(join(root, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.default, { create: true })
  assert.deepEqual(saved.paths, { 'a.txt': { write: true } })
  assert.equal(saved.git, 'commit')
  assert.deepEqual(saved.env, { mode: 'filtered' }, 'untouched keys survive the batch')
})

test('a draft conflicts only when the same rule or the Git mode moved underneath it', () => {
  const base = { version: 1, git: 'commit', paths: { 'src/': { write: true } }, network: { mode: 'restricted', allow: [] } }
  const changes = [{ path: 'a.txt', isDir: false, before: all(true), after: all(true, true) }]
  assert.equal(draftConflict(base, { ...base, network: { mode: 'restricted', allow: ['x.example:443'] } }, changes, 'commit'), null)
  assert.match(draftConflict(base, { ...base, paths: { 'src/': { write: true }, 'a.txt': { read: false } } }, changes, 'commit'), /rights for a\.txt changed/)
  assert.match(draftConflict(base, { ...base, paths: { 'src/': { write: true, delete: true } } }, [{ path: 'src', isDir: true, before: all(true), after: all(true, true) }], null), /rights for src\/ changed/)
  assert.match(draftConflict(base, { version: 1, paths: {} }, [], 'commit'), /Git access changed/)
  assert.equal(draftConflict(base, { version: 1, git: 'commit', paths: {} }, [], 'read-only'), null, 'the staged Git value arriving on disk by itself is no conflict')
  const child = [{ path: 'src/a.txt', isDir: false, before: all(true, true), after: all(true, true) }]
  assert.match(draftConflict(base, { ...base, default: { read: false } }, child, null), /project defaults changed/)
  assert.match(draftConflict(base, { ...base, paths: { 'src/': { read: false } } }, child, null), /rights for src\/.*inherits/)
})

test('hiding a name inside a folder that can only be deleted from is refused by the view, with its own reason', (t) => {
  const root = project(t, ['d/f', 'd/g'], { version: 1, paths: { 'd/': { delete: true } } })
  const before = readFileSync(join(root, '.vajra.json'), 'utf-8')
  assert.throws(() => saveRights(root, 'd/g', false, all(false)), err => err instanceof RightsError && /cannot (be hidden inside|lose|be kept from delete)/.test(err.message))
  assert.equal(readFileSync(join(root, '.vajra.json'), 'utf-8'), before)
})

test('find: names match without opening folders, and the folders above each match come back listed', (t) => {
  const root = project(t, ['src/ui/page.ts', 'src/ui/server.ts', 'docs/page-guide.md', 'README.md'], { version: 1, paths: { 'src/': { write: true } } })
  const { config } = loadProjectPolicy(root)
  const found = findInProject(root, '  PAGE ', config)
  assert.deepEqual(found.matches.map(m => m.path).sort(), ['docs/page-guide.md', 'src/ui/page.ts'])
  assert.equal(found.truncated, false)
  // Every folder on the way to a match is listed with its rights, the way the tree draws it.
  assert.deepEqual(Object.keys(found.folders).sort(), ['docs', 'src', 'src/ui'])
  const page = found.folders['src/ui'].find(entry => entry.name === 'page.ts')
  assert.deepEqual(page.rights, all(true, true))
  assert.equal(page.source, 'inherited')
  // Without a slash only the name is matched, so a folder name does not match everything inside it.
  assert.deepEqual(findInProject(root, 'src', config).matches, [{ path: 'src', isDir: true }])
  // With a slash the relative path is matched.
  assert.deepEqual(findInProject(root, 'ui/serv', config).matches, [{ path: 'src/ui/server.ts', isDir: false }])
})

test('find: never walks through a symbolic link, into .git or into a dependency folder', (t) => {
  const outside = project(t, ['secret-target.txt'])
  const root = project(t, ['.git/target-in-git', 'node_modules/pkg/target-in-deps.js', 'src/target.ts'])
  symlinkSync(outside, join(root, 'linked'))
  const { config } = loadProjectPolicy(root)
  assert.deepEqual(findInProject(root, 'target', config).matches, [{ path: 'src/target.ts', isDir: false }])
  // The folders themselves can still be found by name.
  assert.deepEqual(findInProject(root, 'node_mod', config).matches, [{ path: 'node_modules', isDir: true }])
  assert.deepEqual(findInProject(root, 'linked', config).matches, [{ path: 'linked', isDir: false }])
})

test('find: matches are capped and the answer says so; empty or oversized text is refused', (t) => {
  const files = []
  for (let i = 0; i < FIND_MAX_MATCHES + 5; i += 1) files.push(`many/file-${i}.txt`)
  const root = project(t, files)
  const { config } = loadProjectPolicy(root)
  const found = findInProject(root, 'file-', config)
  assert.equal(found.matches.length, FIND_MAX_MATCHES)
  assert.equal(found.truncated, true)
  assert.throws(() => findInProject(root, '   ', config), RightsError)
  assert.throws(() => findInProject(root, 'x'.repeat(201), config), RightsError)
  assert.throws(() => findInProject(root, 42, config), RightsError)
})
