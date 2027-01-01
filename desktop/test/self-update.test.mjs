import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadOf, freshStart, isNewer, readRelease, runningAppImage, SelfUpdater, trustOf } from '../dist/main/self-update.js'
import { makeKey, newPassphrase, publishChecksum, readArchive, signRelease } from '../scripts/release-update.mjs'

const root = mkdtempSync(join(tmpdir(), 'vajra-self-'))
after(() => rmSync(root, { recursive: true, force: true }))

const pair = () => {
  const made = generateKeyPairSync('ed25519')
  return { secret: made.privateKey, known: made.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
}
const ours = pair()
const stranger = pair()
const OLD = 'the old version'
const fresh = Buffer.alloc(300_000, 'new version ')
const good = { product: 'vajra-desktop', arch: 'x64', version: '1.2.0', url: 'https://example.invalid/new', size: fresh.length, sha512: createHash('sha512').update(fresh).digest('hex') }
const publish = (release = good, { by = ours.secret, prefix = 'vajra-desktop update v1\n', changed } = {}) => {
  const text = typeof release === 'string' ? release : JSON.stringify(release)
  return JSON.stringify({ release: changed ?? text, signature: sign(null, Buffer.from(prefix + text), by).toString('base64') })
}

test('only a release signed by a known key is read', () => {
  assert.deepEqual(readRelease(publish(), [stranger.known, ours.known]), { version: '1.2.0', url: good.url, size: good.size, sha512: good.sha512 })
  const { signature } = JSON.parse(publish())
  for (const [name, text, keys] of [
    ['a stranger', publish(good, { by: stranger.secret }), [ours.known]],
    ['no key at all', publish(), []],
    ['a broken key', publish(), ['', 'AAAA', 'not base64 !']],
    ['text changed after signing', publish(good, { changed: JSON.stringify({ ...good, version: '9.0.0' }) }), [ours.known]],
    ['a space added after signing', publish(good, { changed: `${JSON.stringify(good)} ` }), [ours.known]],
    ['a signature made for something else', publish(good, { prefix: '' }), [ours.known]],
    ['no signature', JSON.stringify({ release: JSON.stringify(good) }), [ours.known]],
    ['an empty signature', JSON.stringify({ release: JSON.stringify(good), signature: '' }), [ours.known]],
    ['a release that is no text', JSON.stringify({ release: good, signature }), [ours.known]],
    ['nothing', '', [ours.known]],
    ['a web page', '<!doctype html>', [ours.known]],
    ['null', 'null', [ours.known]],
  ]) assert.throws(() => readRelease(text, keys), /not signed|cannot be read/, name)
})

test('a signed release that does not fit this app is refused', () => {
  for (const change of [
    { product: 'vajra' }, { product: undefined }, { arch: 'arm64' },
    { version: '1.2' }, { version: '1.2.0-beta' }, { version: 'v1.2.0' }, { version: '01.2.0' }, { version: 2 }, { version: ' 1.2.0' },
    { url: 'http://example.invalid/new' }, { url: 'file:///etc/passwd' }, { url: 'https://' }, { url: null },
    { size: 0 }, { size: -1 }, { size: 1.5 }, { size: '300000' }, { size: 401 * 1024 * 1024 },
    { sha512: good.sha512.toUpperCase() }, { sha512: good.sha512.slice(1) }, { sha512: '' }, { sha512: null },
  ]) assert.throws(() => readRelease(publish({ ...good, ...change }), [ours.known]), Error, JSON.stringify(change))
  for (const text of ['null', '[]', 'x']) assert.throws(() => readRelease(publish(text), [ours.known]), Error, text)
})

test('without keys, only a file of Vajra\'s own releases is believed', () => {
  const unsigned = (change = {}) => JSON.stringify({ release: JSON.stringify({ ...good, url: downloadOf('1.2.0'), ...change }) })
  const read = { version: '1.2.0', url: 'https://github.com/codekalakaars/vajra/releases/download/desktop-v1.2.0/Vajra-Desktop-1.2.0-x86_64.AppImage', size: good.size, sha512: good.sha512 }
  assert.deepEqual(readRelease(unsigned(), 'checksum'), read)
  // The first version with a key is published signed, and has to reach the copies from before it.
  assert.deepEqual(readRelease(publish({ ...good, url: read.url }), 'checksum'), read)
  for (const url of [
    good.url, downloadOf('1.1.0'), `${read.url}?x`, `${read.url}#x`, read.url.replace('github.com', 'github.com.example.invalid'), read.url.replace('github.com', 'github.com@example.invalid'),
    read.url.replace('codekalakaars', 'someone'), read.url.replace('desktop-v1.2.0/', 'desktop-v1.2.0/../../../../../someone/vajra/releases/download/v1/'), read.url.replace('https', 'http'),
  ]) assert.throws(() => readRelease(unsigned({ url }), 'checksum'), /not among the releases|no secure/, url)
  for (const change of [{ product: 'vajra' }, { arch: 'arm64' }, { version: '1.2.0/../x' }, { size: 0 }, { sha512: '' }]) assert.throws(() => readRelease(unsigned(change), 'checksum'), Error, JSON.stringify(change))
  assert.throws(() => readRelease(unsigned(), [ours.known]), /not signed/)
  assert.throws(() => readRelease(unsigned(), []), /not signed/)
})

test('a build trusts a checksum only when it says so and has no key', () => {
  assert.equal(trustOf({ check: 'checksum', keys: [] }), 'checksum')
  assert.deepEqual(trustOf({ check: 'checksum', keys: [ours.known] }), [ours.known])
  for (const settings of [{}, { keys: [] }, { check: 'checksum' }, { check: 'checksum', keys: 'x' }, { check: 'checksum', keys: [1] }, { check: true, keys: [] }]) assert.deepEqual(trustOf(settings), [], JSON.stringify(settings))
})

test('versions are ranked as numbers', () => {
  for (const [a, b] of [['0.0.10', '0.0.9'], ['0.1.0', '0.0.99'], ['2.0.0', '1.9.9']]) {
    assert.equal(isNewer(a, b), true)
    assert.equal(isNewer(b, a), false)
  }
  assert.equal(isNewer('1.0.0', '1.0.0'), false)
  assert.equal(isNewer('2.0.0-x', '1.0.0'), false)
})

/** An app in a folder of its own, and a stand-in for the network. */
function app({ feed = publish(), body = fresh, status = 200, finalUrl, version = '1.1.0', stallMs, answer, trust = [ours.known] } = {}) {
  const folder = mkdtempSync(join(root, 'app-'))
  const file = join(folder, 'Vajra.AppImage')
  writeFileSync(file, OLD)
  chmodSync(file, 0o755)
  const seen = []
  const asked = []
  const net = { feed, status, body }
  const reply = (content, url, code = 200) => Object.defineProperty(new Response(content, { status: code }), 'url', { value: url })
  const updater = new SelfUpdater({
    version, file, feed: 'https://example.invalid/latest.json', trust, stallMs,
    changed: () => seen.push(updater.state),
    get: async (url, options) => {
      asked.push([url, options.redirect])
      if (url.endsWith('.json')) return reply(net.feed, url, net.status)
      return answer === undefined ? reply(net.body, finalUrl ?? url) : answer(options, reply)
    },
  })
  return {
    folder, file, updater, seen, asked, net,
    unchanged(name) {
      assert.equal(readFileSync(file, 'utf-8'), OLD, name)
      assert.deepEqual(readdirSync(folder), ['Vajra.AppImage'], name)
    },
  }
}

test('a newer version is put in place of the file, once', async () => {
  const one = app()
  await one.updater.check(true)
  assert.deepEqual(one.updater.state, { status: 'ready', version: '1.2.0' })
  assert.equal(readFileSync(one.file).equals(fresh), true)
  assert.deepEqual(readdirSync(one.folder), ['Vajra.AppImage'])
  assert.deepEqual(one.asked, [['https://example.invalid/latest.json', 'error'], [good.url, 'follow']])
  const percents = one.seen.filter(state => state.status === 'downloading').map(state => state.percent)
  assert.deepEqual(percents, [...new Set(percents)].sort((a, b) => a - b))
  await one.updater.check(true)
  assert.equal(one.asked.length, 3)
  assert.equal(one.updater.state.status, 'ready')
  // A check that fails afterwards does not take the restart away.
  one.net.status = 500
  await one.updater.check(true)
  assert.deepEqual(one.updater.state, { status: 'ready', version: '1.2.0' })
})

test('without keys, an update is still only taken when it is the published file', async () => {
  const feed = JSON.stringify({ release: JSON.stringify({ ...good, url: downloadOf('1.2.0') }) })
  const one = app({ trust: 'checksum', feed })
  await one.updater.check(true)
  assert.deepEqual(one.updater.state, { status: 'ready', version: '1.2.0' })
  assert.equal(readFileSync(one.file).equals(fresh), true)
  const other = app({ trust: 'checksum', feed, body: Buffer.alloc(fresh.length, 'x') })
  await other.updater.check(true)
  assert.match(other.updater.state.reason, /not the published file/)
  other.unchanged()
  const elsewhere = app({ trust: 'checksum', feed: JSON.stringify({ release: JSON.stringify(good) }) })
  await elsewhere.updater.check(true)
  assert.match(elsewhere.updater.state.reason, /not among the releases/)
  assert.equal(elsewhere.asked.length, 1)
  elsewhere.unchanged()
})

test('the new file keeps the old one\'s mode, but nobody else may write it', async () => {
  for (const [before, wanted] of [[0o755, 0o755], [0o700, 0o700], [0o777, 0o755], [0o775, 0o755], [0o4755, 0o755]]) {
    const one = app()
    chmodSync(one.file, before)
    await one.updater.check(true)
    assert.equal(one.updater.state.status, 'ready')
    assert.equal(statSync(one.file).mode & 0o7777, wanted, before.toString(8))
  }
})

test('the same version, an older one and none published change nothing', async () => {
  for (const options of [{ version: '1.2.0' }, { version: '1.10.0' }, { status: 404 }]) {
    const one = app(options)
    await one.updater.check(true)
    assert.deepEqual(one.updater.state, { status: 'current' })
    assert.equal(one.asked.length, 1)
    one.unchanged(JSON.stringify(options))
  }
})

test('without leave to download, it only says there is one', async () => {
  const one = app()
  await one.updater.check(false)
  assert.deepEqual(one.updater.state, { status: 'available', version: '1.2.0' })
  one.unchanged()
  // A second question joins the first, and its wish to download counts.
  await Promise.all([one.updater.check(false), one.updater.check(true)])
  assert.equal(one.updater.state.status, 'ready')
  assert.equal(one.asked.length, 3)
})

test('anything but exactly the signed bytes is thrown away', async () => {
  const other = Buffer.from(fresh)
  other[1000] ^= 1
  for (const [name, options, reason] of [
    ['signed by a stranger', { feed: publish(good, { by: stranger.secret }) }, /not signed/],
    ['a feed without end', { feed: 'x'.repeat(70_000) }, /too long/],
    ['a server error', { status: 500 }, /error 500/],
    ['one byte changed', { body: other }, /not the published file/],
    ['too long', { body: Buffer.concat([fresh, Buffer.from('x')]) }, /longer/],
    ['too short', { body: fresh.subarray(1) }, /shorter/],
    ['nothing', { body: null }, /shorter/],
    ['sent on to http', { finalUrl: 'http://example.invalid/new' }, /not secure/],
    ['a server error for the file', { answer: (_options, reply) => reply(fresh, good.url, 503) }, /error 503/],
    ['no connection', { answer: () => { throw new TypeError('fetch failed') } }, /Could not reach/],
  ]) {
    const one = app(options)
    await one.updater.check(true)
    assert.equal(one.updater.state.status, 'failed', name)
    assert.match(one.updater.state.reason, reason, name)
    one.unchanged(name)
  }
})

/** Sends a little and then nothing, until it is given up. */
const silent = (options, reply) => reply(new ReadableStream({ start: stream => { stream.enqueue(fresh.subarray(0, 1000)) } }), good.url)
const downloading = one => new Promise(done => {
  const look = setInterval(() => { if (existsSync(join(one.folder, '.Vajra.AppImage.update'))) { clearInterval(look); done() } }, 5)
})

test('a download that stops arriving is given up', { timeout: 10_000 }, async () => {
  const one = app({ answer: silent, stallMs: 200 })
  await one.updater.check(true)
  assert.match(one.updater.state.reason, /stopped arriving/)
  one.unchanged()
})

test('stopping waits until the partial file is gone, and a later check starts anew', { timeout: 10_000 }, async () => {
  let hold = true
  const one = app({ answer: (options, reply) => hold ? silent(options, reply) : reply(fresh, good.url) })
  void one.updater.check(true)
  await downloading(one)
  await one.updater.stop()
  one.unchanged()
  hold = false
  await one.updater.check(true)
  assert.equal(one.updater.state.status, 'ready')
})

test('a link or an old partial file in the way is replaced, never followed', async () => {
  for (const place of [(partial, target) => symlinkSync(target, partial), partial => writeFileSync(partial, 'left over')]) {
    const one = app()
    const target = join(mkdtempSync(join(root, 'target-')), 'file')
    writeFileSync(target, 'not to be touched')
    place(join(one.folder, '.Vajra.AppImage.update'), target)
    await one.updater.check(true)
    assert.equal(one.updater.state.status, 'ready')
    assert.equal(readFileSync(target, 'utf-8'), 'not to be touched')
    assert.equal(readFileSync(one.file).equals(fresh), true)
  }
})

test('an AppImage changed since the app started is left alone', { timeout: 10_000 }, async () => {
  const early = app()
  writeFileSync(early.file, 'written over by someone')
  await early.updater.check(true)
  assert.match(early.updater.state.reason, /changed while Vajra was running/)
  assert.equal(readFileSync(early.file, 'utf-8'), 'written over by someone')

  let send
  const late = app({ answer: (_options, reply) => reply(new ReadableStream({ start: stream => { send = () => { stream.enqueue(fresh); stream.close() } } }), good.url) })
  const done = late.updater.check(true)
  await downloading(late)
  writeFileSync(join(late.folder, 'other'), 'another version')
  renameSync(join(late.folder, 'other'), late.file)
  while (send === undefined) await new Promise(next => setTimeout(next, 5))
  send()
  await done
  assert.match(late.updater.state.reason, /changed while Vajra was running/)
  assert.equal(readFileSync(late.file, 'utf-8'), 'another version')
  assert.deepEqual(readdirSync(late.folder), ['Vajra.AppImage'])
})

test('a folder that cannot be written is named before anything is downloaded', { skip: process.getuid() === 0 }, async () => {
  const one = app()
  chmodSync(one.folder, 0o555)
  try {
    await one.updater.check(true)
    assert.match(one.updater.state.reason, /cannot write in/)
    assert.equal(one.updater.state.reason.includes(one.folder), true)
    assert.equal(one.asked.length, 1)
    one.unchanged()
  } finally {
    chmodSync(one.folder, 0o755)
  }
})

test('only the AppImage this program runs from counts as its own', () => {
  const folder = mkdtempSync(join(root, 'run-'))
  const [mount, theirs] = ['mount', 'theirs'].map(name => { mkdirSync(join(folder, name)); return join(folder, name) })
  const image = join(folder, 'Vajra.AppImage')
  writeFileSync(image, '')
  symlinkSync(image, join(folder, 'link'))
  const program = join(mount, 'vajra-desktop')
  writeFileSync(program, '')
  assert.equal(runningAppImage({ APPIMAGE: image, APPDIR: mount }, program), image)
  assert.equal(runningAppImage({ APPIMAGE: join(folder, 'link'), APPDIR: mount }, program), image)
  // Started from a terminal inside another AppImage.
  assert.equal(runningAppImage({ APPIMAGE: image, APPDIR: theirs }, program), null)
  for (const vars of [{}, { APPIMAGE: image }, { APPDIR: mount }, { APPIMAGE: 'Vajra.AppImage', APPDIR: mount }, { APPIMAGE: folder, APPDIR: mount }, { APPIMAGE: join(folder, 'gone'), APPDIR: mount }]) assert.equal(runningAppImage(vars, program), null, JSON.stringify(vars))
})

test('what the release script signs is what the app accepts', async () => {
  const folder = mkdtempSync(join(root, 'sign-'))
  const settings = join(folder, 'update.json')
  writeFileSync(settings, '{"feed": "https://example.invalid/latest.json", "keys": []}')
  const image = join(folder, 'Vajra-Desktop-1.2.0-x86_64.AppImage')
  writeFileSync(image, fresh)
  const signer = join(folder, 'signer')
  const words = 'sixteen letters or more'
  assert.throws(() => makeKey(signer, 'twelve chars', settings), /at least 16/)
  makeKey(signer, words, settings)
  assert.equal(statSync(signer).mode & 0o777, 0o600)
  const kept = readFileSync(signer, 'utf-8')
  assert.equal(JSON.parse(kept).kdf.N >= 2 ** 17, true)
  assert.doesNotMatch(kept, /PRIVATE/)
  assert.throws(() => makeKey(signer, words, settings), /EEXIST/)
  const { feed, keys } = JSON.parse(readFileSync(settings, 'utf-8'))
  assert.equal(feed, 'https://example.invalid/latest.json')
  assert.equal(keys.length, 1)
  const inside = (change = {}) => async () => ({ name: 'vajra-desktop', version: '1.2.0', update: { feed, keys }, ...change })
  const signIt = (secret = words, look = inside()) => signRelease(image, signer, secret, settings, look)
  await assert.rejects(signIt('the wrong words'), /cannot be opened/)
  writeFileSync(signer, kept.replace(/"data": "./, found => found.endsWith('A') ? `${found.slice(0, -1)}B` : `${found.slice(0, -1)}A`))
  await assert.rejects(signIt(), /cannot be opened/)
  writeFileSync(signer, kept)
  // An old build under a new name, another program, and a build that could take no later update.
  await assert.rejects(signIt(words, inside({ version: '1.1.0' })), /is version 1\.1\.0/)
  await assert.rejects(signIt(words, inside({ name: 'other' })), /is not the Vajra app/)
  await assert.rejects(signIt(words, inside({ update: { check: 'checksum', keys: [] } })), /does not have the key/)
  await assert.rejects(signIt(words, inside({ update: { keys: keys[0] } })), /does not have the key/)
  await assert.rejects(signRelease(image, signer, words, settings), /is not an AppImage/)
  // It is only read: what is signed may be anything until it was looked at.
  const ran = join(folder, 'ran')
  writeFileSync(image, `#!/bin/sh\ntouch '${ran}'\n`)
  chmodSync(image, 0o755)
  await assert.rejects(signRelease(image, signer, words, settings), /is not an AppImage/)
  assert.equal(existsSync(ran), false)
  writeFileSync(image, fresh)
  assert.equal(existsSync(join(folder, 'latest.json')), false)
  const latest = readFileSync(await signIt(), 'utf-8')
  assert.deepEqual(readRelease(latest, keys), { version: '1.2.0', url: 'https://github.com/codekalakaars/vajra/releases/download/desktop-v1.2.0/Vajra-Desktop-1.2.0-x86_64.AppImage', size: fresh.length, sha512: good.sha512 })
  // Signed with a key the app does not have.
  writeFileSync(settings, JSON.stringify({ feed, keys: [stranger.known] }))
  await assert.rejects(signIt(words, inside({ update: { keys: [...keys, stranger.known] } })), /would refuse it/)
  assert.equal(existsSync(join(folder, 'latest.json')), false)
  await assert.rejects(newPassphrase(async question => question.startsWith('New') ? words : 'something else'), /differ/)
})

test('without a key the release script writes a checksum, and the first key ends that', async () => {
  const folder = mkdtempSync(join(root, 'plain-'))
  const settings = join(folder, 'update.json')
  const plain = { feed: 'https://example.invalid/latest.json', check: 'checksum', keys: [] }
  writeFileSync(settings, JSON.stringify(plain))
  const image = join(folder, 'Vajra-Desktop-1.2.0-x86_64.AppImage')
  writeFileSync(image, fresh)
  const inside = (update = plain, version = '1.2.0') => async () => ({ name: 'vajra-desktop', version, update })
  await assert.rejects(publishChecksum(image, settings, inside(plain, '1.1.0')), /is version 1\.1\.0/)
  await assert.rejects(publishChecksum(image, settings, inside({ ...plain, keys: [ours.known] })), /use sign/)
  await assert.rejects(publishChecksum(image, settings, inside({ ...plain, check: undefined })), /use sign/)
  const latest = readFileSync(await publishChecksum(image, settings, inside()), 'utf-8')
  assert.deepEqual(readRelease(latest, 'checksum'), { version: '1.2.0', url: downloadOf('1.2.0'), size: fresh.length, sha512: good.sha512 })
  makeKey(join(folder, 'signer'), 'sixteen letters or more', settings)
  const after = JSON.parse(readFileSync(settings, 'utf-8'))
  assert.deepEqual(Object.keys(after), ['feed', 'keys'])
  await assert.rejects(publishChecksum(image, settings, inside(after)), /use sign/)
  const signed = readFileSync(await signRelease(image, join(folder, 'signer'), 'sixteen letters or more', settings, inside(after)), 'utf-8')
  for (const trust of ['checksum', after.keys]) assert.equal(readRelease(signed, trust).version, '1.2.0')
})

test('a file is read out of the app\'s archive', () => {
  const content = Buffer.from('{"version":"1.2.0"}')
  const header = Buffer.from(JSON.stringify({ files: { 'a.txt': { size: 3, offset: '0' }, dist: { files: { 'x.json': { size: content.length, offset: '3' } } } } }))
  const padded = Buffer.concat([header, Buffer.alloc((4 - header.length % 4) % 4)])
  const sizes = Buffer.alloc(16)
  for (const [at, value] of [[0, 4], [4, padded.length + 8], [8, padded.length + 4], [12, header.length]]) sizes.writeUInt32LE(value, at)
  const archive = Buffer.concat([sizes, padded, Buffer.from('abc'), content])
  assert.equal(readArchive(archive, 'dist/x.json').toString(), content.toString())
  assert.equal(readArchive(archive, 'a.txt').toString(), 'abc')
  assert.throws(() => readArchive(archive, 'dist/missing'), /has no dist\/missing/)
})

test('a fresh start holds none of this program\'s open files', () => {
  const folder = mkdtempSync(join(root, 'start-'))
  const program = join(folder, 'a "strange" $name')
  writeFileSync(program, '#!/bin/sh\nls -l /proc/$$/fd > "${0%/*}/open"\n')
  chmodSync(program, 0o755)
  // Enough open files to reach two digits, as an AppImage's own pipe can have.
  const stdio = ['ignore', 'ignore', 'ignore', ...Array(20).fill('pipe')]
  spawnSync(...freshStart(program), { stdio })
  // The shell that runs the script has files of its own open, but no pipe.
  const open = readFileSync(join(folder, 'open'), 'utf-8')
  assert.match(open, / 1 -> /)
  assert.doesNotMatch(open, /pipe:|socket:/)
})
