import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const { probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)
const { controlSocketPath } = await import(pathToFileURL(join(dist, 'session', 'control.js')).href)
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-headless-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const dir of [project, home, bin, temp, join(project, 'src'), join(project, 'out')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'a.txt'), 'inside\n')
  writeFileSync(join(project, 'src', 'note.txt'), 'before\n')
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/bash',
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
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout: 60_000,
  })
  const fake = (name, body) => {
    const file = join(bin, name)
    writeFileSync(file, body)
    chmodSync(file, 0o755)
    return file
  }
  return { root, project, home, bin, temp, env, run, fake }
}

async function waitFor(predicate, ms = 15_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

function processesWith(marker) {
  const found = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const command = readFileSync(`/proc/${entry}/cmdline`, 'utf-8').split('\0').join(' ')
      if (command.includes(marker)) found.push(`${entry} ${command}`)
    } catch {}
  }
  return found
}

function listeningSocketInodes(pid) {
  const inodes = new Set()
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      // readlink, never read: reading a pipe fd entry would block on the pipe.
      const link = readlinkSync(`/proc/${pid}/fd/${fd}`)
      const match = /^socket:\[(\d+)\]$/.exec(link.trim())
      if (match) inodes.add(match[1])
    } catch {}
  }
  const listening = new Set()
  for (const line of readFileSync('/proc/net/tcp', 'utf-8').split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields[3] === '0A' && fields[9]) listening.add(fields[9])
  }
  return [...inodes].filter(inode => listening.has(inode))
}

test('headless: stdout carries only the command output, labelled status lines on stderr, exit code kept', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'printf "{\\"k\\":1}\\n{\\"k\\":2}\\n"; exit 7'])
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stdout, '{"k":1}\n{"k":2}\n')
  const statusLines = result.stderr.split('\n').filter(line => line.startsWith('vajra: headless:'))
  assert.equal(statusLines.length, 1, result.stderr)
  assert.match(result.stderr, /^ {2}writable: /m)
  assert.match(result.stderr, /^ {2}hidden: none$/m)
  assert.match(result.stderr, /^ {2}network: open$/m)
  assert.doesNotMatch(result.stderr, /control page/)
  assert.doesNotMatch(result.stderr, /#token=/)
})

test('headless from VAJRA_HEADLESS=1 needs no flag', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--agent', 'none', '--', 'echo', 'ran'], { env: { VAJRA_HEADLESS: '1' } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ran\n')
  assert.match(result.stderr, /vajra: headless:/)
  assert.doesNotMatch(result.stderr, /control page/)
})

test('headless starts no control socket or listener, and a policy edit restarts nothing', { skip }, async t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true } } }))
  fx.fake('looper', '#!/bin/sh\necho started > out/started.txt\nexec sleep 1000\n')
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'looper'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.on('data', () => {})
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'out', 'started.txt'))), stderr)
  assert.deepEqual(listeningSocketInodes(child.pid), [], 'the headless process must own no listening socket')
  const socket = controlSocketPath(child.pid, fx.env)
  assert.ok(socket === null || !existsSync(socket), 'a headless session opens no control socket for the dashboard to edit through')
  assert.doesNotMatch(stderr, /control page/)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true }, 'a.txt': { write: true } } }))
  // Proving a negative needs a window, but poll inside it: if a restart ever did happen, fail at once with the output instead of after a blind sleep.
  {
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, `the command restarted or exited after a policy edit:\n${stderr}`)
      assert.doesNotMatch(stderr, /restarting/, `a policy edit restarted the headless command:\n${stderr}`)
      await delay(50)
    }
  }
  assert.equal(child.exitCode, null, 'the command is still the first (only) run')
  assert.doesNotMatch(stderr, /restarting/)
  child.kill('SIGTERM')
  const ended = await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  assert.equal(ended.code, 143, stderr)
})

