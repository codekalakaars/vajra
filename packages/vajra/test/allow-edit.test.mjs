import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap } = await load('view/launch.js')
const { buildNotice } = await load('session/notice.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-allow-edit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [project, home] = [join(root, 'project'), join(root, 'home')]
  for (const dir of [home, join(project, 'src'), join(project, 'docs'), join(root, 'outside')]) mkdirSync(dir, { recursive: true })
  for (const file of ['src/a.txt', 'docs/b.txt', 'package.json', 'keep.txt']) writeFileSync(join(project, file), 'old\n')
  writeFileSync(join(root, 'outside', 'c.txt'), 'old\n')
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '' }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf-8', timeout: 60_000 })
  const run = (flags, script, cwd) => vajra(['run', '--headless', '--agent', 'none', ...flags, '--', 'sh', '-c', script], cwd)
  const record = name => {
    const result = vajra(['session', 'permissions', name, '--json'])
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).permissions[0].record
  }
  return { root, project, vajra, run, record, text: file => readFileSync(join(project, file), 'utf-8') }
}

// The stderr is wrapped to the terminal's width, so it is read as one line.
const flat = text => text.replace(/\s+/g, ' ')
const WARNING = /files can be changed but not replaced or deleted in/

test('--allow-edit on a folder lets a file be saved by replacing it, and removed; the folder beside it stays read-only', { skip }, t => {
  const f = fixture(t)
  const result = f.run(['--allow-edit', 'src'], 'sed -i s/old/new/ src/a.txt && echo SED; echo x > src/t && mv src/t src/n.txt && rm src/n.txt && echo REMOVED; sed -i s/old/new/ docs/b.txt || echo REFUSED')
  assert.deepEqual(result.stdout.trim().split('\n'), ['SED', 'REMOVED', 'REFUSED'], result.stderr)
  assert.equal(f.text('src/a.txt'), 'new\n')
  assert.equal(f.text('docs/b.txt'), 'old\n')
  assert.deepEqual(readdirSync(join(f.project, 'src')), ['a.txt'], 'no temporary file is left')
  assert.doesNotMatch(flat(result.stderr), WARNING)
})

test('--allow-edit on a file lets it be changed in place and gives nothing on its folder', { skip }, t => {
  const f = fixture(t)
  const inode = statSync(join(f.project, 'package.json')).ino
  const result = f.run(['--name', 'one', '--allow-edit', 'package.json', '--allow-edit', 'src/a.txt'], 'echo new > package.json && echo new > src/a.txt && echo CHANGED; rm -f package.json keep.txt src/a.txt; echo x > src/other || echo REFUSED')
  assert.deepEqual(result.stdout.trim().split('\n'), ['CHANGED', 'REFUSED'], result.stderr)
  for (const [file, text] of [['package.json', 'new\n'], ['src/a.txt', 'new\n'], ['keep.txt', 'old\n']]) assert.equal(f.text(file), text)
  assert.equal(statSync(join(f.project, 'package.json')).ino, inode)
  const { overrides } = f.record('one')
  assert.deepEqual([overrides.allowWrite, overrides.allowDelete], [['package.json', 'src/a.txt'], []])
})

test('it is recorded as the two grants it stands for, joins the ones typed beside it, and is reused by --permissions-from', { skip }, t => {
  const f = fixture(t)
  const first = f.vajra(['--allow-edit', 'src', '--name', 'first', 'run', '--headless', '--agent', 'none', '--allow-edit', 'docs/', '--allow-write', 'src', '--', 'true'])
  assert.equal(first.status, 0, first.stderr)
  const { overrides } = f.record('first')
  assert.deepEqual([overrides.allowWrite, overrides.allowDelete], [['src', 'docs/'], ['src', 'docs/']])
  const typed = f.run(['--name', 'typed', '--allow-write', 'src', '--allow-delete', 'src', '--allow-write', 'docs/', '--allow-delete', 'docs/'], 'true')
  assert.equal(typed.status, 0, typed.stderr)
  assert.deepEqual(f.record('first').view, f.record('typed').view)
  assert.deepEqual(f.record('first').kernel.readWrite.map(path => path.replace(/\/projects\/.*/, '')), f.record('typed').kernel.readWrite.map(path => path.replace(/\/projects\/.*/, '')))
  const again = f.run(['--permissions-from', 'first'], 'sed -i s/old/new/ src/a.txt docs/b.txt && echo DONE')
  assert.equal(again.stdout.trim(), 'DONE', again.stderr)
  assert.equal(f.run([], 'echo x >> src/a.txt || echo REFUSED').stdout.trim(), 'REFUSED', 'the next session starts without it')
})

test('with --project the path is read from the project, not from the current folder', { skip }, t => {
  const f = fixture(t)
  const result = f.vajra(['run', '--headless', '--agent', 'none', '--project', f.project, '--name', 'far', '--allow-edit', 'src', '--', 'true'], join(f.root, 'outside'))
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(f.record('far').overrides.allowDelete, ['src'])
  const absolute = f.run(['--allow-edit', join(f.project, 'src')], 'sed -i s/old/new/ src/a.txt; rm -rf src; echo x > docs/b.txt || echo REFUSED')
  assert.equal(absolute.stdout.trim(), 'REFUSED', absolute.stderr)
  assert.ok(existsSync(join(f.project, 'src')), 'the folder itself stays')
  const elsewhere = f.vajra(['run', '--headless', '--agent', 'none', '--permissions-from', 'far', '--', 'echo', 'STARTED'], join(f.root, 'outside'))
  assert.notEqual(elsewhere.status, 0)
  assert.doesNotMatch(elsewhere.stdout, /STARTED/)
})

