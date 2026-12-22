import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const script = join(repoRoot, 'scripts', 'install-global.sh')
const MARKER = '# vajra-launcher'

function bashAvailable() {
  return spawnSync('bash', ['--version'], { encoding: 'utf-8' }).error === undefined
}

// A fake bin directory first on PATH: pnpm and npm record every call and
// succeed without installing or building anything, cargo only needs to
// exist, and node is the real one running these tests. The script is always
// run with a throwaway HOME and a throwaway --prefix, never the real home.
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'vajra-install-global-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  const prefix = join(base, 'prefix')
  const stubBin = join(base, 'stub-bin')
  const log = join(base, 'stub-calls.log')
  mkdirSync(home, { recursive: true })
  mkdirSync(prefix, { recursive: true })
  mkdirSync(stubBin, { recursive: true })
  writeFileSync(log, '')
  const stub = (name, body) => {
    const file = join(stubBin, name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $@" >> ${JSON.stringify(log)}\n${body}\n`)
    chmodSync(file, 0o755)
  }
  // pnpm also answers `ls` the way a global vajra install would look, so a
  // script that still uninstalls the -g copy is caught by the log.
  stub('pnpm', `if [ "$1" = ls ]; then echo '── @codekalakaars/vajra@0.0.1'; fi\nexit 0`)
  stub('npm', `if [ "$1" = ls ]; then echo '── @codekalakaars/vajra@0.0.1'; fi\nexit 0`)
  stub('cargo', 'exit 0')
  const env = {
    HOME: home,
    XDG_STATE_HOME: join(base, 'xdg-state'),
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_DATA_HOME: join(base, 'xdg-data'),
    PATH: [stubBin, dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
  }
  const run = (args = ['--prefix', prefix]) => spawnSync('bash', [script, ...args], { encoding: 'utf-8', env, timeout: 60_000 })
  const calls = () => readFileSync(log, 'utf-8')
  return { base, home, prefix, env, run, calls }
}

function ownLauncher(path, checkoutRoot) {
  writeFileSync(path, `#!/bin/sh\n${MARKER}\nexec node "${checkoutRoot}/packages/vajra/dist/cli/index.js" "$@"\n`)
  chmodSync(path, 0o755)
}

test('--help names vajra-local, including under --prefix', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const result = spawnSync('bash', [script, '--help'], { encoding: 'utf-8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /~\/\.local\/bin\/vajra-local/)
  assert.match(result.stdout, /D\/vajra-local/)
  assert.doesNotMatch(result.stdout, /bin\/vajra(?!-local)/)
})

test('installs vajra-local, not vajra, and leaves an npm vajra symlink and the npm -g copy alone', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  // The shape of an npm -g install: a `vajra` symlink to a file that is not
  // this script's launcher, in the very directory being installed into.
  const npmTarget = join(fx.base, 'npm-vajra')
  writeFileSync(npmTarget, '#!/bin/sh\necho npm-vajra\n')
  chmodSync(npmTarget, 0o755)
  symlinkSync(npmTarget, join(fx.prefix, 'vajra'))

  const result = fx.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`installed ${fx.prefix}/vajra-local`))
  assert.match(result.stdout, /run 'vajra-local doctor', then 'vajra-local'/)

  const installed = join(fx.prefix, 'vajra-local')
  assert.equal(lstatSync(installed).isSymbolicLink(), false)
  assert.ok(readFileSync(installed, 'utf-8').includes(MARKER))
  assert.ok(readFileSync(installed, 'utf-8').includes(`"${repoRoot}/packages/vajra/dist/cli/index.js"`))
  assert.ok(existsSync(installed))

  // The npm symlink is untouched and still resolves to the same program.
  assert.equal(lstatSync(join(fx.prefix, 'vajra')).isSymbolicLink(), true)
  assert.equal(readFileSync(join(fx.prefix, 'vajra'), 'utf-8'), '#!/bin/sh\necho npm-vajra\n')

  // The build still ran through the stubbed pnpm; neither package manager
  // was asked to uninstall anything (the stubbed `ls` claims a -g copy).
  assert.match(fx.calls(), /pnpm install --frozen-lockfile/)
  assert.match(fx.calls(), /pnpm build:all/)
  assert.doesNotMatch(fx.calls(), /uninstall/)

  // The installed launcher actually runs this checkout.
  const version = spawnSync(installed, ['--version'], { encoding: 'utf-8', env: fx.env, timeout: 60_000 })
  assert.equal(version.status, 0, version.stderr)
  const { version: expected } = JSON.parse(readFileSync(join(repoRoot, 'packages', 'vajra', 'package.json'), 'utf-8'))
  assert.equal(version.stdout.trim(), expected)
})

