import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInView } from './support/run-in-view.mjs'
import { trustPolicyFile } from './support/trust.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const { bubblewrapArgs, probeBubblewrap } = await import(pathToFileURL(join(dist, 'view', 'launch.js')).href)

const plan = { args: ['--tmpfs', '/p', '--ro-bind', '/p/a', '/p/a', '--remount-ro', '/p'], hidden: ['s'], writable: [] }

test('the allowlisted system roots come first, followed by the project view and command', () => {
  const args = bubblewrapArgs({ projectRoot: '/p', view: plan, command: ['node', 'inner.js'] })
  assert.deepEqual(args.slice(0, 4), ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts'])
  assert.ok(args.includes('/usr') && args.includes('/etc'))
  const view = args.indexOf('--remount-ro')
  assert.ok(args.indexOf('--tmpfs', args.indexOf('/tmp') - 1) < view, 'the private /tmp comes before the view')
  assert.deepEqual(args.slice(-5), ['--chdir', '/p', '--', 'node', 'inner.js'])
})

test('the network is shared, because Vajra does not restrict it', () => {
  assert.ok(!bubblewrapArgs({ projectRoot: '/p', view: plan, command: ['x'] }).includes('--unshare-net'))
})

test('a project inside /tmp is bound back over the private /tmp, before the view', () => {
  const args = bubblewrapArgs({ projectRoot: '/tmp/proj', view: { args: ['--tmpfs', '/tmp/proj'], hidden: [], writable: [] }, command: ['x'] })
  const tmp = args.indexOf('/tmp')
  const back = args.findIndex((arg, i) => arg === '--ro-bind' && args[i + 1] === '/tmp/proj')
  assert.ok(tmp >= 0 && back > tmp, 'bound back after /tmp is replaced')
  assert.ok(back < args.indexOf('--tmpfs', tmp + 1), 'and before the view is laid on it')
})

test('a project elsewhere is explicitly bound into the allowlisted root', () => {
  const args = bubblewrapArgs({ projectRoot: '/home/a/proj', view: plan, command: ['x'] })
  assert.ok(args.some((arg, i) => arg === '--ro-bind' && args[i + 1] === '/home/a/proj'))
})

test('with no bubblewrap on PATH (or in the system locations) the probe says so and does not work', () => {
  // The system locations are tried before PATH now, so the seam that stands
  // in for a machine without a system bubblewrap passes an empty list.
  const status = probeBubblewrap('/nonexistent-dir', { systemPaths: [] })
  assert.equal(status.works, false)
  assert.equal(status.path, null)
  assert.match(status.detail, /not installed/)
})

// The whole command, through bubblewrap, Landlock and seccomp. It needs a machine where bubblewrap can
// make its namespaces, which Ubuntu 24.04 and later do not allow without an AppArmor exception.
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

// The CLI makes its per-project tool cache under HOME before the shell starts. Point HOME at a
// throwaway directory so a test never writes into the developer's own home. It sits beside the
// project root, never inside it: a project that is a parent of HOME is refused now, so a home
// under the root would refuse every one of these shells before it started.
const strayHomes = []
process.on('exit', () => { for (const home of strayHomes) rmSync(home, { recursive: true, force: true }) })
function homeEnv(root, extra = {}) {
  const home = join(dirname(root), `${basename(root)}-home`)
  strayHomes.push(home)
  mkdirSync(home, { recursive: true })
  return { ...process.env, HOME: home, SHELL: '/bin/bash', ...extra }
}

test('vajra: a hidden name is gone, writes land only where allowed, and the shell cannot get around it', { skip }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'a.txt'), 'inside\n')
  writeFileSync(join(root, 'secret.txt'), 'hidden\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'secret.txt': { read: false } } }))

  const script = [
    'ls -A',
    'echo made > src/new.txt && echo wrote-src',
    'echo x > a.txt 2>/dev/null || echo blocked-a',
    'cat secret.txt 2>/dev/null || echo no-secret',
    'exit',
  ].join('\n') + '\n'
  const result = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), '--no-browser'], { cwd: root, input: script, encoding: 'utf-8', env: homeEnv(root) })

  assert.match(result.stdout, /wrote-src/)
  assert.match(result.stdout, /blocked-a/)
  assert.match(result.stdout, /no-secret/)
  assert.doesNotMatch(result.stdout, /secret\.txt/, 'the name is not even listed')
  assert.equal(spawnSync('cat', [join(root, 'src', 'new.txt')], { encoding: 'utf-8' }).stdout, 'made\n', 'the write reached the real project')
})

