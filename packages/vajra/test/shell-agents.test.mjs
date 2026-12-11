import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Scoping a shell to chosen agents: `--agent <list>` on `vajra run` and on the
 * plain `vajra` shell grants only those agents' state, environment variables
 * and network presets. With no `--agent`, the plain shell grants the agents
 * installed on this machine (binary on PATH or state directory present, the
 * same detection `vajra doctor` reports), falling back to all of them when
 * none is detected. Every agent's fake login is in the throwaway HOME, so a
 * leak is a real kernel result, not a policy summary.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

const AGENTS = ['claude', 'opencode', 'codex', 'antigravity']
const STATE_DIR = {
  claude: '.claude',
  opencode: '.local/share/opencode',
  codex: '.codex',
  antigravity: '.gemini/antigravity-cli',
}
const LOGIN = {
  claude: '.claude/login.txt',
  opencode: '.local/share/opencode/auth.json',
  codex: '.codex/auth.json',
  antigravity: '.gemini/antigravity-cli/oauth.json',
}

function fixture(t, { state = AGENTS, binaries = [] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-shell-agents-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  // The fake bin lives under home, beside where real agent binaries go: a bin beside
  // home would make `vajra why`'s PATH-parent rule cover the whole fixture root.
  const bin = join(home, '.local', 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"demo"}\n')
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  for (const name of state) {
    mkdirSync(join(home, STATE_DIR[name]), { recursive: true })
    writeFileSync(join(home, LOGIN[name]), `${name}-login\n`)
  }
  for (const name of binaries) {
    writeFileSync(join(bin, name === 'antigravity' ? 'agy' : name), '#!/bin/sh\necho fake\n')
    chmodSync(join(bin, name === 'antigravity' ? 'agy' : name), 0o755)
  }
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
    // Only the fake bin and the system dirs: no agent on this machine's real
    // PATH can be detected, and the tools below (sh, ls, test) are absolute
    // or in /usr/bin or /bin.
    PATH: `${bin}:/usr/bin:/bin`,
    XDG_DATA_HOME: '',
    XDG_STATE_HOME: '',
    XDG_CACHE_HOME: '',
    XDG_CONFIG_HOME: '',
    XDG_RUNTIME_DIR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'VAJRA_HEADLESS', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_HOME']) delete env[name]
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: 60_000,
  })
  return { root, project, home, bin, env, run }
}

/** Probe, in the shell's own terms, which logins are readable: `READABLE <agent>` or `ENOENT <agent>`. */
const probeLogins = AGENTS.map(name => `if test -r "$HOME/${LOGIN[name]}"; then echo "READABLE ${name}"; else echo "ENOENT ${name}"; fi`).join('\n')

test('a list of two agents grants only those two logins', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'claude,codex', '--', 'sh', '-c', `ls -A "$HOME"; ${probeLogins}; test -r "$HOME/.codex/auth.json" && echo CODEX-READABLE`])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /READABLE claude/)
  assert.match(result.stdout, /READABLE codex/)
  assert.match(result.stdout, /CODEX-READABLE/)
  assert.match(result.stdout, /ENOENT opencode/)
  assert.match(result.stdout, /ENOENT antigravity/)
  assert.doesNotMatch(result.stdout, /READABLE (opencode|antigravity)/)
})

test('the bare shell takes the same list, and names who is not granted', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['--headless', '--agent', 'claude,codex'], { input: `ls -A "$HOME"\n${probeLogins}\nexit\n` })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /READABLE claude/)
  assert.match(result.stdout, /READABLE codex/)
  assert.match(result.stdout, /ENOENT opencode/)
  assert.match(result.stdout, /ENOENT antigravity/)
  assert.match(result.stderr, /agents: claude, codex/)
})

test('one agent grants only that login', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'claude', '--', 'sh', '-c', `ls -A "$HOME"; ${probeLogins}; test -r "$HOME/.codex/auth.json" && echo CODEX-READABLE || echo CODEX-HIDDEN`])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /READABLE claude/)
  assert.match(result.stdout, /CODEX-HIDDEN/)
  assert.doesNotMatch(result.stdout, /CODEX-READABLE/)
  for (const other of ['opencode', 'codex', 'antigravity']) assert.match(result.stdout, new RegExp(`ENOENT ${other}`))
})

test('--agent all grants every login, and none grants none', { skip }, t => {
  const fx = fixture(t)
  const all = fx.run(['run', '--headless', '--agent', 'all', '--', 'sh', '-c', probeLogins])
  assert.equal(all.status, 0, all.stderr)
  for (const name of AGENTS) assert.match(all.stdout, new RegExp(`READABLE ${name}`))

  const none = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', `ls -A "$HOME"; ${probeLogins}`])
  assert.equal(none.status, 0, none.stderr)
  for (const name of AGENTS) assert.match(none.stdout, new RegExp(`ENOENT ${name}`))
  assert.doesNotMatch(none.stdout, /READABLE (claude|opencode|codex|antigravity)/)
})