test('installs to ~/.local/bin/vajra-local by default under a throwaway HOME', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  const result = fx.run([])
  assert.equal(result.status, 0, result.stderr)
  const installed = join(fx.home, '.local', 'bin', 'vajra-local')
  assert.ok(existsSync(installed), result.stdout)
  assert.equal(existsSync(join(fx.home, '.local', 'bin', 'vajra')), false)
})

test('install removes a leftover own vajra launcher in the target directory and replaces an own vajra-local', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  ownLauncher(join(fx.prefix, 'vajra'), '/some/old/checkout')
  ownLauncher(join(fx.prefix, 'vajra-local'), '/some/older/checkout')

  const result = fx.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`removed old launcher ${fx.prefix}/vajra`))
  assert.equal(existsSync(join(fx.prefix, 'vajra')), false)
  const installed = readFileSync(join(fx.prefix, 'vajra-local'), 'utf-8')
  assert.ok(installed.includes(`"${repoRoot}/packages/vajra/dist/cli/index.js"`), installed)
  assert.doesNotMatch(installed, /some\/older\/checkout/)
})

test('install refuses to replace a vajra-local it did not create', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  for (const kind of ['file', 'symlink']) {
    const fx = fixture(t)
    const target = join(fx.prefix, 'vajra-local')
    let elsewhere = null
    if (kind === 'file') {
      writeFileSync(target, 'my own program\n')
    } else {
      elsewhere = join(fx.base, 'elsewhere')
      writeFileSync(elsewhere, '#!/bin/sh\necho mine\n')
      symlinkSync(elsewhere, target)
    }
    const result = fx.run()
    assert.equal(result.status, 1, `${kind}: ${result.stdout} ${result.stderr}`)
    assert.match(result.stderr, /not replacing it/)
    assert.doesNotMatch(fx.calls(), /build:all/, `${kind}: refusal must happen before the build`)
    if (kind === 'file') {
      assert.equal(readFileSync(target, 'utf-8'), 'my own program\n')
    } else {
      assert.equal(lstatSync(target).isSymbolicLink(), true)
      assert.equal(readFileSync(elsewhere, 'utf-8'), '#!/bin/sh\necho mine\n')
    }
    assert.equal(existsSync(join(fx.prefix, 'vajra')), false, `${kind}: no vajra may be created either`)
    // A fresh fixture per kind keeps the loop honest; t.after cleans each.
  }
})

test('uninstall removes vajra-local and a leftover own vajra, and nothing else', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  ownLauncher(join(fx.prefix, 'vajra-local'), '/some/checkout')
  ownLauncher(join(fx.prefix, 'vajra'), '/some/checkout')
  const result = fx.run(['--prefix', fx.prefix, '--uninstall'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`removed ${fx.prefix}/vajra-local`))
  assert.match(result.stdout, new RegExp(`removed ${fx.prefix}/vajra\\n`))
  assert.equal(existsSync(join(fx.prefix, 'vajra-local')), false)
  assert.equal(existsSync(join(fx.prefix, 'vajra')), false)
})

test('uninstall leaves a vajra or vajra-local it did not create alone', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  const npmTarget = join(fx.base, 'npm-vajra')
  writeFileSync(npmTarget, '#!/bin/sh\necho npm-vajra\n')
  symlinkSync(npmTarget, join(fx.prefix, 'vajra'))
  writeFileSync(join(fx.prefix, 'vajra-local'), 'my own program\n')

  const result = fx.run(['--prefix', fx.prefix, '--uninstall'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /removed/)
  assert.equal(lstatSync(join(fx.prefix, 'vajra')).isSymbolicLink(), true)
  assert.equal(readFileSync(join(fx.prefix, 'vajra-local'), 'utf-8'), 'my own program\n')
})

test('uninstall with nothing of its own just says so', t => {
  if (!bashAvailable()) return t.skip('bash is not installed')
  const fx = fixture(t)
  const result = fx.run(['--prefix', fx.prefix, '--uninstall'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /nothing to remove/)
  assert.doesNotMatch(result.stdout, /removed/)
})
