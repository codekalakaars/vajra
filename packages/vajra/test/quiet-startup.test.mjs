import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { controlCall } from './support/control-socket.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { currentCapabilities } = await import(pathToFileURL(join(dist, 'guard', 'enforcement.js')).href)
const { loadProjectPolicy } = await import(pathToFileURL(join(dist, 'guard', 'project-policy.js')).href)
const { controlSocketPath } = await import(pathToFileURL(join(dist, 'session', 'control.js')).href)
const { readDashboardRecord } = await import(pathToFileURL(join(dist, 'ui', 'server.js')).href)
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

test('default interactive run: labelled status lines only, no token URL', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--agent', 'none', '--', 'sh', '-c', 'echo ran-out'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ran-out\n')
  const lines = fx.vajraLines(result.stderr)
  assert.equal(lines.length, 3, result.stderr)
  // Piped stderr has no terminal width to wrap to, so each label is one stable line.
  assert.deepEqual(result.stderr.trim().split('\n'), [
    `vajra: project: ${fx.project}`,
    '  policy: balanced (not saved; run vajra init to save it)',
    '  writable: none (read-only)',
    '  hidden: .env',
    '  env: filtered',
    '  network: restricted to registry.npmjs.org:443',
    'vajra: warning: new files cannot be created at the project root because hidden .env is there. Move the hidden name into a folder hidden as a whole (such as secrets/), or remove it, to allow creating files at the root again.',
    'vajra: warning: read-only folders in the default policy: src/. Run vajra init to choose folders to make writable, or allow them in the dashboard (vajra ui).',
  ])
  assert.doesNotMatch(result.stderr, /tool caches|run on|agent state granted|Type exit|network: NOT restricted|env: filtered; kept/)
  assert.doesNotMatch(result.stderr, /#token=/, 'no session token address is printed at any start')
  assert.equal(existsSync(join(fx.project, '.vajra.json')), false, 'the balanced default writes no file')

  const shell = fx.run(['--agent', 'all'], { input: 'echo from-shell\nexit\n' })
  assert.equal(shell.status, 0, shell.stderr)
  assert.match(shell.stdout, /from-shell/)
  assert.equal(fx.vajraLines(shell.stderr).length, 4, shell.stderr)
  assert.match(shell.stderr, /vajra: warning: this shell grants every agent's state/)
  assert.doesNotMatch(shell.stderr, /Type exit to leave|#token=/)
})

test('a project with many writable folders: labelled lines, grouped shared parents, and the folder warning said once', { skip }, t => {
  const fx = fixture(t)
  const writable = ['node_modules', 'target', 'packages/one/node_modules', 'packages/one/src', 'packages/one/test', 'packages/two/src', 'packages/two/test']
  for (const rel of writable) mkdirSync(join(fx.project, rel), { recursive: true })
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({
    version: 1,
    paths: { ...Object.fromEntries(writable.map(rel => [`${rel}/`, { write: true }])), '.env': { read: false } },
  }))
  const result = fx.run(['run', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 0, result.stderr)
  // Paths sharing a parent are grouped once, exactly, and every other path is spelled out: nothing is dropped.
  assert.match(result.stderr, /^ {2}writable: .*packages\/one\/\{node_modules, src, test\}/m)
  assert.match(result.stderr, /^ {2}writable: .*packages\/two\/\{src, test\}/m)
  assert.match(result.stderr, /^ {2}writable: .*node_modules, .*target/m)
  assert.doesNotMatch(result.stderr, /\.\.\.|more paths/, 'no writable path is hidden behind an ellipsis')
  assert.match(result.stderr, /^vajra: project: /m)
  assert.match(result.stderr, /^ {2}policy: \.vajra\.json$/m)
  assert.match(result.stderr, /^ {2}hidden: \.env$/m)
  assert.match(result.stderr, /^ {2}network: restricted to /m)
  // The dependency-folder warning is one sentence followed by its folders, not one sentence per folder.
  assert.equal([...result.stderr.matchAll(/these folders are writable/g)].length, 1, result.stderr)
  assert.match(result.stderr, /these folders are writable\. Changes there do not show in git diff, and run when you build or test: /)
  assert.match(result.stderr, /node_modules\//)
  assert.match(result.stderr, /packages\/one\/node_modules\//)
  assert.match(result.stderr, /target\//)
})

test('the quiet status names blocked root creation and the folders that can be made writable', { skip }, t => {
  const fx = fixture(t)
  mkdirSync(join(fx.project, 'src', 'sub'), { recursive: true })
  mkdirSync(join(fx.project, 'components'))
  mkdirSync(join(fx.project, 'custom'))
  writeFileSync(join(fx.project, 'src', 'index.js'), 'old\n')
  writeFileSync(join(fx.project, 'src', 'sub', 'keep.js'), 'keep\n')
  writeFileSync(join(fx.project, 'src', '.env'), 'SECRET=sentinel-not-real\n')
  const result = fx.run(['run', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /^ {2}writable: none \(read-only\)$/m, result.stderr)
  assert.match(result.stderr, /^ {2}hidden: \.env, src\/\.env$/m)
  assert.match(result.stderr, /vajra: warning: new files cannot be created at the project root because hidden \.env is there/)
  // src/ holds a secret, so it is not offered as a folder to make writable.
  assert.match(result.stderr, /vajra: warning: read-only folders in the default policy: components\/, custom\/\. Run vajra init to choose folders to make writable, or allow them in the dashboard \(vajra ui\)\./)
})

test('--verbose prints the detailed startup lines the quiet default folds away', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--verbose', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /#token=/, 'even verbose startup prints no token address')
  assert.match(result.stderr, new RegExp(`^vajra: run on ${fx.project.replaceAll('/', '\\/')}$`, 'm'))
  assert.match(result.stderr, /^vajra: agent state granted: none$/m)
  assert.match(result.stderr, /^vajra: no \.vajra\.json here, so the balanced default policy applies in memory and nothing was written/m)
  assert.match(result.stderr, /^vajra: hidden: \.env$/m)
  assert.match(result.stderr, /vajra: warning: new files cannot be created at the project root because hidden \.env is there/)
  assert.doesNotMatch(result.stderr, /^vajra: writable: /m, 'nothing is writable by default')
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
  assert.match(result.stderr, /^ {2}env: filtered$/m)
  assert.match(result.stderr, /^ {2}network: restricted to /m)
})

test('no browser opens by default or with --no-browser; --open opens the dashboard once per command even without a terminal', { skip }, async t => {
  const fx = fixture(t)
  const openedFile = join(fx.root, 'browser-opened.txt')
  fx.fake('xdg-open', `#!/bin/sh\nprintf '%s\\n' "$1" >> ${openedFile}\n`)
  const displayEnv = { DISPLAY: ':99', WAYLAND_DISPLAY: '', BROWSER: '' }
  const openedUrls = () => existsSync(openedFile) ? readFileSync(openedFile, 'utf-8').split('\n').filter(Boolean) : []
  const recordNow = () => readDashboardRecord({ ...fx.env, ...displayEnv })
  try {
    const plain = fx.run(['run', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(plain.status, 0, plain.stderr)
    assert.doesNotMatch(plain.stderr, /#token=/, 'no token URL is printed by default')
    assert.deepEqual(openedUrls(), [], 'nothing opened a browser by default (the dashboard autostart needs a terminal)')

    const legacy = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(legacy.status, 0, legacy.stderr)
    assert.doesNotMatch(legacy.stderr, /#token=/, '--no-browser prints no token URL either')
    assert.deepEqual(openedUrls(), [], '--no-browser is accepted and opens nothing')

    // --headless means no dashboard or browser at all, so it wins over --open and starts nothing.
    const headless = fx.run(['run', '--headless', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(headless.status, 0, headless.stderr)
    assert.deepEqual(openedUrls(), [], '--headless --open opened a browser')
    assert.equal(recordNow(), null, '--headless --open started a dashboard')

    // An explicit --open is honoured without a terminal: the dashboard starts, exactly one tab is opened for this command, and the token address is never printed.
    const opened = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(opened.status, 0, opened.stderr)
    assert.equal(openedUrls().length, 1, `expected one opened tab, got ${openedUrls().join(', ')}`)
    const record = recordNow()
    assert.ok(record, '--open did not start the dashboard')
    assert.equal(openedUrls()[0], `http://127.0.0.1:${record.port}/#${record.token}`)
    assert.ok(!opened.stderr.includes(record.token), '--open printed the token address at session start')
    assert.doesNotMatch(opened.stderr, /#token=/)
    assert.match(opened.stderr, /dashboard opened in your browser/)

    // --no-browser still wins over --open.
    const suppressed = fx.run(['run', '--open', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(suppressed.status, 0, suppressed.stderr)
    assert.equal(openedUrls().length, 1, '--no-browser --open opened a tab')

    // A tab is now watching (any authenticated poll counts): an automatic start would stay quiet, an explicit --open opens anyway — once.
    const viewed = await fetch(`http://127.0.0.1:${record.port}/api/sessions`, { headers: { Authorization: `Bearer ${record.token}` } })
    assert.equal(viewed.status, 200)
    await viewed.text()
    const again = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: displayEnv })
    assert.equal(again.status, 0, again.stderr)
    assert.equal(openedUrls().length, 2, '--open with a watching tab did not open exactly one more tab')
    assert.equal(openedUrls()[1], openedUrls()[0], '--open started a second dashboard instead of opening the running one')
    assert.equal(recordNow().pid, record.pid)

    // VAJRA_DASHBOARD=0 also turns only the automatic start off, not an explicit --open.
    const optedOut = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'], { env: { ...displayEnv, VAJRA_DASHBOARD: '0' } })
    assert.equal(optedOut.status, 0, optedOut.stderr)
    assert.equal(openedUrls().length, 3, '--open under VAJRA_DASHBOARD=0 did not open')

    // The plain shell takes the same option before its command.
    const shell = fx.run(['--open', '--agent', 'none'], { input: 'echo from-shell\nexit\n', env: displayEnv })
    assert.equal(shell.status, 0, shell.stderr)
    assert.match(shell.stdout, /from-shell/)
    assert.equal(openedUrls().length, 4, '--open before the shell did not open the dashboard')
    assert.ok(!shell.stderr.includes(record.token), 'the shell printed the token address')

    // The direct agent commands take the same root option before the agent name.
    fx.fake('claude', '#!/bin/sh\necho agent-ran\n')
    const agent = fx.run(['--open', 'claude', '--version'], { env: displayEnv })
    assert.equal(agent.status, 0, agent.stderr)
    assert.match(agent.stdout, /agent-ran/)
    assert.equal(openedUrls().length, 5, '--open before an agent name did not open the dashboard')
    assert.ok(!agent.stderr.includes(record.token), 'the agent session printed the token address')
  } finally {
    try { fx.run(['ui', '--stop'], { env: displayEnv }) } catch {}
  }
  assert.equal(recordNow(), null, 'the dashboard was left running')
})

test('session --open with no browser to open still starts the dashboard and says to run vajra ui for the address', { skip }, t => {
  const fx = fixture(t)
  const openedFile = join(fx.root, 'browser-opened.txt')
  fx.fake('xdg-open', `#!/bin/sh\nprintf '%s\\n' "$1" >> ${openedFile}\n`)
  try {
    // The fixture has no DISPLAY, WAYLAND_DISPLAY or BROWSER, so there is no opener to ask.
    const result = fx.run(['run', '--open', '--agent', 'none', '--', 'sh', '-c', 'true'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /run `vajra ui` for the address/, result.stderr)
    assert.equal(existsSync(openedFile), false, 'an opener was called with no display to open it on')
    const record = readDashboardRecord(fx.env)
    assert.ok(record, '--open started no dashboard when the browser could not be opened')
    assert.ok(!result.stderr.includes(record.token), 'the token address was printed')
    assert.doesNotMatch(result.stderr, /#token=/)
  } finally {
    try { fx.run(['ui', '--stop']) } catch {}
  }
  assert.equal(readDashboardRecord(fx.env), null, 'the dashboard was left running')
})

test('with no .vajra.json the control socket starts from the balanced policy, and a restart keeps it plus the edit', { skip }, async t => {
  const fx = fixture(t)
  rmSync(join(fx.project, '.env'))
  // Nested, so it stays hidden without taking root create away.
  writeFileSync(join(fx.project, 'src', '.env'), 'SECRET=sentinel-not-real\n')
  fx.fake('looper', `#!/bin/sh
if [ -e first-started ]; then
  echo restarted > result.txt
  if cat src/note.txt >/dev/null 2>&1; then echo visible >> result.txt; else echo hidden >> result.txt; fi
  exit 0
fi
echo first > first-started
while :; do sleep 1; done
`)
  const child = spawn(process.execPath, [cli, 'run', '--agent', 'none', '--', 'looper'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  assert.doesNotMatch(output, /#token=/, 'the startup output carries no token address')
  const socket = controlSocketPath(child.pid, fx.env)
  assert.ok(socket !== null, `no control socket path for the session:\n${output}`)
  const addressDeadline = Date.now() + 20_000
  while (!existsSync(socket) && Date.now() < addressDeadline) await delay(200)
  assert.ok(existsSync(socket), `no control socket for the session:\n${output}`)
  const api = (path, body) => controlCall(socket, path, body ? { method: 'POST', body } : {})
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'first-started'))), output)

  const listing = await (await api('/api/list?path=')).json()
  const inSrc = await (await api('/api/list?path=src')).json()
  const byName = Object.fromEntries(listing.entries.map(entry => [entry.name, entry]))
  assert.equal(byName.src.rights.write, false)
  assert.equal(byName['package.json'].rights.write, false)
  assert.equal(inSrc.entries.find(entry => entry.name === '.env').rights.read, false)
  assert.equal(inSrc.entries.find(entry => entry.name === 'note.txt').rights.read, true)

  const edit = await api('/api/rights', { path: 'src/note.txt', isDir: false, read: false, write: false, delete: false })
  assert.equal(edit.status, 200, await edit.clone().text().catch(() => ''))
  const saved = JSON.parse(readFileSync(join(fx.project, '.vajra.json'), 'utf-8'))
  assert.deepEqual(saved.env, { mode: 'filtered' }, 'the first edit writes the balanced env, not passthrough')
  assert.deepEqual(saved.default, { create: true })
  assert.equal(saved.paths['src/'], undefined)
  assert.equal(saved.paths['package.json'], undefined)
  assert.deepEqual(saved.paths['src/.env'], { read: false })
  assert.deepEqual(saved.paths['src/note.txt'], { read: false }, 'plus the edit itself')

  assert.equal((await api('/api/apply', {})).status, 202)
  const ended = await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  assert.equal(ended.code, 0, output)
  assert.match(output, /rules changed, restarting the command/)
  assert.equal(readFileSync(join(fx.project, 'result.txt'), 'utf-8'), 'restarted\nhidden\n')
  const restarted = loadProjectPolicy(fx.project)
  assert.deepEqual(restarted.env, { mode: 'filtered', allow: [], deny: [] })
  assert.equal(restarted.config.files['src/'], undefined)
})
