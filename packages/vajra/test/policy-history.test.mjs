import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Every control-page edit rewrites `.vajra.json`; a wrong click must be reversible.
 * The page saves the text it replaces under the state directory, and `vajra undo`
 * restores a saved copy through the same validation as an edit.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { savePolicy, saveRights } = await import(pathToFileURL(join(dist, 'panel', 'rights.js')).href)
const trust = await import(pathToFileURL(join(dist, 'guard', 'policy-trust.js')).href)
const history = await import(pathToFileURL(join(dist, 'guard', 'policy-history.js')).href)

const policyText = policy => JSON.stringify(policy, null, 2) + '\n'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-policy-history-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, state, join(project, 'src'), join(project, 'docs')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'src', 'a.ts'), 'x\n')
  writeFileSync(join(project, 'docs', 'note.md'), 'x\n')
  const historyDir = join(state, 'vajra', 'policy-history', createHash('sha256').update(project).digest('hex').slice(0, 32))
  const childEnv = () => {
    const out = {
      ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '',
    }
    delete out.VAJRA_HEADLESS
    delete out.VAJRA_PRESET
    return out
  }
  const vajra = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { cwd, env: childEnv(), encoding: 'utf-8', timeout: 30_000 })
  // Page edits run in this process, so they read the state directory from its environment.
  const edit = fn => {
    const previousHome = process.env.HOME
    const previousState = process.env.XDG_STATE_HOME
    process.env.HOME = home
    process.env.XDG_STATE_HOME = state
    try { return fn() } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
      if (previousState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previousState
    }
  }
  const entries = () => existsSync(historyDir) ? readdirSync(historyDir).sort() : []
  const entryTexts = () => entries().map(name => readFileSync(join(historyDir, name), 'utf-8'))
  const current = () => readFileSync(join(project, '.vajra.json'), 'utf-8')
  return { root, project, home, state, env: { XDG_STATE_HOME: state }, historyDir, childEnv, vajra, edit, entries, entryTexts, current }
}

const base = { version: 1, paths: { 'src/': { write: true } } }

test('a page edit saves the text it replaced, private and named by its time and hash', t => {
  const f = fixture(t)
  const before = policyText(base)
  writeFileSync(join(f.project, '.vajra.json'), before)
  f.edit(() => saveRights(f.project, 'docs/', true, { read: true, write: true, delete: false, create: false }))
  assert.equal(f.entries().length, 1)
  const [name] = f.entries()
  assert.match(name, /^\d+-[0-9a-f]{8}\.json$/, name)
  assert.equal(name.split('-')[1].replace('.json', ''), createHash('sha256').update(before).digest('hex').slice(0, 8))
  assert.equal(readFileSync(join(f.historyDir, name), 'utf-8'), before)
  assert.equal(statSync(f.historyDir).mode & 0o777, 0o700)
  assert.equal(statSync(join(f.historyDir, name)).mode & 0o777, 0o600)
})

test('the history keeps the newest 20 copies and deletes the older ones', async t => {
  const f = fixture(t)
  const texts = []
  let policy = { version: 1, network: { mode: 'restricted', allow: ['host0.example:443'] } }
  writeFileSync(join(f.project, '.vajra.json'), policyText(policy))
  texts.push(policyText(policy))
  for (let i = 1; i <= 25; i++) {
    policy = { version: 1, network: { mode: 'restricted', allow: [`host${i}.example:443`] } }
    texts.push(policyText(policy))
    f.edit(() => savePolicy(f.project, policy))
    // Names carry a millisecond time; keep consecutive edits apart so their
    // order is their age. Poll for the clock to move past this edit's
    // millisecond instead of sleeping a fixed 2 ms: a timer can fire ~1 ms
    // early, which put two edits in the same millisecond (same name, one
    // copy silently overwritten) on a fast machine.
    const editedAt = Date.now()
    while (Date.now() <= editedAt) await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.equal(f.entries().length, 20)
  const kept = f.entryTexts().sort()
  // The first five copies (texts 0-4) are gone; the copy of text 24 is the newest.
  for (const gone of texts.slice(0, 5)) assert.ok(!kept.includes(gone), 'an older copy was deleted')
  assert.ok(kept.includes(texts[24]))
  assert.ok(kept.includes(texts[5]))
})

test('saving a text that is already the newest entry adds no second copy', t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, paths: { 'src/': { write: true }, 'docs/': { write: true } } }))
  assert.equal(f.entries().length, 1)
  // Put the file back to the saved text by hand, then edit again: the text being
  // replaced is the newest entry, so recording it again would only duplicate it.
  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, network: { mode: 'open' } }))
  assert.equal(f.entries().length, 1)
  assert.equal(f.entryTexts()[0], policyText(base))
})

test('vajra undo --list shows the copies newest first, with what each would change', t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, paths: { 'src/': { write: true } }, network: { mode: 'open' } }))
  f.edit(() => savePolicy(f.project, { version: 1, paths: { 'src/': { write: true }, 'docs/': { write: true } }, network: { mode: 'open' } }))
  const result = f.vajra(['undo', '--list'])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.equal(lines.length, 2)
  // Newest first: the copy saved by the second edit differs from the file only in the docs/ rule.
  assert.match(lines[0], /docs\//)
  assert.doesNotMatch(lines[0], /network/)
  assert.match(lines[1], /network/)
  assert.match(lines[0], /\d{4}-\d{2}-\d{2}T/)
  assert.match(lines[1], /\d{4}-\d{2}-\d{2}T/)
})

