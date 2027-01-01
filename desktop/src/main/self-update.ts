// Updates the app's own AppImage. What is published is believed with a signature of a key that came with the
// app or, in a build without keys that says so, when it names a file among Vajra's own releases on GitHub.
// The file on disk is replaced in one step, only by exactly the bytes that were published.

import { createHash, createPublicKey, verify } from 'node:crypto'
import { constants, existsSync, lstatSync, realpathSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

/** Signed in front of the release text, so a signature made for anything else is worth nothing here. */
export const SIGNED_PREFIX = 'vajra-desktop update v1\n'
const SIZE_LIMIT = 400 * 1024 * 1024
const FEED_LIMIT = 64 * 1024
const FEED_MS = 10_000
const STALL_MS = 60_000
const BY_HAND = 'https://vajra.sh/download'
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

/**
 * The AppImage this program runs from, or null. A program started from a terminal inside another AppImage
 * inherits that one's variables, and would overwrite it: so this program must lie in the folder they name.
 */
export function runningAppImage(vars: Readonly<Record<string, string | undefined>>, execPath: string): string | null {
  const { APPIMAGE: image, APPDIR: folder } = vars
  if (image === undefined || folder === undefined || !isAbsolute(image) || !isAbsolute(folder)) return null
  try {
    if (realpathSync(folder) !== dirname(realpathSync(execPath))) return null
    const real = realpathSync(image)
    return lstatSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

/**
 * The command that starts `file` holding none of this program's open files. Among them is the pipe that keeps
 * this AppImage mounted for as long as anything has it open. Only bash can close numbers above 9.
 */
export function freshStart(file: string): [string, string[]] {
  const bash = existsSync('/bin/bash')
  const close = `for at in /proc/$$/fd/*; do fd=\${at##*/}; if [ "$fd" -gt 2 ]${bash ? '' : ' && [ "$fd" -lt 10 ]'}; then eval "exec $fd>&-"; fi; done`
  return [bash ? '/bin/bash' : '/bin/sh', ['-c', `${close}; exec "$0"`, file]]
}

/** Where Vajra's releases are. Without a signature, a false update takes control of both this place and the feed. */
export const DOWNLOADS = 'https://github.com/codekalakaars/vajra/releases/download'

/** The one place the AppImage of a version is published. */
export function downloadOf(version: string): string {
  return `${DOWNLOADS}/desktop-v${version}/Vajra-Desktop-${version}-x86_64.AppImage`
}

/** The keys that may sign an update, or 'checksum': no signature, but only a file of Vajra's own releases. */
export type Trust = readonly string[] | 'checksum'

/** From update.json. A key always wins, and a list that is merely empty or missing trusts nobody. */
export function trustOf(settings: { check?: unknown; keys?: unknown }): Trust {
  const { check, keys } = settings
  if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string')) return []
  return keys.length === 0 && check === 'checksum' ? 'checksum' : keys
}

export interface Release { version: string; url: string; size: number; sha512: string }

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function signedBy(key: string, data: Buffer, signature: Buffer): boolean {
  try {
    const known = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' })
    return known.asymmetricKeyType === 'ed25519' && verify(null, data, known, signature)
  } catch {
    return false
  }
}

function isHttps(url: string): boolean {
  return /^https:\/\//i.test(url) && URL.canParse(url)
}

/** Reads the published file. With keys, nothing in the release text is looked at before its signature is good. */
export function readRelease(text: string, trust: Trust): Release {
  const file = parseObject(text)
  if (file === null || typeof file.release !== 'string') throw new Error('The update information cannot be read.')
  const signed = Buffer.from(file.release)
  if (trust !== 'checksum') {
    if (typeof file.signature !== 'string') throw new Error('The update information is not signed by the makers of Vajra, so it was not used.')
    const data = Buffer.concat([Buffer.from(SIGNED_PREFIX), signed])
    const signature = Buffer.from(file.signature, 'base64')
    if (!trust.some(key => signedBy(key, data, signature))) throw new Error('The update information is not signed by the makers of Vajra, so it was not used.')
  }

  // From the bytes that were signed, not from the text they were made of.
  const release = parseObject(signed.toString())
  if (release === null) throw new Error('The update information cannot be read.')
  const { product, arch, version, url, size, sha512 } = release
  if (product !== 'vajra-desktop') throw new Error('The published update is for another program.')
  if (arch !== 'x64') throw new Error('The published update is for another kind of computer.')
  if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('The published update has no usable version number.')
  if (typeof url !== 'string' || !isHttps(url)) throw new Error('The published update has no secure download address.')
  if (trust === 'checksum' && url !== downloadOf(version)) throw new Error('The published update is not among the releases of Vajra, so it was not used.')
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > SIZE_LIMIT) throw new Error('The published update has no usable size.')
  if (typeof sha512 !== 'string' || !/^[0-9a-f]{128}$/.test(sha512)) throw new Error('The published update has no usable checksum.')
  return { version, url, size, sha512 }
}

/** Whether `a` comes after `b`. Anything but three plain numbers is never newer, nor older. */
export function isNewer(a: string, b: string): boolean {
  if (!VERSION.test(a) || !VERSION.test(b)) return false
  const [left, right] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let at = 0; at < 3; at++) {
    if (left[at] !== right[at]) return left[at]! > right[at]!
  }
  return false
}

/** Ready means the file on disk is the new version already, and only a restart is missing. */
export type SelfUpdateState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'current' }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  | { status: 'ready'; version: string }
  | { status: 'failed'; reason: string; version: string | null }