test('--project names the root from another cwd, and a cwd inside it is kept', { skip }, t => {
  const fx = fixture(t)
  const elsewhere = join(fx.root, 'elsewhere')
  mkdirSync(elsewhere)
  const fromElsewhere = fx.run(['run', '--headless', '--project', fx.project, '--agent', 'none', '--', 'sh', '-c', 'pwd; cat a.txt'], { cwd: elsewhere })
  assert.equal(fromElsewhere.status, 0, fromElsewhere.stderr)
  assert.match(fromElsewhere.stdout, new RegExp(`^${fx.project}$`, 'm'))
  assert.match(fromElsewhere.stdout, /inside/)

  const fromInside = fx.run(['run', '--headless', '--project', fx.project, '--agent', 'none', '--', 'sh', '-c', 'pwd'], { cwd: join(fx.project, 'src') })
  assert.equal(fromInside.status, 0, fromInside.stderr)
  assert.equal(fromInside.stdout.trim(), join(fx.project, 'src'))

  const missing = fx.run(['run', '--headless', '--project', join(fx.root, 'no-such-dir'), '--', 'echo', 'hi'])
  assert.equal(missing.status, 125, missing.stderr)
  assert.match(missing.stderr, /--project/)
  assert.equal(missing.stdout, '')
})

test('a launch from a subdirectory makes that folder the project unless --project names another; no folder above it is searched', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, paths: { 'src/': { write: true, delete: true } } }))
  const deep = join(fx.project, 'src', 'deep')
  mkdirSync(deep, { recursive: true })
  const policy = join(fx.project, '.vajra.json')

  const fromSubdir = fx.run(['run', '--headless', '--network', 'open', '--policy', policy, '--agent', 'none', '--project', fx.project, '--', 'sh', '-c', 'pwd; echo after >> ../note.txt; cat ../note.txt'], { cwd: deep })
  assert.equal(fromSubdir.status, 0, fromSubdir.stderr)
  assert.equal(fromSubdir.stdout, `${deep}\nbefore\nafter\n`)
  assert.match(fromSubdir.stderr, /working directory:/)

  const explicit = fx.run(['run', '--headless', '--network', 'open', '--agent', 'none', '--project', '.', '--', 'sh', '-c', 'pwd; cat ../note.txt'], { cwd: deep })
  assert.equal(explicit.stdout, `${deep}\n`, `an explicit --project . confines only the current folder, so ../note.txt is outside it:\n${explicit.stderr}`)
  const implicit = fx.run(['run', '--headless', '--network', 'open', '--agent', 'none', '--', 'sh', '-c', 'pwd; cat ../note.txt'], { cwd: deep })
  assert.equal(implicit.stdout, `${deep}\n`, 'without --project the current folder is the project, and the policy file above it is not looked for')
  assert.doesNotMatch(implicit.stderr, /project policy found in|enclosing project/)
})

test('a policy file passed for an inner project governs it, and an outer one is not consulted', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, env: { mode: 'filtered' }, paths: { 'src/': { write: true, delete: true } } }))
  writeFileSync(join(fx.project, 'src', '.vajra.json'), JSON.stringify({ version: 1, env: { mode: 'filtered' } }))
  const deep = join(fx.project, 'src', 'deep')
  mkdirSync(deep, { recursive: true })

  const result = fx.run(['run', '--headless', '--network', 'open', '--policy', join(fx.project, 'src', '.vajra.json'), '--agent', 'none', '--project', join(fx.project, 'src'), '--', 'sh', '-c', 'pwd; echo after >> ../note.txt; cat ../note.txt'], { cwd: deep })
  assert.equal(result.stdout, `${deep}\nbefore\n`, `the inner project (src/) governs, and the policy passed for it grants no write to note.txt:\n${result.stderr}`)
  assert.match(result.stderr, /working directory:/)
})

for (const [label, projectOf, pattern] of [
  ['the home directory', (fx) => fx.home, /home directory/],
  ['a parent of the home directory', (fx) => fx.root, /parent of your home/],
  ['/', () => '/', /\/ as the project/],
  ['/usr', () => '/usr', /system directory/],
  ['/etc', () => '/etc', /system directory/],
  ['/tmp itself', () => '/tmp', /system directory/],
]) {
  test(`refusing ${label} as the project: 125 in headless and interactive forms, nothing started`, t => {
    const fx = fixture(t)
    const project = projectOf(fx)
    const attempts = [
      ['run', '--headless', '--project', project, '--agent', 'none', '--', 'sh', '-c', 'touch started'],
      ['run', '--no-browser', '--project', project, '--agent', 'none', '--', 'sh', '-c', 'touch started'],
      ['--no-browser', '--project', project],
      ['--headless', '--project', project],
    ]
    for (const args of attempts) {
      const result = fx.run(args)
      assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
      assert.match(result.stderr, pattern, args.join(' '))
      assert.match(result.stderr, /a project inside the home directory|~/, 'the message says a project inside home is fine')
      assert.equal(result.stdout, '')
      assert.equal(existsSync(join(fx.project, 'started')), false)
    }
  })
}

