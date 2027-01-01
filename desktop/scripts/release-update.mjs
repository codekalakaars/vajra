// Run by the maintainer, by hand: writes what installed copies read to find a release, signed once there is a key.
//   node scripts/release-update.mjs checksum <AppImage>     writes latest.json beside the AppImage, without a signature
//   node scripts/release-update.mjs key <file>              a new key; its public half goes to update.json
//   node scripts/release-update.mjs sign <AppImage> <file>  writes latest.json beside the AppImage, signed
// The app must be built first: a release is read back with the app's own code.
import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, sign as signBytes } from 'node:crypto'
import { closeSync, createReadStream, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const UPDATE_FILE = fileURLToPath(new URL('../update.json', import.meta.url))
const MIN_PASSPHRASE = 16
/** Slow on purpose: about half a second and 256 MiB for each guess at the passphrase. OpenSSL's own encrypted files take far less. */
const KDF = { name: 'scrypt', N: 2 ** 18, r: 8, p: 1 }

function readSettings(updateFile) {
  const settings = JSON.parse(readFileSync(updateFile, 'utf-8'))
  if (!Array.isArray(settings?.keys)) throw new Error(`${updateFile} has no list of keys`)
  return settings
}

function cipherKey(passphrase, { N, r, p }, salt) {
  return scryptSync(passphrase.normalize(), salt, 32, { N, r, p, maxmem: 512 * 1024 * 1024 })
}

function lock(secret, passphrase) {
  const [salt, iv] = [randomBytes(16), randomBytes(12)]
  const cipher = createCipheriv('aes-256-gcm', cipherKey(passphrase, KDF, salt), iv)
  const data = Buffer.concat([cipher.update(secret), cipher.final()])
  const text = Object.fromEntries(Object.entries({ salt, iv, tag: cipher.getAuthTag(), data }).map(([name, bytes]) => [name, bytes.toString('base64')]))
  return `${JSON.stringify({ about: 'Signs updates of Vajra Desktop. Encrypted with a passphrase.', kdf: KDF, cipher: 'aes-256-gcm', ...text }, null, 2)}\n`
}

function unlock(text, passphrase) {
  const { kdf, ...rest } = JSON.parse(text)
  const [salt, iv, tag, data] = ['salt', 'iv', 'tag', 'data'].map(name => Buffer.from(rest[name], 'base64'))
  const decipher = createDecipheriv('aes-256-gcm', cipherKey(passphrase, kdf, salt), iv, { authTagLength: 16 })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

/** Makes a signing pair and returns the public half. The private half is only ever written encrypted. */
export function makeKey(file, passphrase, updateFile = UPDATE_FILE) {
  if ([...passphrase].length < MIN_PASSPHRASE) throw new Error(`the passphrase needs at least ${MIN_PASSPHRASE} characters`)
  // With a key, the app no longer takes an update that is not signed.
  const { check: _, ...settings } = readSettings(updateFile)
  const pair = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  })
  const key = pair.publicKey.toString('base64')
  writeFileSync(file, lock(pair.privateKey, passphrase), { mode: 0o600, flag: 'wx', flush: true })
  try {
    writeFileSync(updateFile, `${JSON.stringify({ ...settings, keys: [...settings.keys, key] }, null, 2)}\n`)
  } catch (error) {
    rmSync(file, { force: true })
    throw error
  }
  return key
}

