import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `vajra manpage` and the checked-in `man/vajra.1`: the page is rendered
 * from the same command tree the parser runs, so every subcommand, long
 * option and agent in that tree must appear in it, it must render without
 * groff warnings, and the checked-in copy must not drift from a fresh
 * render.
 *
 * Every spawned process gets a temporary HOME and no display variables.
 */

const pkg = join(import.meta.dirname, '..')
const dist = join(pkg, 'dist')
const cli = join(dist, 'cli', 'index.js')
const { buildProgram } = await import(pathToFileURL(join(dist, 'cli', 'program.js')).href)
const { renderManpage } = await import(pathToFileURL(join(dist, 'cli', 'manpage.js')).href)
const { AGENTS } = await import(pathToFileURL(join(dist, 'guard', 'agents.js')).href)

function cleanEnv(home) {
  const env = { ...process.env, HOME: home }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  return env
}

function vajra(t, args) {
  const home = mkdtempSync(join(tmpdir(), 'vajra-manpage-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf-8', env: cleanEnv(home), cwd: home })
}

/** The page with roff escapes undone, so plain text can be searched for. */
function plain(page) {
  return page.replaceAll('\\-', '-').replaceAll('\\e', '\\').replaceAll('\\fB', '').replaceAll('\\fI', '').replaceAll('\\fR', '')
}

/** Every command in the tree with its full path, read off the parser itself. */
function commands() {
  const found = []
  const walk = (command, path) => {
    found.push({ command, path })
    for (const sub of command.commands) walk(sub, `${path} ${sub.name()}`)
  }
  walk(buildProgram(), 'vajra')
  return found
}

test('every subcommand appears in the page, by its full path', () => {
  const page = plain(renderManpage(buildProgram()))
  for (const { command, path } of commands()) {
    assert.ok(page.includes(path), `man page is missing command path "${path}"`)
    assert.ok(page.includes(command.name()), `man page is missing command "${command.name()}"`)
  }
  // The nested groups the task calls out explicitly.
  for (const path of ['config', 'config path', 'config show', 'config validate', 'config set', 'config unset', 'activity', 'activity list', 'activity show', 'activity suggest', 'activity tail', 'activity prune', 'wrappers', 'wrappers install', 'wrappers check', 'wrappers remove', 'wrappers print']) {
    assert.ok(page.includes(path), `man page is missing "${path}"`)
  }
})

test('every long option the parser accepts appears in the page', () => {
  const page = plain(renderManpage(buildProgram()))
  const options = new Set()
  for (const { command } of commands()) {
    for (const option of command.options) {
      if (option.long && !option.hidden) options.add(option.long)
    }
  }
  // Commander adds --help/-h itself; it is an accepted flag too.
  options.add('--help')
  assert.ok(options.size > 0)
  for (const flag of options) {
    assert.ok(page.includes(flag), `man page is missing option ${flag}`)
  }
})

test('every agent id appears, with its section headings intact', () => {
  const page = plain(renderManpage(buildProgram()))
  for (const agent of AGENTS) {
    assert.ok(page.includes(agent.name), `man page is missing agent "${agent.name}"`)
  }
  for (const section of ['.TH VAJRA 1', '.SH NAME', '.SH SYNOPSIS', '.SH DESCRIPTION', '.SH COMMANDS', '.SH AGENTS', '.SH EXIT STATUS', '.SH ENVIRONMENT', '.SH FILES', '.SH SEE ALSO']) {
    assert.ok(page.includes(section.replaceAll('\\-', '-')), `man page is missing "${section}"`)
  }
  for (const name of ['VAJRA_HEADLESS', 'VAJRA_PRESET', 'VAJRA_ALLOW_DEGRADED', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', '.vajra.json', '124', '125', '126', '127']) {
    assert.ok(page.includes(name), `man page is missing "${name}"`)
  }
})

test('roff escapes are applied: option hyphens are \\- in the source', () => {
  const page = renderManpage(buildProgram())
  assert.ok(page.includes('\\-\\-headless'), 'option hyphens should be escaped as \\- in the roff source')
  assert.ok(!page.includes('--headless'), 'an unescaped --headless should not appear in the roff source')
  for (const line of page.split('\n')) {
    // A prose line starting with . or ' would be read as a roff control
    // line; macro lines start with a dot by design and are the only ones
    // allowed to.
    if (line.startsWith('.') || line.startsWith("'")) {
      assert.match(line, /^\.(TH|SH|SS|TP|PP|B|I|nf|fi)\b/, `unexpected control line: ${line}`)
    }
  }
})

test('the hidden manpage command prints the rendered page and stays out of --help', t => {
  const result = vajra(t, ['manpage'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, renderManpage(buildProgram()))
  const help = vajra(t, ['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.ok(!help.stdout.includes('manpage'), '--help should not list the hidden manpage command')
})

test('groff renders the page with no warnings, when groff or man is installed', t => {
  const page = renderManpage(buildProgram())
  const home = mkdtempSync(join(tmpdir(), 'vajra-manpage-groff-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = cleanEnv(home)
  let result = spawnSync('groff', ['-man', '-Tutf8', '-ww'], { encoding: 'utf-8', input: page, env })
  if (result.error?.code === 'ENOENT') {
    result = spawnSync('man', ['-l', '-P', 'cat', '-'], { encoding: 'utf-8', input: page, env })
  }
  if (result.error?.code === 'ENOENT') return t.skip('neither groff nor man is installed')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '', `groff/man warned:\n${result.stderr}`)
  assert.ok(result.stdout.includes('vajra'), 'rendered page should mention vajra')
})

test('the balanced default is not called plain read-write, and the top-level help names its writable manifests and root create', t => {
  const page = plain(renderManpage(buildProgram()))
  assert.ok(!page.includes('balanced (read-write)'), 'man page calls the balanced preset read-write')
  assert.match(page, /balanced[^\n]*read-only[^\n]*source folders/)
  assert.match(page, /manifest/)
  const help = vajra(t, ['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /package\.json|manifests/)
  assert.match(help.stdout, /create new names|can create/)
  assert.ok(!/the rest is read-only/.test(help.stdout), 'top-level help says everything but the source folders is read-only')
})

test('the exit-status section states the vajra init exit 1 rule exactly', () => {
  const page = plain(renderManpage(buildProgram()))
  assert.match(page, /vajra init had no terminal and no --yes or the proposal was refused/)
  assert.ok(!page.includes('vajra init did not write a policy'), 'exit 1 entry still uses the vague init wording')
})

test('drift: the checked-in man/vajra.1 equals a fresh render', () => {
  const checkedIn = join(pkg, 'man', 'vajra.1')
  if (!existsSync(checkedIn)) return
  assert.equal(readFileSync(checkedIn, 'utf-8'), renderManpage(buildProgram()))
})