test('vajra undo restores one step back, and two steps back on request', t => {
  const one = fixture(t)
  const a = policyText(base)
  writeFileSync(join(one.project, '.vajra.json'), a)
  one.edit(() => savePolicy(one.project, { version: 1, paths: { 'src/': { write: true }, 'docs/': { write: true } } }))
  const restored = one.vajra(['undo', '--yes'])
  assert.equal(restored.status, 0, restored.stderr)
  assert.equal(one.current(), a)
  assert.match(restored.stdout, /running session is not changed/)
  assert.match(restored.stdout, /vajra restart/)

  const two = fixture(t)
  writeFileSync(join(two.project, '.vajra.json'), a)
  two.edit(() => savePolicy(two.project, { version: 1, network: { mode: 'open' } }))
  two.edit(() => savePolicy(two.project, { version: 1, paths: { 'docs/': { write: true } } }))
  const backTwo = two.vajra(['undo', '--steps', '2', '--yes'])
  assert.equal(backTwo.status, 0, backTwo.stderr)
  assert.equal(two.current(), a)
})

test('an undo is itself undoable', t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, network: { mode: 'open' } }))
  const undone = f.current()
  assert.equal(f.vajra(['undo', '--yes']).status, 0)
  assert.equal(f.current(), policyText(base))
  assert.equal(f.vajra(['undo', '--yes']).status, 0)
  assert.equal(f.current(), undone)
})

test('a saved copy that can no longer start is refused and the file is left as it was', t => {
  const f = fixture(t)
  mkdirSync(join(f.project, 'gone'))
  writeFileSync(join(f.project, '.vajra.json'), policyText({ version: 1, paths: { 'gone/': { write: true } } }))
  f.edit(() => savePolicy(f.project, { version: 1, paths: { 'src/': { write: true } } }))
  const before = f.current()
  const count = f.entries().length
  rmSync(join(f.project, 'gone'), { recursive: true })
  const result = f.vajra(['undo', '--yes'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /refused|does not exist/)
  assert.equal(f.current(), before, 'the current file is untouched')
  assert.equal(f.entries().length, count, 'the refused undo left no copy of its own behind')
})

test('an undo after a session that began with no policy file is recorded as trusted', t => {
  const f = fixture(t)
  const restored = policyText(base)
  // The session began with no .vajra.json: its trusted record starts afresh, so this text is not trusted yet.
  const session = trust.beginNoPolicySession(f.project, f.env)
  try {
    f.edit(() => history.savePolicyHistory(f.project, restored, f.env))
    const result = f.vajra(['undo', '--yes'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(f.current(), restored)
    assert.equal(trust.rejectPlantedPolicy(f.project, { env: f.env, ownSession: true }), null, 'the restored file is not moved aside')
    assert.equal(f.current(), restored)
  } finally {
    session.end()
  }
})

test('with no terminal and no --yes, undo refuses and changes nothing', t => {
  const f = fixture(t)
  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, network: { mode: 'open' } }))
  const before = f.current()
  const result = f.vajra(['undo'])
  assert.equal(result.status, 1)
  assert.match(result.stdout + result.stderr, /no terminal|--yes/i)
  assert.equal(f.current(), before)
})

test('a symlinked .vajra.json is never followed', t => {
  const f = fixture(t)
  const targetText = policyText(base)
  writeFileSync(join(f.project, 'src', 'policy.json'), targetText)
  symlinkSync('src/policy.json', join(f.project, '.vajra.json'))
  f.edit(() => history.savePolicyHistory(f.project, policyText({ version: 1, network: { mode: 'open' } }), f.env))
  for (const args of [['undo', '--yes'], ['undo', '--list']]) {
    const result = f.vajra(args)
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /symbolic link|regular file/)
  }
  assert.equal(readFileSync(join(f.project, 'src', 'policy.json'), 'utf-8'), targetText, 'the link target is untouched')
  assert.ok(lstatSync(join(f.project, '.vajra.json')).isSymbolicLink())
})

test('undo refuses the home directory as its project, and bad steps are a usage error', t => {
  const f = fixture(t)
  const home = f.vajra(['undo', '--list'], f.home)
  assert.equal(home.status, 1)
  assert.match(home.stderr, /home directory/)

  writeFileSync(join(f.project, '.vajra.json'), policyText(base))
  f.edit(() => savePolicy(f.project, { version: 1, network: { mode: 'open' } }))
  for (const args of [['undo', '--steps', '0', '--yes'], ['undo', '--steps', 'soon', '--yes'], ['undo', 'extra']]) {
    assert.equal(f.vajra(args).status, 125, args.join(' '))
  }
  const tooFar = f.vajra(['undo', '--steps', '9', '--yes'])
  assert.equal(tooFar.status, 1)
  assert.match(tooFar.stderr, /nothing to restore/)
})

test('a history directory that is a link is refused, and the edit still applies', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-policy-history-link-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const victim = join(root, 'victim')
  for (const dir of [project, home, state, victim, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, '.vajra.json'), policyText(base))
  mkdirSync(join(state, 'vajra'), { recursive: true })
  const hash = createHash('sha256').update(project).digest('hex').slice(0, 32)
  symlinkSync(victim, join(state, 'vajra', 'policy-history'))
  const program = `
    const { savePolicy } = await import(${JSON.stringify(pathToFileURL(join(dist, 'panel', 'rights.js')).href)})
    savePolicy(${JSON.stringify(project)}, { version: 1, network: { mode: 'open' } })
    console.log('saved')`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: project,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: state, DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '' },
    encoding: 'utf-8', timeout: 30_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /saved/)
  assert.match(result.stderr, /policy history/)
  assert.deepEqual(readdirSync(victim), [], 'nothing was written through the link')
  assert.ok(lstatSync(join(state, 'vajra', 'policy-history')).isSymbolicLink())
  assert.match(readFileSync(join(project, '.vajra.json'), 'utf-8'), /open/, 'the edit applied')
  rmSync(root, { recursive: true, force: true })
})