test('running from the home directory itself is refused by default, in every mode', t => {
  const fx = fixture(t)
  for (const args of [
    ['run', '--headless', '--agent', 'none', '--', 'echo', 'hi'],
    ['run', '--no-browser', '--agent', 'none', '--', 'echo', 'hi'],
    ['--no-browser'],
    ['--headless'],
    ['--no-browser', 'claude'],
  ]) {
    const result = fx.run(args, { cwd: fx.home })
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stderr, /home directory/)
    assert.match(result.stderr, /--allow-home-project/)
    assert.equal(result.stdout, '')
  }
})

test('a symlink to the home directory is refused as the project, not followed into a pass', t => {
  const fx = fixture(t)
  const link = join(fx.root, 'link-home')
  symlinkSync(fx.home, link)
  const result = fx.run(['run', '--headless', '--project', link, '--', 'echo', 'hi'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /home directory/)
})

test('a project inside the home directory works with no flag, and --allow-home-project warns', { skip }, t => {
  const fx = fixture(t)
  const inside = join(fx.home, 'code', 'app')
  mkdirSync(inside, { recursive: true })
  writeFileSync(join(inside, 'x.txt'), 'x\n')
  const plain = fx.run(['run', '--headless', '--agent', 'none', '--', 'cat', 'x.txt'], { cwd: inside })
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(plain.stdout, 'x\n')
  assert.doesNotMatch(plain.stderr, /allow-home-project/)

  const refused = fx.run(['run', '--headless', '--allow-home-project', '--agent', 'none', '--', 'sh', '-c', 'pwd'], { cwd: fx.home })
  assert.equal(refused.status, 125, refused.stderr)
  assert.match(refused.stderr, /state directory is inside the project/)
  const elsewhere = join(fx.root, 'state-elsewhere')
  const allowed = fx.run(['run', '--headless', '--allow-home-project', '--agent', 'none', '--', 'sh', '-c', 'pwd'], { cwd: fx.home, env: { XDG_STATE_HOME: elsewhere } })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.stdout.trim(), fx.home)
  assert.match(allowed.stderr, /warning: --allow-home-project/)
  assert.match(allowed.stderr, /code\/app|inside the home directory/)
})

test('--preset balanced applies the init proposal in memory: existing files are read-only, new root files work, no file written', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, 'package.json'), '{"name":"demo"}\n')
  const script = 'echo made > made.txt && cat made.txt; echo edited > src/note.txt && echo wrote-src || echo refused-src'
  const result = fx.run(['run', '--headless', '--preset', 'balanced', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^made$/m)
  assert.match(result.stdout, /refused-src/)
  assert.match(result.stderr, /vajra: headless:/)
  assert.equal(readFileSync(join(fx.project, 'src', 'note.txt'), 'utf-8'), 'before\n')
  assert.equal(existsSync(join(fx.project, '.vajra.json')), false, 'the preset wrote no file')
})

test('the activity record identifies a review preset selected in user configuration', { skip }, t => {
  const fx = fixture(t)
  const config = join(fx.home, '.config', 'vajra')
  mkdirSync(config, { recursive: true, mode: 0o700 })
  writeFileSync(join(config, 'config.json'), JSON.stringify({ version: 1, default: { preset: 'review' } }), { mode: 0o600 })
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'true'])
  assert.equal(result.status, 0, result.stderr)
  const activity = join(fx.home, '.local', 'state', 'vajra', 'activity')
  const records = readdirSync(activity).map(name => JSON.parse(readFileSync(join(activity, name, 'meta.json'), 'utf8')))
  assert.equal(records[0].policy, 'review')
})

