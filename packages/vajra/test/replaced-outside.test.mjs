import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// What still holds after the developer's own programs replace files while a session runs, as `git config`, `git switch` and many editors do: by renaming a new one over the name.

const dist = join(import.meta.dirname, '..', 'dist')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const options = { skip: view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`, timeout: 60_000 }

async function replacedDuring(t, args, script) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-replaced-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [home, project] = [join(root, 'home'), join(root, 'project')]
  for (const dir of [home, join(project, 'src'), join(project, 'out')]) mkdirSync(dir, { recursive: true })
  const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', VAJRA_DASHBOARD: '0', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...command) => execFileSync('git', command, { cwd: project, env })
  const replace = (name, text) => { writeFileSync(join(project, 'next'), text); renameSync(join(project, 'next'), join(project, name)) }
  git('init', '-q')
  writeFileSync(join(project, 'src/.env'), 'SECRETONE\n')
  const child = spawn(process.execPath, [join(dist, 'cli/index.js'), 'run', '--headless', '--agent', 'none', '--allow-edit', 'out', ...args, '--', 'sh', '-c', `touch out/ready; n=0; while [ ! -e out/go ] && [ $n -lt 200 ]; do sleep 0.1; n=$((n+1)); done; ${script}; echo END`], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let [stdout, stderr] = ['', '']
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const ended = new Promise(resolve => child.on('close', resolve))
  for (let i = 0; i < 400 && !existsSync(join(project, 'out/ready')) && child.exitCode === null; i++) await delay(50)
  git('config', 'some.key', 'value')
  replace('src/.env', 'SECRETTWO\n')
  writeFileSync(join(project, 'out/go'), '')
  const status = await ended
  return { status, stdout, stderr, config: readFileSync(join(project, '.git/config'), 'utf-8') }
}

test('a hidden file stays hidden when it is replaced, and Git settings stay read-only while Git is read-only', options, async t => {
  const { stdout, stderr, config } = await replacedDuring(t, [], 'cat src/.env; echo "#x" >> .git/config && echo WROTE')
  assert.equal(stdout, 'END\n', stderr)
  assert.doesNotMatch(config, /#x/)
})

test('in commit mode Git settings that were replaced can be changed, and that they differ is reported when the session ends', options, async t => {
  const { status, stdout, stderr, config } = await replacedDuring(t, ['--git', 'commit'], 'cat src/.env; echo "#x" >> .git/config')
  assert.equal(stdout, 'END\n', stderr)
  assert.match(config, /#x/, 'the limit this test describes: once it is fixed, this must fail')
  assert.equal(status, 125)
  assert.match(stderr, /GIT SECURITY FAILURE: .*\.git\/config/)
})
