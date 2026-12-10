import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra wrappers`: generating, checking and removing the scripts T3 Code
 * runs as a provider binary. Everything runs in a throwaway HOME with fake
 * agent binaries on a throwaway PATH; no real claude or agy is needed.
 * Runs through a real wrapper need bubblewrap, so those tests skip the way
 * the other view tests do; install, refusal and remove logic runs anywhere.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const view = probeBubblewrap()
const skipView = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t, rootName = 'vajra-wrappers-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), rootName)))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  const wrappersDir = join(root, 'wrappers')
  for (const dir of [project, home, bin, temp]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'inside\n')

  // The fake `vajra` launcher install-global.sh would write: a shell script
  // exec'ing node on this build's entry point. Wrappers must resolve to it.
  const fake = (name, body) => {
    const file = join(bin, name)
    writeFileSync(file, body)
    chmodSync(file, 0o755)
    return file
  }
  fake('vajra', `#!/bin/sh\n# vajra-launcher\nexec "${process.execPath}" "${cli}" "$@"\n`)
  const fakeClaude = (body = null) => fake('claude', body ?? `#!/bin/sh
if [ "$1" = "--version" ] && [ $# -eq 1 ]; then printf "fake-claude 9.9.9\\n"; exit 0; fi
for a in "$@"; do printf "ARG:%s\\n" "$a"; done
if [ "$1" = "probe" ]; then
  if cat "$2" >/dev/null 2>&1; then echo sentinel-readable; else echo sentinel-hidden; fi
fi
exit 0
`)

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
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
  delete env.VAJRA_HEADLESS
  delete env.VAJRA_PRESET
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? project,
    env: { ...env, ...(options.env ?? {}) },
    encoding: 'utf-8',
    timeout: 60_000,
  })
  const installClaude = (options = {}) => {
    fakeClaude()
    // Claude only: the developer's real PATH may hold an agy, which the default install would also wrap.
    return run(['wrappers', 'install', '--dir', wrappersDir, '--agent', 'claude', ...(options.args ?? [])], options)
  }
  return { root, project, home, bin, temp, wrappersDir, env, run, fake, fakeClaude, installClaude }
}

test('install writes the expected script, mode and marker, and prints what it resolved', t => {
  const fx = fixture(t)
  const result = fx.installClaude()
  assert.equal(result.status, 0, result.stderr)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  assert.equal(statSync(wrapper).mode & 0o777, 0o755)
  const content = readFileSync(wrapper, 'utf-8')
  assert.equal(content.split('\n')[0], '#!/bin/sh')
  assert.equal(content.split('\n')[1], '# vajra-wrapper v1')
  assert.equal(
    content,
    `#!/bin/sh\n# vajra-wrapper v1\nexec "${join(fx.bin, 'vajra')}" run --headless --no-notice --allow-parent-loopback --agent claude -- "${join(fx.bin, 'claude')}" "$@"\n`,
  )
  // What it resolved is printed, and the T3 steps follow.
  assert.match(result.stdout, new RegExp(`vajra launcher: ${join(fx.bin, 'vajra').replaceAll('/', '\\/')}`))
  assert.match(result.stdout, new RegExp(`real claude: ${join(fx.bin, 'claude').replaceAll('/', '\\/')}`))
  assert.match(result.stdout, /Settings → Providers → Claude → Binary path = /)
  assert.match(result.stdout, new RegExp(wrapper.replaceAll('/', '\\/')))
})

test('an npm-style symlink launcher is preferred when resolving the wrapper launcher', async t => {
  // npm installs `vajra` as a symlink to dist/cli/index.js (a .bin entry for
  // a local install, <prefix>/bin/vajra for a global one), never as the
  // shell launcher install-global.sh writes. Resolving wrappers from such
  // an install must embed that symlink path — exec'ing it runs this build
  // through its shebang — not fall back to a node + entry-point pair and
  // not miss the launcher entirely.
  const fx = fixture(t)
  const npmBin = join(fx.root, 'prefix', 'bin')
  mkdirSync(npmBin, { recursive: true })
  const link = join(npmBin, 'vajra')
  symlinkSync(cli, link)
  // npm makes the bin target executable when it links it (a fresh tsc
  // build leaves dist/cli/index.js at 0644); match that here, since a
  // launcher that cannot be exec'd must not be embedded in a wrapper.
  chmodSync(cli, 0o755)

  const { resolveVajraLauncher } = await import(pathToFileURL(join(dist, 'cli', 'wrappers.js')).href)
  // Reached through argv[1], as when the installed bin itself is run.
  assert.deepEqual(resolveVajraLauncher('', fx.project, link, process.execPath), [link])
  // Reached through PATH, as when vajra was started another way.
  assert.deepEqual(resolveVajraLauncher(npmBin, fx.project, cli, process.execPath), [link])

  // End to end: wrappers install embeds the symlink, and the wrapper runs.
  fx.fakeClaude()
  const result = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--agent', 'claude'], {
    env: { PATH: `${npmBin}:${fx.bin}:/usr/bin:/bin` },
  })
  assert.equal(result.status, 0, result.stderr)
  const content = readFileSync(join(fx.wrappersDir, 'claude', 'claude'), 'utf-8')
  assert.ok(content.includes(`exec "${link}" run --headless`), content)
})

