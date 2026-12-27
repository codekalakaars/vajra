import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { probeBubblewrap } = await load('view/launch.js')
const { MAX_PROTECTED_NAMES } = await load('view/plan.js')
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 120_000 }

function fixture(t, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-crowded-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(root, 'home'))
  const fill = (folder, count) => { for (let i = 0; i < count; i += 1) writeFileSync(join(project, folder, `f${i}`), 'old\n') }
  fill('.', files)
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), DISPLAY: '', WAYLAND_DISPLAY: '' }
  const run = (flags, script) => spawnSync(process.execPath, [join(dist, 'cli/index.js'), 'run', '--headless', '--agent', 'none', ...flags, '--', 'sh', '-c', script], { cwd: project, env, encoding: 'utf-8', timeout: 60_000 })
  return { root, project, fill, run }
}
const flat = text => text.replace(/\s+/g, ' ')

test('a project with thousands of files at its top starts: they are read-only, and new ones go in a folder', options, t => {
  const f = fixture(t, 20_000)
  const result = f.run(['--allow-edit', 'src'], 'ls | wc -l; cat f19999; echo x > f7 || echo REFUSED; echo x > new || echo NONEW; echo x > src/new && echo MADE')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split('\n'), ['20001', 'old', 'REFUSED', 'NONEW', 'MADE'])
  assert.match(flat(result.stderr), /new files cannot be created at the project root because it holds 20001 names/)
  assert.equal(readFileSync(join(f.project, 'f7'), 'utf-8'), 'old\n')
})

test('up to the limit nothing changes, and it really fits in one sandbox', options, t => {
  // src/ is a name too.
  const f = fixture(t, MAX_PROTECTED_NAMES - 1)
  const result = f.run([], 'echo x > new && echo MADE; echo x > f7 || echo REFUSED')
  assert.deepEqual([result.status, result.stdout.trim().split('\n')], [0, ['MADE', 'REFUSED']], result.stderr)
  assert.doesNotMatch(flat(result.stderr), /more than Vajra can protect/)
})

test('where it cannot work, the reason is said before anything runs', options, t => {
  const f = fixture(t, 3000)
  writeFileSync(join(f.root, 'own.json'), JSON.stringify({ version: 1, default: { read: true, create: true } }))
  const asked = f.run(['--policy', join(f.root, 'own.json')], 'echo RAN')
  assert.deepEqual([asked.status, asked.stdout], [125, ''])
  assert.match(flat(asked.stderr), /new files cannot be allowed in the project root: it holds 3001 names/)
  writeFileSync(join(f.project, '.env'), 'SECRET\n')
  const beside = f.run([], 'echo RAN')
  assert.deepEqual([beside.status, beside.stdout], [125, ''])
  assert.match(flat(beside.stderr), /the project root holds 3002 names beside "\.env", which is hidden/)
  assert.doesNotMatch(beside.stderr, /SECRET/)
})
