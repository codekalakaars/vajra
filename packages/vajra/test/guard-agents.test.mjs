import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist', 'guard')
const { AGENTS, resolveAgents, detectInstalledAgents, defaultShellAgents, agentScopeLine, relativeOverrideNotes, UnknownAgentError } = await import(pathToFileURL(join(dist, 'agents.js')).href)
const { buildGuardPolicy } = await import(pathToFileURL(join(dist, 'policy.js')).href)

const home = '/home/ada'
const at = (name, env = {}) => {
  const profile = AGENTS.find(agent => agent.name === name)
  return { read: profile.read({ home, env }), write: profile.write({ home, env }) }
}

const names = (list) => list.map(agent => agent.name)

test('an agent is picked by the name the person typed, whatever directory it is run from', () => {
  assert.deepEqual(names(resolveAgents(['claude', '-p', 'hi'], undefined, false)), ['claude'])
  assert.deepEqual(names(resolveAgents(['/home/ada/.opencode/bin/opencode'], undefined, false)), ['opencode'])
  assert.deepEqual(names(resolveAgents(['codex', 'exec'], undefined, false)), ['codex'])
})

test('the plain shell with no machine to detect from gets every profile, but a shell started as a direct command gets none', () => {
  assert.deepEqual(resolveAgents(['sh'], undefined, false), [], 'vajra run -- sh is a plain command, not the chosen shell')
  assert.deepEqual(resolveAgents(['/usr/bin/zsh'], undefined, false), [], 'the basename is a shell, but nothing chose an agent')
  assert.deepEqual(names(resolveAgents([], undefined, true)), ['claude', 'opencode', 'codex', 'antigravity'], 'the plain interactive shell, no detection context: all')
  assert.deepEqual(names(resolveAgents(['/bin/whatever'], undefined, true)), ['claude', 'opencode', 'codex', 'antigravity'], 'no command given: the interactive shell')
})

test('a comma-separated list grants exactly those agents, in profile order, duplicates aside', () => {
  assert.deepEqual(names(resolveAgents(['sh'], 'claude,codex', false)), ['claude', 'codex'])
  assert.deepEqual(names(resolveAgents([], 'codex,claude', true)), ['claude', 'codex'], 'the shell takes the same list')
  assert.deepEqual(names(resolveAgents(['sh'], 'agy,claude', false)), ['claude', 'antigravity'], 'the agy alias works inside a list')
  assert.deepEqual(names(resolveAgents(['sh'], 'codex,codex', false)), ['codex'], 'a duplicate collapses')
  assert.deepEqual(names(resolveAgents(['claude'], 'opencode', false)), ['opencode'], 'an explicit choice still beats the command name')
})

test('a list with a bad name, an empty piece, or all/none mixed in lists the choices', () => {
  for (const choice of ['bogus', 'claude,bogus', 'claude,', ',claude', 'all,claude', 'none,claude', '', ' claude', 'claude, codex']) {
    assert.throws(() => resolveAgents(['sh'], choice, false), error => error instanceof UnknownAgentError && /claude, opencode, codex, antigravity, all or none/.test(error.message), choice)
  }
})