test('a bad name in the list exits 125 naming the valid agents', { skip }, t => {
  const fx = fixture(t)
  for (const choice of ['bogus', 'claude,bogus', 'claude,']) {
    const result = fx.run(['run', '--headless', '--agent', choice, '--', 'sh', '-c', 'echo ran'])
    assert.equal(result.status, 125, `${choice}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /claude, opencode, codex, antigravity, all or none/, choice)
    assert.equal(result.stdout, '')
  }
  const shell = fx.run(['--headless', '--agent', 'nope'], { input: 'echo ran\nexit\n' })
  assert.equal(shell.status, 125, shell.stderr)
  assert.match(shell.stderr, /claude, opencode, codex, antigravity, all or none/)
})

test('the allowed network hosts narrow with the agent list', { skip }, t => {
  const fx = fixture(t)
  const claudeOnly = fx.run(['run', '--headless', '--agent', 'claude', '--', 'true'])
  assert.equal(claudeOnly.status, 0, claudeOnly.stderr)
  assert.match(claudeOnly.stderr, /network: restricted to .*api\.anthropic\.com:443/)
  assert.doesNotMatch(claudeOnly.stderr, /api\.openai\.com:443|chatgpt\.com:443|models\.opencode\.ai:443|play\.googleapis\.com:443/)

  const two = fx.run(['run', '--headless', '--agent', 'claude,codex', '--', 'true'])
  assert.equal(two.status, 0, two.stderr)
  assert.match(two.stderr, /api\.anthropic\.com:443/)
  assert.match(two.stderr, /api\.openai\.com:443/)
  assert.match(two.stderr, /chatgpt\.com:443/)
  assert.doesNotMatch(two.stderr, /models\.opencode\.ai:443|play\.googleapis\.com:443/)

  const none = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(none.status, 0, none.stderr)
  assert.doesNotMatch(none.stderr, /api\.anthropic\.com:443|api\.openai\.com:443/)
  assert.match(none.stderr, /registry\.npmjs\.org:443/)
})

test('the bare shell default is the agents installed here: fake binaries on PATH, no state yet', { skip }, t => {
  const fx = fixture(t, { state: [], binaries: ['claude', 'codex'] })
  const result = fx.run(['--headless'], { input: 'echo in-shell\nexit\n' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /in-shell/)
  assert.match(result.stderr, /agents: claude, codex/, result.stderr)
  assert.doesNotMatch(result.stderr, /models\.opencode\.ai:443|play\.googleapis\.com:443/)
  assert.match(result.stderr, /api\.anthropic\.com:443/)
  assert.match(result.stderr, /api\.openai\.com:443/)
})

test('the bare shell default sees state directories that already exist, without any binary', { skip }, t => {
  const fx = fixture(t, { state: ['claude', 'codex'], binaries: [] })
  const result = fx.run(['--headless'], { input: `${probeLogins}\nexit\n` })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /READABLE claude/)
  assert.match(result.stdout, /READABLE codex/)
  assert.match(result.stderr, /agents: claude, codex/, result.stderr)
})

test('the bare shell default falls back to every agent when none is detected', { skip }, t => {
  const fx = fixture(t, { state: [], binaries: [] })
  const result = fx.run(['--headless'], { input: 'echo in-shell\nexit\n' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /agents: claude, opencode, codex, antigravity/, result.stderr)
})

test('a directly run command with no --agent still gets no agent state from the shell default', { skip }, t => {
  const fx = fixture(t, { state: AGENTS, binaries: AGENTS })
  const result = fx.run(['run', '--headless', '--', 'sh', '-c', probeLogins])
  assert.equal(result.status, 0, result.stderr)
  for (const name of AGENTS) assert.match(result.stdout, new RegExp(`ENOENT ${name}`))
})

test('vajra why names the granted agents for a list, and refuses a bad one with 125', { skip }, t => {
  const fx = fixture(t)
  const listed = fx.run(['why', '--agent', 'claude,codex', join(fx.home, '.codex', 'auth.json')])
  assert.equal(listed.status, 0, `${listed.stdout} ${listed.stderr}`)
  assert.match(listed.stdout, /agents: claude, codex/)

  const denied = fx.run(['why', '--agent', 'claude', join(fx.home, '.codex', 'auth.json')])
  assert.equal(denied.status, 1, `${denied.stdout} ${denied.stderr}`)
  assert.match(denied.stdout, /not granted/)

  const bad = fx.run(['why', '--agent', 'claude,nope', 'a.txt'])
  assert.equal(bad.status, 125, `${bad.stdout} ${bad.stderr}`)
  assert.match(bad.stderr, /claude, opencode, codex, antigravity, all or none/)
})
