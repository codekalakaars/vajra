import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * The quiet interactive startup: one status line only by default — no
 * control-page line and no token URL, with the page's address shown on
 * demand by `vajra status` — today's detailed lines under `--verbose`,
 * warnings still shown, no browser opened unless `--open` asks for one,
 * and the control page starting from the balanced policy that is actually
 * running when a project has no `.vajra.json`.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { currentCapabilities } = await import(pathToFileURL(join(dist, 'guard', 'enforcement.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const skipDegraded = skip || ((currentCapabilities({}).abi ?? 0) >= 3 ? false : 'needs a real Landlock ABI of 3 to simulate ABI 2')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-quiet-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"demo"}\n')
  writeFileSync(join(project, '.env'), 'SECRET=sentinel-not-real\n')
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, 'src', 'note.txt'), 'before\n')
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    XDG_DATA_HOME: '',
    XDG_STATE_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_CONFIG_HOME: '',
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    BROWSER: '',
  }
  delete env.VAJRA_HEADLESS
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: 60_000,
  })
  const fake = (name, body) => {
    const file = join(bin, name)
    writeFileSync(file, body)
    chmodSync(file, 0o755)
    return file
  }
  const vajraLines = stderr => stderr.split('\n').filter(line => line.startsWith('vajra:'))
  return { root, project, home, bin, temp, env, run, fake, vajraLines }
}