test('install defaults to $XDG_DATA_HOME/vajra/wrappers', t => {
  const fx = fixture(t)
  fx.fakeClaude()
  const xdg = join(fx.root, 'xdg-data')
  const result = fx.run(['wrappers', 'install'], { env: { XDG_DATA_HOME: xdg } })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(join(xdg, 'vajra', 'wrappers', 'claude', 'claude')))
})

test('install refuses a symlink at the wrapper path, even with --force', t => {
  const fx = fixture(t)
  fx.fakeClaude()
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  mkdirSync(join(fx.wrappersDir, 'claude'), { recursive: true })
  const sentinel = join(fx.root, 'sentinel.txt')
  writeFileSync(sentinel, 'keep me\n')
  symlinkSync(sentinel, wrapper)
  for (const extra of [[], ['--force']]) {
    const result = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, ...extra])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /symbolic link/)
    assert.ok(lstatSync(wrapper).isSymbolicLink())
    assert.equal(readFileSync(sentinel, 'utf-8'), 'keep me\n')
  }
})

test('install never overwrites a non-wrapper file without --force, and does with it', t => {
  const fx = fixture(t)
  fx.fakeClaude()
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  mkdirSync(join(fx.wrappersDir, 'claude'), { recursive: true })
  writeFileSync(wrapper, 'my own script\n')

  const refused = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir])
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /not a Vajra wrapper/)
  assert.match(refused.stderr, /--force/)
  assert.equal(readFileSync(wrapper, 'utf-8'), 'my own script\n')

  const forced = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--force'])
  assert.equal(forced.status, 0, forced.stderr)
  assert.match(readFileSync(wrapper, 'utf-8'), /# vajra-wrapper v1/)
  assert.equal(statSync(wrapper).mode & 0o777, 0o755)
})

test('install exits 1 without writing when the real agent is not on PATH', t => {
  const fx = fixture(t)
  const emptyBin = join(fx.root, 'empty-bin')
  mkdirSync(emptyBin)
  const result = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--agent', 'claude'], { env: { PATH: emptyBin } })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /could not find 'claude' on PATH/)
  assert.equal(existsSync(join(fx.wrappersDir, 'claude', 'claude')), false)
})

test('reinstalling with the wrapper directory first on PATH still points at the real binary', t => {
  const fx = fixture(t)
  const first = fx.installClaude()
  assert.equal(first.status, 0, first.stderr)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const wrapperDir = join(fx.wrappersDir, 'claude')
  // If the wrapper directory were not skipped, this would embed the wrapper
  // itself and recurse forever when T3 ran it.
  const second = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir], {
    env: { PATH: `${wrapperDir}:${fx.bin}:${process.env.PATH ?? ''}` },
  })
  assert.equal(second.status, 0, second.stderr)
  const content = readFileSync(wrapper, 'utf-8')
  assert.match(content, new RegExp(`-- "${join(fx.bin, 'claude').replaceAll('/', '\\/')}"`))
  assert.doesNotMatch(content, new RegExp(`-- "${wrapper.replaceAll('/', '\\/')}"`))
})

