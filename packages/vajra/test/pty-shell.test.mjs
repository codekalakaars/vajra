import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnPty, ptyAvailable } from './support/pty.mjs'
import { removeTree } from './support/remove-tree.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { listSessions } = await import(pathToFileURL(join(dist, 'activity', 'log.js')).href)
const view = probeBubblewrap()
const ptyProblem = ptyAvailable()
const skip = !view.works ? `bubblewrap cannot build the view here: ${view.detail}`
  : ptyProblem ? `a real pseudo-terminal is unavailable here: ${ptyProblem}`
    : false

test('a terminal launch in a subdirectory widens the project only with --project', { skip }, async t => {
  const fx = fixture(t)
  const subdir = join(fx.project, 'subdir')
  mkdirSync(subdir)
  for (const [flags, expected] of [[[], subdir], [['--project', '..'], fx.project]]) {
    const pty = spawnPty({ argv: [process.execPath, cli, 'run', '--no-browser', '--network', 'open', '--agent', 'none', ...flags, '--', 'pwd'], cwd: subdir, env: fx.env })
    t.after(() => pty.kill())
    const result = await pty.waitExit()
    assert.equal(result.code, 0, pty.output())
    assert.doesNotMatch(pty.output(), /Use that project while working/)
    assert.match(pty.output(), new RegExp(`project: ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.ok(pty.output().includes(subdir), 'the command keeps the subdirectory as its working directory')
  }
})

const FAKE_AGENT = `#!/usr/bin/env node
const fs = require('fs')
const brief = a => a.includes('VAJRA SANDBOX NOTICE') ? '<notice>' : a
const log = s => { try { fs.appendFileSync('out/agent.log', s + '\\n') } catch {} }
log('START args=' + process.argv.slice(2).map(brief).join(' '))
let restored = false
const restore = () => {
  if (restored) return
  restored = true
  try { process.stdout.write('\\x1b[?1049l\\x1b[?25h\\x1b[?2004l\\x1b[?1006l\\x1b[?1000l') } catch {}
  try { process.stdin.setRawMode(false) } catch {}
}
const draw = () => { try { process.stdout.write('\\x1b[H\\x1b[2JFAKEAGENT READY cols=' + process.stdout.columns + ' rows=' + process.stdout.rows + '\\r\\n') } catch {} }
process.stdout.write('\\x1b[?1049h\\x1b[?25l\\x1b[?2004h\\x1b[?1000h\\x1b[?1006h')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
draw()
process.on('SIGWINCH', () => { log('WINCH cols=' + process.stdout.columns + ' rows=' + process.stdout.rows); draw() })
for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
  process.on(name, () => { log('SIGNAL ' + name); restore(); process.exit(0) })
}
if (process.env.FAKE_POKE === '1') {
  const poke = async () => { try { await fetch('https://denied.example.invalid/', { signal: AbortSignal.timeout(8000) }) } catch (e) { log('FETCHERR ' + String(e.message).slice(0, 60)) } }
  poke()
  setInterval(poke, 4000)
}
const agentName = (process.argv[1] || '').split('/').pop()
process.stdin.on('data', d => {
  for (const b of d) {
    // A Ctrl+C keypress is how the real OpenCode leaves and prints its session line; the fake opencode does the same, with the same colours, so a restart can be checked to have read it.
    if (b === 0x03) { restore(); if (agentName === 'opencode') process.stdout.write('  \\x1b[90mSession   \\x1b[0m\\x1b[1mFake session\\x1b[0m\\r\\n  \\x1b[90mContinue  \\x1b[0m\\x1b[1mopencode -s ses_0123456789abcdefABCDEF\\x1b[0m\\r\\n'); process.exit(0) }
    if (b === 0x71) { restore(); process.stdout.write('FAKEAGENT BYE\\r\\n'); process.exit(Number(process.env.FAKE_EXIT_CODE || 0)) }
    if (b === 0x78) { restore(); process.exit(3) }
    if (b === 0x4b) { log('SELF-KILL'); process.kill(process.pid, 'SIGKILL') }
  }
})
setInterval(() => {}, 1000)
`

function fixture(t, { policy } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-pty-')))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const state = join(root, 's')
  const run = join(root, 'run')
  for (const dir of [project, home, bin, state, run, join(project, 'out')]) mkdirSync(dir, { recursive: true })
  chmodSync(run, 0o700)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify(policy ?? {
    version: 1,
    // The fake agent is steered by variables the test sets on the host, so the imported policy states passthrough instead of getting the filtered default.
    env: { mode: 'passthrough' },
    network: { mode: 'open' },
    paths: { 'out/': { write: true, delete: true } },
  }))
  for (const name of ['claude', 'codex', 'opencode']) {
    const file = join(bin, name)
    writeFileSync(file, FAKE_AGENT)
    chmodSync(file, 0o755)
  }
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    SHELL: '/bin/bash',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: run,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  const fx = { root, project, home, bin, state, env }
  t.after(async () => {
    for (const proc of related(root)) { try { process.kill(proc.pid, 'SIGKILL') } catch {} }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && related(root).length > 0) await delay(25)
    await removeTree(root)
  })
  return fx
}

function related(needle) {
  const found = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    try {
      const cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').join(' ')
      const environ = readFileSync(`/proc/${entry}/environ`, 'utf8')
      if (cmd.includes('pty-run.py')) continue
      if (cmd.includes(needle) || environ.includes(needle)) found.push({ pid: Number(entry), cmd: cmd.slice(0, 200) })
    } catch {}
  }
  return found
}

const agentLog = fx => { try { return readFileSync(join(fx.project, 'out', 'agent.log'), 'utf8') } catch { return '' } }

// The fixture's rules reach a session only by naming the file, as a developer would: the checkout file is never read on its own. It goes right after an agent's name, or first for the plain shell.
const AGENT_NAMES = new Set(['claude', 'codex', 'opencode'])
const withPolicy = args => ['--policy', '.vajra.json', ...args]

function start(t, fx, args, { env = {}, cols = 80, rows = 24 } = {}) {
  const pty = spawnPty({ argv: [process.execPath, cli, ...withPolicy(args)], cwd: fx.project, env: { ...fx.env, ...env }, cols, rows })
  t.after(() => pty.kill())
  return pty
}

async function shellPrompt(pty, name = 'ptytest') {
  await pty.ready
  await pty.waitFor(() => pty.output().includes(`vajra(${name}):`), 'the vajra shell prompt', 30_000)
}

async function fakeReady(pty) {
  await pty.ready
  await pty.waitFor(() => pty.output().includes('FAKEAGENT READY'), 'the fake agent to draw', 30_000)
}

function assertSaneTermios(term) {
  assert.equal(term.closed, undefined, 'the pty should still be queryable')
  assert.ok((term.lflag & 0o10) !== 0, `ECHO should be on, lflag=${term.lflag.toString(8)}`)
  assert.ok((term.lflag & 0o2) !== 0, `ICANON should be on, lflag=${term.lflag.toString(8)}`)
  assert.ok((term.lflag & 0o1) !== 0, `ISIG should be on, lflag=${term.lflag.toString(8)}`)
}

const escapeAt = (text, seq) => text.indexOf(seq)

test('pty: shell exit codes -- exit, exit 3 and Ctrl-D', { skip }, async t => {
  for (const [keys, code] of [['exit\r', 0], ['exit 3\r', 3], ['\x04', 0]]) {
    const fx = fixture(t)
    const pty = start(t, fx, ['--name', 'ptytest'])
    await shellPrompt(pty)
    pty.write(keys)
    const ended = await pty.waitExit(30_000)
    assert.equal(ended.code, code, `keys ${JSON.stringify(keys)} gave ${JSON.stringify(ended)}\n${pty.output()}`)
  }
})

test('pty: a direct agent\'s own exit code comes through vajra', { skip }, async t => {
  const fx = fixture(t)
  const three = start(t, fx, ['claude'])
  await fakeReady(three)
  three.write('x')
  assert.equal((await three.waitExit(30_000)).code, 3)

  const seven = start(t, fx, ['claude'], { env: { FAKE_EXIT_CODE: '7' } })
  await fakeReady(seven)
  seven.write('q')
  assert.equal((await seven.waitExit(30_000)).code, 7)
})

test('pty: Ctrl-C interrupts the foreground command only, and idle Ctrl-C keeps the shell', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  // Wait for the marker the shell prints just before exec'ing sleep, instead of a fixed 800ms that a loaded machine can outlast (Ctrl-C would then land on the idle shell and the test would pass vacuously).
  pty.write('echo SLEEPRUN; sleep 30\r')
  await pty.waitFor(() => pty.output().includes('SLEEPRUN'), 'sleep to be the foreground job', 15_000)
  pty.write('\x03')
  await pty.waitFor(() => pty.output().includes('vajra(ptytest):'), 'a fresh prompt after Ctrl-C', 15_000)
  pty.write('echo AFTERCTRLC\r')
  await pty.waitFor(() => pty.output().includes('AFTERCTRLC'), 'the shell to survive Ctrl-C', 15_000)
  pty.write('\x03')
  await delay(600)
  pty.write('echo IDLEOK\r')
  await pty.waitFor(() => pty.output().includes('IDLEOK'), 'the shell to survive an idle Ctrl-C', 15_000)
  assert.equal(pty.exited(), null, 'the session is still running after two Ctrl-Cs')
  pty.write('exit 5\r')
  assert.equal((await pty.waitExit(30_000)).code, 5)
})

test('pty: Ctrl-Z, jobs, bg and fg job control inside the shell', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('echo SLEEPRUN; sleep 30\r')
  await pty.waitFor(() => pty.output().includes('SLEEPRUN'), 'sleep to be the foreground job', 15_000)
  pty.write('\x1a')
  await pty.waitFor(() => /Stopped\s+sleep 30/.test(pty.output()), 'the stopped job notice', 15_000)
  pty.write('jobs\r')
  await pty.waitFor(() => pty.output().includes('Stopped'), 'jobs to list the stopped sleep', 15_000)
  const bgMark = pty.mark()
  pty.write('bg\r')
  await pty.waitFor(() => pty.output().slice(bgMark).includes('sleep 30 &'), 'bg to run the job in the background', 15_000)
  pty.write('jobs\r')
  await pty.waitFor(() => /Running\s+sleep 30/.test(pty.output().slice(bgMark)), 'jobs to list the job as running', 15_000)
  const fgMark = pty.mark()
  pty.write('fg\r')
  await pty.waitFor(() => pty.output().slice(fgMark).includes('sleep 30'), 'fg to bring sleep to the foreground', 15_000)
  pty.write('\x03')
  await pty.waitFor(() => pty.output().includes('vajra(ptytest):'), 'a prompt after fg and Ctrl-C', 15_000)
  pty.write('echo JOBOK\r')
  await pty.waitFor(() => pty.output().includes('JOBOK'), 'the shell to work after fg', 15_000)
  pty.write('exit 0\r')
  assert.equal((await pty.waitExit(30_000)).code, 0)
})

test('pty: window resize reaches stty, COLUMNS/LINES and a full-screen agent (SIGWINCH)', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('stty size; echo SIZE1=$COLUMNS,$LINES\r')
  await pty.waitFor(() => pty.output().includes('SIZE1=80,24'), 'the initial size', 15_000)
  const mark = pty.mark()
  pty.resize(40, 132)
  await delay(700)
  pty.write('stty size; echo SIZE2=$COLUMNS,$LINES\r')
  await pty.waitFor(() => pty.output().slice(mark).includes('40 132') && pty.output().slice(mark).includes('SIZE2=132,40'), 'the resized shell to see 132x40', 15_000)
  pty.write('exit 0\r')
  assert.equal((await pty.waitExit(30_000)).code, 0)

  const agent = start(t, fx, ['claude'])
  await fakeReady(agent)
  agent.resize(33, 111)
  await agent.waitFor(() => agentLog(fx).includes('WINCH cols=111 rows=33'), 'the agent to get SIGWINCH at the new size', 15_000)
  agent.write('q')
  assert.equal((await agent.waitExit(30_000)).code, 0)
})

test('pty: an agent killed mid-screen (SIGKILL on the alternate screen) leaves a sane terminal', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['claude'])
  await fakeReady(pty)
  const altEnter = escapeAt(pty.output(), '\x1b[?1049h')
  assert.ok(altEnter >= 0, 'the fake agent entered the alternate screen')
  pty.write('K')
  const ended = await pty.waitExit(30_000)
  assert.equal(ended.code, 137, `SIGKILL should come through as 137\n${pty.output()}`)
  const after = pty.output().slice(altEnter)
  for (const seq of ['\x1b[?1049l', '\x1b[?25h', '\x1b[?2004l', '\x1b[?1006l', '\x1b[?1000l']) {
    assert.ok(after.includes(seq), `the terminal restore should emit ${JSON.stringify(seq)} after the agent died\n---\n${after.replaceAll('\x1b', '<ESC>')}`)
  }
  const summaryAt = after.indexOf('vajra: session ')
  assert.ok(summaryAt > after.indexOf('\x1b[?1049l'), 'the summary must not be printed onto the alternate screen')
  assertSaneTermios(await pty.termios())
})

test('pty: an agent killed mid-screen inside the shell leaves a sane prompt', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('claude\r')
  await fakeReady(pty)
  const mark = pty.mark()
  pty.write('K')
  await pty.waitFor(() => pty.output().slice(mark).includes('vajra(ptytest):'), 'the shell prompt after the killed agent', 15_000)
  const sinceKill = pty.output().slice(mark)
  const promptAt = sinceKill.indexOf('vajra(ptytest):')
  const beforePrompt = sinceKill.slice(0, promptAt)
  assert.ok(beforePrompt.includes('\x1b[?1049l'), `leaving the alternate screen should precede the prompt\n---\n${beforePrompt.replaceAll('\x1b', '<ESC>')}`)
  assert.ok(beforePrompt.includes('\x1b[?25h'), 'the cursor should be shown again before the prompt')
  pty.write('echo STILLALIVE\r')
  await pty.waitFor(() => pty.output().includes('STILLALIVE'), 'commands to work after the killed agent', 15_000)
  pty.write('exit 6\r')
  assert.equal((await pty.waitExit(30_000)).code, 6)
  assertSaneTermios(await pty.termios())
})

// Leaving the alternate screen a second time makes a terminal restore a cursor it saved earlier (seen in tmux), so
// what follows is printed over the text above it. Entering it first saves the cursor where it is now.
const LEAVES_ALONE = /(?<!\x1b\[\?1049h)\x1b\[\?1049l/

test('pty: Vajra\'s own screen reset keeps the cursor where the agent left it', { skip }, async t => {
  const fx = fixture(t)
  const agent = start(t, fx, ['claude'])
  await fakeReady(agent)
  agent.write('q')
  assert.equal((await agent.waitExit(30_000)).code, 0)
  const after = agent.output().split('FAKEAGENT BYE')[1]
  assert.ok(after.includes('\x1b[?1049l'), 'the reset is still sent')
  assert.doesNotMatch(after, LEAVES_ALONE)

  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('echo ONE$((1))\r')
  await pty.waitFor(() => /ONE1[\s\S]*vajra\(ptytest\):/.test(pty.output()), 'the next prompt', 15_000)
  pty.write('exit 0\r')
  assert.equal((await pty.waitExit(30_000)).code, 0)
  assert.ok(pty.output().includes('\x1b[?1049l'), 'the prompt still resets the screen')
  assert.doesNotMatch(pty.output(), LEAVES_ALONE)
})

test('pty: SIGTERM to vajra reaches the agent, which restores the screen itself', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['claude'])
  await fakeReady(pty)
  pty.signal('SIGTERM', 'leader')
  const ended = await pty.waitExit(30_000)
  assert.match(agentLog(fx), /SIGNAL SIGTERM/, `the agent should get SIGTERM gracefully, not SIGKILL from the namespace teardown\n${agentLog(fx)}`)
  assert.ok(pty.output().includes('\x1b[?1049l'), 'the alternate screen is left')
  assert.equal(ended.code, 0, 'the fake agent exits 0 on SIGTERM, and that code is its own')
  assertSaneTermios(await pty.termios())
})

test('pty: SIGTERM to a plain vajra shell ends the session (bash ignores SIGTERM)', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.signal('SIGTERM', 'leader')
  await pty.waitExit(30_000)
  assertSaneTermios(await pty.termios())
  const goneDeadline = Date.now() + 15_000
  while (Date.now() < goneDeadline && related(fx.root).filter(p => !p.cmd.includes('pty-run')).length > 0) await delay(50)
  assert.deepEqual(related(fx.root).filter(p => !p.cmd.includes('pty-run')), [], 'nothing of the session is left running')
})

test('pty: nothing of Vajra\'s own is printed while an agent is on the screen (proxy denial)', { skip }, async t => {
  const fx = fixture(t, {
    policy: { version: 1, env: { mode: 'passthrough' }, paths: { 'out/': { write: true, delete: true } } },
  })
  const pty = start(t, fx, ['claude'], { env: { FAKE_POKE: '1' } })
  await fakeReady(pty)
  await pty.waitFor(() => agentLog(fx).includes('FETCHERR'), 'the denied fetch to be refused', 30_000)
  await delay(1500)
  pty.write('q')
  const ended = await pty.waitExit(30_000)
  assert.equal(ended.code, 0)
  const out = pty.output()
  const enter = escapeAt(out, '\x1b[?1049h')
  const leave = out.indexOf('\x1b[?1049l', enter)
  assert.ok(enter >= 0 && leave > enter, 'the agent\'s alternate-screen span should be in the recording')
  const during = out.slice(enter, leave)
  assert.ok(!during.includes('vajra:'), `no vajra: line may land on the agent's screen\n---\n${during.replaceAll('\x1b', '<ESC>')}`)
})

test('pty: restart via `vajra restart` resumes the agent and the prompt, once', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('claude\r')
  await fakeReady(pty)
  const restart = spawnSync(process.execPath, [cli, 'restart'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(restart.status, 0, `vajra restart failed:\n${restart.stdout}\n${restart.stderr}`)
  await pty.waitFor(() => (agentLog(fx).match(/^START /gm) ?? []).length >= 2, 'the agent to be resumed', 30_000)
  const starts = agentLog(fx).split('\n').filter(line => line.startsWith('START'))
  assert.equal(starts.length, 2)
  assert.match(starts[1], /--continue/, 'the resumed agent gets its continue flag')
  await pty.waitFor(() => pty.output().includes('rules changed, restarting the shell'), 'the restart line', 15_000)
  assert.equal((pty.output().match(/rules changed, restarting/g) ?? []).length, 1, 'the restart line is printed once')
  await pty.waitFor(() => (pty.output().match(/FAKEAGENT READY/g) ?? []).length >= 2, 'the resumed agent to draw', 15_000)
  const beforeQuit = pty.mark()
  pty.write('q')
  await pty.waitFor(() => pty.output().slice(beforeQuit).includes('vajra(ptytest):'), 'the prompt after the resumed agent', 15_000)
  const afterResume = pty.output().slice(beforeQuit)
  assert.equal((afterResume.match(/vajra\(ptytest\):/g) ?? []).length, 1, 'exactly one prompt after the resumed agent ends its first screen')
  pty.write('exit 4\r')
  assert.equal((await pty.waitExit(30_000)).code, 4)
  assertSaneTermios(await pty.termios())
})

test('pty: restart resumes opencode in the session it printed as it closed, directly and from the shell, and resizing reaches it through the relay', { skip }, async t => {
  const fx = fixture(t)
  // OpenCode's state may only be made under HOME, so its state home belongs under the fixture home here.
  fx.env.XDG_STATE_HOME = join(fx.home, '.local', 'state')
  // The launch names one session; the fake opencode prints another as it closes (as a person switching conversations inside OpenCode would leave), and the printed one must win.
  const pty = start(t, fx, ['opencode', '-s', 'ses_aaaaaaaaaaaaaaaaaaaaaaaa'])
  await fakeReady(pty)
  pty.resize(33, 111)
  await pty.waitFor(() => agentLog(fx).includes('WINCH cols=111 rows=33'), 'the resized terminal to reach opencode through its relay', 15_000)
  const restart = spawnSync(process.execPath, [cli, 'restart'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(restart.status, 0, `vajra restart failed:\n${restart.stdout}\n${restart.stderr}`)
  await pty.waitFor(() => (agentLog(fx).match(/^START /gm) ?? []).length >= 2, 'opencode to be resumed', 30_000)
  const starts = agentLog(fx).split('\n').filter(line => line.startsWith('START'))
  assert.equal(starts.length, 2)
  assert.match(starts[1], /-s ses_0123456789abcdefABCDEF/, 'the resumed opencode gets the session it printed as it closed')
  assert.doesNotMatch(starts[1], /ses_aaaaaaaaaaaaaaaaaaaaaaaa/, 'the launch session does not win over the printed one')
  assert.doesNotMatch(starts[1], /--continue/, 'the newest conversation in the project is never resumed instead')
  pty.write('q')
  assert.equal((await pty.waitExit(30_000)).code, 0)

  const fx2 = fixture(t)
  fx2.env.XDG_STATE_HOME = join(fx2.home, '.local', 'state')
  const shell = start(t, fx2, ['--name', 'ptytest'])
  await shellPrompt(shell)
  shell.write('opencode\r')
  await fakeReady(shell)
  const restart2 = spawnSync(process.execPath, [cli, 'restart'], { cwd: fx2.project, env: fx2.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(restart2.status, 0, `vajra restart failed:\n${restart2.stdout}\n${restart2.stderr}`)
  await shell.waitFor(() => (agentLog(fx2).match(/^START /gm) ?? []).length >= 2, 'the shell opencode to be resumed', 30_000)
  const starts2 = agentLog(fx2).split('\n').filter(line => line.startsWith('START'))
  assert.equal(starts2.length, 2, 'opencode started by hand in the shell also goes through the relay')
  assert.match(starts2[1], /-s ses_0123456789abcdefABCDEF/)
  const beforeQuit = shell.mark()
  shell.write('q')
  await shell.waitFor(() => shell.output().slice(beforeQuit).includes('vajra(ptytest):'), 'the prompt after the resumed opencode', 15_000)
  shell.write('exit 0\r')
  assert.equal((await shell.waitExit(30_000)).code, 0)
})

test('pty: TERM, COLORTERM, LANG, LC_* and SHELL reach a filtered shell; the prompt names the session, once, even in bash/sh', { skip }, async t => {
  const fx = fixture(t, {
    policy: {
      version: 1,
      network: { mode: 'open' },
      env: { mode: 'filtered' },
      paths: { 'out/': { write: true, delete: true } },
    },
  })
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('echo "ENVV=$TERM|$COLORTERM|$LANG|$LC_ALL|$SHELL"\r')
  await pty.waitFor(() => pty.output().includes('ENVV=xterm-256color|truecolor|en_US.UTF-8|en_US.UTF-8|/bin/bash'), 'the filtered environment to keep the terminal variables', 15_000)
  let mark = pty.mark()
  pty.write('bash\r')
  await pty.waitFor(() => pty.output().slice(mark).includes('vajra(ptytest):'), 'the nested bash prompt to still name the session', 15_000)
  const nested = pty.output().slice(mark)
  const nestedPrompt = nested.slice(nested.lastIndexOf('vajra(ptytest):'))
  assert.ok(!nestedPrompt.startsWith('vajra(ptytest):vajra('), 'the nested prompt is not doubled')
  pty.write('echo NESTEDOK\r')
  await pty.waitFor(() => pty.output().includes('NESTEDOK'), 'the nested bash to work', 15_000)
  pty.write('exit\r')
  await pty.waitFor(() => pty.output().includes('vajra(ptytest):'), 'the outer prompt after nested bash exits', 15_000)
  mark = pty.mark()
  pty.write('sh\r')
  await pty.waitFor(() => pty.output().slice(mark).includes('vajra(ptytest):'), 'the sh prompt', 15_000)
  pty.write('echo SHOK; exit\r')
  await pty.waitFor(() => pty.output().slice(mark).includes('SHOK'), 'sh to work', 15_000)
  assert.ok(pty.output().slice(mark).includes('vajra(ptytest):'), 'sh\'s prompt names the session')
  mark = pty.mark()
  pty.write('exec bash\r')
  await pty.waitFor(() => pty.output().slice(mark).includes('vajra(ptytest):'), 'the exec\'d bash prompt to name the session', 15_000)
  const execLine = pty.output().slice(mark)
  const at = execLine.indexOf('vajra(ptytest):')
  assert.ok(!execLine.slice(at).startsWith('vajra(ptytest):vajra('), 'the exec prompt is not doubled')
  pty.write('echo EXECEDOK\r')
  await pty.waitFor(() => pty.output().includes('EXECEDOK'), 'the exec\'d bash to work', 15_000)
  pty.write('exit 3\r')
  assert.equal((await pty.waitExit(30_000)).code, 3)
})

test('pty: stdin from a pipe or /dev/null runs the commands then exits; stdout piped does not break', { skip }, async t => {
  const fx = fixture(t)
  const piped = spawnSync(process.execPath, [cli, ...withPolicy(['--name', 'ptytest'])], {
    cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000, input: 'echo PIPEHELLO\nexit 3\n',
  })
  assert.equal(piped.status, 3, piped.stderr)
  assert.match(piped.stdout, /PIPEHELLO/)
  const eof = spawnSync(process.execPath, [cli, ...withPolicy(['--name', 'ptytest'])], {
    cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000, input: 'echo PIPEEOF\n',
  })
  assert.equal(eof.status, 0, eof.stderr)
  assert.match(eof.stdout, /PIPEEOF/)
  const devnull = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${cli}" --policy .vajra.json --name ptytest < /dev/null`], {
    cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000,
  })
  assert.equal(devnull.status, 0, devnull.stderr)

  const outer = spawnPty({ argv: ['bash', '--noprofile', '--norc', '-i'], cwd: fx.project, env: fx.env })
  t.after(() => outer.kill())
  await outer.ready
  outer.write(`"${process.execPath}" "${cli}" --name ptytest | cat\r`)
  await outer.waitFor(() => outer.output().includes('vajra(ptytest):'), 'the piped shell prompt', 30_000)
  outer.write('echo PIPEOUT\r')
  await outer.waitFor(() => outer.output().includes('PIPEOUT'), 'output through the pipe', 15_000)
  outer.write('exit 0\r')
  await outer.waitFor(() => (outer.output().match(/bash-\d+\.\d+\$ /g) ?? []).length >= 2, 'the outer prompt after the piped vajra', 15_000)
  outer.write('exit\r')
  await outer.waitExit(15_000)
})

test('pty helper: a paste the terminal holds does not stop it reading output or answering the next command', { skip: ptyProblem || false }, async t => {
  const pty = spawnPty({ argv: ['sh', '-c', 'stty raw -echo; sleep 20'], cwd: tmpdir(), env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
  t.after(() => pty.kill())
  await pty.ready
  pty.write('x'.repeat(100000))
  const started = Date.now()
  const term = await pty.termios()
  assert.equal(term.closed, undefined, 'the helper answered while the paste was still held')
  assert.ok(Date.now() - started < 5000, `the answer should come at once, not after the program ended (${Date.now() - started} ms)`)
})

test('pty: a very long input line and a 1 MB output burst neither hang nor drop', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  const before = pty.byteLength()
  pty.write(`python3 -c "import sys; sys.stdout.write('y'*1048576)"; echo BURSTDONE-$?\r`)
  await pty.waitFor(() => pty.output().includes('BURSTDONE-0'), 'the 1 MB burst to finish', 60_000)
  assert.ok(pty.byteLength() - before >= 1048576, `the burst should deliver its bytes (saw ${pty.byteLength() - before})`)
  const mark = pty.mark()
  pty.write(`echo ${'x'.repeat(3000)} | wc -c\r`)
  await pty.waitFor(() => pty.output().slice(mark).includes('3001'), 'a 3000-character line to be counted whole', 30_000)
  const long = pty.mark()
  pty.write(`echo ${'x'.repeat(100000)} | wc -c\r`)
  await pty.waitFor(() => /[\r\n]100001[\r\n]/.test(pty.output().slice(long)), 'a 100000-character line to arrive whole', 60_000)
  const alive = pty.mark()
  pty.write('echo ALIVE-$((20+22))\r')
  await pty.waitFor(() => pty.output().slice(alive).includes('ALIVE-42'), 'the session to answer after a 100000-character line', 30_000)
  pty.write('exit 0\r')
  assert.equal((await pty.waitExit(30_000)).code, 0)
})

test('pty: SIGHUP (the terminal closing) ends the session, leaves nothing running, and closes the record', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['claude'])
  await fakeReady(pty)
  const before = related(fx.root).filter(proc => !proc.cmd.includes('pty-run.py'))
  assert.ok(before.some(proc => proc.cmd.includes('bwrap')), 'the session tree is running before the hangup')
  assert.ok(before.some(proc => proc.cmd.includes('claude')), 'the agent is running before the hangup')
  pty.hup()
  await pty.waitExit(30_000)
  const hupDeadline = Date.now() + 15_000
  while (Date.now() < hupDeadline && related(fx.root).filter(proc => !proc.cmd.includes('pty-run.py')).length > 0) await delay(50)
  const after = related(fx.root).filter(proc => !proc.cmd.includes('pty-run.py'))
  assert.deepEqual(after, [], `nothing of the session may survive SIGHUP:\n${after.map(p => `${p.pid} ${p.cmd}`).join('\n')}`)
  const sessions = listSessions(join(fx.state, 'vajra', 'activity'))
  const mine = sessions.filter(s => s.meta.project === fx.project)
  assert.ok(mine.length >= 1, 'a session record exists')
  assert.ok(mine.every(s => s.meta.endedAt !== undefined), `every record for this project is closed:\n${JSON.stringify(mine.map(s => s.meta.endedAt))}`)
})

test('pty: no leftover session processes for the plain shell either', { skip }, async t => {
  const fx = fixture(t)
  const pty = start(t, fx, ['--name', 'ptytest'])
  await shellPrompt(pty)
  pty.write('exit 0\r')
  assert.equal((await pty.waitExit(30_000)).code, 0)
  const cleanDeadline = Date.now() + 15_000
  while (Date.now() < cleanDeadline && related(fx.root).filter(p => !p.cmd.includes('pty-run')).length > 0) await delay(50)
  assert.deepEqual(related(fx.root).filter(p => !p.cmd.includes('pty-run')), [], 'nothing is left after a clean shell exit')
  assert.ok(existsSync(join(fx.state, 'vajra', 'activity')), 'the activity record directory exists')
})