test('vajra: hidden root and nested paths stay absent while new writable files can be read back', { skip }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-hidden-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, '.env'), 'root secret\n')
  writeFileSync(join(root, 'config', '.env'), 'nested secret\n')
  writeFileSync(join(root, 'src', 'move-me'), 'move target\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, '.env': { read: false }, 'config/.env': { read: false } } }))

  const script = [
    'printf "printf works\\n" > src/printf.txt && cat src/printf.txt',
    `node -e 'require("node:fs").writeFileSync("src/node.txt", "node works\\n"); process.stdout.write(require("node:fs").readFileSync("src/node.txt", "utf8"))'`,
    `python3 -c 'open("src/python.txt", "w").write("python works\\n"); f=open("src/python.txt"); print(f.read(), end=""); f.close()'`,
    `python3 -c 'p="src/cargo.lock"; f=open(p,"w"); f.write("version = 4\\n"); f.close(); f=open(p); assert f.read()=="version = 4\\n"; f.close(); f=open(p,"r+"); assert f.read()=="version = 4\\n"; f.seek(0); f.write("version = 4\\n"); f.close(); print("lock reopen works")'`,
    'cat .env 2>/dev/null || echo root-cat-blocked',
    'cat config/.env 2>/dev/null || echo nested-cat-blocked',
    'stat .env 2>src/root-stat.err && echo LEAK-root-stat || { grep -q "No such file" src/root-stat.err && echo root-stat-enoent; }',
    'stat config/.env 2>src/nested-stat.err && echo LEAK-nested-stat || { grep -q "No such file" src/nested-stat.err && echo nested-stat-enoent; }',
    'ls -a | grep -Fx .env && echo root-listed || echo root-unlisted',
    'ls -a config | grep -Fx .env && echo nested-listed || echo nested-unlisted',
    'echo x > .env 2>/dev/null && echo LEAK-root-echo || echo root-echo-blocked',
    'ln -s /etc/passwd .env 2>/dev/null && echo LEAK-root-link || echo root-link-blocked',
    'mv src/move-me .env 2>/dev/null && echo LEAK-root-mv || echo root-mv-blocked',
    'mkdir .env 2>/dev/null && echo LEAK-root-mkdir || echo root-mkdir-blocked',
    'echo x > config/.env 2>/dev/null && echo LEAK-nested-echo || echo nested-echo-blocked',
    'ln -s /etc/passwd config/.env 2>/dev/null && echo LEAK-nested-link || echo nested-link-blocked',
    'mv src/move-me config/.env 2>/dev/null && echo LEAK-nested-mv || echo nested-mv-blocked',
    'mkdir config/.env 2>/dev/null && echo LEAK-nested-mkdir || echo nested-mkdir-blocked',
  ].join('\n') + '\n'
  const result = runInView(root, script, probeBubblewrap().path, { home: homeEnv(root).HOME, printLaunchMessages: true })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /per-file rule narrows read or delete/, 'hidden paths no longer narrow Landlock read')
  for (const output of ['printf works', 'node works', 'python works', 'lock reopen works', 'root-cat-blocked', 'nested-cat-blocked', 'root-stat-enoent', 'nested-stat-enoent', 'root-unlisted', 'nested-unlisted', 'root-echo-blocked', 'root-link-blocked', 'root-mv-blocked', 'root-mkdir-blocked', 'nested-echo-blocked', 'nested-link-blocked', 'nested-mv-blocked', 'nested-mkdir-blocked']) assert.match(result.stdout, new RegExp(output))
  assert.doesNotMatch(result.stdout, /LEAK-/)
  assert.doesNotMatch(result.stdout, /root secret|nested secret/)
  assert.equal(readFileSync(join(root, 'src', 'printf.txt'), 'utf8'), 'printf works\n')
  assert.equal(existsSync(join(root, '.env')), true, 'the host file remains present outside the view')
  assert.equal(existsSync(join(root, 'config', '.env')), true, 'the nested host file remains present outside the view')
  assert.equal(existsSync(join(root, 'src', 'move-me')), true, 'failed rename attempts leave their source in place')
})

test('writable places outside the project are mounted read-write, before the project view', () => {
  const args = bubblewrapArgs({ projectRoot: '/p', view: plan, command: ['x'], binds: ['/home/a/.local/share/opencode'] })
  const at = args.findIndex((arg, i) => arg === '--bind' && args[i + 1] === '/home/a/.local/share/opencode')
  assert.ok(at > args.indexOf('/tmp'), 'after the base and the private /tmp')
  assert.ok(at < args.indexOf('--remount-ro'), 'before the project view')
})