test('--preset review is read-only, and a preset never comes from the environment', { skip }, t => {
  const fx = fixture(t)
  // Creating a new root file is what tells the two presets apart.
  const script = 'echo new > made.txt && echo wrote || echo refused'
  const review = fx.run(['run', '--headless', '--preset', 'review', '--agent', 'none', '--', 'sh', '-c', script], { env: { VAJRA_PRESET: 'balanced' } })
  assert.equal(review.status, 0, review.stderr)
  assert.match(review.stdout, /refused/, '--preset review')
  assert.equal(existsSync(join(fx.project, 'made.txt')), false)

  const byEnv = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', script], { env: { VAJRA_PRESET: 'review' } })
  assert.equal(byEnv.status, 0, byEnv.stderr)
  assert.match(byEnv.stdout, /wrote/, 'no preset at all: the balanced default applies, not the environment')
  assert.equal(existsSync(join(fx.project, 'made.txt')), true)
})

test('no .vajra.json and no --preset: the default creates new root files only, nothing outside, and writes no file', { skip }, t => {
  const fx = fixture(t)
  const script = 'echo x > made.txt && echo created; echo edited > src/note.txt && echo wrote-src || echo refused-src; echo x > ../outside.txt 2>/dev/null && echo wrote-outside || echo refused-outside'
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /created/)
  assert.match(result.stdout, /refused-src/)
  assert.match(result.stdout, /refused-outside/)
  assert.doesNotMatch(result.stdout, /wrote-outside/)
  assert.equal(readFileSync(join(fx.project, 'src', 'note.txt'), 'utf-8'), 'before\n')
  assert.equal(existsSync(join(fx.root, 'outside.txt')), false, 'nothing was written outside the project')
  assert.equal(existsSync(join(fx.project, '.vajra.json')), false, 'the default wrote no file')

  const shell = fx.run(['--headless'], { input: 'echo from-shell > src/note.txt || echo shell-refused\nexit\n' })
  assert.equal(shell.status, 0, shell.stderr)
  assert.match(shell.stdout, /shell-refused/)
  assert.equal(readFileSync(join(fx.project, 'src', 'note.txt'), 'utf-8'), 'before\n')
  assert.equal(existsSync(join(fx.project, '.vajra.json')), false, 'the default wrote no file')
})

test('no .vajra.json: a project .env is hidden by default', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.env'), 'SECRET=sentinel-not-real\n')
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'ls -a; if [ -e .env ]; then echo env-visible; else echo env-hidden; fi; cat .env 2>/dev/null || echo env-unreadable'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /env-hidden/)
  assert.match(result.stdout, /env-unreadable/)
  assert.doesNotMatch(result.stdout, /\.env\b/)
  assert.doesNotMatch(result.stdout, /sentinel-not-real/)
  assert.match(result.stderr, /^ {2}hidden: \.env$/m)
})

test('no .vajra.json: secret-looking environment variables do not reach the command, essentials do', { skip }, t => {
  const fx = fixture(t)
  const script = 'printf "gh=[%s] aws=[%s] tok=[%s] anthropic=[%s] home=[%s] path=[%s]\\n" "${GITHUB_TOKEN-unset}" "${AWS_SECRET_ACCESS_KEY-unset}" "${MY_TOKEN-unset}" "${ANTHROPIC_API_KEY-unset}" "$HOME" "${PATH:+set}"'
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', script], {
    env: {
      GITHUB_TOKEN: 'sentinel-not-real',
      AWS_SECRET_ACCESS_KEY: 'sentinel-not-real',
      MY_TOKEN: 'sentinel-not-real',
      ANTHROPIC_API_KEY: 'sentinel-not-real',
    },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /gh=\[unset\] aws=\[unset\] tok=\[unset\] anthropic=\[unset\]/)
  assert.match(result.stdout, new RegExp(`home=\\[${fx.home.replaceAll('/', '\\/')}\\] path=\\[set\\]`))
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /sentinel-not-real/)
  assert.doesNotMatch(result.stderr, /passing through/)
  assert.match(result.stderr, /vajra: env: filtered; kept \d+ of \d+ variables/)
})

