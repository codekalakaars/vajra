import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustPolicyFile } from './support/trust.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap, probeNetworkNamespace } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const netns = view.path === null ? { works: false, detail: 'no bubblewrap' } : probeNetworkNamespace(view.path)
const hasScript = spawnSync('script', ['--version'], { encoding: 'utf-8' }).status === 0
const skip = !(view.works && netns.works) ? `bubblewrap or a private network namespace is unavailable here: ${view.detail}; ${netns.detail}` : hasScript ? false : 'script(1) is not installed, so there is no pty to test on'

const ASK = `
const net = require('node:net')
const proxy = new URL(process.env.HTTPS_PROXY)
const s = net.connect(Number(proxy.port), proxy.hostname)
s.on('connect', () => s.write('CONNECT refused.test:443 HTTP/1.1\\r\\nHost: refused.test:443\\r\\n\\r\\n'))
s.on('data', () => { s.destroy(); process.exit(0) })
s.on('error', () => process.exit(0))
`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-tty-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  for (const dir of [join(project, 'src'), home, bin]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'package.json'), '{}\n')
  writeFileSync(join(project, 'ask.cjs'), ASK)
  writeFileSync(join(project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, network: { mode: 'restricted', allow: ['first.example:443'] }, paths: { 'src/': { write: true, delete: true } } }))
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\n${ASK}`)
  chmodSync(join(bin, 'claude'), 0o755)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: '', XDG_CACHE_HOME: '', XDG_DATA_HOME: '', XDG_RUNTIME_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: `${bin}:${process.env.PATH}`, DISPLAY: '', WAYLAND_DISPLAY: '', XAUTHORITY: '', TERM: 'xterm', VAJRA_DASHBOARD: '0' }
  delete env.VAJRA_HEADLESS
  trustPolicyFile(project, env)
  mkdirSync(join(home, '.claude'), { recursive: true })
  const onTty = command => spawnSync('script', ['-qefc', command, '/dev/null'], { cwd: project, env, encoding: 'utf-8', timeout: 90_000 })
  const piped = args => spawnSync(process.execPath, [cli, ...args], { cwd: project, env, encoding: 'utf-8', timeout: 90_000 })
  return { onTty, piped }
}

test('on a terminal, a known agent is not interrupted by denial lines, and the summary still names the host', { skip }, t => {
  const fx = fixture(t)
  const result = fx.onTty(`${process.execPath} ${cli} claude`)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const out = result.stdout
  assert.doesNotMatch(out, /vajra: network denied/, 'no denial line was printed while the agent ran')
  assert.doesNotMatch(out, /vajra: to add refused\.test/, 'the first-denial hint was not printed mid-screen either')
  assert.match(out, /1 host refused \(refused\.test:443 — not in the allowlist\)/, 'the end-of-session summary names the host and why')
})

test('without a terminal the denial line is printed as before', { skip }, t => {
  const fx = fixture(t)
  const result = fx.piped(['claude'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /vajra: network denied refused\.test:443/)
})

test('a plain command that is not an agent still prints denials on a terminal', { skip }, t => {
  const fx = fixture(t)
  const result = fx.onTty(`${process.execPath} ${cli} run --agent none -- node ask.cjs`)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /vajra: network denied refused\.test:443/)
})
