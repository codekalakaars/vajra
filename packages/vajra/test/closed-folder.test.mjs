import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// A folder the scan for secrets cannot read must not end it: an agent can make one for the next session.

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const options = { skip: !view.works ? `bubblewrap cannot build the view here: ${view.detail}` : process.getuid() === 0 ? 'root reads every folder' : false, timeout: 60_000 }

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-closed-')))
  const [home, project] = [join(root, 'home'), join(root, 'project')]
  for (const dir of [home, join(project, 'src'), join(project, 'api')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, '.env'), 'ROOTSECRET\n'); writeFileSync(join(project, 'api/.env'), 'DEEPSECRET\n'); writeFileSync(join(project, 'src/a.txt'), 'a\n')
  const shut = []
  t.after(() => { for (const dir of shut) try { chmodSync(dir, 0o700) } catch {} ; rmSync(root, { recursive: true, force: true }) })
  const close = (rel, mode = 0) => { const dir = join(project, rel); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, '.env'), 'CLOSEDSECRET\n'); chmodSync(dir, mode); shut.push(dir) }
  const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', MY_API_TOKEN: 'TOKENVALUE' }
  const vajra = (...args) => spawnSync(process.execPath, [join(dist, 'cli/index.js'), ...args], { cwd: project, env, encoding: 'utf-8', timeout: 50_000 })
  return { project, close, vajra }
}
const look = 'cat .env api/.env */.env */*/.env; chmod 700 */closed closed aaa; cat closed/.env src/closed/.env aaa/.env; echo "token[$MY_API_TOKEN]"; echo END'

for (const [what, prepare] of [
  ['at the top, before the secrets', f => f.close('aaa')],
  ['further inside', f => f.close('src/closed')],
  ['that opens only by name', f => f.close('closed', 0o100)],
]) {
  test(`a folder that cannot be read ${what} hides itself and nothing else changes`, options, t => {
    const f = fixture(t)
    prepare(f)
    const { status, stdout, stderr } = f.vajra('run', '--headless', '--agent', 'none', '--', 'sh', '-c', look)
    assert.equal(status, 0, stderr)
    assert.equal(stdout, 'token[]\nEND\n')
    assert.match(f.vajra('init', '--json').stdout, /"\.env": \{\s*"read": false/)
  })
}

test('one inside a folder opened for editing is refused, by name', options, t => {
  const f = fixture(t)
  f.close('src/closed')
  const { status, stdout, stderr } = f.vajra('run', '--headless', '--agent', 'none', '--allow-edit', 'src', '--', 'sh', '-c', look)
  assert.deepEqual([status, stdout], [125, ''])
  assert.match(stderr.replace(/\s+/g, ' '), /"src\/closed" cannot be hidden inside "src\/"/)
})

test('a project that cannot be searched at all does not start', options, t => {
  const f = fixture(t)
  chmodSync(f.project, 0o300)
  try {
    const { status, stdout } = f.vajra('run', '--headless', '--agent', 'none', '--', 'sh', '-c', look)
    assert.deepEqual([status, stdout], [125, ''])
  } finally { chmodSync(f.project, 0o700) }
})
