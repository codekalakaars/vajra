import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The wrong-way matrix: every command in the tree, invoked the wrong ways, must
 * fail the same way — the documented exit code (125 usage/setup refusal, 1
 * asked-but-no, the wrapped command's own for `run`), a one- or two-line
 * `vajra:` message on stderr naming the problem, nothing on stdout, no stack
 * trace, no raw control characters, and nothing created or changed.
 *
 * Cases that would only refuse by reaching the sandbox (a real confined run)
 * sit behind the bubblewrap skip guard other suites use; every refusal here
 * happens before confinement, so the matrix itself needs no bubblewrap.
 */

const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(import.meta.dirname, '..', 'dist', 'view', 'launch.js')).href)
const bwrapSkip = (() => { const view = probeBubblewrap(); return view.works ? false : `bubblewrap cannot build the view here: ${view.detail}` })()

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-matrix-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = {
    root,
    project: join(root, 'project'),
    home: join(root, 'home'),
    state: join(root, 'state'),
    config: join(root, 'config'),
    data: join(root, 'data'),
    tmp: join(root, 'tmp'),
    roots: join(root, 'roots'),
  }
  for (const dir of [fx.project, fx.home, fx.state, fx.config, fx.data, fx.tmp, fx.roots]) mkdirSync(dir, { recursive: true })
  fx.env = (overrides = {}) => {
    const env = { ...process.env }
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'OPENCODE_PASSWORD', 'VAJRA_GUARD']) delete env[key]
    Object.assign(env, { HOME: fx.home, XDG_STATE_HOME: fx.state, XDG_CONFIG_HOME: fx.config, XDG_DATA_HOME: fx.data, TMPDIR: fx.tmp })
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    return env
  }
  fx.run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? fx.project,
    env: fx.env(options.env ?? {}),
    encoding: 'utf-8',
    timeout: 20_000,
    input: options.input ?? '',
  })
  fx.snapshot = () => {
    const seen = []
    const walk = (dir) => {
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name)
        const rel = path.slice(root.length)
        const info = lstatSync(path)
        if (info.isSymbolicLink()) seen.push([rel, 'link', readlinkSync(path)])
        else if (info.isDirectory()) { seen.push([rel, 'dir']); walk(path) }
        else seen.push([rel, createHash('sha256').update(readFileSync(path)).digest('hex')])
      }
    }
    walk(root)
    return seen
  }
  fx.shell = (command, options = {}) => spawnSync('/bin/bash', ['-c', command], {
    cwd: options.cwd ?? fx.project,
    env: fx.env(options.env ?? {}),
    encoding: 'utf-8',
    timeout: 20_000,
  })
  return fx
}

