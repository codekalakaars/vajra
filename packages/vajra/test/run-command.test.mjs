import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * `vajra run` and `vajra claude` start one command directly under the same three layers as the
 * shell, but grant only that agent's own state. These tests use fake agents in a temporary bin
 * directory and a throwaway HOME with every agent's state, so a leak into another agent's
 * login is a real kernel result, not a policy summary.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const AGENTS = ['claude', 'opencode', 'codex', 'antigravity']
const OWN_DIR = {
  claude: '.claude',
  opencode: '.local/share/opencode',
  codex: '.codex',
  antigravity: '.gemini/antigravity-cli',
}
// The antigravity profile's binary is `agy`, so its fake is written under that name.
const BINARY = { antigravity: 'agy' }

const probeSnippet = () => AGENTS.map(name => `if stat "$HOME/${OWN_DIR[name]}" >/dev/null 2>&1; then echo "PRESENT ${name}"; else echo "ENOENT ${name}"; fi`).join('\n')

function fakeAgent(dir, name, extra = '') {
  const own = OWN_DIR[name]
  const script = `#!/bin/sh
echo "fake ${name}"
cat "$HOME/${own}/marker" 2>/dev/null || echo own-marker-missing
echo wrote > "$HOME/${own}/written" && echo own-wrote
${probeSnippet()}
${extra}
`
  const file = join(dir, BINARY[name] ?? name)
  writeFileSync(file, script)
  chmodSync(file, 0o755)
}

function makeFixture(t, { policy = { version: 1, paths: { 'out/': { write: true } } }, agents = AGENTS, state = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-run-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  mkdirSync(join(project, 'out'), { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(bin)
  mkdirSync(temp)
  for (const name of AGENTS) {
    const dir = join(home, OWN_DIR[name])
    if (!state) continue
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'marker'), `${name}-marker\n`)
  }
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id'), 'host-key\n')
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify(policy))
  for (const name of agents) fakeAgent(bin, name)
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
  }
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: 60_000,
  })
  return { root, project, home, bin, temp, env, run }
}

function assertNoAgentState(output) {
  for (const name of AGENTS) assert.match(output, new RegExp(`ENOENT ${name}`), `${name}'s state must not exist:\n${output}`)
  assert.doesNotMatch(output, /PRESENT (claude|opencode|codex|antigravity)/)
}

/** The profile's own state directories, relative to HOME: exactly what a direct run may create. */
const STATE_DIRS = {
  claude: ['.claude', '.cache/claude-cli-nodejs'],
  opencode: ['.local/share/opencode', '.local/state/opencode', '.cache/opencode', '.config/opencode'],
  codex: ['.codex'],
  antigravity: ['.gemini/antigravity-cli', '.gemini/config/projects'],
}

/** No agent state directory (and no `.claude.json`) was made. The project cache below `.cache` is separate. */
function assertNoCreatedState(home) {
  for (const [name, paths] of Object.entries(STATE_DIRS)) {
    for (const rel of paths) assert.equal(existsSync(join(home, rel)), false, `${name}: ${rel} must not be created`)
  }
  assert.equal(existsSync(join(home, '.claude.json')), false, '.claude.json is a file and must not be made')
}

/** A CLI run that starts one command and keeps it alive, on pipes only (no TTY). */
function startDirect(fixture, args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: fixture.project, env: fixture.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 20_000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }
  return { child, until, output: () => output }
}

const exited = (child) => new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))

/** Stop the CLI if a test failed before it ended by itself. */
function reap(t, child) {
  t.after(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } })
}

/**
 * Processes whose command line names `marker`. A pid read inside the bubblewrap view is a
 * namespace pid, not a host one, so this scans the host process list after the CLI exits.
 */
function processesWith(marker) {
  const found = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const words = readFileSync(`/proc/${entry}/cmdline`, 'utf-8').split('\0')
      const command = words.join(' ')
      if (command.includes(marker)) found.push(`${entry} ${command}`)
    } catch { /* gone or not ours */ }
  }
  return found
}