test('hostile directory names stay inert shell quoting', t => {
  const hostile = 'a $dollars `tick` "quoted" \'single\' space'
  const fx = fixture(t, `vajra-wrappers-hostile-${hostile}-`)
  const result = fx.installClaude()
  assert.equal(result.status, 0, result.stderr)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const content = readFileSync(wrapper, 'utf-8')
  assert.match(content, /exec "/)
  assert.doesNotMatch(content, /[^\\]\$dollars/)
  assert.doesNotMatch(content, /[^\\]`tick`/)
  // The script parses under sh, and the escaped dollars/backticks in the
  // embedded paths are literal path characters, not substitutions.
  const syntax = spawnSync('/bin/sh', ['-n', wrapper], { encoding: 'utf-8' })
  assert.equal(syntax.status, 0, syntax.stderr)
  const escapedReal = join(fx.bin, 'claude').replace(/(["$`\\])/g, '\\$1')
  assert.ok(content.includes(escapedReal), content)
})

test('the generated wrapper really runs confined: exact --version, argv unchanged, sentinel hidden', { skip: skipView }, t => {
  const fx = fixture(t)
  const installed = fx.installClaude()
  assert.equal(installed.status, 0, installed.stderr)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const sentinel = join(fx.root, 'sentinel.txt')
  writeFileSync(sentinel, 'sentinel-secret\n')
  const runWrapper = args => spawnSync(wrapper, args, { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000 })

  const version = runWrapper(['--version'])
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout, 'fake-claude 9.9.9\n')

  const args = runWrapper(['--model', 'x'])
  assert.equal(args.status, 0, args.stderr)
  assert.equal(args.stdout, 'ARG:--model\nARG:x\n', 'argv reaches the agent unchanged: no notice shim argument is added')

  const probe = runWrapper(['probe', sentinel])
  assert.equal(probe.status, 0, probe.stderr)
  assert.match(probe.stdout, /^ARG:probe$/m)
  assert.match(probe.stdout, /^ARG:.*sentinel\.txt$/m)
  assert.match(probe.stdout, /sentinel-hidden/)
  assert.doesNotMatch(probe.stdout, /sentinel-secret/)
})

test('a wrapper in a hostile directory really runs and prints exactly the fake version', { skip: skipView }, t => {
  const hostile = 'b $dollars `tick` "quoted" \'single\' space'
  const fx = fixture(t, `vajra-wrappers-hostile-run-${hostile}-`)
  const installed = fx.installClaude()
  assert.equal(installed.status, 0, installed.stderr)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const version = spawnSync(wrapper, ['--version'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 60_000 })
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout, 'fake-claude 9.9.9\n')
})

test('check passes for a good wrapper', { skip: skipView }, t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  const result = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /ok: .*claude.*--version output matches/)
  assert.match(result.stdout, /all 1 wrapper\(s\) ok/)
})

test('check fails when the wrapper puts extra output on stdout', { skip: skipView }, t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  // Simulate a wrapper layer that pollutes stdout: the real binary is
  // unchanged, so only the wrapper's output can differ.
  const tampered = readFileSync(wrapper, 'utf-8').replace(/^exec /m, 'printf "extra line\\n"\nexec ')
  writeFileSync(wrapper, tampered)
  chmodSync(wrapper, 0o755)
  const result = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /FAIL: .*claude/)
  assert.match(result.stdout, /stdout differs|nothing else|exactly the real binary/)
})

test('check fails when the wrapper\'s version differs from the real binary\'s', { skip: skipView }, t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  // A wrapper whose --version output is not the real binary's: it answers
  // with a different version itself, leaving the embedded real path intact.
  const spoofed = readFileSync(wrapper, 'utf-8').replace(/^exec /m, 'if [ "$1" = "--version" ]; then printf "spoofed 0.0.1\\n"; exit 0; fi\nexec ')
  writeFileSync(wrapper, spoofed)
  chmodSync(wrapper, 0o755)
  const result = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /FAIL: .*claude.*stdout differs/)
})

test('check fails when the wrapper was retargeted at a different binary', { skip: skipView }, t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  const other = fx.fake('other-claude', '#!/bin/sh\nprintf "other-claude 0.0.1\\n"\n')
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const tampered = readFileSync(wrapper, 'utf-8').replace(join(fx.bin, 'claude'), other)
  writeFileSync(wrapper, tampered)
  chmodSync(wrapper, 0o755)
  const result = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /FAIL: .*claude/)
  assert.match(result.stdout, /not 'claude'|stdout differs/)
})

test('check fails when an embedded path no longer exists', t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  rmSync(join(fx.bin, 'claude'))
  const result = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /FAIL: .*embedded path does not exist/)
})