/** Assert a refusal: code, `vajra:` first line on stderr, 1-2 lines, empty stdout, no trace, no creation. */
function refuses(fx, args, code, options = {}) {
  const before = fx.snapshot()
  const result = fx.run(args, options)
  const label = `${args.map(a => (a.length > 40 ? `${a.slice(0, 20)}…(${a.length})` : a)).join(' ')} (cwd=${options.cwd ?? 'project'})`
  assert.equal(result.status, code, `${label}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.equal(result.stdout, '', `${label} printed to stdout on a refusal`)
  assert.ok(result.stderr.startsWith('vajra:'), `${label} stderr must begin with "vajra:": ${result.stderr}`)
  const lines = result.stderr.replace(/\n$/, '').split('\n')
  assert.ok(lines.length >= 1 && lines.length <= 2, `${label} refusal must be one or two lines, got ${lines.length}: ${result.stderr.slice(0, 300)}`)
  assert.doesNotMatch(result.stderr, /node:internal|Unhandled 'error'|^\s+at \S+ \(/m, `${label} looks like a stack trace: ${result.stderr.slice(0, 300)}`)
  assert.doesNotMatch(result.stderr, /\[object Object\]|\bundefined\b/, `${label} leaked a placeholder: ${result.stderr.slice(0, 300)}`)
  assert.doesNotMatch(result.stderr.replace(/\n/g, ''), /[\x00-\x1f\x7f]/, `${label} stderr carries raw control characters: ${JSON.stringify(result.stderr.slice(0, 200))}`)
  assert.deepEqual(fx.snapshot(), before, `${label} created or changed files on a refusal`)
  return result
}

test('root: unknown option/command, missing option value, bad option value', t => {
  const fx = fixture(t)
  for (const args of [
    ['--bogus'], ['--bogus=1'], ['--=x'], ['-x'], ['-'], [''], ['nonsense'], ['pi'],
    ['cl\u0430ude'],
    ['--network'], ['--network', 'banana'], ['--network', 'banana', 'claude'],
    ['--project'], ['--preset', 'banana'], ['--max-memory', 'lots'], ['--max-cpu', 'banana'],
    ['--allow-loopback', '99999'], ['--publish', 'banana'], ['--overload-grace', '0'],
    ['--name', ''], ['--name', 'x'.repeat(41)],
  ]) refuses(fx, args, 125)
})

test('root: a very long argument is refused without echoing it back whole', t => {
  const fx = fixture(t)
  const result = refuses(fx, ['x'.repeat(100 * 1024)], 125)
  assert.ok(result.stderr.length < 2000, `stderr echoed the whole argument (${result.stderr.length} bytes)`)
})

test('root: a control character in an argument cannot act on the terminal', t => {
  const fx = fixture(t)
  const result = refuses(fx, ['\x1b[31mRED'], 125)
  assert.match(result.stderr, /\\x1b/, 'the ESC must be shown as a visible \\x1b marker')
})

test('root: --project naming a missing path, a file, the root, home or a system directory', t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, 'afile'), 'x\n')
  for (const args of [
    ['--project', ''], ['--project', join(fx.root, 'no-such-place')], ['--project', join(fx.project, 'afile')],
    ['--project', '/'], ['--project', fx.home], ['--project', '/usr'], ['--project', '/etc'],
    ['run', '--project', '', '--', 'true'],
  ]) refuses(fx, args, 125)
})

test('run: missing command, unknown/bad options before --, empty and control-character names', t => {
  const fx = fixture(t)
  for (const args of [
    ['run'], ['run', '--'], ['run', '--agent', 'none'],
    ['run', '--bogus', '--', 'true'], ['run', '--network'], ['run', '--network', 'banana', '--', 'true'],
    ['run', '--preset', 'banana', '--', 'true'], ['run', '--max-memory', 'lots', '--', 'true'],
    ['run', '--max-memory'], ['run', '--max-processes', 'lots', '--', 'true'],
    ['run', '--max-disk', 'lots', '--', 'true'], ['run', '--allow-loopback', 'banana', '--', 'true'],
    ['run', '--publish', '99999', '--', 'true'], ['run', '--overload-grace', '99999', '--', 'true'],
    ['run', '--port', '99999', '--', 'true'],
    ['run', '--name', '', '--', 'true'], ['run', '--name', '\x1b[31mhi', '--', 'true'],
    ['run', '--name', 'a\nb', '--', 'true'], ['run', '--name', 'x'.repeat(100), '--', 'true'],
  ]) refuses(fx, args, 125)
})

test('run and the plain shell: a bad --agent refuses before anything is created', { skip: bwrapSkip }, t => {
  const fx = fixture(t)
  for (const args of [
    ['run', '--agent', 'banana', '--', 'true'], ['run', '--agent', '', '--', 'true'],
    ['run', '--agent', 'cl\u0430ude', '--', 'true'], ['run', '--agent', 'all,claude', '--', 'true'],
    ['--agent', 'banana', 'run', '--', 'true'], ['--agent', 'banana', 'claude'],
  ]) refuses(fx, args, 125)
  // The plain shell with a bad --agent never starts either (same payload, no command).
  refuses(fx, ['--agent', 'banana'], 125)
})

test('agent shorthands: vajra flags before the agent name are vajra\'s, and bad ones refuse', t => {
  const fx = fixture(t)
  for (const args of [
    ['--bogus', 'claude'], ['--network', 'banana', 'opencode'], ['--project', '/nonexistent-xyz', 'codex'],
    ['--name', '', 'agy'], ['--preset', 'banana', 'antigravity'],
  ]) refuses(fx, args, 125)
})

test('init: extra argument, unknown/missing/bad --git, --print with --yes', t => {
  const fx = fixture(t)
  for (const args of [
    ['init', 'extra'], ['init', '--bogus'], ['init', '--git'], ['init', '--git', 'banana'],
    ['init', '--git', ''], ['init', '--print', '--yes'], ['init', '--yes', '--print'],
    ['init', '--force', 'extra'],
  ]) refuses(fx, args, 125)
})

test('init: a home or system project refuses instead of proposing (or writing) there', t => {
  const fx = fixture(t)
  refuses(fx, ['init', '--print'], 125, { cwd: fx.home })
  refuses(fx, ['init', '--print'], 125, { cwd: '/' })
  assert.equal(existsSync(join(fx.home, '.vajra.json')), false)
})

test('doctor: extra argument, unknown option, --json with --fix', t => {
  const fx = fixture(t)
  for (const args of [
    ['doctor', 'extra'], ['doctor', '--bogus'], ['doctor', '--json', 'extra'], ['doctor', '--json', '--fix'], ['doctor', '--fix', '--json'],
  ]) {
    const result = refuses(fx, args, 125)
    assert.match(result.stderr, /^vajra:/)
  }
})

test('why: missing/extra/empty target, unknown option, bad --network and --agent', t => {
  const fx = fixture(t)
  for (const args of [
    ['why'], ['why', 'a', 'b'], ['why', '--bogus', 'x'], ['why', '--network'],
    ['why', '--network', 'banana', 'x'], ['why', '--agent', 'banana', 'x'],
    ['why', '--agent', '', 'x'], ['why', ''], ['why', '   '], ['why', '--=x'],
  ]) refuses(fx, args, 125)
})

test('why: a host:port attempt with a bad port or host is a usage error, not a path answer', t => {
  const fx = fixture(t)
  for (const args of [
    ['why', 'example.com:99999'], ['why', 'example.com:0'], ['why', 'example.com:'],
    ['why', 'example.com:banana'], ['why', 'localhost:banana'], ['why', ':443'], ['why', '127.0.0.1:99999'],
  ]) refuses(fx, args, 125)
})

test('config: bare, unknown subcommand, extra arguments and unknown options on every leaf', t => {
  const fx = fixture(t)
  for (const args of [
    ['config'], ['config', 'bogus'],
    ['config', 'path', 'extra'], ['config', 'path', '--bogus'],
    ['config', 'show', 'extra'], ['config', 'show', '--bogus'],
    ['config', 'validate', 'extra'], ['config', 'validate', '--bogus'],
    ['config', 'show', '--agent'], ['config', 'show', '--agent', 'banana'], ['config', 'show', '--agent', ''],
  ]) refuses(fx, args, 125)
})

test('config set/unset: missing arguments, extra arguments, bad section/key/value', t => {
  const fx = fixture(t)
  for (const args of [
    ['config', 'set'], ['config', 'set', 'claude'], ['config', 'set', 'claude', 'preset'],
    ['config', 'set', 'claude', 'preset', 'balanced', 'extra'],
    ['config', 'set', 'banana', 'preset', 'balanced'], ['config', 'set', '', 'preset', 'balanced'],
    ['config', 'set', 'cl\u0430ude', 'preset', 'balanced'],
    ['config', 'set', 'claude', 'boguskey', 'x'], ['config', 'set', 'claude', 'preset', 'banana'],
    ['config', 'set', 'claude', 'network.allow', 'banana!!'], ['config', 'set', 'claude', 'network.preset', 'banana'],
    ['config', 'set', 'claude', 'env.allow', '1BAD'], ['config', 'set', 'claude', 'env.allow', ''],
    ['config', 'set', 'claude', 'grants.read', 'relative/path'], ['config', 'set', 'claude', 'grants.read', '/etc'],
    ['config', 'set', '\x1b[31mX', 'preset', 'balanced'],
    ['config', 'unset'], ['config', 'unset', 'claude'], ['config', 'unset', 'claude', 'preset', 'extra', 'extra2'],
    ['config', 'unset', 'banana', 'preset'],
  ]) refuses(fx, args, 125)
})

test('config set: a very long key is refused without echoing it whole', t => {
  const fx = fixture(t)
  const result = refuses(fx, ['config', 'set', 'claude', 'k'.repeat(100 * 1024), 'x'], 125)
  assert.ok(result.stderr.length < 2000, `stderr echoed the whole key (${result.stderr.length} bytes)`)
})

test('config set: an unwritable config location refuses at 125, not a raw Node error at 1', t => {
  const fx = fixture(t)
  writeFileSync(join(fx.config, 'vajra'), 'a file where the config directory belongs\n')
  refuses(fx, ['config', 'set', 'claude', 'preset', 'review'], 125)
})

test('wrappers: bare, unknown subcommand/option, extra arguments, missing option values', t => {
  const fx = fixture(t)
  for (const args of [
    ['wrappers'], ['wrappers', 'bogus'],
    ['wrappers', 'install', 'extra'], ['wrappers', 'install', '--bogus'], ['wrappers', 'install', '--agent'],
    ['wrappers', 'install', '--dir'],
    ['wrappers', 'check', 'extra'], ['wrappers', 'check', '--bogus'], ['wrappers', 'check', '--dir'],
    ['wrappers', 'remove', 'extra'], ['wrappers', 'remove', '--bogus'],
    ['wrappers', 'print', 'extra'], ['wrappers', 'print', '--bogus'],
  ]) refuses(fx, args, 125)
})

test('wrappers install: an unknown or empty --agent is a usage error; codex stays a documented refusal (1)', t => {
  const fx = fixture(t)
  refuses(fx, ['wrappers', 'install', '--agent', 'banana'], 125)
  refuses(fx, ['wrappers', 'install', '--agent', ''], 125)
  refuses(fx, ['wrappers', 'install', '--agent', 'cl\u0430ude'], 125)
  refuses(fx, ['wrappers', 'install', '--agent', 'codex'], 1)
  refuses(fx, ['wrappers', 'install', '--agent', 'opencode'], 1)
})

test('wrappers: an empty --dir is a usage error everywhere (it used to mean the current directory)', t => {
  const fx = fixture(t)
  for (const sub of ['install', 'check', 'remove', 'print']) refuses(fx, ['wrappers', sub, '--dir', ''], 125)
})

test('wrappers: a --dir that is a file refuses clearly instead of a raw ENOTDIR', t => {
  const fx = fixture(t)
  const file = join(fx.root, 'afile')
  writeFileSync(file, 'x\n')
  refuses(fx, ['wrappers', 'install', '--dir', file], 1)
  refuses(fx, ['wrappers', 'check', '--dir', file], 1)
  refuses(fx, ['wrappers', 'remove', '--dir', file], 1)
})

test('wrappers install: --agent agy is the antigravity alias the completions already promise', t => {
  const fx = fixture(t)
  const bin = join(fx.root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\nprintf "fake-agy 1.0.0\\n"\n', { mode: 0o755 })
  const binVajra = join(bin, 'vajra')
  writeFileSync(binVajra, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 })
  const dir = join(fx.root, 'wrappers')
  const result = fx.run(['wrappers', 'install', '--dir', dir, '--agent', 'agy'], { env: { PATH: `${bin}:/usr/bin:/bin` } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(dir, 'antigravity', 'agy')), true)
})

test('activity: bare is list (documented), but an unknown word or extra argument refuses', t => {
  const fx = fixture(t)
  const bare = fx.run(['activity'])
  assert.equal(bare.status, 0, bare.stderr)
  assert.match(bare.stdout, /No recorded sessions/)
  for (const args of [
    ['activity', 'bogus'], ['activity', 'list', 'extra'], ['activity', 'list', '--bogus'], ['activity', 'list', '--json'],
    ['activity', 'show', 'a', 'b'], ['activity', 'show', '--bogus'], ['activity', 'suggest', 'a', 'b'],
    ['activity', 'tail', 'a', 'b'], ['activity', 'prune', 'extra'],
  ]) refuses(fx, args, 125)
})

test('activity show/suggest/tail/export: an empty selector is usage; an unknown session is 1', t => {
  const fx = fixture(t)
  for (const args of [
    ['activity', 'show', ''], ['activity', 'suggest', ''], ['activity', 'tail', ''],
  ]) refuses(fx, args, 125)
  refuses(fx, ['activity', 'show', 'nonexistent123'], 1)
  refuses(fx, ['activity', 'export', ''], 125)
  refuses(fx, ['activity', 'export', 'nonexistent123'], 1)
})

test('activity export: missing/extra session, bad or missing --format, --force without --output', t => {
  const fx = fixture(t)
  for (const args of [
    ['activity', 'export'], ['activity', 'export', 'last', 'extra'],
    ['activity', 'export', 'last', '--format', 'banana'], ['activity', 'export', 'last', '--format'],
    ['activity', 'export', 'last', '--output'], ['activity', 'export', 'last', '--output', ''],
    ['activity', 'export', 'last', '--force'], ['activity', 'export', 'last', '--bogus'],
  ]) refuses(fx, args, 125)
})

test('activity prune: bad counts, ages and sizes refuse at the parser', t => {
  const fx = fixture(t)
  for (const args of [
    ['activity', 'prune', '--keep', 'banana'], ['activity', 'prune', '--keep'],
    ['activity', 'prune', '--keep', '-1'], ['activity', 'prune', '--older-than', 'banana'],
    ['activity', 'prune', '--max-size', 'banana'],
    ['activity', 'prune', '--bogus'],
  ]) refuses(fx, args, 125)
})

test('status/stop/restart: extra and unknown arguments refuse at 125; unknown sessions are 1; empty is 125', t => {
  const fx = fixture(t)
  for (const args of [
    ['status', 'extra'], ['status', '--bogus'], ['status', '--json', 'extra'],
    ['stop'], ['stop', 'a', 'b'], ['stop', '--bogus'], ['stop', ''],
    ['restart', 'a', 'b'], ['restart', '--bogus'], ['restart', ''],
  ]) refuses(fx, args, 125)
  refuses(fx, ['stop', 'nonexistent123'], 1)
  refuses(fx, ['restart', 'nonexistent123'], 1)
})

test('status: a state directory that is a file refuses clearly instead of reporting no sessions', t => {
  const fx = fixture(t)
  rmSync(fx.state, { recursive: true })
  writeFileSync(fx.state, 'not a directory\n')
  const before = fx.snapshot()
  for (const args of [['status'], ['activity', 'list']]) {
    const result = fx.run(args)
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stderr}`)
    assert.equal(result.stdout, '', `${args.join(' ')} printed to stdout`)
    assert.ok(result.stderr.startsWith('vajra:'), result.stderr)
    assert.doesNotMatch(result.stderr, /node:internal|^\s+at \S+ \(/m, result.stderr)
  }
  assert.deepEqual(fx.snapshot(), before)
})

