// Run by the maintainer, by hand: makes the key that signs updates, and signs a release with it.
//   node scripts/release-update.mjs key <file>              a new key; its public half goes to update.json
//   node scripts/release-update.mjs sign <AppImage> <file>  writes latest.json beside the AppImage
// The app must be built first: a release is read back with the app's own code.
import { createHash, createPrivateKey, generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { createReadStream, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const UPDATE_FILE = fileURLToPath(new URL('../update.json', import.meta.url))
const DOWNLOADS = 'https://github.com/codekalakaars/vajra/releases/download'
const MIN_PASSPHRASE = 12

function readSettings(updateFile) {
  const settings = JSON.parse(readFileSync(updateFile, 'utf-8'))
  if (!Array.isArray(settings?.keys)) throw new Error(`${updateFile} has no list of keys`)
  return settings
}

/** Makes a signing pair and returns the public half. The private half is only ever written encrypted. */
export function makeKey(file, passphrase, updateFile = UPDATE_FILE) {
  if ([...passphrase].length < MIN_PASSPHRASE) throw new Error(`the passphrase needs at least ${MIN_PASSPHRASE} characters`)
  const settings = readSettings(updateFile)
  const pair = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
  })
  const key = pair.publicKey.toString('base64')
  writeFileSync(file, pair.privateKey, { mode: 0o600, flag: 'wx', flush: true })
  try {
    writeFileSync(updateFile, `${JSON.stringify({ ...settings, keys: [...settings.keys, key] }, null, 2)}\n`)
  } catch (error) {
    rmSync(file, { force: true })
    throw error
  }
  return key
}

function openKey(file, passphrase) {
  const pem = readFileSync(file, 'utf-8')
  let key
  try {
    key = createPrivateKey({ key: pem, passphrase })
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

/** Writes latest.json beside the AppImage and returns its path. It is kept only when the app would accept it. */
export async function signRelease(appImage, file, passphrase, updateFile = UPDATE_FILE) {
  const { readRelease, SIGNED_PREFIX } = await import('../dist/main/self-update.js')
  const name = basename(appImage)
  const version = /^Vajra-Desktop-(\d+\.\d+\.\d+)-x86_64\.AppImage$/.exec(name)?.[1]
  if (version === undefined) throw new Error(`${name} is not named Vajra-Desktop-X.Y.Z-x86_64.AppImage`)
  const key = openKey(file, passphrase)
  const { size, sha512 } = await measure(appImage)
  const url = `${DOWNLOADS}/desktop-v${version}/${name}`
  const release = JSON.stringify({ product: 'vajra-desktop', arch: 'x64', version, url, size, sha512 })
  const signature = signBytes(null, Buffer.from(SIGNED_PREFIX + release), key).toString('base64')
  const latest = join(dirname(appImage), 'latest.json')
  try {
    writeFileSync(latest, `${JSON.stringify({ release, signature }, null, 2)}\n`)
    const read = readRelease(readFileSync(latest, 'utf-8'), readSettings(updateFile).keys)
    if (read.version !== version || read.url !== url || read.size !== size || read.sha512 !== sha512) throw new Error('it reads back differently')
  } catch (error) {
    rmSync(latest, { force: true })
    throw new Error(`latest.json is not kept, the app would refuse it: ${error.message}`)
  }
  return latest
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
  } else if (command === 'sign' && args.length === 2) {
    process.stdout.write(`${await signRelease(args[0], args[1], await askHidden('Passphrase: '))}\n`)
  } else {
    throw new Error('usage: release-update.mjs key <file> | sign <AppImage> <file>')
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