test("the chosen agent keeps its own API variable under the balanced default, and no other agent's", { skip }, t => {
  const fx = fixture(t)
  for (const name of ['claude', 'codex']) {
    fx.fake(name, '#!/bin/sh\nprintf "anthropic=[%s] openai=[%s] gh=[%s]\\n" "${ANTHROPIC_API_KEY-unset}" "${OPENAI_API_KEY-unset}" "${GITHUB_TOKEN-unset}"\n')
  }
  const env = { ANTHROPIC_API_KEY: 'sentinel-not-real', OPENAI_API_KEY: 'sentinel-not-real', GITHUB_TOKEN: 'sentinel-not-real' }
  const claude = fx.run(['--headless', 'claude'], { env })
  assert.equal(claude.status, 0, claude.stderr)
  assert.match(claude.stdout, /anthropic=\[sentinel-not-real\] openai=\[unset\] gh=\[unset\]/)
  const codex = fx.run(['--headless', 'codex'], { env })
  assert.equal(codex.status, 0, codex.stderr)
  assert.match(codex.stdout, /anthropic=\[unset\] openai=\[sentinel-not-real\] gh=\[unset\]/)
  assert.doesNotMatch(claude.stderr, /passing through/)
})

test('--policy and --preset together are a usage error, 125, and nothing starts', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  for (const args of [
    ['run', '--headless', '--policy', '.vajra.json', '--preset', 'balanced', '--agent', 'none', '--', 'touch', 'started'],
    ['--headless', '--preset', 'review', '--policy', '.vajra.json', 'claude'],
  ]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.match(result.stderr, /--policy and --preset cannot be used together/)
    assert.equal(existsSync(join(fx.project, 'started')), false)
  }
})

test('an imported policy replaces the balanced default, and its file is the developer\'s consent', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1 }))
  const script = 'echo edited > src/note.txt && echo wrote || echo refused; echo x > made.txt && echo created || echo no-create'
  const result = fx.run(['run', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /refused/, 'the imported policy (read-only) applies as given')
  assert.match(result.stdout, /no-create/, 'the balanced root-file creation is not added to an imported policy')
  assert.equal(readFileSync(join(fx.project, 'src', 'note.txt'), 'utf-8'), 'before\n')
  assert.match(result.stderr, /the policy you imported/)
})

test('a .vajra.json in the project is ignored unless --policy names it', { skip }, t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } }, network: { mode: 'open' } }))
  const script = 'echo edited > src/note.txt && echo wrote-src || echo refused-src; echo x > made.txt && echo created'
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', script])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /refused-src/, 'the file grants src/, the default does not')
  assert.match(result.stdout, /created/, 'the balanced default applies')
  assert.equal(readFileSync(join(fx.project, 'src', 'note.txt'), 'utf-8'), 'before\n')
})

test('--policy with a missing file is refused, 125, before anything starts', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--policy', 'no-such.json', '--agent', 'none', '--', 'touch', 'started'])
  assert.equal(result.status, 125, result.stderr)
  assert.match(result.stderr, /--policy no-such\.json: no such file/)
  assert.equal(existsSync(join(fx.project, 'started')), false)
})

test('--preset with an invalid value is a usage error, 125, nothing started', t => {
  const fx = fixture(t)
  for (const args of [
    ['run', '--headless', '--preset', 'wide-open', '--', 'sh', '-c', 'touch started'],
    ['--preset', 'wide-open', 'claude'],
  ]) {
    const result = fx.run(args)
    assert.equal(result.status, 125, `${args.join(' ')}\n${result.stderr}`)
    assert.equal(existsSync(join(fx.project, 'started')), false)
  }
})

