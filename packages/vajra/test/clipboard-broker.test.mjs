import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { ptyAvailable, spawnPty } from './support/pty.mjs'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { readClipboardImage, imageKind, startBroker, terminalInputAge, MAX_IMAGE_BYTES } = await load('session/clipboard.js')
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`
const ptyProblem = ptyAvailable()
const skipPty = skip || ptyProblem

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-image-bytes')])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])

// A clipboard tool that answers from a script: it lists the types it was told to offer, and returns data only for a type that is asked for by name.
function runnerFor({ types, data = {} }) {
  const calls = []
  const runner = async (file, args) => {
    calls.push([file, ...args].join(' '))
    if (args.includes('TARGETS') || args.includes('--list-types')) return Buffer.from(types.join('\n') + '\n')
    const wanted = args[args.indexOf('-t') + 1] ?? args[args.indexOf('--type') + 1]
    if (data[wanted] === undefined) throw new Error('no such type')
    return data[wanted]
  }
  return { runner, calls }
}

const x11 = dir => ({ PATH: dir, DISPLAY: ':9' })
function toolDir(t, names) {
  const dir = mkdtempSync(join(tmpdir(), 'vajra-clip-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of names) { writeFileSync(join(dir, name), '#!/bin/sh\n'); chmodSync(join(dir, name), 0o755) }
  return dir
}

test('imageKind recognises a PNG and a JPEG by their first bytes and nothing else', () => {
  assert.equal(imageKind(PNG), 'image/png')
  assert.equal(imageKind(JPEG), 'image/jpeg')
  assert.equal(imageKind(Buffer.from('GIF89a')), null)
  assert.equal(imageKind(Buffer.from('plain text')), null)
  assert.equal(imageKind(Buffer.alloc(0)), null)
})

test('the clipboard is read for an image only: types are listed first, and text is never requested', async t => {
  const env = x11(toolDir(t, ['xclip']))
  const text = runnerFor({ types: ['TARGETS', 'UTF8_STRING', 'text/plain'], data: { 'text/plain': Buffer.from('a password') } })
  assert.deepEqual(await readClipboardImage(env, text.runner), { none: 'the clipboard holds no image' })
  assert.equal(text.calls.length, 1, 'only the type list was asked for')
  assert.ok(text.calls.every(call => /TARGETS/.test(call)), text.calls.join(' | '))

  const image = runnerFor({ types: ['TARGETS', 'text/plain', 'image/png'], data: { 'image/png': PNG } })
  const got = await readClipboardImage(env, image.runner)
  assert.equal(got.image.type, 'image/png')
  assert.ok(got.image.bytes.equals(PNG))
  assert.ok(image.calls.every(call => !/text\/plain|UTF8/.test(call)), 'no text type was requested')
})

test('a clipboard image is refused when it is not really a PNG or JPEG, is empty, or is too large', async t => {
  const env = x11(toolDir(t, ['xclip']))
  const claim = data => runnerFor({ types: ['image/png'], data: { 'image/png': data } }).runner
  assert.match((await readClipboardImage(env, claim(Buffer.from('<html>not an image</html>')))).none, /not a PNG or JPEG/)
  assert.match((await readClipboardImage(env, claim(Buffer.alloc(0)))).none, /empty/)
  assert.match((await readClipboardImage(env, claim(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])))).none, /larger than/)
})

test('with no clipboard tool installed the answer says which to install, and Wayland is used first when it is the session', async t => {
  assert.match((await readClipboardImage({ PATH: toolDir(t, []), DISPLAY: ':9' }, async () => Buffer.alloc(0))).none, /wl-clipboard on Wayland, xclip on X11/)
  const both = runnerFor({ types: ['image/png'], data: { 'image/png': PNG } })
  await readClipboardImage({ PATH: toolDir(t, ['xclip', 'wl-paste']), DISPLAY: ':9', WAYLAND_DISPLAY: 'wayland-0' }, both.runner)
  assert.ok(both.calls.every(call => call.startsWith('wl-paste')), both.calls.join(' | '))
})

function ask(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    const chunks = []
    socket.on('error', reject)
    socket.on('connect', () => socket.write(request))
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => {
      const all = Buffer.concat(chunks)
      const end = all.indexOf(10)
      resolve({ head: JSON.parse(all.subarray(0, end).toString('utf-8')), body: all.subarray(end + 1) })
    })
  })
}

test('the broker answers types, bytes and a saved copy, reads the clipboard once for a burst, and honours the setting', async t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-broker-')))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const env = x11(toolDir(t, ['xclip']))
  const { runner, calls } = runnerFor({ types: ['image/png'], data: { 'image/png': PNG } })
  const served = []
  let enabled = true
  const broker = startBroker({ parent, env, runner, enabled: () => enabled, served: what => served.push(what) })
  const socket = join(broker.dir, 'clip.sock')
  for (let i = 0; i < 50 && !existsSync(socket); i += 1) await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal((await ask(socket, '{"op":"types"}\n')).head.types[0], 'image/png')
  const got = await ask(socket, '{"op":"get"}\n')
  assert.ok(got.body.equals(PNG))
  assert.equal(calls.length, 2, 'one type list and one fetch served both requests')

  const saved = (await ask(socket, '{"op":"save"}\n')).head
  assert.match(saved.path, /^\/tmp\/vajra-paste\/images\/\d+-[0-9a-f]{6}\.png$/)
  assert.ok(readFileSync(join(broker.dir, 'images', saved.path.split('/').pop())).equals(PNG))
  assert.deepEqual(served.map(entry => entry.op), ['types', 'get', 'save'])

  assert.equal((await ask(socket, '{"op":"text"}\n')).head.ok, false, 'only the three requests exist')
  enabled = false
  assert.match((await ask(socket, '{"op":"get"}\n')).head.error, /turned off/)

  broker.close()
  assert.equal(existsSync(broker.dir), false, 'the folder is removed with the broker')
})


test('the broker serves a request only while the terminal has had input within the window, and says why when it refuses', async t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-broker-')))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const env = x11(toolDir(t, ['xclip']))
  const { runner } = runnerFor({ types: ['image/png'], data: { 'image/png': PNG } })
  let age = 500
  const refusals = []
  const broker = startBroker({ parent, env, runner, enabled: () => true, served: () => {}, refused: reason => refusals.push(reason), typing: { age: () => age, windowMs: 10_000 } })
  const socket = join(broker.dir, 'clip.sock')
  for (let i = 0; i < 50 && !existsSync(socket); i += 1) await new Promise(resolve => setTimeout(resolve, 20))
  t.after(() => broker.close())

  assert.equal((await ask(socket, '{"op":"types"}\n')).head.ok, true, 'typed a moment ago')
  age = 9_900
  assert.equal((await ask(socket, '{"op":"types"}\n')).head.ok, true, 'just inside the window')
  age = 10_100
  const idle = (await ask(socket, '{"op":"save"}\n')).head
  assert.equal(idle.ok, false)
  assert.match(idle.error, /has not typed in their terminal/)
  age = null
  assert.match((await ask(socket, '{"op":"get"}\n')).head.error, /no terminal/)
  assert.equal(refusals.length, 2, 'each refusal is reported')
})

test('terminalInputAge is null with no terminal and small for a fresh terminal', { skip: skipPty }, async t => {
  assert.equal(terminalInputAge(99), null, 'not an open descriptor')
  assert.equal(terminalInputAge(2, Date.now()) === null || typeof terminalInputAge(2) === 'number', true)
  const probe = `import(${JSON.stringify(pathToFileURL(join(dist, 'session', 'clipboard.js')).href)}).then(m => console.log('AGE=' + m.terminalInputAge(0)))`
  const pty = spawnPty({ argv: [process.execPath, '-e', probe], cwd: tmpdir(), env: { ...process.env } })
  t.after(() => pty.kill())
  await pty.ready
  await pty.waitFor(() => /AGE=\d/.test(pty.output()), 'the age', 15_000)
  assert.ok(Number(pty.output().match(/AGE=([\d.]+)/)[1]) < 5_000)
  const piped = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf-8', input: '' })
  assert.match(piped.stdout, /AGE=null/)
})

function sessionFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vajra-clip-e2e-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const bin = join(root, 'bin')
  const outerTmp = join(root, 'outer-tmp')
  for (const dir of [project, join(root, 'home'), bin, outerTmp]) mkdirSync(dir, { recursive: true })
  const log = join(root, 'clip.log')
  // The fake xclip is on the host's PATH only. It offers an image, or only text, and records every type it is asked for.
  writeFileSync(join(bin, 'xclip'), [
    '#!/bin/sh',
    'echo "$*" >> "$CLIPLOG"',
    'case "$*" in',
    '  *TARGETS*) if [ "$CLIPMODE" = text ]; then printf "TARGETS\\nUTF8_STRING\\n"; else printf "TARGETS\\nUTF8_STRING\\nimage/png\\n"; fi ;;',
    '  *image/png*) printf "\\211PNG\\r\\n\\032\\nfake-image-bytes" ;;',
    '  *) echo "TEXT-ASKED" >> "$CLIPLOG.text"; echo secret-text ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 })
  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: join(root, 'run'),
    TMPDIR: outerTmp, DISPLAY: ':9', CLIPLOG: log, SHELL: '/bin/bash', TERM: 'xterm-256color', LANG: 'C.UTF-8',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  }
  mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 })
  return { root, project, outerTmp, env, log, asked: () => (existsSync(log) ? readFileSync(log, 'utf-8') : ''), textAsked: () => existsSync(`${log}.text`) }
}

const IMAGES = ['--clipboard-images']

// The session runs on a real terminal, since the typing check needs one: commands are typed into its shell, which is also what keeps the terminal's input fresh.
async function terminalSession(t, fx, { flags = [], mode = 'image', env = {} } = {}) {
  const pty = spawnPty({ argv: [process.execPath, cli, '--no-browser', '--agent', 'none', '--name', 'clip', ...flags], cwd: fx.project, env: { ...fx.env, CLIPMODE: mode, ...env } })
  t.after(() => pty.kill())
  await pty.ready
  await pty.waitFor(() => pty.output().includes('vajra(clip):'), 'the shell prompt', 30_000)
  let n = 0
  return {
    pty,
    async run(command) {
      n += 1
      const done = `DONE${n}`
      const from = pty.mark()
      pty.write(`${command}; echo ${done}-$?-END\r`)
      const clean = () => pty.output().slice(from).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\r/g, '')
      await pty.waitFor(() => new RegExp(`^${done}-\\d+-END`, 'm').test(clean()), `the end of: ${command}`, 30_000)
      // Everything printed after the typed line, without the echo of the line itself.
      return clean().split('\n').slice(1).join('\n')
    },
  }
}

test('in a real terminal session, Ctrl+V-style reads and vajra-paste give the shell the copied image, and only that', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  const shell = await terminalSession(t, fx, { flags: IMAGES })
  assert.match(shell.pty.output().replace(/\s+/g, ' '), /warning: --clipboard-images: the agent can read any image you copy .* even while you are away/, 'the flag says what it allows')
  const types = await shell.run('xclip -selection clipboard -t TARGETS -o')
  assert.match(types, /^image\/png$/m, 'only the image type is offered')
  assert.doesNotMatch(types, /UTF8_STRING|text\/plain/)
  const bytes = await shell.run('xclip -selection clipboard -t image/png -o | head -c 16 | od -An -c | tr -s " "')
  assert.match(bytes, /211 P N G \\r \\n 032 \\n f a k e - i m a/)
  const saved = await shell.run('p=$(vajra-paste) && echo "saved=$p" && head -c 4 "$p" | od -An -c | tr -s " "')
  assert.match(saved, /saved=\/tmp\/vajra-paste\/images\/\d+-[0-9a-f]{6}\.png/)
  assert.match(saved, /211 P N G/)
  assert.match(await shell.run('touch /tmp/vajra-paste/x'), /Read-only file system/)
  assert.match(await shell.run('echo x > /tmp/vajra-paste/images/y'), /Read-only file system/)
  assert.match(await shell.run('ls /tmp | grep -c vajra-clip- || true'), /^0$/m, 'no other session folder is visible')
  assert.equal(fx.textAsked(), false, 'the clipboard text was never requested')
  assert.ok(!/UTF8_STRING|text\/plain/.test(fx.asked().split('\n').filter(line => !/TARGETS/.test(line)).join('\n')), fx.asked())
  shell.pty.write('exit\r')
  await shell.pty.waitExit(30_000)
  assert.deepEqual(readdirSync(fx.outerTmp).filter(name => name.startsWith('vajra-clip-')), [], 'the session folder is removed when the session ends')
})

// Nobody types: the program waits past the broker's window, asks the terminal where the cursor is, and reads the terminal's own answer. That answer is input, so it looks like typing.
async function pasteUnattended(shell) {
  const from = shell.pty.mark()
  const done = shell.run("sleep 11; printf '\\033[6n'; IFS= read -rs -t 5 -d R answer; vajra-paste; echo \"paste=$?\"")
  await shell.pty.waitFor(() => shell.pty.output().slice(from).includes('\x1b[6n'), 'the question to the terminal', 30_000)
  shell.pty.write('\x1b[1;1R')
  return done
}

test('by default a program cannot get a copied image by making the terminal answer it while nobody types', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  const out = await pasteUnattended(await terminalSession(t, fx))
  assert.doesNotMatch(out, /\/tmp\/vajra-paste\/images\//)
  assert.match(out, /paste=[1-9]/)
  assert.equal(fx.asked(), '', 'the clipboard was never read')
})

// What --clipboard-images costs, so the threat model says it as it is. If this starts failing, the broker has learned to tell a person from a terminal: correct the docs.
test('with images on, a program can get a copied image while nobody types', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  assert.match(await pasteUnattended(await terminalSession(t, fx, { flags: IMAGES })), /\/tmp\/vajra-paste\/images\//)
})

test('a request made while nobody is typing is refused', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  // The window is shortened for the test so the idle stretch is a couple of seconds, not ten. (It is not used to show that a keystroke makes a request work: the kernel refreshes a terminal's access time at most once every eight seconds, so that is shown with the real window, in the first terminal test.)
  const shell = await terminalSession(t, fx, { flags: IMAGES, env: { VAJRA_TEST_TYPING_WINDOW_MS: '1000' } })
  const idle = await shell.run('sleep 2.5; vajra-paste')
  assert.match(idle, /has not typed in their terminal/)
  assert.equal(fx.asked(), '', 'the clipboard was not read for a refused request')
})

test('with no terminal there is nothing to show the user is at the keyboard, so no image is given', { skip }, t => {
  const fx = sessionFixture(t)
  // No --headless: this is a session whose standard input is a pipe, not a terminal.
  writeFileSync(join(fx.project, 'probe.sh'), 'vajra-paste; echo "paste=$?"\n')
  const result = spawnSync(process.execPath, [cli, 'run', '--no-browser', ...IMAGES, '--agent', 'none', '--', 'sh', 'probe.sh'], { cwd: fx.project, env: { ...fx.env, CLIPMODE: 'image' }, encoding: 'utf-8', timeout: 60_000 })
  assert.match(result.stdout + result.stderr, /no terminal to show the user is at the keyboard/)
  assert.match(result.stdout, /paste=1/)
})

test('a clipboard holding only text gives the shell nothing, and its text is never read', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  const shell = await terminalSession(t, fx, { flags: IMAGES, mode: 'text' })
  assert.match(await shell.run('xclip -selection clipboard -t TARGETS -o'), /holds no image/)
  assert.match(await shell.run('vajra-paste'), /holds no image/)
  assert.equal(fx.textAsked(), false)
})

test('an image saved before a restart can still be read after it', { skip: skipPty }, async t => {
  const fx = sessionFixture(t)
  const shell = await terminalSession(t, fx, { flags: IMAGES })
  const path = (await shell.run('vajra-paste')).match(/\/tmp\/vajra-paste\/images\/\S+\.png/)[0]
  const restart = spawnSync(process.execPath, [cli, 'restart', 'clip'], { cwd: fx.project, env: fx.env, encoding: 'utf-8', timeout: 30_000 })
  assert.equal(restart.status, 0, `${restart.stdout}\n${restart.stderr}`)
  await shell.pty.waitFor(() => shell.pty.output().includes('restarting the shell'), 'the restart', 30_000)
  await delay(1500)
  await shell.pty.waitFor(() => (shell.pty.output().match(/vajra\(clip\):/g) ?? []).length >= 2, 'the new shell prompt', 30_000)
  assert.match(await shell.run(`head -c 4 ${path} | od -An -c | tr -s " "`), /211 P N G/, 'the same file is there in the new shell')
  assert.match(await shell.run('vajra-paste'), /\/tmp\/vajra-paste\/images\//, 'and new pastes still work')
})

for (const flags of [[], ['--no-clipboard-images']]) {
  test(`${flags[0] ?? 'the default'} gives the session no shims, no folder and no clipboard access`, { skip: skipPty }, async t => {
    const fx = sessionFixture(t)
    const shell = await terminalSession(t, fx, { flags })
    const out = await shell.run('command -v vajra-paste || echo NO-PASTE; ls /tmp/vajra-paste 2>&1 | head -1')
    assert.match(out, /NO-PASTE/)
    assert.match(out, /No such file or directory/)
    assert.equal(fx.asked(), '', 'the clipboard was never touched')
  })
}

test('a headless run has nobody to paste and gets no clipboard access', { skip }, t => {
  const fx = sessionFixture(t)
  writeFileSync(join(fx.project, 'probe.sh'), 'command -v vajra-paste || echo NO-PASTE\n')
  const result = spawnSync(process.execPath, [cli, 'run', '--no-browser', ...IMAGES, '--headless', '--agent', 'none', '--', 'sh', 'probe.sh'], { cwd: fx.project, env: { ...fx.env, CLIPMODE: 'image' }, encoding: 'utf-8', timeout: 60_000 })
  assert.match(result.stdout, /NO-PASTE/)
  assert.equal(fx.asked(), '')
})