export interface SelfUpdaterOptions {
  version: string
  /** The AppImage, as `runningAppImage` gives it. */
  file: string
  feed: string
  trust: Trust
  get?: typeof fetch
  changed(): void
  stallMs?: number
}

/** Ends a request on stop, or when its time is over. */
class Limit {
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private readonly stopped = (): void => this.controller.abort(this.stop.reason)

  constructor(private readonly stop: AbortSignal, private readonly ms: number, private readonly message: string) {
    if (stop.aborted) this.stopped()
    else stop.addEventListener('abort', this.stopped, { once: true })
    this.start()
  }

  get signal(): AbortSignal { return this.controller.signal }

  start(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.controller.abort(new Error(this.message)), this.ms)
  }

  pause(): void { clearTimeout(this.timer) }

  /** Also closes a connection that still has something to send. */
  end(): void {
    clearTimeout(this.timer)
    this.stop.removeEventListener('abort', this.stopped)
    this.controller.abort()
  }
}

/** The result of `work`, or the reason of `signal` as soon as it is aborted. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal, failure: string): Promise<T> {
  return new Promise<T>((done, fail) => {
    const abort = (): void => fail(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(done, () => fail(signal.aborted ? signal.reason : new Error(failure)))
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

async function receive(answer: Response, limit: Limit, take: (bytes: Uint8Array) => void | Promise<void>): Promise<void> {
  if (answer.body === null) return
  const reader = answer.body.getReader()
  try {
    for (;;) {
      const { done, value } = await unlessAborted(reader.read(), limit.signal, 'The connection was lost.')
      if (done) return
      if (value.byteLength > 0) await take(value)
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function look(path: string): BigIntStats | null {
  try { return lstatSync(path, { bigint: true }) } catch { return null }
}

function sameFile(a: BigIntStats | null, b: BigIntStats | null): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino
}

/** The same file, and not written to since. */
function unchanged(a: BigIntStats | null, b: BigIntStats | null): boolean {
  return sameFile(a, b) && a!.size === b!.size && a!.mtimeNs === b!.mtimeNs
}

export class SelfUpdater {
  state: SelfUpdateState = { status: 'idle' }
  private readonly get: typeof fetch
  private original: BigIntStats | null
  /** The version already put in place of the running one. */
  private placed: string | null = null
  private running: Promise<void> | null = null
  private wanted = false
  private stopper = new AbortController()

  constructor(private readonly options: SelfUpdaterOptions) {
    this.get = options.get ?? fetch
    const found = look(options.file)
    this.original = found?.isFile() === true ? found : null
  }

  check(download: boolean): Promise<void> {
    if (this.running !== null) {
      this.wanted ||= download
      return this.running
    }
    this.wanted = download
    this.stopper = new AbortController()
    const { signal } = this.stopper
    const running = Promise.resolve().then(() => this.run(signal))
    this.running = running
    // An update in place stays on show: the restart it needs is worth more than the news of a check.
    if (this.placed === null) this.show({ status: 'checking' })
    return running
  }

  /** Ends a running check or download, and waits until its partial file is gone. */
  async stop(): Promise<void> {
    this.stopper.abort(new Error('The update was stopped.'))
    await this.running
  }

  private show(state: SelfUpdateState): void {
    this.state = state
    // A window that is just closing must not make a good update fail.
    try { this.options.changed() } catch {}
  }

  /** Over before it is shown, so a check asked for by whoever is told starts anew and is not lost. */
  private finish(state: SelfUpdateState): void {
    this.running = null
    this.show(state)
  }

  private async run(stop: AbortSignal): Promise<void> {
    let release: Release | null = null
    try {
      release = await this.published(stop)
      if (release === null || !isNewer(release.version, this.placed ?? this.options.version)) {
        this.finish(this.placed === null ? { status: 'current' } : { status: 'ready', version: this.placed })
        return
      }
      if (!this.wanted) {
        this.finish({ status: 'available', version: release.version })
        return
      }
      await this.install(release, stop)
      this.placed = release.version
      this.finish({ status: 'ready', version: release.version })
    } catch (error) {
      this.finish(this.placed === null
        ? { status: 'failed', reason: error instanceof Error ? error.message : String(error), version: release?.version ?? null }
        : { status: 'ready', version: this.placed })
    }
  }