async function waitFor(predicate, ms = 10_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

test('vajra run --agent claude: only claude state is in the view, and the other two are ENOENT', { skip }, t => {
  const fx = makeFixture(t)
  const script = [
    'cat "$HOME/.claude/marker"',
    'echo wrote > "$HOME/.claude/written" && echo own-wrote',
    probeSnippet(),
    'cat "$HOME/.ssh/id" 2>/dev/null || echo host-key-hidden',
  ].join('\n')
  const result = fx.run(['run', '--verbose', '--no-browser', '--agent', 'claude', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /claude-marker/)
  assert.match(result.stdout, /own-wrote/)
  assert.match(result.stdout, /host-key-hidden/)
  assert.match(result.stdout, /PRESENT claude/)
  for (const other of ['opencode', 'codex', 'antigravity']) assert.match(result.stdout, new RegExp(`ENOENT ${other}`))
  assert.doesNotMatch(result.stdout, /PRESENT (opencode|codex|antigravity)/)
  assert.match(result.stderr, /agent state granted: claude/)
  assert.equal(readFileSync(join(fx.home, '.claude', 'written'), 'utf-8'), 'wrote\n', 'the write reached the real directory')
})

test('vajra <agent> sugar grants only that agent state, for every known agent', { skip }, t => {
  const fx = makeFixture(t)
  for (const name of AGENTS) {
    const result = fx.run(['--verbose', '--no-browser', name])
    assert.equal(result.status, 0, `${name}\n${result.stderr}`)
    assert.match(result.stdout, new RegExp(`${name}-marker`))
    assert.match(result.stdout, /own-wrote/)
    for (const other of AGENTS) {
      assert.match(result.stdout, new RegExp(other === name ? `PRESENT ${other}` : `ENOENT ${other}`), `${name} sees ${other}:\n${result.stdout}`)
    }
    assert.match(result.stderr, new RegExp(`agent state granted: ${name}`))
  }
})

test('--agent none and an unknown command see none of the agents', { skip }, t => {
  const fx = makeFixture(t)
  const none = fx.run(['run', '--verbose', '--no-browser', '--agent', 'none', '--', 'sh', '-c', probeSnippet()])
  assert.equal(none.status, 0, none.stderr)
  assertNoAgentState(none.stdout)
  assert.match(none.stderr, /agent state granted: none/)

  writeFileSync(join(fx.bin, 'mytool'), `#!/bin/sh\n${probeSnippet()}\n`)
  chmodSync(join(fx.bin, 'mytool'), 0o755)
  const unknown = fx.run(['run', '--verbose', '--no-browser', '--', 'mytool'])
  assert.equal(unknown.status, 0, unknown.stderr)
  assertNoAgentState(unknown.stdout)
  assert.match(unknown.stderr, /agent state granted: none/)
})

test('a direct agent run creates its missing state directories with 0700 and the agent can write there', { skip }, t => {
  for (const name of AGENTS) {
    const fx = makeFixture(t, { state: false })
    const result = fx.run(['--verbose', '--no-browser', name])
    assert.equal(result.status, 0, `${name}\n${result.stderr}`)
    assert.match(result.stdout, /own-wrote/, `${name} could not write its state:\n${result.stdout}`)
    for (const rel of STATE_DIRS[name]) {
      const dir = join(fx.home, rel)
      assert.ok(existsSync(dir), `${name}: ${rel} was created:\n${result.stderr}`)
      const info = statSync(dir)
      assert.ok(info.isDirectory(), `${name}: ${rel} is a directory`)
      assert.equal(info.mode & 0o777, 0o700, `${name}: ${rel} is created with mode 0700`)
    }
    assert.equal(existsSync(join(fx.home, '.claude.json')), false, '.claude.json is a file and must not be made')
    const listed = STATE_DIRS[name].map(rel => `~/${rel}`).join(', ')
    const expected = `vajra: created ${name} state ${STATE_DIRS[name].length === 1 ? 'directory' : 'directories'} ${listed}`
    assert.ok(result.stderr.includes(expected), `expected ${JSON.stringify(expected)} in:\n${result.stderr}`)
  }
})

test('antigravity: GEMINI_HOME survives filtered env and is writable in the view, while decoys in ~/.gemini and a sibling are not', { skip }, t => {
  // A filtered-env project, as the balanced default writes: only the chosen agent's
  // variables are kept, so GEMINI_HOME and the T3 variables must be in antigravity's
  // keep list or the launch loses its profile before agy starts.
  const fx = makeFixture(t, { policy: { version: 1, env: { mode: 'filtered' }, paths: { 'out/': { write: true } } } })
  // The T3-style profile: a directory the launcher created, holding its marker. It is
  // a fake path in this throwaway HOME; no real user data is ever named here.
  const profile = join(fx.home, 't3-profile')
  mkdirSync(join(profile, 'antigravity-acp'), { recursive: true })
  writeFileSync(join(profile, 'antigravity-acp', 'marker'), 'profile-marker\n')
  // Decoys that must stay unreadable: a token-shaped file in the shared ~/.gemini
  // parent (never granted) and a sibling directory next to the profile.
  mkdirSync(join(fx.home, '.gemini'), { recursive: true })
  writeFileSync(join(fx.home, '.gemini', 'other-tool-token.json'), 'decoy-secret\n')
  writeFileSync(join(fx.home, '.gemini', 'AGENTS.md'), 'user instructions\n')
  const sibling = join(fx.home, 't3-sibling')
  mkdirSync(sibling)
  writeFileSync(join(sibling, 'secret.txt'), 'sibling-secret\n')
  const fake = join(fx.bin, 'agy')
  writeFileSync(fake, `#!/bin/sh
echo "ARGV:$*"
echo "GEMINI_HOME=\${GEMINI_HOME:-unset}"
echo "T3CODE_THREAD_ID=\${T3CODE_THREAD_ID:-unset}"
echo "OPENAI_API_KEY=\${OPENAI_API_KEY:-unset}"
cat "$GEMINI_HOME/antigravity-acp/marker" 2>/dev/null || echo profile-marker-missing
echo wrote > "$GEMINI_HOME/antigravity-acp/written" && echo profile-wrote
cat "$HOME/.gemini/AGENTS.md" 2>/dev/null || echo user-instructions-missing
cat "$HOME/.gemini/other-tool-token.json" 2>/dev/null || echo decoy-hidden
cat "${sibling}/secret.txt" 2>/dev/null || echo sibling-hidden
`)
  chmodSync(fake, 0o755)
  const acpArgs = ['acp', '--gemini-dir', profile, '--app-data-dir', 'antigravity-acp']
  const result = fx.run(['run', '--headless', '--no-browser', '--no-notice', '--agent', 'antigravity', '--', fake, ...acpArgs], {
    env: { GEMINI_HOME: profile, T3CODE_THREAD_ID: 'thread-1', OPENAI_API_KEY: 'not-antigravitys' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.startsWith(`ARGV:${acpArgs.join(' ')}\n`), `argv reaches agy byte-for-byte, stdout carries only the agent's output; got:\n${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.includes(`GEMINI_HOME=${profile}`), 'GEMINI_HOME is kept by filtered env')
  assert.match(result.stdout, /T3CODE_THREAD_ID=thread-1/)
  assert.match(result.stdout, /OPENAI_API_KEY=unset/, "another agent's variable is not kept for antigravity")
  assert.match(result.stdout, /profile-marker/)
  assert.match(result.stdout, /profile-wrote/)
  assert.match(result.stdout, /user instructions/, 'the named user-config file is readable')
  assert.match(result.stdout, /decoy-hidden/)
  assert.match(result.stdout, /sibling-hidden/)
  assert.doesNotMatch(result.stdout, /decoy-secret|sibling-secret/)
  assert.equal(readFileSync(join(profile, 'antigravity-acp', 'written'), 'utf-8'), 'wrote\n', 'the profile write reached the real directory')
})

test('vajra agy and --agent agy start the antigravity binary with the antigravity profile', { skip }, t => {
  const fx = makeFixture(t)
  const byShortName = fx.run(['--verbose', '--no-browser', 'agy', '-p', 'hi'])
  assert.equal(byShortName.status, 0, byShortName.stderr)
  assert.match(byShortName.stdout, /antigravity-marker/)
  assert.match(byShortName.stdout, /PRESENT antigravity/)
  assert.match(byShortName.stderr, /agent state granted: antigravity/)
  const byAlias = fx.run(['run', '--verbose', '--no-browser', '--agent', 'agy', '--', 'sh', '-c', 'cat "$HOME/.gemini/antigravity-cli/marker"'])
  assert.equal(byAlias.status, 0, byAlias.stderr)
  assert.match(byAlias.stdout, /antigravity-marker/)
})

test('vajra run --agent creates the named agent state, and an inferred known command does too', { skip }, t => {
  const named = makeFixture(t, { state: false })
  const byFlag = named.run(['run', '--verbose', '--no-browser', '--agent', 'codex', '--', 'codex'])
  assert.equal(byFlag.status, 0, byFlag.stderr)
  assert.equal(statSync(join(named.home, '.codex')).mode & 0o777, 0o700)
  assert.match(byFlag.stderr, /vajra: created codex state directory ~\/\.codex/)

  const inferred = makeFixture(t, { state: false })
  const byName = inferred.run(['run', '--verbose', '--no-browser', '--', 'claude'])
  assert.equal(byName.status, 0, byName.stderr)
  assert.equal(statSync(join(inferred.home, '.claude')).mode & 0o777, 0o700)
  assert.match(byName.stderr, /vajra: created claude state director.*~\/\.claude/)
})

test('a symlinked state parent is refused, with nothing created', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const outside = join(fx.root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(fx.home, '.local'))
  const result = fx.run(['--no-browser', 'opencode'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /symbolic link/)
  assert.match(result.stderr, /\.local/)
  assert.equal(readdirSync(outside).length, 0, 'nothing is written through the link')
  assert.equal(existsSync(join(fx.home, '.cache')), false, 'a refused run creates nothing, not even the other targets')
})

test('a state directory override outside HOME is refused, with nothing created', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const outside = join(fx.root, 'xdg-data')
  const result = fx.run(['--no-browser', 'opencode'], { env: { XDG_DATA_HOME: outside } })
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /outside HOME/)
  assert.match(result.stderr, /xdg-data/)
  assert.equal(existsSync(join(outside, 'opencode')), false)
  // Vajra's own control directory (~/.local/state/vajra/control, for the dashboard socket) is
  // made before the launch is even resolved, so a refused run may leave it behind; what the
  // refusal must not leave is any of the agent's state. `.local` itself may therefore exist,
  // but only on the way to vajra's own state, never to opencode's.
  assert.equal(existsSync(join(fx.home, '.local', 'share', 'opencode')), false, 'the other opencode targets are not made either')
  assert.equal(existsSync(join(fx.home, '.local', 'state', 'opencode')), false, 'the other opencode targets are not made either')
  assert.equal(existsSync(join(fx.home, '.cache')), false)
})

test('--agent none, an unknown command and the plain shell create no agent state', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const none = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(none.status, 0, none.stderr)
  assertNoCreatedState(fx.home)
  assert.doesNotMatch(none.stderr, /vajra: created/)

  writeFileSync(join(fx.bin, 'mytool'), '#!/bin/sh\ntrue\n')
  chmodSync(join(fx.bin, 'mytool'), 0o755)
  const unknown = fx.run(['run', '--no-browser', '--', 'mytool'])
  assert.equal(unknown.status, 0, unknown.stderr)
  assertNoCreatedState(fx.home)
  assert.doesNotMatch(unknown.stderr, /vajra: created/)

  const plain = fx.run(['--no-browser'], { input: 'exit\n' })
  assert.equal(plain.status, 0, plain.stderr)
  assertNoCreatedState(fx.home)
  assert.doesNotMatch(plain.stderr, /vajra: created/)
})

test('creating state is idempotent on a second run', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const first = fx.run(['--verbose', '--no-browser', 'codex'])
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stderr, /vajra: created codex state directory ~\/\.codex/)
  const before = statSync(join(fx.home, '.codex')).mode & 0o777

  const second = fx.run(['--no-browser', 'codex'])
  assert.equal(second.status, 0, second.stderr)
  assert.doesNotMatch(second.stderr, /vajra: created/, 'nothing is made the second time')
  assert.equal(statSync(join(fx.home, '.codex')).mode & 0o777, before)
  assert.match(second.stdout, /own-wrote/, 'the agent still writes its state on the second run')
})

test('an existing state directory keeps its permissions and only the missing one is made', { skip }, t => {
  const fx = makeFixture(t, { state: false })
  const claude = join(fx.home, '.claude')
  mkdirSync(claude)
  chmodSync(claude, 0o755)
  const result = fx.run(['--verbose', '--no-browser', 'claude'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(statSync(claude).mode & 0o777, 0o755, 'the existing directory is not chmodded')
  const cache = join(fx.home, '.cache', 'claude-cli-nodejs')
  assert.equal(statSync(cache).mode & 0o777, 0o700, 'the missing directory is made 0700')
  assert.ok(result.stderr.includes('vajra: created claude state directory ~/.cache/claude-cli-nodejs'), result.stderr)
  assert.equal(result.stderr.includes('vajra: created claude state directory ~/.claude'), false, 'an existing directory is not reported as created')
  assert.equal(existsSync(join(fx.home, '.claude.json')), false)
})

test('a shell started by vajra run gets no agent state and creates none', { skip }, t => {
  for (const shell of ['sh', 'bash']) {
    const fx = makeFixture(t, { state: false })
    const result = fx.run(['run', '--verbose', '--no-browser', '--', shell, '-c', probeSnippet()])
    assert.equal(result.status, 0, `${shell}\n${result.stderr}`)
    assertNoAgentState(result.stdout)
    assertNoCreatedState(fx.home)
    assert.match(result.stderr, /agent state granted: none/)
    assert.doesNotMatch(result.stderr, /vajra: created/)
  }
})

test('--agent all grants every existing agent state, warns, and creates nothing', { skip }, t => {
  const fx = makeFixture(t)
  const result = fx.run(['run', '--verbose', '--no-browser', '--agent', 'all', '--', 'sh', '-c', probeSnippet()])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(AGENTS, ['claude', 'opencode', 'codex', 'antigravity'], '--agent all is exactly these four agents')
  for (const name of AGENTS) assert.match(result.stdout, new RegExp(`PRESENT ${name}`))
  assert.match(result.stderr, /agent state granted: .*\(all known agents\)/)
  assert.match(result.stderr, /one agent can read another agent's login/)
  assert.doesNotMatch(result.stderr, /vajra: created/)

  const fresh = makeFixture(t, { state: false })
  const empty = fresh.run(['run', '--no-browser', '--agent', 'all', '--', 'sh', '-c', probeSnippet()])
  assert.equal(empty.status, 0, empty.stderr)
  assertNoAgentState(empty.stdout)
  assertNoCreatedState(fresh.home)
  assert.doesNotMatch(empty.stderr, /vajra: created/, 'all existing state is granted, but none is made')
})

test('a known agent is inferred from the command basename, for every known agent', { skip }, t => {
  const fx = makeFixture(t)
  for (const name of AGENTS) {
    // Antigravity is inferred from its binary's basename, `agy`.
    const result = fx.run(['run', '--verbose', '--no-browser', '--', BINARY[name] ?? name])
    assert.equal(result.status, 0, `${name}\n${result.stderr}`)
    assert.match(result.stdout, new RegExp(`${name}-marker`), `${name} did not read its own state:\n${result.stdout}`)
    for (const other of AGENTS) {
      assert.match(result.stdout, new RegExp(other === name ? `PRESENT ${other}` : `ENOENT ${other}`), `${name} sees ${other}:\n${result.stdout}`)
    }
    assert.match(result.stderr, new RegExp(`agent state granted: ${name}`))
  }
})

test('plain vajra grants the installed agents (here: every one) and prints the direct-start hint', { skip }, t => {
  // This fixture puts every agent's binary on PATH and every state directory in HOME,
  // so the installed-agents default is all four.
  const fx = makeFixture(t)
  const script = `${probeSnippet()}\nexit\n`
  const result = fx.run(['--no-browser'], { input: script })
  assert.equal(result.status, 0, result.stderr)
  for (const name of AGENTS) assert.match(result.stdout, new RegExp(`PRESENT ${name}`))
  assert.match(result.stderr, /one agent can read another agent's login/)
  assert.match(result.stderr, /start one agent directly with: vajra claude/)
})

test('stdout carries only the command output, and its exit code is the process exit code', { skip }, t => {
  const fx = makeFixture(t)
  const result = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'printf "known-line\\n"; exit 7'])
  assert.equal(result.status, 7)
  assert.equal(result.stdout, 'known-line\n')
  assert.match(result.stderr, /vajra:/)
  assert.doesNotMatch(result.stdout, /vajra:/)
})

test('not found is 127, an unusable executable is 126, and a refusal is 125', { skip }, t => {
  const fx = makeFixture(t)
  const notFound = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'no-such-command-for-vajra'])
  assert.equal(notFound.status, 127, notFound.stderr)
  assert.match(notFound.stderr, /command not found/)

  // A file with the execute bit whose interpreter is missing is found, then cannot be run.
  writeFileSync(join(fx.bin, 'badexec'), '#!/nonexistent/interpreter\n')
  chmodSync(join(fx.bin, 'badexec'), 0o755)
  const badExec = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'badexec'])
  assert.equal(badExec.status, 126, badExec.stderr)
  assert.match(badExec.stderr, /could not start badexec/)

  const badAgent = fx.run(['run', '--no-browser', '--agent', 'gemini', '--', 'sh', '-c', 'true'])
  assert.equal(badAgent.status, 125, badAgent.stderr)
  assert.match(badAgent.stderr, /--agent gemini: expected claude, opencode, codex, antigravity, all or none/)

  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'a.txt': { delete: true } } }))
  const badPolicy = fx.run(['run', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'true'])
  assert.equal(badPolicy.status, 125, badPolicy.stderr)
  assert.match(badPolicy.stderr, /vajra:/)
})

test('vajra pi is an unknown command and --agent pi is refused, both 125', { skip }, t => {
  const fx = makeFixture(t)
  // pi support was removed (it was never installed or measured), so `vajra pi` is an
  // unknown word like any other, not a direct agent command.
  const direct = fx.run(['--no-browser', 'pi'])
  assert.equal(direct.status, 125, direct.stderr)
  assert.match(direct.stderr, /vajra: unknown command 'pi'/)
  assert.match(direct.stderr, /Usage: vajra \[options\] \[command\]/)
  assert.doesNotMatch(direct.stderr, /agent state granted/)

  const badAgent = fx.run(['run', '--no-browser', '--agent', 'pi', '--', 'sh', '-c', 'true'])
  assert.equal(badAgent.status, 125, badAgent.stderr)
  assert.match(badAgent.stderr, /--agent pi: expected claude, opencode, codex, antigravity, all or none/)
})

test('a directly started known agent is stopped, restarted and resumed after Apply', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-run-restart-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  mkdirSync(join(project, 'out'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', 'marker'), 'claude-marker\n')
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  writeFileSync(join(bin, 'claude'), `#!/bin/bash
printf '%s\\n' "$@" > out/args-$PPID.txt
for a in "$@"; do
  if [ "$a" = "--continue" ]; then
    echo resumed > out/resumed.txt
    exit 0
  fi
done
touch out/first-started
while :; do sleep 1; done
`)
  chmodSync(join(bin, 'claude'), 0o755)
  const env = {
    ...process.env, HOME: home, TMPDIR: temp, SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '',
  }
  const child = spawn(process.execPath, [cli, '--no-browser', 'claude'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  reap(t, child)
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 25_000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }

  // No token URL is printed at startup any more; `vajra status` shows the
  // running session's control-page address on demand.
  let port = null
  let token = null
  for (let waited = 0; waited < 25_000 && token === null; waited += 200) {
    const listed = spawnSync(process.execPath, [cli, 'status'], { cwd: project, env, encoding: 'utf-8', timeout: 15_000 })
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout ?? '')
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  assert.ok(await waitFor(() => existsSync(join(project, 'out', 'first-started'))), output)

  assert.equal((await api('/api/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false })).status, 200)
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(/rules changed, restarting agent claude/)
  const ended = await exited(child)
  assert.equal(ended.code, 0, output)
  assert.ok(existsSync(join(project, 'out', 'resumed.txt')), output)
  assert.ok(await waitFor(() => processesWith(join(bin, 'claude')).length === 0), `agent process left behind: ${processesWith(join(bin, 'claude')).join('; ')}`)
  assert.ok(await waitFor(() => readdirSync(temp).length === 0), `temporary directories left behind: ${readdirSync(temp).join(', ')}`)
})

test('an unknown command is stopped and restarted with the same argv after Apply', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-run-restart-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  mkdirSync(join(project, 'out'))
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  writeFileSync(join(bin, 'mytool'), `#!/bin/sh
if [ -e out/first-started ]; then
  printf '%s\\n' "$@" > out/second-args.txt
  exit 0
fi
printf '%s\\n' "$@" > out/first-args.txt
touch out/first-started
while :; do sleep 1; done
`)
  chmodSync(join(bin, 'mytool'), 0o755)
  const env = {
    ...process.env, HOME: home, TMPDIR: temp, SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DISPLAY: '', WAYLAND_DISPLAY: '',
  }
  const child = spawn(process.execPath, [cli, '--no-browser', 'run', '--agent', 'none', '--', 'mytool', '--tag=abc'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  reap(t, child)
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 25_000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }
  // No token URL is printed at startup any more; `vajra status` shows the
  // running session's control-page address on demand.
  let port = null
  let token = null
  for (let waited = 0; waited < 25_000 && token === null; waited += 200) {
    const listed = spawnSync(process.execPath, [cli, 'status'], { cwd: project, env, encoding: 'utf-8', timeout: 15_000 })
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout ?? '')
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  assert.ok(await waitFor(() => existsSync(join(project, 'out', 'first-started'))), output)

  assert.equal((await api('/api/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false })).status, 200)
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(/rules changed, restarting the command/)
  const ended = await exited(child)
  assert.equal(ended.code, 0, output)
  assert.equal(readFileSync(join(project, 'out', 'second-args.txt'), 'utf-8'), '--tag=abc\n', 'the same command and arguments were started again')
  assert.ok(await waitFor(() => processesWith(join(bin, 'mytool')).length === 0), `command process left behind: ${processesWith(join(bin, 'mytool')).join('; ')}`)
  assert.ok(await waitFor(() => readdirSync(temp).length === 0), `temporary directories left behind: ${readdirSync(temp).join(', ')}`)
})

/**
 * Start a fake agent with `startArgs`, change a rule through the control page API and Apply,
 * and hand back the exit, everything vajra printed, and the arguments of the restarted run.
 * The fake records its arguments NUL-separated (a notice argument holds newlines) and exits on
 * its second start, so `secondArgs` is exactly what the restart rebuilt. The fake's own and
 * vajra's injected words are told apart by the caller (see withoutVajraNotice).
 */
async function restartFakeAgent(t, agent, startArgs) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-run-restart-args-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  mkdirSync(join(project, 'out'))
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  writeFileSync(join(bin, agent), `#!/bin/bash
printf '%s\\0' "$@" > out/last-args.bin
if [ -e out/first-started ]; then
  cp out/last-args.bin out/second-args.bin
  exit 0
fi
touch out/first-started
while :; do sleep 1; done
`)
  chmodSync(join(bin, agent), 0o755)
  const env = {
    ...process.env, HOME: home, TMPDIR: temp, SHELL: '/bin/bash',
    PATH: `${bin}:${process.env.PATH ?? ''}`, XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CONFIG_HOME: '', XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  }
  // No display variables reach anything these tests start.
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const child = spawn('node', [cli, '--no-browser', agent, ...startArgs], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  reap(t, child)
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 25_000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }
  // No token URL is printed at startup any more; `vajra status` shows the
  // running session's control-page address on demand.
  let port = null
  let token = null
  for (let waited = 0; waited < 25_000 && token === null; waited += 200) {
    const listed = spawnSync(process.execPath, [cli, 'status'], { cwd: project, env, encoding: 'utf-8', timeout: 15_000 })
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout ?? '')
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  assert.ok(await waitFor(() => existsSync(join(project, 'out', 'first-started'))), output)
  assert.equal((await api('/api/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false })).status, 200)
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(/rules changed, restarting/)
  const ended = await exited(child)
  const raw = readFileSync(join(project, 'out', 'second-args.bin'), 'utf-8').split('\0')
  if (raw.at(-1) === '') raw.pop()
  return { ended, output: () => output, secondArgs: raw, temp }
}

/** The restarted run's arguments minus the notice the session launcher injected in front of them. */
function withoutVajraNotice(args, agent) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    if (agent === 'claude' && args[i] === '--append-system-prompt') { i++; continue }
    if (agent === 'codex' && args[i] === '-c' && (args[i + 1] ?? '').startsWith('developer_instructions=')) { i++; continue }
    out.push(args[i])
  }
  return out
}

test('a directly started claude comes back with its model and permission mode, and no prompt, after Apply', { skip }, async t => {
  const { ended, output, secondArgs, temp } = await restartFakeAgent(t, 'claude', ['--model', 'x', '--permission-mode', 'plan', '-p', 'do it'])
  assert.equal(ended.code, 0, output())
  assert.deepEqual(withoutVajraNotice(secondArgs, 'claude'), ['--model', 'x', '--permission-mode', 'plan', '--continue'])
  assert.ok(await waitFor(() => readdirSync(temp).length === 0), `temporary directories left behind: ${readdirSync(temp).join(', ')}`)
})

test('a directly started codex comes back under resume --last with its options, and no prompt, after Apply', { skip }, async t => {
  const { ended, output, secondArgs, temp } = await restartFakeAgent(t, 'codex', ['--model', 'x', '--ask-for-approval', 'never', 'do it'])
  assert.equal(ended.code, 0, output())
  assert.deepEqual(withoutVajraNotice(secondArgs, 'codex'), ['resume', '--model', 'x', '--ask-for-approval', 'never', '--last'])
  assert.ok(await waitFor(() => readdirSync(temp).length === 0), `temporary directories left behind: ${readdirSync(temp).join(', ')}`)
})

test('a directly started opencode comes back with its options and --continue, and no prompt, after Apply', { skip }, async t => {
  const { ended, output, secondArgs, temp } = await restartFakeAgent(t, 'opencode', ['--model', 'x', '--auto', '-p', 'do it'])
  assert.equal(ended.code, 0, output())
  assert.deepEqual(secondArgs, ['--model', 'x', '--auto', '--continue'])
  assert.ok(await waitFor(() => readdirSync(temp).length === 0), `temporary directories left behind: ${readdirSync(temp).join(', ')}`)
})

test('an unknown flag and a token-looking flag are dropped on restart, named, and never printed with their values', { skip }, async t => {
  const { ended, output, secondArgs } = await restartFakeAgent(t, 'claude', ['--model', 'x', '--bogus-flag', 'zz', '--api-key', 'SECRETVALUE123'])
  assert.equal(ended.code, 0, output())
  assert.deepEqual(withoutVajraNotice(secondArgs, 'claude'), ['--model', 'x', '--continue'])
  assert.match(output(), /--bogus-flag/, 'the restart line names the unknown flag that was not carried over')
  assert.match(output(), /--api-key \(secret-looking\)/, 'the restart line names the secret-looking flag that was dropped')
  assert.doesNotMatch(output(), /SECRETVALUE123/, 'the dropped value is never printed')
})

test('restricted network works through vajra run, and its banner is on stderr', { skip }, async t => {
  const fx = makeFixture(t, { agents: [], policy: { version: 1, network: { mode: 'restricted', allow: [] } } })
  const child = spawn(process.execPath, [cli, 'run', '--verbose', '--no-browser', '--agent', 'none', '--', 'sh', '-c', 'echo restricted-out'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  reap(t, child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const ended = await exited(child)
  assert.equal(ended.code, 0, stderr)
  assert.equal(stdout, 'restricted-out\n')
  assert.match(stderr, /vajra: network: restricted: no hosts allowed/)
  assert.ok(await waitFor(() => readdirSync(fx.temp).length === 0), `temporary directories left behind: ${readdirSync(fx.temp).join(', ')}`)
})

// Found by running T3 Code's OpenCode provider through the broker on a fresh HOME: `opencode serve`
// does `mkdir -p ~/.config/opencode` at startup, and the sandbox home is read-only, so without the
// directory already on the host it died with EROFS on `~/.config` before serving anything.
test('a direct opencode run on a fresh home also gets its read-only config directory, so its startup mkdir -p succeeds', { skip }, t => {
  const fx = makeFixture(t, { state: false, agents: [] })
  writeFileSync(join(fx.bin, 'opencode'), `#!/bin/sh
mkdir -p "$HOME/.config/opencode" && echo config-dir-ok || echo config-dir-failed
if echo changed > "$HOME/.config/opencode/settings.json" 2>/dev/null; then echo config-writable; else echo config-read-only; fi
`)
  chmodSync(join(fx.bin, 'opencode'), 0o755)
  const result = fx.run(['--verbose', '--no-browser', 'opencode'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /config-dir-ok/, `the config directory could not be made:\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /config-read-only/, 'the agent must not be able to edit its own config')
  assert.ok(statSync(join(fx.home, '.config', 'opencode')).isDirectory())
  assert.equal(statSync(join(fx.home, '.config', 'opencode')).mode & 0o777, 0o700)
  assert.equal(existsSync(join(fx.home, '.config', 'opencode', 'settings.json')), false)
})

test('an opencode config directory that cannot be made safely is left alone, not a reason to refuse the start', { skip }, t => {
  // A ~/.config that is a link into a dotfiles repository, and an XDG_CONFIG_HOME outside HOME, are both
  // ordinary; the config directory is only a convenience for opencode's startup mkdir, so neither may
  // make the run fail (the write directories keep their stricter refusal, tested above).
  const fx = makeFixture(t, { state: false, agents: [] })
  writeFileSync(join(fx.bin, 'opencode'), '#!/bin/sh\necho started\n')
  chmodSync(join(fx.bin, 'opencode'), 0o755)
  const dotfiles = join(fx.root, 'dotfiles')
  mkdirSync(dotfiles)
  symlinkSync(dotfiles, join(fx.home, '.config'))
  const linked = fx.run(['--no-browser', 'opencode'])
  assert.equal(linked.status, 0, linked.stderr)
  assert.match(linked.stdout, /started/)
  assert.equal(existsSync(join(dotfiles, 'opencode')), false, 'nothing is made through the link')

  const outside = join(fx.root, 'xdg-config')
  mkdirSync(outside)
  const moved = fx.run(['--no-browser', 'opencode'], { env: { XDG_CONFIG_HOME: outside } })
  assert.equal(moved.status, 0, moved.stderr)
  assert.equal(existsSync(join(outside, 'opencode')), false, 'nothing is made outside HOME')
})