test('undo: extra/unknown arguments and bad --steps refuse; --list takes no --steps or --yes', t => {
  const fx = fixture(t)
  for (const args of [
    ['undo', 'extra'], ['undo', '--bogus'], ['undo', '--steps'], ['undo', '--steps', 'banana'],
    ['undo', '--steps', '0'], ['undo', '--steps', '-1'], ['undo', '--steps', '1.5'],
    ['undo', '--list', '--steps', '2'], ['undo', '--list', '--yes'], ['undo', '--yes', '--list'],
  ]) refuses(fx, args, 125)
})

test('ui: extra/unknown arguments and bad --port refuse; --stop combines with nothing', t => {
  const fx = fixture(t)
  for (const args of [
    ['ui', 'extra'], ['ui', '--bogus'], ['ui', '--port'], ['ui', '--port', '99999'],
    ['ui', '--port', 'banana'], ['ui', '--port', '0'], ['ui', '--port', '-1'],
    ['ui', '--stop', 'extra'], ['ui', '--stop', '--open'], ['ui', '--stop', '--new'], ['ui', '--stop', '--port', '12345'],
  ]) refuses(fx, args, 125)
  // Asked and answered no: there is no dashboard to stop.
  refuses(fx, ['ui', '--stop'], 1)
})

test('opencode-broker: missing root, unknown/extra argument, missing option values', t => {
  const fx = fixture(t)
  for (const args of [
    ['opencode-broker'], ['opencode-broker', '--bogus'], ['opencode-broker', 'extra'],
    ['opencode-broker', '--root'], ['opencode-broker', '--listen'],
    ['opencode-broker', '--root', fx.roots, 'extra'],
  ]) refuses(fx, args, 125, { env: { OPENCODE_PASSWORD: 'pw' } })
})