async function waitFor(predicate, ms = 20_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

test('default interactive run: one status line only, no control-page line and no token URL', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--agent', 'none', '--', 'sh', '-c', 'echo ran-out'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ran-out\n')
  const lines = fx.vajraLines(result.stderr)
  assert.equal(lines.length, 1, result.stderr)
  assert.equal(lines[0], `vajra: ${fx.project}: balanced (not saved; run vajra init to save it); writable package.json, src; 1 hidden (.env); env: filtered; network: restricted to registry.npmjs.org:443`)
  assert.doesNotMatch(result.stderr, /tool caches|run on|agent state granted|Type exit|network: NOT restricted|env: filtered; kept/)
  assert.doesNotMatch(result.stderr, /control page|#token=/, 'the control page is there on demand (vajra status), not printed at every start')
  // The restricted default is the project's own registry and nothing else: nothing here uses an agent.
  assert.equal(existsSync(join(fx.project, '.vajra.json')), false, 'the balanced default writes no file')

  const shell = fx.run(['--agent', 'all'], { input: 'echo from-shell\nexit\n' })
  assert.equal(shell.status, 0, shell.stderr)
  assert.match(shell.stdout, /from-shell/)
  // A shell granted every agent's state adds its cross-agent warning as the
  // one extra line a fresh project legitimately adds.
  assert.equal(fx.vajraLines(shell.stderr).length, 2, shell.stderr)
  assert.match(shell.stderr, /vajra: warning: this shell grants every agent's state/)
  assert.doesNotMatch(shell.stderr, /Type exit to leave|#token=/)
})

test('--verbose prints the detailed startup lines the quiet default folds away', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--verbose', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /control page:|#token=/, 'even verbose startup prints no token address')
  assert.match(result.stderr, new RegExp(`^vajra: run on ${fx.project.replaceAll('/', '\\/')}$`, 'm'))
  assert.match(result.stderr, /^vajra: agent state granted: none$/m)
  assert.match(result.stderr, /^vajra: no \.vajra\.json here, so the balanced default policy applies in memory and nothing was written/m)
  assert.match(result.stderr, /^vajra: hidden: \.env$/m)
  assert.match(result.stderr, /^vajra: writable: package\.json, src$/m)
  assert.match(result.stderr, /^vajra: tool caches for this project: .+[/\\]project-[0-9a-f]+$/m)
  assert.match(result.stderr, /^vajra: env: filtered; kept \d+ of \d+ variables$/m)
  assert.match(result.stderr, /^vajra: network: restricted to registry\.npmjs\.org:443$/m)

  const shell = fx.run(['--verbose'], { input: 'exit\n' })
  assert.match(shell.stderr, /vajra: Type exit to leave\./)
  assert.match(shell.stderr, /vajra: shell on /)
})

test('warnings still appear in the quiet default: the cross-agent warning', { skip }, t => {
  const fx = fixture(t)
  for (const dir of ['.claude', '.codex', '.local/share/opencode']) mkdirSync(join(fx.home, dir), { recursive: true })
  const result = fx.run(['run', '--agent', 'all', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /vajra: warning: this command grants every agent's state, so one agent can read another agent's login/)
  assert.doesNotMatch(result.stderr, /#token=/, 'no token URL is printed by default')
  assert.match(result.stderr, /network: restricted to /)
  assert.doesNotMatch(result.stderr, /agent state granted/)
})

test('warnings still appear in the quiet default: the degraded-sandbox warning', { skip: skipDegraded }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--agent', 'none', '--', 'echo', 'ran'], {
    env: { VAJRA_TEST_LANDLOCK_ABI: '2', VAJRA_ALLOW_DEGRADED: '1' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ran\n')
  assert.match(result.stderr, /^vajra: warning: DEGRADED SANDBOX/m)
  assert.match(result.stderr, /env: filtered; network: restricted to /)
})

test('no browser opens by default or with --no-browser; --open asks the opener', { skip }, t => {
  const fx = fixture(t)
  const openedFile = join(fx.root, 'browser-opened.txt')
  fx.fake('xdg-open', `#!/bin/sh\nprintf '%s\\n' "$1" > ${openedFile}\n`)
  // A display must look present or openBrowser declines before spawning
  // anything; the fake opener on PATH is how an attempt is seen.
  const displayEnv = { DISPLAY: ':99', WAYLAND_DISPLAY: '', BROWSER: '' }

  const plain = fx.run(['run', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
  assert.equal(plain.status, 0, plain.stderr)
  assert.doesNotMatch(plain.stderr, /control page:|#token=/, 'no token URL is printed by default')
  assert.equal(existsSync(openedFile), false, 'nothing opened a browser by default')

  const legacy = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.doesNotMatch(legacy.stderr, /#token=/, '--no-browser prints no token URL either')
  assert.equal(existsSync(openedFile), false, '--no-browser is accepted and opens nothing')

  // `--open` asked for but no opener can run (no display): the address is
  // printed instead, as the fallback it has always been.
  const unopened = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(unopened.status, 0, unopened.stderr)
  assert.match(unopened.stderr, /^vajra: control page: http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+$/m)
  assert.equal(existsSync(openedFile), false, 'and still nothing opened a browser')

  const opened = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
  assert.equal(opened.status, 0, opened.stderr)
  assert.match(opened.stderr, /^vajra: control page opened in your browser$/m)
  assert.doesNotMatch(opened.stderr, /^vajra: control page: http/m)
  assert.match(readFileSync(openedFile, 'utf-8'), /^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+\n$/, 'the opener was given the token address')

  rmSync(openedFile)
  const shell = fx.run(['--open'], { input: 'exit\n', env: displayEnv })
  assert.equal(shell.status, 0, shell.stderr)
  assert.ok(existsSync(openedFile), '--open before the shell (and so before an agent name) opens the page')
})

test('with no .vajra.json the control page starts from the balanced policy, and a restart keeps it plus the edit', { skip }, async t => {
  const fx = fixture(t)
  fx.fake('looper', `#!/bin/sh
if [ -e src/first-started ]; then
  echo wrote-src > src/result.txt
  if cat a.txt >/dev/null 2>&1; then echo visible >> src/result.txt; else echo hidden >> src/result.txt; fi
  exit 0
fi
echo first > src/first-started
while :; do sleep 1; done
`)
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--', 'looper'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  assert.doesNotMatch(output, /#token=/, 'the startup output carries no token address')
  // The address is on demand now: `vajra status` shows it for the running session.
  let port = null
  let token = null
  const addressDeadline = Date.now() + 20_000
  while (token === null && Date.now() < addressDeadline) {
    const listed = fx.run(['status'])
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout)
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'src', 'first-started'))), output)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })

  // The page shows the balanced policy actually running, not a read-only
  // loader default: src and the manifest are writable, .env is hidden.
  const listing = await (await api('/api/list?path=')).json()
  const byName = Object.fromEntries(listing.entries.map(entry => [entry.name, entry]))
  assert.equal(byName.src.rights.write, true)
  assert.equal(byName['package.json'].rights.write, true)
  assert.equal(byName['.env'].rights.read, false)
  assert.equal(byName['a.txt'].rights.read, true)

  const edit = await api('/api/rights', { path: 'a.txt', isDir: false, read: false, write: false, delete: false })
  assert.equal(edit.status, 200, await edit.clone().text().catch(() => ''))
  const saved = JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.env, { mode: 'filtered' }, 'the first edit writes the balanced env, not passthrough')
  assert.deepEqual(saved.paths['src/'], { write: true, delete: true })
  assert.deepEqual(saved.paths['package.json'], { write: true })
  assert.deepEqual(saved.paths['.env'], { read: false })
  assert.deepEqual(saved.paths['a.txt'], { read: false }, 'plus the edit itself')

  assert.equal((await api('/api/apply', {})).status, 202)
  const ended = await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  assert.equal(ended.code, 0, output)
  assert.match(output, /rules changed, restarting the command/)
  // The restarted session still has the balanced rights (src writable)
  // with the edit applied (a.txt now hidden).
  assert.equal(readFileSync(join(fx.project, 'src', 'result.txt'), 'utf-8'), 'wrote-src\nhidden\n')
  const restarted = loadProjectPolicy(fx.project)
  assert.deepEqual(restarted.env, { mode: 'filtered', allow: [], deny: [] })
  assert.equal(restarted.config.files['src/']?.write, true)
})