test('installed detection: a binary on PATH or an existing state directory, never a project binary', t => {
  const root = mkdtempSync(join(tmpdir(), 'vajra-agents-detect-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const project = join(root, 'project')
  for (const dir of [home, bin, project]) mkdirSync(dir, { recursive: true })
  const fake = (dir, name) => { writeFileSync(join(dir, name), '#!/bin/sh\n'); chmodSync(join(dir, name), 0o755) }
  fake(bin, 'claude')
  fake(bin, 'agy')
  mkdirSync(join(home, '.codex'))
  const env = { HOME: home, PATH: bin }
  assert.deepEqual(names(detectInstalledAgents({ env, home, projectRoot: project })), ['claude', 'codex', 'antigravity'])
  // A binary that only the project supplies does not count: doctor will not run it either.
  fake(project, 'opencode')
  assert.deepEqual(names(detectInstalledAgents({ env: { ...env, PATH: `${project}:${bin}` }, home, projectRoot: project })), ['claude', 'codex', 'antigravity'])
  // Nothing detected: the shell default falls back to every agent.
  const empty = join(root, 'empty-home')
  mkdirSync(empty)
  assert.deepEqual(detectInstalledAgents({ env: { HOME: empty, PATH: join(root, 'no-bin') }, home: empty, projectRoot: project }), [])
  assert.deepEqual(names(defaultShellAgents({ env: { HOME: empty, PATH: join(root, 'no-bin') }, home: empty, projectRoot: project })), ['claude', 'opencode', 'codex', 'antigravity'])
  assert.deepEqual(names(resolveAgents([], undefined, true, { env, home, projectRoot: project })), ['claude', 'codex', 'antigravity'], 'the shell default is the detected set')
})

test('the scope line names the granted, the not granted, and the flag that changes it', () => {
  const subset = AGENTS.filter(agent => ['claude', 'codex'].includes(agent.name))
  assert.equal(agentScopeLine(subset), 'agents: claude, codex (not granted: opencode, antigravity); change with --agent <list|all|none>')
  assert.equal(agentScopeLine([]), 'agents: none (not granted: claude, opencode, codex, antigravity); change with --agent <list|all|none>')
  assert.equal(agentScopeLine(AGENTS), 'agents: claude, opencode, codex, antigravity (all known agents); change with --agent <list|all|none>')
})

test('an unknown program gets no profile', () => {
  assert.deepEqual(resolveAgents(['make', 'test'], undefined, false), [])
})

test('--agent names one profile, all turns every profile on, none turns them off, and a wrong name lists the choices', () => {
  assert.deepEqual(names(resolveAgents(['sh'], 'claude', false)), ['claude'])
  assert.deepEqual(names(resolveAgents([], 'codex', true)), ['codex'])
  assert.deepEqual(names(resolveAgents(['sh'], 'all', false)), ['claude', 'opencode', 'codex', 'antigravity'])
  assert.deepEqual(names(resolveAgents([], 'all', true)), ['claude', 'opencode', 'codex', 'antigravity'])
  assert.deepEqual(resolveAgents(['claude'], 'none', false), [])
  assert.deepEqual(resolveAgents([], 'none', true), [])
  assert.throws(() => resolveAgents(['sh'], 'gemini', false), error => error instanceof UnknownAgentError && /claude, opencode, codex, antigravity, all or none/.test(error.message))
})

test('claude: its config directory and file, and the cache it writes; nothing shared', () => {
  const { write, read } = at('claude')
  assert.deepEqual(write.sort(), ['/home/ada/.cache/claude-cli-nodejs', '/home/ada/.claude', '/home/ada/.claude.json'])
  assert.deepEqual(read, [])
})

test('claude: CLAUDE_CONFIG_DIR moves the config, and the home .claude is then not granted', () => {
  const { write } = at('claude', { CLAUDE_CONFIG_DIR: '/data/claude' })
  assert.ok(write.includes('/data/claude'))
  assert.ok(!write.includes('/home/ada/.claude'))
  assert.ok(!write.includes('/home/ada/.claude.json'))
})

test('claude: a relative CLAUDE_CONFIG_DIR is ignored like the other overrides, and the home default is granted', () => {
  const { write } = at('claude', { CLAUDE_CONFIG_DIR: 'relative/claude' })
  assert.deepEqual(write.sort(), ['/home/ada/.cache/claude-cli-nodejs', '/home/ada/.claude', '/home/ada/.claude.json'])
  const notes = relativeOverrideNotes({ CLAUDE_CONFIG_DIR: 'relative/claude' })
  assert.deepEqual(notes.map(note => note.message), ['vajra: ignoring relative CLAUDE_CONFIG_DIR; using ~/.claude'])
})

test('opencode: data, state and cache are writable, config is read-only, and XDG variables are followed', () => {
  const plain = at('opencode')
  assert.deepEqual(plain.write.sort(), ['/home/ada/.cache/opencode', '/home/ada/.local/share/opencode', '/home/ada/.local/state/opencode'])
  assert.deepEqual(plain.read, ['/home/ada/.config/opencode'])
  const moved = at('opencode', { XDG_DATA_HOME: '/data/share', XDG_CONFIG_HOME: 'relative/is/ignored' })
  assert.ok(moved.write.includes('/data/share/opencode'))
  assert.deepEqual(moved.read, ['/home/ada/.config/opencode'], 'a relative XDG value is not trusted')
})

test('codex: ~/.codex, or CODEX_HOME when it is an absolute path', () => {
  assert.deepEqual(at('codex').write, ['/home/ada/.codex'])
  assert.deepEqual(at('codex', { CODEX_HOME: '/data/codex' }).write, ['/data/codex'])
  assert.deepEqual(at('codex', { CODEX_HOME: 'codex' }).write, ['/home/ada/.codex'])
})

test('antigravity: agy and antigravity basenames are recognised, and --agent agy is an alias', () => {
  assert.deepEqual(names(resolveAgents(['/home/ada/.local/bin/agy', '-p', 'hi'], undefined, false)), ['antigravity'])
  assert.deepEqual(names(resolveAgents(['antigravity'], undefined, false)), ['antigravity'])
  assert.deepEqual(names(resolveAgents(['sh'], 'agy', false)), ['antigravity'], 'the binary name is accepted as the choice')
  assert.deepEqual(names(resolveAgents(['sh'], 'antigravity', false)), ['antigravity'])
})

test('antigravity: its own state directory and config/projects are writable, config is read-only, and ~/.gemini itself is never granted', () => {
  const { write, read } = at('antigravity')
  assert.deepEqual(write.sort(), ['/home/ada/.gemini/antigravity-cli', '/home/ada/.gemini/config/projects'])
  assert.deepEqual(read.sort(), ['/home/ada/.agents/skills', '/home/ada/.gemini/AGENTS.md', '/home/ada/.gemini/GEMINI.md', '/home/ada/.gemini/config'])
  for (const path of [...write, ...read]) assert.notEqual(path, '/home/ada/.gemini', 'the shared parent stays closed')
})

test('antigravity: an absolute GEMINI_HOME moves the write grant there and drops the standalone directories', () => {
  const { write, read } = at('antigravity', { GEMINI_HOME: '/data/profile' })
  assert.deepEqual(write, ['/data/profile'])
  assert.ok(!write.includes('/home/ada/.gemini/antigravity-cli'))
  assert.ok(read.includes('/home/ada/.gemini/config/mcp_config.json'), 'the named user-config files are read instead of the whole config directory')
  assert.ok(read.includes('/home/ada/.gemini/config/skills.json'))
  assert.ok(!read.includes('/home/ada/.gemini/config'), 'with the override, only the named files are granted')
})

test('antigravity: a relative GEMINI_HOME is ignored, with a one-line note, and the default is granted', () => {
  const { write } = at('antigravity', { GEMINI_HOME: 'relative/profile' })
  assert.ok(write.includes('/home/ada/.gemini/antigravity-cli'))
  assert.ok(!write.includes('relative/profile'))
  assert.deepEqual(relativeOverrideNotes({ GEMINI_HOME: 'relative/profile' }).map(note => note.message), ['vajra: ignoring relative GEMINI_HOME; using ~/.gemini/antigravity-cli'])
})

test('every agent override is honoured when absolute and ignored with a one-line note when relative', () => {
  const overrides = [
    { agent: 'claude', variable: 'CLAUDE_CONFIG_DIR', absolute: '/data/claude', absolutePath: '/data/claude', relative: 'relative/claude', defaultPath: '/home/ada/.claude', fallback: '~/.claude' },
    { agent: 'opencode', variable: 'XDG_DATA_HOME', absolute: '/data/share', absolutePath: '/data/share/opencode', relative: 'relative/share', defaultPath: '/home/ada/.local/share/opencode', fallback: '~/.local/share/opencode' },
    { agent: 'opencode', variable: 'XDG_STATE_HOME', absolute: '/data/state', absolutePath: '/data/state/opencode', relative: 'relative/state', defaultPath: '/home/ada/.local/state/opencode', fallback: '~/.local/state/opencode' },
    { agent: 'opencode', variable: 'XDG_CACHE_HOME', absolute: '/data/cache', absolutePath: '/data/cache/opencode', relative: 'relative/cache', defaultPath: '/home/ada/.cache/opencode', fallback: '~/.cache/opencode' },
    { agent: 'opencode', variable: 'XDG_CONFIG_HOME', absolute: '/data/config', absolutePath: '/data/config/opencode', relative: 'relative/config', defaultPath: '/home/ada/.config/opencode', fallback: '~/.config/opencode' },
    { agent: 'codex', variable: 'CODEX_HOME', absolute: '/data/codex', absolutePath: '/data/codex', relative: 'relative/codex', defaultPath: '/home/ada/.codex', fallback: '~/.codex' },
    { agent: 'antigravity', variable: 'GEMINI_HOME', absolute: '/data/profile', absolutePath: '/data/profile', relative: 'relative/profile', defaultPath: '/home/ada/.gemini/antigravity-cli', fallback: '~/.gemini/antigravity-cli' },
  ]
  for (const item of overrides) {
    const absolute = at(item.agent, { [item.variable]: item.absolute })
    assert.ok([...absolute.write, ...absolute.read].includes(item.absolutePath), `${item.variable}: the absolute value is used`)
    assert.deepEqual(relativeOverrideNotes({ [item.variable]: item.absolute }), [], `${item.variable}: an absolute value needs no note`)

    const relative = at(item.agent, { [item.variable]: item.relative })
    const paths = [...relative.write, ...relative.read]
    assert.ok(paths.includes(item.defaultPath), `${item.variable}: a relative value falls back to the default`)
    assert.ok(paths.every(path => path.startsWith('/')), `${item.variable}: no relative path is ever granted`)
    assert.ok(!paths.includes(item.relative), `${item.variable}: the relative value is not used`)
    assert.deepEqual(relativeOverrideNotes({ [item.variable]: item.relative }).map(note => [note.agent, note.message]), [
      [item.agent, `vajra: ignoring relative ${item.variable}; using ${item.fallback}`],
    ])
  }
})


test('no profile grants a shared parent: ~/.local, ~/.config, ~/.cache or the home directory', () => {
  const shared = new Set(['/home/ada', '/home/ada/.local', '/home/ada/.config', '/home/ada/.cache', '/home/ada/.local/share', '/home/ada/.local/state'])
  for (const agent of AGENTS) {
    for (const path of [...agent.read({ home, env: {} }), ...agent.write({ home, env: {} })]) {
      assert.ok(!shared.has(path), `${agent.name} must not grant ${path}`)
    }
  }
})

test("a profile's paths are granted when they exist and skipped when they do not, and the summary names them", () => {
  const present = new Set(['/home/ada/.claude', '/usr/bin'])
  const probe = path => (present.has(path) ? { real: path, isDir: true } : null)
  const claude = at('claude')
  const policy = buildGuardPolicy({
    projectDir: '/work/app', home, path: '/usr/bin', tmpDir: '/tmp/vajra-guard-x', allowRead: [], allowWrite: [], probe,
    agents: [{ name: 'claude', ...claude }],
  })
  assert.ok(policy.readWrite.includes('/home/ada/.claude'))
  assert.ok(!policy.readWrite.includes('/home/ada/.claude.json'), 'missing, so skipped')
  assert.match(policy.summary.join('\n'), /agent\s+claude: \/home\/ada\/\.claude \(write\)/)
})

test('every profile of a shell is granted, and the summary warns that they can read each other', () => {
  const present = new Set(['/home/ada/.claude', '/home/ada/.local/share/opencode', '/usr/bin'])
  const probe = path => (present.has(path) ? { real: path, isDir: true } : null)
  const agents = AGENTS.map(agent => ({ name: agent.name, read: agent.read({ home, env: {} }), write: agent.write({ home, env: {} }), ...(agent.note ? { note: agent.note } : {}) }))
  const policy = buildGuardPolicy({
    projectDir: '/work/app', home, path: '/usr/bin', tmpDir: '/tmp/vajra-guard-x', allowRead: [], allowWrite: [], probe, agents,
  })
  assert.ok(policy.readWrite.includes('/home/ada/.claude'))
  assert.ok(policy.readWrite.includes('/home/ada/.local/share/opencode'))
  const text = policy.summary.join('\n')
  assert.match(text, /agent\s+claude: \/home\/ada\/\.claude \(write\)/)
  assert.match(text, /agent\s+opencode: \/home\/ada\/\.local\/share\/opencode \(write\)/)
  assert.match(text, /agents\s+every known agent's own directories/)
})

// pi was never installed or measured, so its profile was removed: it is neither picked by
// name nor accepted as an explicit choice, and the error lists the agents that remain.
test('pi is not a known agent: it is not picked by name, and --agent pi lists the valid names', () => {
  assert.deepEqual(resolveAgents(['pi', '--continue'], undefined, false), [])
  assert.deepEqual(names(resolveAgents(['sh'], 'all', false)), ['claude', 'opencode', 'codex', 'antigravity'])
  assert.throws(() => resolveAgents(['sh'], 'pi', false), error => error instanceof UnknownAgentError && /--agent pi: expected claude, opencode, codex, antigravity, all or none/.test(error.message))
})
