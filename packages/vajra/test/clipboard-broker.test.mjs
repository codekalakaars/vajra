import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dist = join(import.meta.dirname, '..', 'dist')
const cli = join(dist, 'cli', 'index.js')
const load = path => import(pathToFileURL(join(dist, path)).href)
const { readClipboardImage, imageKind, startBroker, MAX_IMAGE_BYTES } = await load('session/clipboard.js')
const { probeBubblewrap } = await load('view/launch.js')
const view = probeBubblewrap()
const skip = view.works ? false : `bubblewrap cannot build the view here: ${view.detail}`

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
  const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: '', TMPDIR: outerTmp, DISPLAY: ':9', CLIPLOG: log, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  delete env.WAYLAND_DISPLAY
  env.PATH = `${bin}:${process.env.PATH}`
  const run = (script, { flags = [], mode = 'image' } = {}) => {
    writeFileSync(join(project, 'probe.sh'), script)
    return spawnSync(process.execPath, [cli, 'run', '--no-browser', '--agent', 'none', ...flags, '--', 'sh', 'probe.sh'], { cwd: project, env: { ...env, CLIPMODE: mode }, encoding: 'utf-8', timeout: 60_000 })
  }
  return { root, outerTmp, log, run, asked: () => (existsSync(log) ? readFileSync(log, 'utf-8') : ''), textAsked: () => existsSync(`${log}.text`) }
}

test('in a real session, Ctrl+V-style reads and vajra-paste give the shell the copied image, and only that', { skip }, t => {
  const fx = sessionFixture(t)
  const result = fx.run([
    'xclip -selection clipboard -t TARGETS -o',
    'xclip -selection clipboard -t image/png -o | head -c 16 | od -An -c | tr -s " "',
    'p=$(vajra-paste) && echo "saved=$p" && head -c 4 "$p" | od -An -c | tr -s " "',
    'touch /tmp/vajra-paste/x 2>&1 | head -1',
    'echo x > /tmp/vajra-paste/images/y 2>&1 | head -1',
    'ls /tmp | grep -c vajra-clip- || true',
    '',
  ].join('\n'))
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.split('\n')
  assert.equal(lines[0], 'image/png', 'only the image type is offered, not the text types')
  assert.match(result.stdout, /211 P N G \\r \\n 032 \\n f a k e - i m a/)
  assert.match(result.stdout, /saved=\/tmp\/vajra-paste\/images\/\d+-[0-9a-f]{6}\.png/)
  assert.match(result.stdout, /Read-only file system/)
  assert.equal(lines.at(-2), '0', 'no other session folder is visible')
  assert.equal(fx.textAsked(), false, 'the clipboard text was never requested')
  assert.ok(!/UTF8_STRING|text\/plain/.test(fx.asked().split('\n').filter(line => !/TARGETS/.test(line)).join('\n')), fx.asked())
  assert.deepEqual(readdirSync(fx.outerTmp).filter(name => name.startsWith('vajra-clip-')), [], 'the session folder is removed when the session ends')
})

test('a clipboard holding only text gives the shell nothing, and its text is never read', { skip }, t => {
  const fx = sessionFixture(t)
  const result = fx.run('xclip -selection clipboard -t TARGETS -o; echo "targets=$?"; vajra-paste; echo "paste=$?"', { mode: 'text' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /targets=1/)
  assert.match(result.stdout, /paste=1/)
  assert.match(result.stderr + result.stdout, /holds no image/)
  assert.equal(fx.textAsked(), false)
})

test('--no-clipboard-images gives the session no shims, no folder and no clipboard access', { skip }, t => {
  const fx = sessionFixture(t)
  const result = fx.run('command -v vajra-paste || echo NO-PASTE; ls /tmp/vajra-paste 2>&1 | head -1', { flags: ['--no-clipboard-images'] })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /NO-PASTE/)
  assert.match(result.stdout, /No such file or directory/)
  assert.equal(fx.asked(), '', 'the clipboard was never touched')
})

test('a headless run has nobody to paste and gets no clipboard access', { skip }, t => {
  const fx = sessionFixture(t)
  const result = fx.run('command -v vajra-paste || echo NO-PASTE', { flags: ['--headless'] })
  assert.match(result.stdout, /NO-PASTE/)
  assert.equal(fx.asked(), '')
})