test('--no-notice leaves the agent argv exactly as passed; without it the notice is not doubled', { skip }, t => {
  const fx = fixture(t)
  for (const name of ['claude', 'codex']) {
    fx.fake(name, '#!/bin/sh\nfor a in "$@"; do printf "ARG:%s\\n" "$a"; done\n')
  }
  const plain = fx.run(['run', '--headless', '--no-notice', '--agent', 'claude', '--', 'claude', '--model', 'x'])
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(plain.stdout, 'ARG:--model\nARG:x\n')

  const noticed = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude', '--model', 'x'])
  assert.equal(noticed.status, 0, noticed.stderr)
  assert.match(noticed.stdout, /^ARG:--append-system-prompt$/m)
  assert.match(noticed.stdout, /^ARG:VAJRA SANDBOX NOTICE/m)

  const own = fx.run(['run', '--headless', '--agent', 'claude', '--', 'claude', '--append-system-prompt', 'mine'])
  assert.equal(own.status, 0, own.stderr)
  assert.equal(own.stdout, 'ARG:--append-system-prompt\nARG:mine\n')

  const codexOwn = fx.run(['--headless', 'codex', '-c', 'developer_instructions="mine"', 'app-server'])
  assert.equal(codexOwn.status, 0, codexOwn.stderr)
  assert.equal(codexOwn.stdout, 'ARG:-c\nARG:developer_instructions="mine"\nARG:app-server\n')

  const codexPlain = fx.run(['--headless', '--no-notice', 'codex', 'resume', '--last'])
  assert.equal(codexPlain.status, 0, codexPlain.stderr)
  assert.equal(codexPlain.stdout, 'ARG:resume\nARG:--last\n')
})

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`headless forwards ${signal} to the confined command, which traps it`, { skip }, async t => {
    const fx = fixture(t)
    writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true, delete: true } } }))
    fx.fake('trapagent', `#!/usr/bin/env node
const fs = require('fs')
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(name, () => { fs.writeFileSync('out/got.txt', name); process.exit(42) })
}
fs.writeFileSync('out/started.txt', 'yes')
setInterval(() => {}, 1000)
`)
    const child = spawn(process.execPath, [cli, 'run', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'trapagent'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { try { child.kill('SIGKILL') } catch {} })
    child.stdout.on('data', () => {})
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    assert.ok(await waitFor(() => existsSync(join(fx.project, 'out', 'started.txt'))), stderr)
    child.kill(signal)
    const ended = await new Promise(resolve => child.once('exit', (code, sig) => resolve({ code, sig })))
    assert.equal(ended.code, 42, stderr)
    assert.equal(readFileSync(join(fx.project, 'out', 'got.txt'), 'utf-8'), signal)
  })
}

test('Ctrl-C reaches what the shell waits for, and nothing with a group of its own', { skip }, async t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true, delete: true } } }))
  mkdirSync(join(fx.project, 'out'), { recursive: true })
  const script = `setsid sh -c 'trap "echo x > out/apart" INT; sleep 30' & echo yes > out/started; sleep 30; echo late > out/late`
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'bash', '-c', script], { cwd: fx.project, env: fx.env, stdio: 'ignore' })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'out', 'started'))))
  await new Promise(done => setTimeout(done, 300))
  const began = Date.now()
  child.kill('SIGINT')
  const code = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(code, 130)
  assert.ok(Date.now() - began < 2900, 'it did not wait to be killed')
  for (const name of ['late', 'apart']) assert.equal(existsSync(join(fx.project, 'out', name)), false, name)
})

test('a command killed by a signal exits 128+n, like a shell', { skip }, t => {
  const fx = fixture(t)
  const result = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'kill -TERM $$'])
  assert.equal(result.status, 143, result.stderr)
  const int = fx.run(['run', '--headless', '--agent', 'none', '--', 'sh', '-c', 'kill -INT $$'])
  assert.equal(int.status, 130, int.stderr)
})

test('SIGKILL of Vajra still kills the confined command (--die-with-parent)', { skip }, async t => {
  const fx = fixture(t)
  writeFileSync(join(fx.project, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'out/': { write: true, delete: true } } }))
  fx.fake('looper', '#!/bin/sh\necho started > out/started.txt\nwhile :; do sleep 1; done\n')
  const child = spawn(process.execPath, [cli, 'run', '--headless', '--policy', '.vajra.json', '--agent', 'none', '--', 'looper'], { cwd: fx.project, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})
  assert.ok(await waitFor(() => existsSync(join(fx.project, 'out', 'started.txt'))))
  const marker = join(fx.bin, 'looper')
  assert.ok(processesWith(marker).length > 0, 'the command is running')
  child.kill('SIGKILL')
  assert.ok(await waitFor(() => processesWith(marker).length === 0), `left behind: ${processesWith(marker).join('; ')}`)
})