test('opencode-broker: bad listen, root, idle timeout, password-env and allow-loopback values', t => {
  const fx = fixture(t)
  const pw = { OPENCODE_PASSWORD: 'pw' }
  for (const args of [
    ['opencode-broker', '--listen', 'banana', '--root', fx.roots],
    ['opencode-broker', '--listen', '0.0.0.0:1234', '--root', fx.roots],
    ['opencode-broker', '--listen', '127.0.0.1:99999', '--root', fx.roots],
    ['opencode-broker', '--root', join(fx.root, 'no-such-dir')],
    ['opencode-broker', '--root', '/'], ['opencode-broker', '--root', '/usr'],
    ['opencode-broker', '--root', fx.roots, '--idle-timeout', 'banana'],
    ['opencode-broker', '--root', fx.roots, '--idle-timeout', '-1'],
    ['opencode-broker', '--root', fx.roots, '--password-env', 'BAD-NAME'],
    ['opencode-broker', '--root', fx.roots, '--password-env', ''],
    ['opencode-broker', '--root', fx.roots, '--allow-loopback', '99999'],
    ['opencode-broker', '--root', fx.roots, '--allow-loopback', 'banana'],
  ]) refuses(fx, args, 125, { env: pw })
})

test('opencode-broker: a root that is a file, and a missing broker password, refuse at 125', t => {
  const fx = fixture(t)
  const file = join(fx.root, 'afile')
  writeFileSync(file, 'x\n')
  refuses(fx, ['opencode-broker', '--root', file], 125, { env: { OPENCODE_PASSWORD: 'pw' } })
  refuses(fx, ['opencode-broker', '--root', fx.roots], 125)
})