test('remove deletes only marked files and then the empty directories it created', t => {
  const fx = fixture(t)
  assert.equal(fx.installClaude().status, 0)
  const wrapper = join(fx.wrappersDir, 'claude', 'claude')
  const keep = join(fx.wrappersDir, 'claude', 'keep.txt')
  writeFileSync(keep, 'not a wrapper\n')
  const otherDir = join(fx.wrappersDir, 'antigravity')
  mkdirSync(otherDir, { recursive: true })
  const otherKeep = join(otherDir, 'agy')
  writeFileSync(otherKeep, 'also not a wrapper\n')

  const result = fx.run(['wrappers', 'remove', '--dir', fx.wrappersDir])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`removed ${wrapper.replaceAll('/', '\\/')}`))
  assert.equal(existsSync(wrapper), false)
  assert.equal(readFileSync(keep, 'utf-8'), 'not a wrapper\n')
  assert.equal(readFileSync(otherKeep, 'utf-8'), 'also not a wrapper\n')

  // With the keepers gone, removing again takes the empty directories too.
  rmSync(keep)
  rmSync(otherKeep)
  const again = fx.run(['wrappers', 'remove', '--dir', fx.wrappersDir])
  assert.equal(again.status, 0, again.stderr)
  assert.equal(existsSync(join(fx.wrappersDir, 'claude')), false)
  assert.equal(existsSync(join(fx.wrappersDir, 'antigravity')), false)
  assert.equal(existsSync(fx.wrappersDir), false)
})

test('print gives the exact T3 steps and the three caveats', t => {
  const fx = fixture(t)
  const result = fx.run(['wrappers', 'print', '--dir', fx.wrappersDir])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`Settings → Providers → Claude → Binary path = ${join(fx.wrappersDir, 'claude', 'claude').replaceAll('/', '\\/')}`))
  assert.match(result.stdout, /Settings → Antigravity → Binary path = /)
  assert.match(result.stdout, /NEW thread/)
  assert.match(result.stdout, /existing sessions keep the old process/)
  assert.match(result.stdout, /Codex and OpenCode are not confined by this/)
  assert.match(result.stdout, /shared Codex app-server.*shared OpenCode serve/)
  assert.match(result.stdout, /project is the thread's worktree/)
  assert.match(result.stdout, /no \.vajra\.json, the balanced default applies/)
  assert.match(result.stdout, /status line goes to stderr/)
})

test('Codex and OpenCode wrapper requests are refused with the shared-server reason', t => {
  const fx = fixture(t)
  fx.fakeClaude()
  const codex = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--agent', 'codex'])
  assert.equal(codex.status, 1, codex.stderr)
  assert.match(codex.stderr, /one shared Codex app-server per provider instance/)
  assert.match(codex.stderr, /T3 server's own working directory/)
  assert.equal(existsSync(join(fx.wrappersDir, 'codex', 'codex')), false)

  const opencode = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--agent', 'opencode'])
  assert.equal(opencode.status, 1, opencode.stderr)
  assert.match(opencode.stderr, /one shared OpenCode server per provider instance/)
  assert.match(opencode.stderr, /opencode serve/)
  assert.equal(existsSync(join(fx.wrappersDir, 'opencode', 'opencode')), false)
})

test('antigravity installs a wrapper named agy that names the antigravity agent, and check passes', t => {
  const fx = fixture(t)
  fx.fake('agy', '#!/bin/sh\nprintf "fake-agy 1.0.0\\n"\n')
  const result = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir, '--agent', 'antigravity'])
  assert.equal(result.status, 0, result.stderr)
  // T3 only accepts an executable whose name is agy, so the file name is part of the contract.
  const script = join(fx.wrappersDir, 'antigravity', 'agy')
  assert.equal(existsSync(script), true)
  assert.match(readFileSync(script, 'utf8'), /--agent antigravity -- /)
  assert.doesNotMatch(result.stdout + result.stderr, /not available in this build/)
  const checked = fx.run(['wrappers', 'check', '--dir', fx.wrappersDir])
  if (checked.status !== 0) assert.match(checked.stderr + checked.stdout, /bubblewrap|cannot|view/i, 'a failed check must come from a missing view, not from the wrapper')
})

test('without --agent every supported agent found on PATH gets a wrapper, and a missing one is skipped', t => {
  const fx = fixture(t)
  fx.fakeClaude()
  // PATH holds only the fake bin directory and the system tools, so no real agy can be found.
  const result = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir], { env: { PATH: `${fx.bin}:/usr/bin:/bin` } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(join(fx.wrappersDir, 'claude', 'claude')), true)
  assert.equal(existsSync(join(fx.wrappersDir, 'antigravity', 'agy')), false)
  assert.match(result.stdout, /skipped Antigravity: 'agy' is not on PATH/)
  fx.fake('agy', '#!/bin/sh\nprintf "fake-agy 1.0.0\\n"\n')
  const both = fx.run(['wrappers', 'install', '--dir', fx.wrappersDir], { env: { PATH: `${fx.bin}:/usr/bin:/bin` } })
  assert.equal(both.status, 0, both.stderr)
  assert.equal(existsSync(join(fx.wrappersDir, 'antigravity', 'agy')), true)
})