test('vajra: every agent can write its own state directory, and no other place in the home directory', { skip }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-home-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const home = join(root, 'home')
  mkdirSync(project)
  for (const dir of ['.local/share/opencode', '.codex', '.claude']) mkdirSync(join(home, dir), { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh/id'), 'key\n')

  const script = [
    'echo log > ~/.local/share/opencode/opencode.log && echo wrote-state',
    'echo k > ~/.codex/auth.json && echo codex-wrote',
    'echo k > ~/.claude/state && echo claude-wrote',
    // Codex makes symlinks to itself in its own tmp directory every time it starts.
    'mkdir -p ~/.codex/tmp/arg0 && ln -s /bin/true ~/.codex/tmp/arg0/apply_patch && echo codex-linked',
    'ln -s /bin/true ~/.local/share/escape 2>/dev/null && echo opencode-escaped || echo opencode-parent-closed',
    'echo x > ~/.local/share/other 2>/dev/null || echo blocked-other',
    'cat ~/.ssh/id 2>/dev/null || echo blocked-ssh',
    'exit',
  ].join('\n') + '\n'
  const result = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), '--no-browser'], { cwd: project, input: script, encoding: 'utf-8', env: { ...process.env, HOME: home, SHELL: '/bin/bash', XDG_DATA_HOME: '', XDG_STATE_HOME: '', XDG_CACHE_HOME: '' } })

  assert.match(result.stdout, /wrote-state/)
  for (const line of [/codex-wrote/, /claude-wrote/, /codex-linked/, /opencode-parent-closed/]) assert.match(result.stdout, line)
  assert.match(result.stdout, /blocked-other/)
  assert.match(result.stdout, /blocked-ssh/)
  assert.equal(spawnSync('cat', [join(home, '.local/share/opencode/opencode.log')], { encoding: 'utf-8' }).stdout, 'log\n', 'the write reached the real directory')
})

// The restart: a live shell on a terminal, an "agent" running in it, a rule changed through the control page's API,
// and the shell restarted from the new file with the agent started again by its own continue option.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const hasScript = spawnSync('sh', ['-c', 'command -v script']).status === 0

