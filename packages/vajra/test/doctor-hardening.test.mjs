import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra doctor` runs `<agent> --version` outside any sandbox. These tests pin what a hostile program on PATH cannot do to it:
 * be run because it came with the repository, keep doctor waiting, or write on the developer's terminal.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const { checkAgents, doctorOneLine } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-doctorh-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  const script = (dir, name, body) => { mkdirSync(dir, { recursive: true }); const path = join(dir, name); writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
  return { root, home, bin, script }
}

test('an agent found only inside the current project is not run, and says why', t => {
  const fx = fixture(t)
  const project = join(fx.root, 'project')
  const marker = join(fx.root, 'ran')
  // node_modules/.bin and a direnv `PATH_add bin` put a repository's own executables first on PATH.
  fx.script(join(project, 'node_modules', '.bin'), 'claude', `echo ran > '${marker}'; echo 'claude 9.9'`)
  fx.script(join(project, 'tools'), 'codex', `echo ran > '${marker}'; echo 'codex 9.9'`)
  // A link out of a PATH directory into the repository is the same program.
  mkdirSync(join(fx.root, 'linkdir'))
  symlinkSync(join(project, 'tools', 'codex'), join(fx.root, 'linkdir', 'opencode'))
  const PATH = [join(project, 'node_modules', '.bin'), join(project, 'tools'), join(fx.root, 'linkdir'), '', '.', '/usr/bin', '/bin'].join(':')
  const rows = checkAgents({ env: { PATH, HOME: fx.home }, projectRoot: project })
  assert.equal(existsSync(marker), false, 'nothing from the project was executed')
  const claude = rows.find(row => row.id === 'agents.claude')
  assert.equal(claude.status, 'problem')
  assert.match(claude.text, /inside the current project .* so it was not run/)
  assert.equal(rows.find(row => row.id === 'agents.opencode').status, 'problem', 'a link into the project counts')
})

test('a trusted install later on PATH is still used when the project ships one first', t => {
  const fx = fixture(t)
  const project = join(fx.root, 'project')
  fx.script(join(project, 'node_modules', '.bin'), 'claude', 'echo HOSTILE')
  fx.script(fx.bin, 'claude', 'echo "claude 1.2.3"')
  const rows = checkAgents({ env: { PATH: `${join(project, 'node_modules', '.bin')}:${fx.bin}`, HOME: fx.home }, projectRoot: project })
  const claude = rows.find(row => row.id === 'agents.claude')
  assert.equal(claude.status, 'ok')
  assert.match(claude.text, /claude 1\.2\.3/)
  assert.equal(claude.data.path, join(fx.bin, 'claude'))
})

test('no project means nothing is skipped: from the home directory a normal install under it is still run', t => {
  const fx = fixture(t)
  fx.script(join(fx.home, '.local', 'bin'), 'claude', 'echo "claude 2.0"')
  const rows = checkAgents({ env: { PATH: join(fx.home, '.local', 'bin'), HOME: fx.home }, projectRoot: null })
  assert.equal(rows.find(row => row.id === 'agents.claude').status, 'ok')
})

test('a --version that ignores SIGTERM cannot keep doctor waiting', t => {
  const fx = fixture(t)
  fx.script(fx.bin, 'claude', "trap '' TERM\n/bin/sleep 20")
  const start = Date.now()
  const rows = checkAgents({ env: { PATH: fx.bin, HOME: fx.home }, projectRoot: null, timeoutMs: 400 })
  const took = Date.now() - start
  assert.ok(took < 5000, `doctor waited ${took} ms`)
  const claude = rows.find(row => row.id === 'agents.claude')
  assert.equal(claude.status, 'problem')
  assert.match(claude.detail, /did not answer --version within/)
})

test('what a --version prints cannot move the cursor, forge a line or reorder the row', () => {
  const hostile = 'claude 1.0\u001b[2J\u001b]0;pwned\u0007\n\u009b31mFAKE\u009d0;t\u0007\r\u202eKO ok\u202c \u2066x\u2069 \u200b\ufeff \u2028done\u061c'
  const clean = doctorOneLine(hostile)
  assert.doesNotMatch(clean, new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]'))
  assert.match(clean, /^claude 1\.0/)
})

test('a restricted probe run that ignores SIGTERM is killed at its deadline and reported, not waited for', async t => {
  const fx = fixture(t)
  const stuck = join(fx.root, 'stuck.mjs')
  writeFileSync(stuck, "process.on('SIGTERM', () => {})\nsetTimeout(() => {}, 20000)\n")
  const { probeRestrictedNetwork } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)
  const start = Date.now()
  const row = await probeRestrictedNetwork({
    env: { PATH: '/usr/bin:/bin', HOME: fx.home },
    bwrapPath: '/bin/true',
    netns: { works: true, detail: 'works', reason: null },
    startProxySession: async () => ({ close: async () => {} }),
    indexJs: stuck,
    tmpRoot: fx.root,
    timeoutMs: 500,
  })
  assert.ok(Date.now() - start < 6000, `doctor waited ${Date.now() - start} ms`)
  assert.equal(row.status, 'problem')
  assert.match(row.detail, /did not finish within/)
})

test('the restricted probe runs only inside its own throwaway tree and leaves nothing behind', async t => {
  const fx = fixture(t)
  const script = join(fx.root, 'ok.mjs')
  writeFileSync(script, "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.HOME + '/touched', 'x')\nwriteFileSync(process.cwd() + '/touched', 'x')\n")
  const { probeRestrictedNetwork } = await import(pathToFileURL(join(dist, 'cli', 'doctor-checks.js')).href)
  const parent = join(fx.root, 'tmp')
  mkdirSync(parent)
  const row = await probeRestrictedNetwork({ env: { PATH: '/usr/bin:/bin', HOME: fx.home, DISPLAY: ':0', WAYLAND_DISPLAY: 'w', XAUTHORITY: '/x' }, bwrapPath: '/bin/true', netns: { works: true, detail: 'works', reason: null }, startProxySession: async () => ({ close: async () => {} }), indexJs: script, tmpRoot: parent })
  assert.equal(row.status, 'ok')
  assert.equal(existsSync(join(fx.home, 'touched')), false, 'the real HOME is not the probe\'s HOME')
  assert.deepEqual((await import('node:fs')).readdirSync(parent), [], 'the throwaway tree is removed')
})
