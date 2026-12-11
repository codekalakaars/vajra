import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The short summary printed when a session ends: files changed and hosts
 * refused, from what finishActivity already computed. Interactive runs print
 * it; headless runs print nothing extra unless `--summary` is given. Sessions
 * that need bubblewrap are skipped with the usual reason when it is missing.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { sessionSummaryLines } = await import(pathToFileURL(join(dist, 'activity', 'session-summary.js')).href)
const { summarize } = await import(pathToFileURL(join(dist, 'activity', 'summary.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-session-summary-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const state = join(root, 'state')
  for (const dir of [project, home, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'src', 'a.txt'), 'before\n')
  // The refused-host probe lives in the project before the session starts, so
  // the before/after comparison does not count it as a change. It speaks to
  // the egress proxy exactly as a confined program would.
  writeFileSync(join(project, 'probe.mjs'), `
import net from 'node:net'
const proxy = new URL(process.env.HTTPS_PROXY)
await new Promise(resolve => {
  const socket = net.connect(Number(proxy.port), proxy.hostname)
  socket.setTimeout(3000, () => { socket.destroy(); resolve() })
  socket.on('connect', () => socket.write('CONNECT refused.example:443 HTTP/1.1\\r\\nHost: refused.example:443\\r\\n\\r\\n'))
  socket.on('data', () => { socket.destroy(); resolve() })
  socket.on('error', () => resolve())
})
`)
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    // No display is needed to run a confined command, and none must leak in.
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
    XAUTHORITY: '',
  }
  delete env.VAJRA_HEADLESS
  const vajra = (args, extra = {}) => spawnSync('node', [cli, ...args], {
    cwd: project,
    env: { ...env, ...extra },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  return { root, project, home, state, vajra }
}

const writesAndRefusal = 'printf x > src/one.txt; printf y > README.md; node probe.mjs; exit 7'

test('interactive: two files written and a host refused prints the summary and one suggestion, exit code unchanged', { skip }, t => {
  const fx = fixture(t)
  const run = fx.vajra(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', writesAndRefusal])
  assert.equal(run.status, 7, run.stderr)
  assert.match(run.stderr, /vajra: session shell@project: 2 files changed \(README\.md, src\/one\.txt\); 1 host refused \(refused\.example:443 — not in the allowlist\); see vajra activity show last/)
  const suggestionLines = run.stderr.split('\n').filter(line => line.startsWith('vajra: suggestion:'))
  assert.equal(suggestionLines.length, 1, run.stderr)
  assert.match(suggestionLines[0], /vajra config set \S+ network\.allow refused\.example:443/)
})

test('interactive: a session that does nothing prints no summary', { skip }, t => {
  const fx = fixture(t)
  const run = fx.vajra(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(run.stderr, /vajra: session:/)
  assert.doesNotMatch(run.stderr, /vajra: suggestion:/)
})

test('headless: nothing extra without --summary, and the summary with it', { skip }, t => {
  const fx = fixture(t)
  const headless = fx.vajra(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', writesAndRefusal])
  assert.equal(headless.status, 7, headless.stderr)
  assert.doesNotMatch(headless.stderr, /vajra: session:/)
  assert.doesNotMatch(headless.stderr, /vajra: suggestion:/)

  const forced = fx.vajra(['run', '--headless', '--summary', '--agent', 'none', '--', 'sh', '-c', writesAndRefusal])
  // The same command rewrites the same files (counted modified by mtime) and
  // is refused again: the summary prints both, and the exit code is the
  // command's own either way.
  assert.equal(forced.status, 7, forced.stderr)
  assert.match(forced.stderr, /vajra: session shell@project: .*1 host refused \(refused\.example:443 — not in the allowlist\); see vajra activity show last/)
  assert.match(forced.stderr, /vajra: suggestion: vajra config set \S+ network\.allow refused\.example:443/)
})

test('a hostile file name cannot forge a line of the summary', { skip }, t => {
  const fx = fixture(t)
  // A name carrying ESC and a newline is legal on Linux and must reach the
  // terminal only as visible \xNN markers on the one summary line.
  writeFileSync(join(fx.project, 'hostile.mjs'), "import fs from 'node:fs'\nfs.writeFileSync('evil\\u001b[31m\\nforged.txt', 'x')\n")
  const run = fx.vajra(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'node hostile.mjs'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /vajra: session shell@project: 1 file changed \(evil\\x1b\[31m\\x0aforged\.txt\); see vajra activity show last/)
  assert.doesNotMatch(run.stderr, /\x1b/, 'no raw ESC reached the terminal')
  assert.doesNotMatch(run.stderr, /^forged\.txt$/m)
  assert.doesNotMatch(run.stderr, /^vajra: forged/m)
})

test('the summary line names the reason when every refused host shares it, and not when they differ', () => {
  const one = sessionSummaryLines({
    summary: summarize([{ kind: 'net', t: 1, host: 'one.example', port: 443, outcome: 'denied', reason: 'Denied one.example:443; add it to the network allowlist in .vajra.json to permit it.' }]),
    agent: null, network: 'restricted', exitCode: 1,
  })
  assert.match(one[0], /1 host refused \(one\.example:443 — not in the allowlist\)/, one.join('\n'))

  const mixed = sessionSummaryLines({
    summary: summarize([
      { kind: 'net', t: 1, host: 'one.example', port: 443, outcome: 'denied', reason: 'Denied one.example:443; add it to the network allowlist in .vajra.json to permit it.' },
      { kind: 'net', t: 2, host: 'two.example', port: 443, outcome: 'denied', reason: 'Could not resolve two.example.' },
    ]),
    agent: null, network: 'restricted', exitCode: 1,
  })
  assert.match(mixed[0], /2 hosts refused \(one\.example:443, two\.example:443\)/, mixed.join('\n'))
})

test('the formatter prints nothing for an empty session and stays within four sanitised lines', () => {
  const empty = { summary: summarize([]), agent: null, network: 'restricted' }
  assert.deepEqual(sessionSummaryLines(empty), [])

  const events = [
    { kind: 'change', t: 1, op: 'created', path: 'a\nvajra: forged.txt' },
    { kind: 'change', t: 2, op: 'modified', path: 'b\x1b[31m.txt' },
    { kind: 'change', t: 3, op: 'deleted', path: 'c.txt' },
    { kind: 'change', t: 4, op: 'created', path: 'd.txt' },
    { kind: 'net', t: 5, host: 'one.example', port: 443, outcome: 'denied' },
    { kind: 'net', t: 6, host: 'two.example', port: 443, outcome: 'denied' },
  ]
  const lines = sessionSummaryLines({ summary: summarize(events), agent: 'claude', network: 'restricted' })
  assert.ok(lines.length >= 1 && lines.length <= 4, lines.join('\n'))
  for (const line of lines) {
    assert.doesNotMatch(line, /\n|\x1b/, 'a forged newline or raw ESC would be a second line on the terminal')
  }
  assert.match(lines[0], /4 files changed \(a\\x0avajra: forged\.txt, d\.txt, b\\x1b\[31m\.txt, … \+1 more\); 2 hosts refused \(one\.example:443, two\.example:443\)/)
  assert.equal(lines.filter(line => line.startsWith('vajra: suggestion:')).length, 1)
  assert.match(lines[1], /vajra config set claude network\.allow one\.example:443/)
})

test('after a run that succeeded, a refused host is not suggested for opening', () => {
  const events = [{ kind: 'net', t: 1, host: 'telemetry.example', port: 443, outcome: 'denied' }]
  const ok = sessionSummaryLines({ summary: summarize(events), agent: 'claude', network: 'restricted', exitCode: 0 })
  assert.match(ok[0], /1 host refused \(telemetry\.example:443\)/)
  assert.equal(ok.filter(line => line.startsWith('vajra: suggestion:')).length, 0, ok.join('\n'))
  assert.match(ok.join('\n'), /the run succeeded without them, so nothing needs allowing/)
  // A failed run still gets the exact command, since the refusal may be why it failed.
  const failed = sessionSummaryLines({ summary: summarize(events), agent: 'claude', network: 'restricted', exitCode: 1 })
  assert.match(failed.join('\n'), /vajra: suggestion: vajra config set claude network\.allow telemetry\.example:443/)
})