test('vajra: changing a rule and applying it restarts the shell and resumes the agent that was running', { skip: skip || (hasScript ? false : 'needs the script command for a terminal') }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-restart-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'a.txt'), 'inside\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  // A stand-in for an agent. Started plainly it runs as a process named "claude"; started with --continue
  // it leaves a note in a writable folder, which is how this test sees that it was resumed.
  // The launcher puts the sandbox notice in front of the arguments, so it looks for --continue among them all.
  writeFileSync(join(root, 'bin', 'claude'), '#!/bin/bash\nfor a in "$@"; do if [ "$a" = "--continue" ]; then echo resumed > src/resumed.txt; exit 0; fi; done\nprintf "%s\\n" "$@" > src/first-args.txt\nexec -a claude sleep 300\n')
  chmodSync(join(root, 'bin', 'claude'), 0o755)

  const env = homeEnv(root, { PATH: `${join(root, 'bin')}:${process.env.PATH}` })
  // A hand-written file that omits `env` is passthrough, which applies only for a file the developer trusted; a prompt on
  // this terminal would wait for a key, so the consent is recorded the way `vajra trust --yes` records it.
  trustPolicyFile(root, env)
  const vajra = spawn('script', ['-qec', `node ${join(dist, 'cli', 'index.js')} --verbose --no-browser`, '/dev/null'], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => vajra.kill('SIGKILL'))
  let output = ''
  vajra.stdout.on('data', chunk => { output += chunk })
  vajra.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 15000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }

  // No token URL is printed at startup any more; `vajra status` shows the
  // running session's control-page address on demand.
  let port = null
  let token = null
  for (let waited = 0; waited < 25_000 && token === null; waited += 200) {
    const listed = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), 'status'], { cwd: root, env, encoding: 'utf-8', timeout: 15_000 })
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout ?? '')
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })

  await until(/Type exit to leave/)
  vajra.stdin.write('claude\n')
  // The stand-in agent writes its argv to first-args.txt before settling
  // into sleep, so that file appearing is the condition that it has started;
  // a fixed 1500 ms sleep only worked while the machine was fast enough.
  {
    const deadline = Date.now() + 15000
    while (!existsSync(join(root, 'src', 'first-args.txt')) && Date.now() < deadline) await delay(100)
    assert.ok(existsSync(join(root, 'src', 'first-args.txt')), `the agent never started after being typed at the shell:\n${output}`)
  }

  // Allow writing a.txt, and see that the page reports the change as waiting, with the agent it would resume.
  assert.equal((await api('/api/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false })).status, 200)
  const waiting = await (await api('/api/status')).json()
  assert.equal(waiting.pending, true)
  assert.equal(waiting.agent, 'claude', output)

  assert.equal((await api('/api/apply', {})).status, 202)
  await until(/rules changed, restarting the shell/)
  await until(/resuming claude/)
  {
    const deadline = Date.now() + 10000
    while (!existsSync(join(root, 'src', 'resumed.txt')) && Date.now() < deadline) await delay(100)
    assert.ok(existsSync(join(root, 'src', 'resumed.txt')), `the agent was never resumed with --continue:\n${output}`)
  }
  assert.equal(readFileSync(join(root, 'src', 'resumed.txt'), 'utf-8'), 'resumed\n', 'the agent was started again with --continue')
  assert.match(readFileSync(join(root, 'src', 'first-args.txt'), 'utf-8'), /--append-system-prompt\nVAJRA SANDBOX NOTICE/, 'and the first start was given the sandbox notice')

  // The new shell has the new rule: a.txt is writable now. The resumed agent
  // has exited (its marker is written just before it exits), so the new
  // shell is at its prompt; wait until the control page reports no pending
  // change for the restarted session instead of sleeping a fixed 500 ms.
  // Input typed into the tty is buffered by the line discipline in any case,
  // and the until(/now-writable/) below is the final proof.
  {
    const deadline = Date.now() + 10000
    let pending = true
    while (pending && Date.now() < deadline) {
      pending = (await (await api('/api/status')).json()).pending === true
      if (pending) await delay(100)
    }
    assert.equal(pending, false, `the restarted session never settled:\n${output}`)
  }
  vajra.stdin.write('echo changed > a.txt && echo now-writable\n')
  await until(/now-writable/)
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf-8'), 'changed\n')
  vajra.stdin.write('exit\n')
  await new Promise(resolve => vajra.once('exit', resolve))
})

test('vajra: an agent started in the shell with options is restarted with those same options', { skip: skip || (hasScript ? false : 'needs the script command for a terminal') }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-restart-args-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'a.txt'), 'inside\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true } } }))
  // Unlike the plain-resume fake above, this one stays itself while it runs (a trap, not an
  // exec), so its real argv still holds the options it was started with when Apply stops it.
  // On the restarted run it records its arguments NUL-separated and leaves a note.
  writeFileSync(join(root, 'bin', 'claude'), '#!/bin/bash\nprintf \'%s\\0\' "$@" > src/last-args.bin\nfor a in "$@"; do if [ "$a" = "--continue" ]; then cp src/last-args.bin src/second-args.bin; echo resumed > src/resumed.txt; exit 0; fi; done\ntrap \'exit 0\' TERM\nsleep 300 & wait $!\n')
  chmodSync(join(root, 'bin', 'claude'), 0o755)

  const env = homeEnv(root, { PATH: `${join(root, 'bin')}:${process.env.PATH}` })
  // A hand-written file that omits `env` is passthrough, which applies only for a file the developer trusted; a prompt on
  // this terminal would wait for a key, so the consent is recorded the way `vajra trust --yes` records it.
  trustPolicyFile(root, env)
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.XAUTHORITY
  const vajra = spawn('script', ['-qec', `node ${join(dist, 'cli', 'index.js')} --verbose --no-browser`, '/dev/null'], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => vajra.kill('SIGKILL'))
  let output = ''
  vajra.stdout.on('data', chunk => { output += chunk })
  vajra.stderr.on('data', chunk => { output += chunk })
  const until = async (pattern, ms = 15000) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (pattern.test(output)) return
      await delay(100)
    }
    assert.fail(`never saw ${pattern} in:\n${output}`)
  }

  // No token URL is printed at startup any more; `vajra status` shows the
  // running session's control-page address on demand.
  let port = null
  let token = null
  for (let waited = 0; waited < 25_000 && token === null; waited += 200) {
    const listed = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), 'status'], { cwd: root, env, encoding: 'utf-8', timeout: 15_000 })
    const match = /127\.0\.0\.1:(\d+)\/#token=([\w-]+)/.exec(listed.stdout ?? '')
    if (match !== null) { [, port, token] = match }
    if (token === null) await delay(200)
  }
  assert.ok(token !== null, `vajra status never showed a control page:\n${output}`)
  const api = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })

  await until(/Type exit to leave/)
  vajra.stdin.write('claude --model x --permission-mode plan\n')
  // The fake agent records its arguments before staying alive, so that file appearing is the
  // condition that it has started; a fixed wait only worked while the machine was fast enough.
  for (let waited = 0; waited < 10000 && !existsSync(join(root, 'src', 'last-args.bin')); waited += 100) await delay(100)
  assert.ok(existsSync(join(root, 'src', 'last-args.bin')), 'the agent was started')

  assert.equal((await api('/api/rights', { path: 'a.txt', isDir: false, read: true, write: true, delete: false })).status, 200)
  assert.equal((await api('/api/apply', {})).status, 202)
  await until(/rules changed, restarting the shell/)
  for (let waited = 0; waited < 10000 && !existsSync(join(root, 'src', 'resumed.txt')); waited += 100) await delay(100)
  assert.equal(readFileSync(join(root, 'src', 'resumed.txt'), 'utf-8'), 'resumed\n', 'the agent was started again')

  // Minus the notice the new session's launcher injected in front of them, the restarted
  // arguments are the ones it was first started with, plus --continue.
  const raw = readFileSync(join(root, 'src', 'second-args.bin'), 'utf-8').split('\0')
  if (raw.at(-1) === '') raw.pop()
  const userArgs = raw.filter((word, index) => !(word === '--append-system-prompt' || raw[index - 1] === '--append-system-prompt'))
  assert.deepEqual(userArgs, ['--model', 'x', '--permission-mode', 'plan', '--continue'])

  vajra.stdin.write('exit\n')
  await new Promise(resolve => vajra.once('exit', resolve))
})

