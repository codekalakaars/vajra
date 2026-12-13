import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cli = join(import.meta.dirname, '..', 'dist', 'cli', 'index.js')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-options-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, temp]) mkdirSync(dir, { recursive: true })
  const run = args => spawnSync(process.execPath, [cli, ...args], {
    cwd: project,
    env: { ...process.env, HOME: home, TMPDIR: temp, DISPLAY: '', WAYLAND_DISPLAY: '' },
    encoding: 'utf-8',
    timeout: 30_000,
  })
  return { root, project, home, temp, run }
}

test('an unknown option before -- is a usage error, and the command after it never starts', t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--bogus', '--', 'sh', '-c', 'touch started'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /vajra: unknown option '--bogus'/)
  assert.match(result.stderr, /Usage: vajra run \[options\] -- <command> \[args\.\.\.\]/)
  assert.equal(existsSync(join(fx.project, 'started')), false)

  const noDashes = fx.run(['run', '--agent', 'none', '--bogus'])
  assert.equal(noDashes.status, 125, noDashes.stderr)
  assert.match(noDashes.stderr, /vajra: unknown option '--bogus'/)
})

test('--git accepts only commit, and --git commit reaches the policy instead of being an unknown option', t => {
  const fx = fixture(t)
  for (const args of [
    ['run', '--git', 'banana', '--', 'true'],
    ['run', '--git', '--', 'true'],
    ['--git', 'read-only', 'run', '--', 'true'],
  ]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /--git/, args.join(' '))
    assert.match(result.stderr, /Usage: vajra/, args.join(' '))
  }

  // In a project with no .git the flag is parsed and the commit-mode policy refuses the start (125), which is the same refusal a saved "git": "commit" gets there.
  for (const args of [
    ['run', '--git', 'commit', '--', 'true'],
    ['--git', 'commit', 'run', '--', 'true'],
    ['--git', 'commit'],
  ]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, `${args.join(' ')}: ${result.stderr}`)
    assert.doesNotMatch(result.stderr, /unknown option '--git'/, args.join(' '))
    assert.match(result.stderr, /git commit mode needs the project's \.git to be a real directory/, args.join(' '))
  }
})

test('vajra run without a command is a usage error, with and without --', t => {
  const fx = fixture(t)
  for (const args of [['run'], ['run', '--'], ['run', '--agent', 'none']]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stderr, /vajra: missing required argument 'command'/, result.stderr)
    assert.match(result.stderr, /Usage: vajra run \[options\] -- <command> \[args\.\.\.\]/)
  }
})

test('the top-level command uses the same 125 for an unknown option or command', t => {
  const fx = fixture(t)
  const option = fx.run(['--bogus'])
  assert.equal(option.status, 125, option.stderr)
  assert.match(option.stderr, /vajra: unknown option '--bogus'/)
  assert.match(option.stderr, /Usage: vajra \[options\] \[command\]/)

  const command = fx.run(['nonsense'])
  assert.equal(command.status, 125, command.stderr)
  assert.match(command.stderr, /vajra: unknown command 'nonsense'/)
  assert.match(command.stderr, /Usage: vajra \[options\] \[command\]/)
})

test('vajra pi is an unknown command (125), like any other unknown word', t => {
  const fx = fixture(t)
  const result = fx.run(['pi'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /vajra: unknown command 'pi'/)
  assert.match(result.stderr, /Usage: vajra \[options\] \[command\]/)
})

test('help and version still exit 0 and print to stdout', t => {
  const fx = fixture(t)
  for (const args of [['--help'], ['run', '--help']]) {
    const result = fx.run(args)
    assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stdout, /Usage: vajra/)
    assert.doesNotMatch(result.stderr, /vajra:/)
  }
  const version = fx.run(['--version'])
  assert.equal(version.status, 0, version.stderr)
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/)
  assert.equal(version.stderr, '')
})