test('completion: missing, extra, unknown and empty shell are usage errors', t => {
  const fx = fixture(t)
  for (const args of [
    ['completion'], ['completion', 'bash', 'extra'], ['completion', 'banana'],
    ['completion', ''], ['completion', '--bogus'], ['completion', 'BASH'],
  ]) refuses(fx, args, 125)
})

test('manpage: extra and unknown arguments refuse instead of printing the page', t => {
  const fx = fixture(t)
  refuses(fx, ['manpage', 'extra'], 125)
  refuses(fx, ['manpage', '--bogus'], 125)
})

test('HOME unset: stateful commands refuse at 125 and create nothing; pure printing still works', t => {
  const fx = fixture(t)
  const noHome = { HOME: undefined, XDG_STATE_HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined }
  for (const args of [
    ['status'], ['config', 'path'], ['config', 'set', 'claude', 'preset', 'review'],
    ['why', '.'], ['activity', 'list'], ['wrappers', 'print'], ['undo', '--list'],
  ]) refuses(fx, args, 125, { env: noHome })
  for (const args of [['--help'], ['--version'], ['completion', 'bash'], ['manpage']]) {
    const result = fx.run(args, { env: noHome })
    assert.equal(result.status, 0, `${args.join(' ')} without HOME: ${result.stderr}`)
    assert.notEqual(result.stdout, '')
  }
})