test('vajra: inside the shell the notice is there for the agent to read, and cannot be changed', { skip }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-notice-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'secret.txt'), 'x')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, paths: { 'src/': { write: true }, 'secret.txt': { read: false } } }))
  const script = [
    'echo "env:$VAJRA:$VAJRA_NOTICE_FILE"',
    'type -p claude opencode',
    'grep -c "You can write: \\"src\\"" "$VAJRA_NOTICE_FILE"',
    'echo tampered > "$VAJRA_NOTICE_FILE" 2>/dev/null && echo notice-changed || echo notice-protected',
    'echo x > /tmp/vajra-shims/claude 2>/dev/null && echo launcher-changed || echo launcher-protected',
    'sudo -n true 2>&1 | head -1',
    'mount | head -1 | cut -c1-5',
    'exit',
  ].join('\n') + '\n'
  const result = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), '--no-browser'], { cwd: root, input: script, encoding: 'utf-8', env: homeEnv(root) })
  assert.match(result.stdout, /vajra: that command is not available in this sandbox/, 'sudo says why instead of a sudo configuration error')
  assert.doesNotMatch(result.stdout, /no new privileges/)
  assert.match(result.stdout, /env:1:\/tmp\/vajra-shims\/notice\.md/)
  assert.match(result.stdout, /\/tmp\/vajra-shims\/claude/)
  assert.match(result.stdout, /\/tmp\/vajra-shims\/opencode/)
  assert.match(result.stdout, /^1$/m, 'the notice names the writable folder')
  assert.match(result.stdout, /notice-protected/)
  assert.match(result.stdout, /launcher-protected/)
})

test('vajra: create lets the shell make new files in the root and a folder, and nothing that exists changes', { skip }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-e2e-create-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'a.txt'), 'inside\n')
  writeFileSync(join(root, 'src', 'old.ts'), 'old\n')
  writeFileSync(join(root, '.vajra.json'), JSON.stringify({ version: 1, default: { create: true }, paths: { 'src/': { create: true } } }))

  const script = [
    'echo n > new.txt && echo made-root',
    'mkdir fresh && echo n > fresh/f.txt && echo made-folder',
    'echo n > src/new.ts && echo made-src',
    'echo n > docs/new.md 2>/dev/null || echo blocked-docs',
    'echo x > a.txt 2>/dev/null || echo blocked-a',
    'echo x > src/old.ts 2>/dev/null || echo blocked-old',
    'echo x > .vajra.json 2>/dev/null || echo blocked-policy',
    'rm -f a.txt 2>/dev/null; test -e a.txt && echo kept-a',
    'echo x >> .git 2>/dev/null || echo blocked-git',
    'exit',
  ].join('\n') + '\n'
  const result = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), '--no-browser'], { cwd: root, input: script, encoding: 'utf-8', env: homeEnv(root) })
  for (const line of ['made-root', 'made-folder', 'made-src', 'blocked-docs', 'blocked-a', 'blocked-old', 'blocked-policy', 'kept-a']) assert.match(result.stdout, new RegExp(line), `${line}\n${result.stdout}${result.stderr}`)
  assert.equal(spawnSync('cat', [join(root, 'new.txt')], { encoding: 'utf-8' }).stdout, 'n\n', 'the new file reached the real project')
  assert.equal(spawnSync('cat', [join(root, 'a.txt')], { encoding: 'utf-8' }).stdout, 'inside\n')
})