function openKey(file, passphrase) {
  const text = readFileSync(file, 'utf-8')
  let key
  try {
    key = createPrivateKey({ key: unlock(text, passphrase), type: 'pkcs8', format: 'der' })
  } catch {
    throw new Error(`${file} cannot be opened: the passphrase is wrong, or it is not a signing key`)
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file} is not an ed25519 key`)
  return key
}

async function measure(file) {
  const hash = createHash('sha512')
  let size = 0
  for await (const bytes of createReadStream(file)) {
    hash.update(bytes)
    size += bytes.length
  }
  return { size, sha512: hash.digest('hex') }
}

/** One file out of an asar archive, the form Electron apps are packed in. */
export function readArchive(archive, path) {
  const start = 8 + archive.readUInt32LE(4)
  const header = JSON.parse(archive.subarray(16, 16 + archive.readUInt32LE(12)).toString())
  const found = path.split('/').reduce((folder, name) => folder?.files?.[name], header)
  if (typeof found?.offset !== 'string') throw new Error(`the app has no ${path}`)
  const from = start + Number(found.offset)
  return archive.subarray(from, from + found.size)
}

/** Where the contents of an AppImage begin: after the program at its start, whose own header says how long it is. */
function contentsOf(appImage) {
  const head = Buffer.alloc(64)
  const file = openSync(appImage, 'r')
  try { readSync(file, head, 0, 64, 0) } finally { closeSync(file) }
  // A 64-bit little-endian program, with the mark of a type 2 AppImage.
  if (head.readUInt32BE(0) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1 || head.toString('latin1', 8, 11) !== 'AI\x02') throw new Error('no AppImage')
  return Number(head.readBigUInt64LE(40)) + head.readUInt16LE(58) * head.readUInt16LE(60)
}

/** What an AppImage really is, whatever its name says. It is only read, never started: nothing is known of it yet. */
async function lookInside(appImage) {
  let archive
  try {
    archive = execFileSync('unsquashfs', ['-cat', '-o', String(contentsOf(appImage)), appImage, 'resources/app.asar'], { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    throw new Error(`${basename(appImage)} is not an AppImage that can be read (this needs unsquashfs)`)
  }
  const { name, version } = JSON.parse(readArchive(archive, 'package.json').toString())
  return { name, version, update: JSON.parse(readArchive(archive, 'dist/update.json').toString()) }
}

/** Writes latest.json beside the AppImage and returns its path. It is kept only when the app would accept it. */
async function writeLatest(appImage, updateFile, look, check, signed) {
  const { downloadOf, readRelease, trustOf } = await import('../dist/main/self-update.js')
  const name = basename(appImage)
  const version = /^Vajra-Desktop-(\d+\.\d+\.\d+)-x86_64\.AppImage$/.exec(name)?.[1]
  if (version === undefined) throw new Error(`${name} is not named Vajra-Desktop-X.Y.Z-x86_64.AppImage`)
  const { size, sha512 } = await measure(appImage)
  const inside = await look(appImage)
  if (inside.name !== 'vajra-desktop') throw new Error(`${name} is not the Vajra app`)
  if (inside.version !== version) throw new Error(`${name} is version ${inside.version} inside: build it again`)
  check(name, trustOf(inside.update))
  const url = downloadOf(version)
  const release = JSON.stringify({ product: 'vajra-desktop', arch: 'x64', version, url, size, sha512 })
  const latest = join(dirname(appImage), 'latest.json')
  try {
    writeFileSync(latest, `${JSON.stringify({ release, ...signed(release) }, null, 2)}\n`)
    const read = readRelease(readFileSync(latest, 'utf-8'), trustOf(readSettings(updateFile)))
    const now = await measure(appImage)
    if (read.version !== version || read.url !== url || read.size !== now.size || read.sha512 !== now.sha512) throw new Error('it reads back differently')
  } catch (error) {
    rmSync(latest, { force: true })
    throw new Error(`latest.json is not kept, the app would refuse it: ${error.message}`)
  }
  return latest
}

export async function signRelease(appImage, file, passphrase, updateFile = UPDATE_FILE, look = lookInside) {
  const { SIGNED_PREFIX } = await import('../dist/main/self-update.js')
  const key = openKey(file, passphrase)
  const known = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  return writeLatest(appImage, updateFile, look, (name, trust) => {
    // Without this, whoever takes the update could take no other after it.
    if (trust === 'checksum' || !trust.includes(known)) throw new Error(`${name} does not have the key it would be signed with: build it again`)
  }, release => ({ signature: signBytes(null, Buffer.from(SIGNED_PREFIX + release), key).toString('base64') }))
}

/** For as long as there is no key. A build with one must be signed: copies that have it refuse anything else. */
export async function publishChecksum(appImage, updateFile = UPDATE_FILE, look = lookInside) {
  return writeLatest(appImage, updateFile, look, (name, trust) => {
    if (trust !== 'checksum') throw new Error(`${name} only takes signed updates: use sign`)
  }, () => ({}))
}

/** Asks for a line on the terminal without showing what is typed. */
export function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.reject(new Error('the passphrase can only be typed in a terminal'))
  return new Promise((done, fail) => {
    // readline repeats what is typed to its output, so it gets one that shows nothing.
    const nowhere = new Writable({ write(_chunk, _encoding, next) { next() } })
    const lines = createInterface({ input: process.stdin, output: nowhere, terminal: true, historySize: 0 })
    let answer = null
    lines.on('line', line => { answer = line; lines.close() })
    lines.on('SIGINT', () => lines.close())
    lines.on('close', () => {
      process.stderr.write('\n')
      if (answer === null) fail(new Error('no passphrase was given'))
      else done(answer)
    })
    process.stderr.write(question)
  })
}

export async function newPassphrase(ask = askHidden) {
  const passphrase = await ask(`New passphrase, at least ${MIN_PASSPHRASE} characters: `)
  if ([...passphrase].length < MIN_PASSPHRASE) throw new Error(`the passphrase needs at least ${MIN_PASSPHRASE} characters`)
  if (await ask('The same again: ') !== passphrase) throw new Error('the two passphrases differ')
  return passphrase
}

async function main([command, ...args]) {
  if (command === 'key' && args.length === 1) {
    const key = makeKey(args[0], await newPassphrase())
    process.stdout.write(`The private key is in ${args[0]}. Keep it and its passphrase out of every repository.\nAdded to update.json: ${key}\n`)
  } else if (command === 'checksum' && args.length === 1) {
    process.stdout.write(`${await publishChecksum(args[0])}\n`)
  } else if (command === 'sign' && args.length === 2) {
    process.stdout.write(`${await signRelease(args[0], args[1], await askHidden('Passphrase: '))}\n`)
  } else {
    throw new Error('usage: release-update.mjs checksum <AppImage> | key <file> | sign <AppImage> <file>')
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