test('stdin closed or /dev/null: refusals are unchanged', t => {
  const fx = fixture(t)
  // /dev/null stdin through the normal spawn path.
  refuses(fx, ['init', 'extra'], 125)
  refuses(fx, ['undo', '--steps', 'banana'], 125)
  // A truly closed stdin (<&-) via a shell, for a command that would otherwise prompt.
  const before = fx.snapshot()
  const closed = fx.shell(`node ${JSON.stringify(cli)} init extra <&-`)
  assert.equal(closed.status, 125, closed.stderr)
  assert.equal(closed.stdout, '')
  assert.ok(closed.stderr.startsWith('vajra:'), closed.stderr)
  assert.deepEqual(fx.snapshot(), before)
})

test('stdout closed: no stack trace (Node hands a closed fd 1 to /dev/null, so the write vanishes)', t => {
  const fx = fixture(t)
  const closed = fx.shell(`node ${JSON.stringify(cli)} --help >&-`)
  assert.ok([0, 1].includes(closed.status), `stdout-closed --help: status=${closed.status} stderr=${closed.stderr}`)
  assert.doesNotMatch(closed.stderr, /node:internal|Unhandled|EPIPE|Error:/, closed.stderr)
})

test('SIGPIPE: piping help into head -1 leaves no stack trace on stderr', t => {
  const fx = fixture(t)
  const piped = fx.shell(`node ${JSON.stringify(cli)} --help 2>err.txt | head -n 1; printf 'status:%s' "\${PIPESTATUS[0]}"`)
  assert.match(piped.stdout, /^Usage: vajra/, piped.stdout)
  assert.match(piped.stdout, /status:(0|1)\n?$/, piped.stdout)
  const err = readFileSync(join(fx.project, 'err.txt'), 'utf-8')
  assert.doesNotMatch(err, /node:internal|Unhandled 'error'|Error: write EPIPE/, err)
})

test('repeated single-value options: the last one wins (the documented placement rule, kept)', { skip: bwrapSkip }, t => {
  const fx = fixture(t)
  // --network given twice is not a refusal: the later value is the run's mode,
  // exactly like a session option given before and after `run`.
  const result = fx.run(['run', '--headless', '--network', 'open', '--network', 'restricted', '--', 'true'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /network: restricted/)
})

test('help wins over other words, on stdout, exit 0 (decided: --help anywhere before -- asks for help)', t => {
  const fx = fixture(t)
  for (const args of [['--help', 'extra'], ['--bogus', '--help'], ['run', '--help'], ['config', 'set', '--help']]) {
    const result = fx.run(args)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stdout, /Usage: vajra/)
  }
})
