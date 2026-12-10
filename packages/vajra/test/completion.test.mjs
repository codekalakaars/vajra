import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra completion <shell>`: the scripts name every subcommand and agent
 * the parser accepts, parse under their own shell, and cannot drift from
 * the parser — the generator and the parser read the same command tree,
 * and the drift test below walks that tree flag by flag.
 *
 * Every spawned process gets a temporary HOME (and XDG dirs under it) and
 * no display variables, so nothing here can touch the real home directory
 * or reach for a desktop.
 */

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { buildProgram } = await import(pathToFileURL(join(dist, 'cli', 'program.js')).href)
const { AGENTS } = await import(pathToFileURL(join(dist, 'guard', 'agents.js')).href)

const SHELLS = ['bash', 'zsh', 'fish']

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state') }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  return env
}

/** Run the real CLI in a throwaway home. */
function vajra(t, args) {
  const home = mkdtempSync(join(tmpdir(), 'vajra-completion-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return { home, result: spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv(home), cwd: home }) }
}

/** Does a script offer this parser flag? Fish spells them `-l <long>` / `-s <short>`, without dashes. */
function flagPresent(script, shell, flag) {
  if (shell !== 'fish') return script.includes(flag)
  if (flag.startsWith('--')) return script.includes(`-l ${flag.slice(2)}`)
  return script.includes(`-s ${flag.slice(1)}`)
}

function shellAvailable(exe) {
  return spawnSync(exe, ['--version'], { encoding: 'utf-8' }).error === undefined
}

/** Every flag the parser accepts, read off the same tree it parses with. */
function parserFlags() {
  const flags = new Set()
  const walk = command => {
    for (const option of command.options) {
      if (option.long) flags.add(option.long)
      if (option.short) flags.add(option.short)
    }
    // Commander adds --help/-h itself; they are accepted flags too.
    flags.add('--help')
    flags.add('-h')
    for (const sub of command.commands) walk(sub)
  }
  walk(buildProgram())
  return [...flags]
}

test('each shell script contains every top-level subcommand and every agent id', t => {
  const subcommands = buildProgram().commands.map(command => command.name())
  const agents = AGENTS.map(agent => agent.name)
  for (const shell of SHELLS) {
    const { result } = vajra(t, ['completion', shell])
    assert.equal(result.status, 0, result.stderr)
    for (const name of [...subcommands, ...agents]) {
      assert.ok(result.stdout.includes(name), `${shell} completion is missing "${name}"`)
    }
    assert.match(result.stdout, /completion/, `${shell} script names the completion command itself`)
  }
})

test('the scripts offer the run flags and their values', t => {
  for (const shell of SHELLS) {
    const { result } = vajra(t, ['completion', shell])
    assert.equal(result.status, 0, result.stderr)
    for (const flag of ['--network', '--allow-loopback', '--publish', '--learn-network', '--headless']) {
      assert.ok(flagPresent(result.stdout, shell, flag), `${shell} completion is missing ${flag}`)
    }
    for (const value of ['open', 'restricted']) {
      assert.ok(result.stdout.includes(value), `${shell} completion is missing --network value "${value}"`)
    }
  }
})

test('bash -n accepts the bash script', t => {
  if (!shellAvailable('bash')) return t.skip('bash is not installed')
  const { home, result } = vajra(t, ['completion', 'bash'])
  assert.equal(result.status, 0, result.stderr)
  const file = join(home, 'vajra-completion.bash')
  writeFileSync(file, result.stdout)
  const check = spawnSync('bash', ['-n', file], { encoding: 'utf-8', env: cleanEnv(home) })
  assert.equal(check.status, 0, check.stderr)
})

test('zsh -n accepts the zsh script when zsh is installed', t => {
  if (!shellAvailable('zsh')) return t.skip('zsh is not installed')
  const { home, result } = vajra(t, ['completion', 'zsh'])
  assert.equal(result.status, 0, result.stderr)
  const file = join(home, '_vajra')
  writeFileSync(file, result.stdout)
  const check = spawnSync('zsh', ['-n', file], { encoding: 'utf-8', env: cleanEnv(home) })
  assert.equal(check.status, 0, check.stderr)
})

test('fish -n accepts the fish script when fish is installed', t => {
  if (!shellAvailable('fish')) return t.skip('fish is not installed')
  const { home, result } = vajra(t, ['completion', 'fish'])
  assert.equal(result.status, 0, result.stderr)
  const file = join(home, 'vajra.fish')
  writeFileSync(file, result.stdout)
  const check = spawnSync('fish', ['-n', file], { encoding: 'utf-8', env: cleanEnv(home) })
  assert.equal(check.status, 0, check.stderr)
})

test('a missing or unknown shell is a usage error: stderr message, exit 125, nothing on stdout', t => {
  for (const args of [['completion'], ['completion', 'tcsh'], ['completion', 'bash', 'extra']]) {
    const { result } = vajra(t, args)
    assert.equal(result.status, 125, `${args.join(' ')}: ${result.stderr}`)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^vajra: completion:/m)
    assert.match(result.stderr, /Usage: vajra completion <bash\|zsh\|fish>/)
  }
})

test('drift: every flag the parser accepts appears in each shell script', t => {
  const flags = parserFlags()
  assert.ok(flags.length > 0)
  for (const shell of SHELLS) {
    const { result } = vajra(t, ['completion', shell])
    assert.equal(result.status, 0, result.stderr)
    for (const flag of flags) {
      assert.ok(flagPresent(result.stdout, shell, flag), `${shell} completion is missing parser flag ${flag}`)
    }
  }
})