test('what the two flags refuse is refused, before anything runs', { skip }, t => {
  const f = fixture(t)
  symlinkSync(join(f.root, 'outside'), join(f.project, 'link'))
  symlinkSync('src', join(f.project, 'inner'))
  for (const path of ['.', '..', '../outside', join(f.root, 'outside'), 'link', 'link/', 'inner', 'missing', 'missing/', 'package.json/', '.git', '']) {
    const edit = f.run(['--allow-edit', path], 'echo STARTED')
    const typed = f.run(['--allow-write', path, '--allow-delete', path], 'echo STARTED')
    assert.equal(edit.status, typed.status, `${path}: ${edit.stderr}\n${typed.stderr}`)
    assert.notEqual(edit.status, 0, path)
    assert.doesNotMatch(edit.stdout, /STARTED/, path)
  }
  assert.ok(existsSync(join(f.root, 'outside', 'c.txt')))
})

test('--deny-read inside an edited folder is judged as with the two flags', { skip }, t => {
  const f = fixture(t)
  const script = 'cat src/a.txt; echo END'
  const edit = f.run(['--allow-edit', 'src', '--deny-read', 'src/a.txt'], script)
  const typed = f.run(['--allow-write', 'src', '--allow-delete', 'src', '--deny-read', 'src/a.txt'], script)
  assert.deepEqual([edit.status, edit.stdout], [typed.status, typed.stdout])
  assert.doesNotMatch(edit.stdout, /old/)
})

test('a folder with write alone is named in a warning with the option that helps, and in the notice', { skip }, t => {
  const f = fixture(t)
  mkdirSync(join(f.project, 'my  lib'))
  const result = f.run(['--allow-write', 'my  lib', '--allow-write', 'src', '--allow-delete', 'src', '--allow-write', 'package.json'], 'cat "$VAJRA_NOTICE_FILE"')
  const said = flat(result.stderr)
  assert.match(said, WARNING)
  assert.match(result.stderr, /my  lib\/ /, 'the name is shown as it is')
  assert.match(said, /deleted in: my lib\/ - /, 'only the folder without delete')
  assert.match(said, /--allow-edit in place of --allow-write/)
  const line = result.stdout.split('\n').find(text => /in place/.test(text)) ?? ''
  assert.match(line, /"my  lib"/)
  assert.match(line, /"package\.json"/)
  assert.doesNotMatch(line, /"src"/)
  assert.match(flat(f.run(['--no-notice', '--allow-write', 'src'], 'true').stderr), WARNING, 'the warning is for the developer, so it does not depend on the notice')
  assert.doesNotMatch(flat(f.run([], 'true').stderr), WARNING, 'nothing is writable')
})

test('a folder inside it that has delete is named as the exception', { skip }, t => {
  const f = fixture(t)
  mkdirSync(join(f.project, 'src', 'gen'))
  writeFileSync(join(f.project, 'src', 'gen', 'g.txt'), 'old\n')
  const result = f.run(['--allow-write', 'src', '--allow-delete', 'src/gen'], 'sed -i s/old/new/ src/gen/g.txt && cat "$VAJRA_NOTICE_FILE"')
  assert.match(result.stdout, /in place: "src" \(but not in "src\/gen", where any edit works\)/, result.stderr)
})

test('the notice says how to change such a file, and says nothing when there is none', () => {
  const text = buildNotice({ writable: ['src'], hidden: [], inPlace: ['src'] })
  assert.match(text, /only by writing into them in place: "src"/)
  assert.match(text, /Device or resource busy/)
  assert.doesNotMatch(buildNotice({ writable: ['src'], hidden: [] }), /in place/)
})

test('--deny-read on a name at the top of the project hides it, and takes away new files there', { skip }, t => {
  const f = fixture(t)
  for (const name of ['docs', './docs/', join(f.project, 'docs')]) {
    const result = f.run(['--allow-edit', 'src', '--deny-read', name], 'ls docs keep.txt; echo x > new.txt || echo REFUSED; echo new > src/a.txt && echo CHANGED')
    assert.deepEqual(result.stdout.trim().split('\n'), ['keep.txt', 'REFUSED', 'CHANGED'], result.stderr)
    assert.match(flat(result.stderr), /new files cannot be created at the project root because hidden docs is there/)
  }
  const file = f.run(['--deny-read', 'keep.txt'], 'cat keep.txt || echo HIDDEN')
  assert.match(file.stdout, /HIDDEN/, file.stderr)
  const deeper = f.run(['--deny-read', 'docs/b.txt'], 'ls docs; echo x > new.txt && echo MADE')
  assert.match(deeper.stdout, /MADE/, 'a name further inside leaves the top as it was')
  // Said by a policy of the person's own, it is a contradiction to be told about.
  writeFileSync(join(f.root, 'own.json'), JSON.stringify({ version: 1, default: { read: true, create: true } }))
  assert.notEqual(f.run(['--policy', join(f.root, 'own.json'), '--deny-read', 'docs'], 'true').status, 0)
})

test('a folder opened or hidden for the run is not listed among the read-only ones', { skip }, t => {
  const f = fixture(t)
  assert.match(flat(f.run([], 'true').stderr), /read-only folders in the default policy: docs\/, src\//)
  assert.match(flat(f.run(['--allow-edit', 'src/'], 'true').stderr), /read-only folders in the default policy: docs\/\./)
  assert.doesNotMatch(flat(f.run(['--allow-edit', 'src', '--deny-read', 'docs'], 'true').stderr), /read-only folders/)
  assert.match(flat(f.run(['--allow-edit', 'src/a.txt'], 'true').stderr), /read-only folders in the default policy: docs\/, src\//, 'one file in it is not the folder')
})