  private async published(stop: AbortSignal): Promise<Release | null> {
    const { feed, trust } = this.options
    if (!isHttps(feed)) throw new Error('The address for updates is not secure.')
    const { host } = new URL(feed)
    const limit = new Limit(stop, FEED_MS, `${host} did not answer in time.`)
    try {
      const answer = await unlessAborted(this.get(feed, { redirect: 'error', signal: limit.signal }), limit.signal, `Could not reach ${host}.`)
      if (answer.status === 404) return null
      if (!answer.ok) throw new Error(`${host} answered with error ${answer.status}.`)
      const parts: Uint8Array[] = []
      let size = 0
      await receive(answer, limit, bytes => {
        size += bytes.byteLength
        if (size > FEED_LIMIT) throw new Error('The update information is too long.')
        parts.push(bytes)
      })
      return readRelease(Buffer.concat(parts).toString(), trust)
    } finally {
      limit.end()
    }
  }

  private async install(release: Release, stop: AbortSignal): Promise<void> {
    const { file } = this.options
    const folder = dirname(file)
    const partial = join(folder, `.${basename(file)}.update`)
    this.show({ status: 'downloading', version: release.version, percent: 0 })
    this.untouched()
    let handle: FileHandle | null = null
    let mine: BigIntStats | null = null
    let placed = false
    try {
      // Made before anything is downloaded: it also shows that the folder can be written.
      await unlink(partial).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      mine = await handle.stat({ bigint: true })
      await this.download(release, handle, stop)
      // Never writable by others, whatever the old file was, and never with special bits.
      await handle.chmod((Number(this.untouched().mode) & 0o755) | 0o700)
      await handle.sync()
      mine = await handle.stat({ bigint: true })
      stop.throwIfAborted()
      // From here to the rename nothing is awaited, so nothing else in the app comes between. A second copy
      // of the app may have put its own partial file here meanwhile, which is not the one that was checked.
      if (!unchanged(mine, look(partial))) throw new Error('Another program changed the update while it was downloading.')
      this.untouched()
      renameSync(partial, file)
      placed = true
      this.original = mine
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw new Error(`Vajra cannot write in ${folder}, so it cannot update itself there. Download the new version from ${BY_HAND}.`)
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new Error(`There is not enough room in ${folder} for the update.`)
      throw code === undefined ? error : new Error(`The update could not be saved in ${folder} (${code}).`)
    } finally {
      // Compared while still open: a closed file's number can be given to another one.
      if (!placed && sameFile(mine, look(partial))) {
        try { unlinkSync(partial) } catch {}
      }
      await handle?.close().catch(() => {})
    }
    await syncFolder(folder)
  }

  /** The AppImage as it is now, which must still be the one this app started from or put there. */
  private untouched(): BigIntStats {
    const now = look(this.options.file)
    if (now === null || !unchanged(this.original, now)) throw new Error('The AppImage was changed while Vajra was running. Start Vajra again.')
    return now
  }

  private async download(release: Release, handle: FileHandle, stop: AbortSignal): Promise<void> {
    const { host } = new URL(release.url)
    const limit = new Limit(stop, this.options.stallMs ?? STALL_MS, 'The download stopped arriving.')
    try {
      const answer = await unlessAborted(this.get(release.url, { redirect: 'follow', signal: limit.signal }), limit.signal, `Could not reach ${host}.`)
      if (!isHttps(answer.url)) throw new Error('The download was sent on to an address that is not secure.')
      if (!answer.ok) throw new Error(`${new URL(answer.url).host} answered with error ${answer.status}.`)
      const hash = createHash('sha512')
      let size = 0
      let percent = 0
      await receive(answer, limit, async bytes => {
        // A slow disk is not a silent server.
        limit.pause()
        size += bytes.byteLength
        if (size > release.size) throw new Error('The download is longer than it should be, so it was not used.')
        hash.update(bytes)
        await handle.appendFile(bytes)
        const now = Math.floor(size * 100 / release.size)
        if (now !== percent) {
          percent = now
          this.show({ status: 'downloading', version: release.version, percent })
        }
        limit.start()
      })
      if (size !== release.size) throw new Error('The download is shorter than it should be, so it was not used.')
      if (hash.digest('hex') !== release.sha512) throw new Error('The download is not the published file, so it was not used.')
    } finally {
      limit.end()
    }
  }
}

/** Makes the rename last through a power cut. The new file is in place either way. */
async function syncFolder(folder: string): Promise<void> {
  try {
    const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY)
    try { await handle.sync() } finally { await handle.close() }
  } catch {}
}
